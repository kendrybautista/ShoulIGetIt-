// SiGi database + accounts (PostgreSQL on Neon)
// - connects with DATABASE_URL and creates/updates its own tables on startup
// - accounts: email + password (scrypt), signed session tokens, password reset and
//   sign-in links by email (Brevo, optional)
// - each person's watch list, recent checks and alert devices
import pg from "pg";
import crypto from "node:crypto";

const {
  DATABASE_URL = "",
  DATABASE_CA = "",          // optional, rarely needed: a CA certificate for databases that don't use a public one
  SESSION_SECRET = "",       // optional: signs sign-in sessions (derived from DATABASE_URL if empty)
  BREVO_API_KEY = "",        // optional: sends password-reset and sign-in emails
  EMAIL_FROM = "",           // the sender address you verified in Brevo
  EMAIL_FROM_NAME = "SiGi",
  APP_URL = "",              // optional: e.g. https://shouldigetit.onrender.com (used in email links)
} = process.env;

export const dbEnabled = Boolean(DATABASE_URL);
export const emailEnabled = Boolean(BREVO_API_KEY && EMAIL_FROM);

// ---------------------------------------------------------------------------
// connection (Neon gives a URL like postgresql://user:pass@ep-xxx-pooler.region.aws.neon.tech/neondb?sslmode=require&channel_binding=require)
function sslFor(url) {
  let host = "";
  try { host = new URL(url).hostname; } catch (e) { /* bad URL: pg will say so */ }
  if (/^(localhost|127\.0\.0\.1|::1)$/.test(host) && !/sslmode=(require|verify)/.test(url)) return false; // a database on this computer
  const ca = DATABASE_CA.replace(/\\n/g, "\n").trim();
  return ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: true }; // Neon's certificate is publicly trusted: always verify it
}
let pool = null;
export function connect() {
  if (!dbEnabled) { console.log("Database: DATABASE_URL isn't set, so sign-in is off (guests only)."); return null; }
  const url = DATABASE_URL.trim().replace(/^["']|["']$/g, "")                       // tolerate a pasted value in quotes
    .replace(/([?&])(sslmode|channel_binding)=[^&]*/g, "$1").replace(/[?&]+$/, "").replace(/\?&+/, "?").replace(/&&+/g, "&");
  pool = new pg.Pool({
    connectionString: url,
    ssl: sslFor(DATABASE_URL),
    enableChannelBinding: /channel_binding=require/.test(DATABASE_URL),          // Neon's extra protection against man-in-the-middle
    max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 20_000,            // Neon sleeps after 5 idle minutes and wakes in under a second
  });
  pool.on("error", (e) => console.error("Database connection dropped (normal when Neon goes to sleep):", e.message));
  return pool;
}
export const q = async (text, params = []) => {
  if (!pool) throw new Error("no database");
  return (await pool.query(text, params)).rows;
};

const SCHEMA = `
create table if not exists users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique,
  pass_hash     text,
  meta          jsonb not null default '{}'::jsonb,
  token_version integer not null default 0,
  created_at    timestamptz not null default now()
);
create table if not exists login_tokens (
  token_hash  text primary key,
  user_id     uuid not null references users (id) on delete cascade,
  purpose     text not null,
  expires_at  timestamptz not null,
  used_at     timestamptz
);
create table if not exists watch_items (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  kind        text not null check (kind in ('product', 'car', 'company')),
  label       text not null check (char_length(label) between 1 and 200),
  q           text,
  make        text,
  model       text,
  year        text,
  added       date not null default current_date,
  brand       text,
  barcode     text,
  image       text,
  note        text,
  notify      boolean not null default true,
  status      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create unique index if not exists watch_items_user_kind_label on watch_items (user_id, kind, lower(label));
create table if not exists checks (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  kind        text not null check (kind in ('product', 'car')),
  label       text not null check (char_length(label) between 1 and 200),
  q           text,
  make        text,
  model       text,
  year        text,
  verdict     text check (verdict in ('get', 'check', 'skip', 'none')),
  at          timestamptz not null default now()
);
create index if not exists checks_user_at on checks (user_id, at desc);
create table if not exists push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users (id) on delete cascade,
  endpoint    text not null unique,
  created_at  timestamptz not null default now()
);
create table if not exists notifications_sent (
  user_id     uuid not null references users (id) on delete cascade,
  recall_id   text not null,
  sent_at     timestamptz not null default now(),
  primary key (user_id, recall_id)
);
create table if not exists barcode_products (
  code        text primary key,
  name        text not null,
  brand       text,
  category    text,
  image       text,
  kind        text,
  source      text,
  updated_at  timestamptz not null default now()
);
`;
export let dbReady = false;
export async function initDb() {
  if (!pool) return false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await pool.query(SCHEMA);
      await pool.query("delete from login_tokens where expires_at < now() - interval '1 day'");
      dbReady = true;
      console.log("Database: connected, tables ready.");
      return true;
    } catch (e) {
      console.error(`Database: couldn't connect (try ${attempt} of 5): ${e.message}`);
      await new Promise((r) => setTimeout(r, attempt * 5000)); // the database may be waking up
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// passwords and sessions
const scrypt = (pw, salt) => new Promise((ok, bad) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? bad(e) : ok(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await scrypt(pw, salt)).toString("base64")}`;
}
async function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !hash) { await scrypt(pw, "dummy-salt-0000"); return false; } // same timing either way
  const got = await scrypt(pw, Buffer.from(salt, "base64")), want = Buffer.from(hash, "base64");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
const SECRET = crypto.createHash("sha256").update(SESSION_SECRET || `sigi-session|${DATABASE_URL}`).digest();
const b64u = (b) => Buffer.from(b).toString("base64url");
const SESSION_DAYS = 60;
function signSession(user) {
  const body = b64u(JSON.stringify({ u: user.id, v: user.token_version, e: Date.now() + SESSION_DAYS * 864e5 }));
  return `s1.${body}.${b64u(crypto.createHmac("sha256", SECRET).update(body).digest())}`;
}
const userCache = new Map(); // id -> {at, user}; keeps a database read off every request
async function getUser(id, fresh = false) {
  const c = userCache.get(id);
  if (!fresh && c && Date.now() - c.at < 60_000) return c.user;
  const [u] = await q("select id, email, meta, token_version from users where id = $1", [id]);
  userCache.set(id, { at: Date.now(), user: u || null });
  return u || null;
}
export async function userFromReq(req) {
  if (!dbReady) return null;
  const tok = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [v, body, sig] = tok.split(".");
  if (v !== "s1" || !body || !sig) return null;
  const want = crypto.createHmac("sha256", SECRET).update(body).digest(), got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, "base64url").toString()); } catch (e) { return null; }
  if (!p.u || p.e < Date.now()) return null;
  const u = await getUser(p.u).catch(() => null);
  return u && u.token_version === p.v ? u : null;
}
// the shape the app expects (same as before, so the app code barely changed)
const publicUser = (u) => ({ id: u.id, email: u.email, user_metadata: u.meta || {} });
const session = (u) => ({ access_token: signSession(u), user: publicUser(u) });

// ---------------------------------------------------------------------------
// email (Brevo)
async function sendEmail(to, subject, html, text) {
  if (!emailEnabled) throw new Error("email off");
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: { email: EMAIL_FROM, name: EMAIL_FROM_NAME }, to: [{ email: to }], subject, htmlContent: html, textContent: text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 160)}`);
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
function emailHtml(title, line, button, link, note) {
  return `<!doctype html><html><body style="margin:0;background:#f4f6fa;font-family:Arial,Helvetica,sans-serif;color:#14213d">
<div style="max-width:480px;margin:0 auto;padding:28px 20px">
<p style="font-size:22px;font-weight:800;margin:0 0 4px;color:#1a5fb4">SiGi</p>
<p style="margin:0 0 22px;color:#5b6475;font-size:13px">Should I Get It?</p>
<div style="background:#fff;border-radius:14px;padding:24px">
<h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1>
<p style="font-size:15px;line-height:1.5;margin:0 0 20px">${esc(line)}</p>
<a href="${esc(link)}" style="display:inline-block;background:#1a5fb4;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px">${esc(button)}</a>
<p style="font-size:13px;color:#5b6475;line-height:1.5;margin:20px 0 0">${esc(note)}</p>
</div></div></body></html>`;
}
async function makeLink(req, user, purpose, minutes) {
  const raw = crypto.randomBytes(32).toString("base64url");
  await q("insert into login_tokens (token_hash, user_id, purpose, expires_at) values ($1, $2, $3, now() + make_interval(mins => $4))",
    [crypto.createHash("sha256").update(raw).digest("hex"), user.id, purpose, minutes]);
  const base = (APP_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
  return `${base}/#sigi=${purpose}&t=${raw}`;
}
async function useLink(raw, purpose) {
  const rows = await q(`update login_tokens set used_at = now()
    where token_hash = $1 and purpose = $2 and used_at is null and expires_at > now() returning user_id`,
    [crypto.createHash("sha256").update(String(raw || "")).digest("hex"), purpose]);
  return rows[0]?.user_id || null;
}

// ---------------------------------------------------------------------------
// routes
const cleanEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 254);
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ""));
const ITEM_FIELDS = ["kind", "label", "q", "make", "model", "year", "added", "brand", "barcode", "image", "note", "notify", "status"];
const CHECK_FIELDS = ["kind", "label", "q", "make", "model", "year", "verdict"];
const META_KEYS = ["full_name", "state", "allergens", "kids", "onboarded", "alertAllergens"];
function pick(src, fields) {
  const out = {};
  for (const f of fields) if (src[f] !== undefined) {
    let v = src[f];
    if (f === "status") v = v && typeof v === "object" ? JSON.stringify(v).length < 20_000 ? v : {} : {};
    else if (f === "notify") v = v !== false;
    else if (f === "year") v = v == null || v === "" ? null : String(v).slice(0, 8);
    else if (f === "added") v = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? v : undefined;
    else if (v != null) v = String(v).slice(0, f === "image" ? 600 : f === "note" ? 1000 : 300);
    if (v !== undefined) out[f] = v;
  }
  return out;
}
function insertSql(table, row, extra) {
  const all = { ...row, ...extra }, cols = Object.keys(all);
  return [`insert into ${table} (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`, cols.map((c) => (c === "status" ? JSON.stringify(all[c]) : all[c]))];
}

export function mountAccountRoutes(app, limiter) {
  const authIp = limiter(40), authEmail = limiter(12), mailLimit = limiter(5);
  const off = (res) => res.status(503).json({ error: "Sign-in isn't set up on this server yet. Continue as a guest for now." });
  const need = async (req, res) => {
    if (!dbReady) { off(res); return null; }
    const u = await userFromReq(req);
    if (!u) res.status(401).json({ error: "Your sign-in expired. Sign in again." });
    return u;
  };
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error(`${req.method} ${req.path} failed:`, e.message);
    if (!res.headersSent) res.status(500).json({ error: "Something went wrong on our side. Try again." });
  });

  app.post("/api/auth/signup", wrap(async (req, res) => {
    if (!dbReady) return off(res);
    const email = cleanEmail(req.body?.email), pw = String(req.body?.password || ""), name = String(req.body?.name || "").trim().slice(0, 60);
    if (!authIp(req.ip)) return res.status(429).json({ error: "Too many tries. Wait a while and try again." });
    if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
    if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: "Your password needs at least 8 characters." });
    const hash = await hashPassword(pw);
    const rows = await q("insert into users (email, pass_hash, meta) values ($1, $2, $3) on conflict (email) do nothing returning id, email, meta, token_version",
      [email, hash, JSON.stringify({ full_name: name || email.split("@")[0] })]);
    if (!rows.length) return res.status(409).json({ error: "already registered" });
    res.json({ session: session(rows[0]) });
  }));

  app.post("/api/auth/signin", wrap(async (req, res) => {
    if (!dbReady) return off(res);
    const email = cleanEmail(req.body?.email), pw = String(req.body?.password || "");
    if (!authIp(req.ip) || !authEmail(email)) return res.status(429).json({ error: "Too many tries. Wait a while, or reset your password." });
    const [u] = await q("select id, email, meta, token_version, pass_hash from users where email = $1", [email]);
    const ok = await checkPassword(pw, u?.pass_hash);
    if (!u || !ok) return res.status(401).json({ error: "Invalid login credentials" });
    res.json({ session: session(u) });
  }));

  // password reset and sign-in links (always answers "ok" so emails can't be probed)
  for (const [route, purpose, minutes] of [["/api/auth/forgot", "recovery", 60], ["/api/auth/magic", "magic", 20]]) {
    app.post(route, wrap(async (req, res) => {
      if (!dbReady) return off(res);
      if (!emailEnabled) return res.status(503).json({ error: "Email links aren't set up on this server yet." });
      const email = cleanEmail(req.body?.email);
      if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
      if (!authIp(req.ip) || !mailLimit(email)) return res.status(429).json({ error: "Too many emails in a short time. Wait a few minutes and try again." });
      const [u] = await q("select id from users where email = $1", [email]);
      if (u) {
        const link = await makeLink(req, u, purpose, minutes);
        const t = purpose === "recovery"
          ? ["Reset your SiGi password", "Tap the button to choose a new password.", "Choose a new password", `This link works once and expires in ${minutes} minutes. If you didn't ask for it, ignore this email.`]
          : ["Your SiGi sign-in link", "Tap the button to sign in. Open it on the phone where you use SiGi.", "Sign in to SiGi", `This link works once and expires in ${minutes} minutes. If you didn't ask for it, ignore this email.`];
        sendEmail(email, t[0], emailHtml(...t.slice(0, 3), link, t[3]), `${t[1]}\n\n${link}\n\n${t[3]}`).catch((e) => console.error("email failed:", e.message));
      }
      res.json({ ok: true });
    }));
  }
  app.post("/api/auth/magic/redeem", wrap(async (req, res) => {
    if (!dbReady) return off(res);
    if (!authIp(req.ip)) return res.status(429).json({ error: "Too many tries. Wait a while and try again." });
    const id = await useLink(req.body?.token, "magic");
    const u = id && (await getUser(id, true));
    if (!u) return res.status(400).json({ error: "That sign-in link has expired or was already used. Ask for a new one." });
    res.json({ session: session(u) });
  }));
  app.post("/api/auth/reset", wrap(async (req, res) => {
    if (!dbReady) return off(res);
    const pw = String(req.body?.password || "");
    if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: "Use at least 8 characters." });
    if (!authIp(req.ip)) return res.status(429).json({ error: "Too many tries. Wait a while and try again." });
    const id = await useLink(req.body?.token, "recovery");
    if (!id) return res.status(400).json({ error: "That reset link has expired or was already used. Ask for a new one." });
    const [u] = await q("update users set pass_hash = $2, token_version = token_version + 1 where id = $1 returning id, email, meta, token_version", [id, await hashPassword(pw)]);
    userCache.delete(id);
    res.json({ session: session(u) }); // other devices are signed out
  }));

  app.get("/api/auth/me", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    res.json({ user: publicUser(u) });
  }));
  app.patch("/api/auth/me", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    const b = req.body || {};
    if (b.email !== undefined) {
      const email = cleanEmail(b.email);
      if (!validEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });
      const taken = await q("select 1 from users where email = $1 and id <> $2", [email, u.id]);
      if (taken.length) return res.status(409).json({ error: "already registered" });
      await q("update users set email = $2 where id = $1", [u.id, email]);
    }
    if (b.password !== undefined) {
      const pw = String(b.password);
      if (pw.length < 8 || pw.length > 200) return res.status(400).json({ error: "Use at least 8 characters." });
      await q("update users set pass_hash = $2, token_version = token_version + 1 where id = $1", [u.id, await hashPassword(pw)]);
    }
    if (b.data && typeof b.data === "object") {
      const patch = {};
      for (const k of META_KEYS) if (b.data[k] !== undefined) patch[k] = k === "full_name" ? String(b.data[k]).slice(0, 60) : b.data[k];
      if (JSON.stringify(patch).length > 4000) return res.status(400).json({ error: "That's too much to save." });
      await q("update users set meta = meta || $2::jsonb where id = $1", [u.id, JSON.stringify(patch)]);
    }
    const fresh = await getUser(u.id, true);
    res.json({ session: session(fresh) }); // a new token, since a password change signs out other devices
  }));
  app.post("/api/auth/signout-all", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    await q("update users set token_version = token_version + 1 where id = $1", [u.id]);
    userCache.delete(u.id);
    res.json({ ok: true });
  }));
  app.post("/api/account/delete", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    await q("delete from users where id = $1", [u.id]); // the watch list, checks and devices go with it
    userCache.delete(u.id);
    res.json({ ok: true });
  }));

  // ---- the watch list and recent checks
  app.get("/api/me/data", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    const [items, checks] = await Promise.all([
      q(`select id, kind, label, q, make, model, year, to_char(added, 'YYYY-MM-DD') as added, brand, barcode, image, note, notify, status
         from watch_items where user_id = $1 order by created_at desc`, [u.id]),
      q("select id, kind, label, q, make, model, year, verdict, at from checks where user_id = $1 order by at desc limit 30", [u.id]),
    ]);
    res.set("Cache-Control", "no-store").json({ items, checks });
  }));
  app.post("/api/me/items", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    const row = pick(req.body || {}, ITEM_FIELDS);
    if (!["product", "car", "company"].includes(row.kind) || !row.label) return res.status(400).json({ error: "Missing the item's name." });
    const [{ n }] = await q("select count(*)::int as n from watch_items where user_id = $1", [u.id]);
    if (n >= 500) return res.status(400).json({ error: "My stuff is full (500 items). Remove some first." });
    const extra = { user_id: u.id }; if (isUuid(req.body?.id)) extra.id = req.body.id; // Undo puts an item back with its old id
    try { const [r] = await q(...insertSql("watch_items", row, extra)); res.json({ id: r.id }); }
    catch (e) { if (e.code === "23505") return res.status(409).json({ error: "Already in My stuff", code: "23505" }); throw e; }
  }));
  app.patch("/api/me/items/:id", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Not found" });
    const row = pick(req.body || {}, ITEM_FIELDS.filter((f) => f !== "kind")), cols = Object.keys(row);
    if (!cols.length) return res.json({ ok: true });
    try {
      const r = await q(`update watch_items set ${cols.map((c, i) => `${c} = $${i + 3}`).join(", ")} where id = $1 and user_id = $2 returning id`,
        [req.params.id, u.id, ...cols.map((c) => (c === "status" ? JSON.stringify(row[c]) : row[c]))]);
      res.status(r.length ? 200 : 404).json(r.length ? { ok: true } : { error: "Not found" });
    } catch (e) { if (e.code === "23505") return res.status(409).json({ error: "You already have an item with that name.", code: "23505" }); throw e; }
  }));
  app.delete("/api/me/items/:id", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    if (!isUuid(req.params.id)) return res.status(404).json({ error: "Not found" });
    await q("delete from watch_items where id = $1 and user_id = $2", [req.params.id, u.id]);
    res.json({ ok: true });
  }));
  app.post("/api/me/checks", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    const row = pick(req.body || {}, CHECK_FIELDS);
    if (!["product", "car"].includes(row.kind) || !row.label) return res.status(400).json({ error: "Missing the check." });
    if (row.verdict && !["get", "check", "skip", "none"].includes(row.verdict)) delete row.verdict;
    await q("delete from checks where user_id = $1 and lower(label) = lower($2)", [u.id, row.label]);
    const [r] = await q(...insertSql("checks", row, { user_id: u.id }));
    await q("delete from checks where user_id = $1 and id not in (select id from checks where user_id = $1 order by at desc limit 30)", [u.id]);
    res.json({ id: r.id });
  }));
  app.delete("/api/me/checks/:id", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    if (isUuid(req.params.id)) await q("delete from checks where id = $1 and user_id = $2", [req.params.id, u.id]);
    res.json({ ok: true });
  }));
  app.delete("/api/me/checks", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    await q("delete from checks where user_id = $1", [u.id]);
    res.json({ ok: true });
  }));

  // ---- alert devices
  app.post("/api/push/subscribe", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    const ep = String(req.body?.endpoint || "");
    if (!/^https:\/\/\S{10,900}$/.test(ep)) return res.status(400).json({ error: "Bad subscription." });
    await q("insert into push_subscriptions (user_id, endpoint) values ($1, $2) on conflict (endpoint) do update set user_id = excluded.user_id", [u.id, ep]);
    res.json({ ok: true });
  }));
  app.post("/api/push/unsubscribe", wrap(async (req, res) => {
    const u = await need(req, res); if (!u) return;
    await q("delete from push_subscriptions where endpoint = $1 and user_id = $2", [String(req.body?.endpoint || ""), u.id]);
    res.json({ ok: true });
  }));
}
