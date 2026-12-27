// SIGI web server
// - serves the app from /public
// - keeps recall data fresh: CPSC + FDA every 30 minutes, NHTSA live per vehicle
// - looks up barcodes, and runs Claude on the server so the API key stays secret
import express from "express";
import compression from "compression";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
  PORT = 3000,
  SUPABASE_URL = "",
  SUPABASE_ANON_KEY = "",
  ANTHROPIC_API_KEY = "",
  ANTHROPIC_MODEL = "claude-haiku-5-5",
  AMAZON_TAG = "",            // your Amazon Associates tracking ID, e.g. sigi-20
  SUPABASE_SERVICE_ROLE_KEY = "", // optional, secret: lets people delete their own account
  GOOGLE_SIGN_IN = "",        // "true" after you turn on Google in Supabase
  REFRESH_MINUTES = "30",
} = process.env;

const UA = "SIGI recall checker (https://github.com/kendrybautista/sigi)";
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // Render sits behind a proxy
app.use(compression({ filter: (req, res) => req.path !== "/data/data.json" && compression.filter(req, res) }));
app.use(express.json({ limit: "64kb" }));

app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(self)",
  });
  next();
});

// ---------------------------------------------------------------------------
// helpers
const getJson = async (url, ms = 8000) => {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.json();
};
const getText = async (url, ms = 8000) => {
  const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.text();
};
const clip = (s, n) => {
  s = String(s || "").replace(/\s+/g, " ").trim();
  return s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, "") + "…";
};
const ymd = (d) => d.toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000);
const clientIp = (req) => req.ip;

function limiter(perHour) {
  const seen = new Map();
  return (key) => {
    const now = Date.now();
    const recent = (seen.get(key) || []).filter((t) => now - t < 3600_000);
    if (recent.length >= perHour) return false;
    recent.push(now);
    seen.set(key, recent);
    if (seen.size > 20000) seen.delete(seen.keys().next().value);
    return true;
  };
}

// barcodes written inside notice text, e.g. "UPC 0 41220 79476 4"
const UPC_NUM = /(?<!\d)\d(?:[ -]?\d){7,13}(?!\d)/g;
const UPC_CTX = /upc|gtin|barcode|bar code|ean/i;
function gtinOk(d) {
  if (![8, 12, 13, 14].includes(d.length)) return false;
  let t = 0;
  [...d.slice(0, -1)].reverse().forEach((c, i) => (t += +c * (i % 2 === 0 ? 3 : 1)));
  return (10 - (t % 10)) % 10 === +d.slice(-1);
}
function upcsIn(...texts) {
  const out = [];
  for (const text of texts.map((t) => String(t || ""))) {
    for (const m of text.matchAll(UPC_NUM)) {
      if (!UPC_CTX.test(text.slice(Math.max(0, m.index - 160), m.index))) continue;
      const d = m[0].replace(/\D/g, "");
      if (gtinOk(d) && !out.includes(d)) out.push(d);
    }
  }
  return out.slice(0, 20);
}

// vehicle recall trends, from the weekly NHTSA files (one per make)
let carTrends = null;
function vehicleTrends() {
  if (carTrends && Date.now() - carTrends.at < 6 * 3600_000) return carTrends.value;
  const dir = path.join(__dirname, "public", "data", "v"), byMake = {}, byMonth = {}, seen = new Set();
  const since = ymd(daysAgo(731)), year = ymd(daysAgo(365));
  const names = Object.fromEntries(Object.entries(LIVE.data?.makes || {}).map(([name, v]) => [v.f, name]));
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const make = names[f.replace(/\.json$/, "")] || f.replace(/\.json$/, "").toUpperCase();
      for (const [id, c] of Object.entries(d.campaigns || {})) {
        if (!c.d || c.d < since) continue;
        if (c.d >= year) byMake[make] = (byMake[make] || 0) + 1;
        if (!seen.has(id)) { seen.add(id); const m = c.d.slice(0, 7); byMonth[m] = (byMonth[m] || 0) + 1; }
      }
    } catch (e) { /* skip a bad file */ }
  }
  const value = { byMake: Object.entries(byMake).sort((a, b) => b[1] - a[1]).slice(0, 12), byMonth, total12: Object.values(byMake).reduce((a, b) => a + b, 0) };
  carTrends = { at: Date.now(), value };
  return value;
}
app.get("/api/trends/vehicles", (req, res) => { res.set("Cache-Control", "public, max-age=3600").json(vehicleTrends()); });

// ---------------------------------------------------------------------------
// barcode → company. The first 7 to 11 digits of a barcode identify the company
// that registered it (its GS1 company prefix). SIGI learns which company owns a
// prefix from barcodes printed on recall notices and from products it looks up.
const PREFIX = new Map(); // gtin13 prefix -> Map(company -> votes)
const gtin13 = (code) => String(code).replace(/\D/g, "").replace(/^0+(?=\d{13})/, "").padStart(13, "0");
function learnPrefix(code, company, weight = 1) {
  company = String(company || "").replace(/\s+/g, " ").trim();
  const g = gtin13(code);
  if (!company || g.length !== 13 || /^0{6}/.test(g) || /^2/.test(g.replace(/^0/, ""))) return; // skip in-store codes
  for (let n = 7; n <= 11; n++) {
    const k = g.slice(0, n);
    const m = PREFIX.get(k) || new Map();
    m.set(company, (m.get(company) || 0) + weight);
    PREFIX.set(k, m);
  }
  if (PREFIX.size > 400_000) PREFIX.delete(PREFIX.keys().next().value);
}
function learnPrefixesFrom(products) {
  for (const r of products || []) for (const u of r.upc || []) learnPrefix(u, r.firm, 2);
}
function companyFor(code) {
  const g = gtin13(code);
  for (let n = 11; n >= 7; n--) {
    const m = PREFIX.get(g.slice(0, n));
    if (!m) continue;
    const ranked = [...m.entries()].sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((t, [, v]) => t + v, 0);
    if (ranked[0][1] / total >= 0.75) return { name: ranked[0][0], prefix: g.slice(0, n), confidence: n >= 9 ? "high" : "medium" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// pictures for every recall
// CPSC notices come with photos. FDA company announcements have product photos on
// their pages. Everything else gets an example photo of the kind of product from
// Wikipedia (unbranded, marked "Example photo" in the app), so no tile is blank.
const EXAMPLES = [
  [/infant formula/i, "Infant formula"], [/baby food|puree/i, "Baby food"],
  [/sprout/i, "Sprouting"], [/salad|lettuce|greens|romaine|spring mix/i, "Salad"], [/spinach/i, "Spinach"], [/kale/i, "Kale"],
  [/cucumber/i, "Cucumber"], [/tomato(?!.*relish)/i, "Tomato"], [/onion/i, "Onion"], [/celery/i, "Celery"], [/cilantro|parsley|herb/i, "Coriander"],
  [/cantaloupe|melon/i, "Cantaloupe"], [/strawberr/i, "Strawberry"], [/blueberr/i, "Blueberry"], [/berr/i, "Berry"], [/peach/i, "Peach"],
  [/apple sauce|applesauce/i, "Applesauce"], [/mango/i, "Mango"], [/avocado|guacamole/i, "Guacamole"], [/carrot/i, "Carrot"], [/mushroom/i, "Edible mushroom"],
  [/ice cream|frozen dessert/i, "Ice cream"], [/cheese/i, "Cheese"], [/yogurt|yoghurt/i, "Yogurt"], [/milk/i, "Milk"], [/butter\b/i, "Butter"], [/egg\b|eggs\b/i, "Egg as food"],
  [/sausage|bratwurst|hot dog|frank/i, "Sausage"], [/jerky/i, "Jerky"], [/bacon/i, "Bacon"], [/ham\b/i, "Ham"], [/beef|burger|steak/i, "Beef"], [/pork/i, "Pork"],
  [/chicken|poultry|turkey/i, "Chicken as food"], [/salmon/i, "Salmon as food"], [/tuna/i, "Tuna as food"], [/shrimp|prawn/i, "Shrimp as food"], [/crab/i, "Crab meat"],
  [/oyster|clam|mussel|scallop/i, "Oyster"], [/sprat|smoked fish|herring|fish/i, "Smoked fish"],
  [/tortilla/i, "Tortilla"], [/bagel/i, "Bagel"], [/biscuit/i, "Biscuit (bread)"], [/muffin/i, "Muffin"], [/cookie/i, "Cookie"], [/cake/i, "Cake"], [/cracker/i, "Cracker (food)"],
  [/bread|buns?\b|rolls?\b|hoagie|baguette/i, "Bread"], [/flour/i, "Flour"], [/pasta|noodle|macaroni|spaghetti/i, "Noodle"], [/rice\b/i, "Rice"], [/cereal|granola|oat/i, "Breakfast cereal"],
  [/chocolate|cocoa/i, "Chocolate"], [/candy|gumm|lollipop|confection/i, "Candy"], [/chip|crisps/i, "Potato chip"], [/pretzel/i, "Pretzel"], [/popcorn/i, "Popcorn"],
  [/peanut butter/i, "Peanut butter"], [/almond/i, "Almond"], [/cashew/i, "Cashew"], [/pistachio/i, "Pistachio"], [/walnut|pecan|nut\b|nuts\b|trail mix/i, "Nut (fruit)"],
  [/date powder|dates\b/i, "Date palm"], [/raisin|dried fruit/i, "Dried fruit"], [/honey/i, "Honey"], [/jam|jelly|preserve/i, "Fruit preserves"],
  [/relish|pickle/i, "Relish"], [/salsa/i, "Salsa (sauce)"], [/hummus/i, "Hummus"], [/sauce|dressing|ketchup|mayonnaise/i, "Sauce"], [/soup|broth/i, "Soup"],
  [/spice|seasoning|cinnamon|pepper|paprika|cumin|turmeric|garlic powder/i, "Spice"], [/tea\b/i, "Tea"], [/coffee/i, "Coffee"], [/juice/i, "Juice"],
  [/kombucha/i, "Kombucha"], [/water\b/i, "Bottled water"], [/soda|soft drink|energy drink|beverage|drink/i, "Soft drink"],
  [/supplement|capsule|tablet|vitamin|enhancement|weight loss/i, "Dietary supplement"], [/tofu/i, "Tofu"], [/dumpling/i, "Dumpling"], [/sandwich|wrap\b/i, "Sandwich"],
  [/pizza/i, "Pizza"], [/burrito|taco|enchilada|tamale/i, "Burrito"], [/frozen (meal|entree|dinner)|meal kit|entree/i, "TV dinner"], [/nopal|cactus/i, "Nopal"],
  [/pet food|dog food|cat food|animal feed|treats for dogs/i, "Pet food"],
  [/pico de gallo/i, "Pico de gallo"], [/mole\b/i, "Mole (sauce)"], [/seitan|wheat gluten/i, "Wheat gluten (food)"], [/baba gh?anou/i, "Baba ghanoush"],
  [/caffeine|energy/i, "Energy drink"], [/seed/i, "Seed"], [/powder/i, "Powder (substance)"], [/fettuccine|alfredo|ravioli|lasagna/i, "Pasta"],
  [/snack|bar\b|bars\b/i, "Snack"], [/cuajada|curd|queso/i, "Curd"], [/fruit/i, "Fruit"], [/vegetable|produce/i, "Vegetable"],
  [/car seat|booster|child restraint/i, "Child safety seat"], [/stroller/i, "Baby transport"], [/crib|bassinet/i, "Infant bed"], [/helmet/i, "Bicycle helmet"],
  [/e-?bike|electric bicycle/i, "Electric bicycle"], [/scooter/i, "Motorized scooter"], [/heater/i, "Space heater"], [/power bank|battery pack/i, "Battery charger"],
];
const WIKI = new Map(); // title -> image url ("" = none)
async function wikiImage(title) {
  if (WIKI.has(title)) return WIKI.get(title);
  try {
    const d = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`, 8000);
    const url = (d.thumbnail?.source || "").replace(/\/\d+px-/, "/480px-");
    WIKI.set(title, url);
  } catch (e) { WIKI.set(title, ""); }
  return WIKI.get(title);
}
async function loadExamplePictures() {
  for (const [, title] of [...EXAMPLES, [null, "Food"]]) { if (!WIKI.has(title)) { await wikiImage(title); await new Promise((r) => setTimeout(r, 120)); } }
  if (LIVE.data) publish(LIVE.data);
  console.log(`example pictures ready: ${[...WIKI.values()].filter(Boolean).length} of ${WIKI.size}`);
}
const ALERT_IMG = new Map(); // FDA announcement page -> product photo
async function loadAlertPictures(products) {
  const todo = products.filter((r) => r.src === "alert" && r.url && !ALERT_IMG.has(r.url)).slice(0, 40);
  for (const r of todo) {
    try {
      const html = await getText(r.url, 10_000);
      const m = html.match(/src="(\/files\/styles\/recall_image[^"]+)"/) || html.match(/src="(\/files\/[^"]+\.(?:jpe?g|png|webp)[^"]*)"/i);
      ALERT_IMG.set(r.url, m ? "https://www.fda.gov" + m[1].replace(/&amp;/g, "&") : "");
    } catch (e) { ALERT_IMG.set(r.url, ""); }
  }
}
const firstWord = (s) => (String(s || "").toLowerCase().match(/[a-z0-9]{3,}/) || [""])[0];
function addPictures(products) {
  const alertsByFirm = new Map();
  for (const r of products) {
    if (r.src !== "alert") continue;
    const img = ALERT_IMG.get(r.url);
    if (img) { r.img = img; r.imgKind = "product"; alertsByFirm.set(firstWord(r.title), r); }
  }
  for (const r of products) {
    if (r.img && r.imgKind !== "example") continue;
    const twin = r.src === "fda" && alertsByFirm.get(firstWord(r.firm));
    if (twin && Math.abs(new Date(twin.date) - new Date(r.date)) < 90 * 864e5) { r.img = twin.img; r.imgKind = "product"; continue; }
    const text = r.src === "seat" ? "car seat" : `${r.products} ${r.title}`;
    const hit = EXAMPLES.find(([re]) => re.test(text)) || (r.src === "fda" || r.src === "alert" ? [null, "Food"] : null);
    const url = hit && WIKI.get(hit[1]);
    if (url) { r.img = url; r.imgKind = "example"; }
  }
}

// ---------------------------------------------------------------------------
// live recall data
// Starts from public/data/data.json (rebuilt weekly by GitHub Actions, includes
// child seats and the vehicle list), then merges in fresh CPSC and FDA records.
const DATA_FILE = path.join(__dirname, "public", "data", "data.json");
const LIVE = { data: null, body: null, gzip: null, etag: "", sources: {} };

function cpscRecord(r) {
  const prods = r.Products || [];
  const haz = (r.Hazards || []).map((h) => h.Name).filter((n) => n && !/None reported/i.test(n));
  const title = r.Title || "";
  const due = title.match(/Due to (.+)$/);
  return {
    id: "C" + r.RecallNumber, src: "cpsc", date: String(r.RecallDate || "").slice(0, 10),
    title: clip(title, 200),
    products: prods.slice(0, 4).map((p) => clip(p.Name, 90)).join("; "),
    model: clip(prods.slice(0, 4).map((p) => p.Model || "").join(" "), 160),
    type: prods[0]?.Type || "", units: prods[0]?.NumberOfUnits || "",
    hazard: clip(haz[0] || (due ? due[1] : ""), 200),
    remedy: clip(r.Remedies?.[0]?.Name, 240),
    desc: clip(r.Description, 260),
    sold: clip(r.Retailers?.[0]?.Name, 140),
    upc: [...new Set([
      ...(r.ProductUPCs || []).map((u) => String(u.UPC || "").replace(/\D/g, "")).filter(Boolean),
      ...upcsIn(r.Description, prods.map((p) => `${p.Description || ""} ${p.Model || ""}`).join(" ")),
    ])].slice(0, 20),
    img: r.Images?.[0]?.URL || "",
    firm: clip(r.Manufacturers?.[0]?.Name || r.Importers?.[0]?.Name || r.Distributors?.[0]?.Name || "", 80),
    url: r.URL || "",
  };
}
function fdaRecord(r) {
  const d = r.report_date || "";
  return {
    id: "F" + r.recall_number, src: "fda", date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
    title: clip(`${r.recalling_firm}: ${r.product_description}`, 200),
    products: clip(r.product_description, 200), model: clip(r.code_info, 160),
    type: "Food", units: clip(r.product_quantity, 40), hazard: clip(r.reason_for_recall, 200),
    remedy: `Do not eat. Return to the store or throw it away. Status: ${r.status}.`,
    desc: "", sold: clip(r.distribution_pattern, 140),
    upc: upcsIn(r.product_description, r.code_info, r.more_code_info),
    firm: clip(r.recalling_firm, 80),
    url: "https://www.fda.gov/safety/recalls-market-withdrawals-safety-alerts",
  };
}
// FDA company announcements (RSS) show up within hours, days before the weekly enforcement report
function rssRecords(xml) {
  const tag = (s, t) => (s.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`)) || [])[1] || "";
  const unescape = (s) => s.replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const link = unescape(tag(it, "link")).trim().replace(/^http:/, "https:");
    const title = unescape(tag(it, "title")).trim();
    const when = new Date(unescape(tag(it, "pubDate")));
    const slug = link.split("/").filter(Boolean).pop() || title;
    return {
      id: "A" + slug.slice(0, 60), src: "alert", date: isNaN(when) ? ymd(new Date()) : ymd(when),
      title: clip(title, 200), products: clip(title.replace(/\s+(Issues|Announces|Recalls|Voluntarily).*/i, ""), 200),
      model: "", type: "FDA alert", units: "", hazard: clip(unescape(tag(it, "description")), 220),
      remedy: "Read the company announcement for lot codes, dates and what to do.",
      desc: "", sold: "", upc: [], url: link,
    };
  }).filter((r) => r.title && r.url);
}

async function fetchCpsc(days) {
  const rows = await getJson(`https://www.saferproducts.gov/RestWebServices/Recall?format=json&RecallDateStart=${ymd(daysAgo(days))}`, 60_000);
  return rows.map(cpscRecord);
}
async function fetchFda(days) {
  const out = [];
  for (let skip = 0; skip < 3000; skip += 1000) {
    const url = `https://api.fda.gov/food/enforcement.json?search=report_date:[${ymd(daysAgo(days)).replace(/-/g, "")}+TO+${ymd(new Date()).replace(/-/g, "")}]+AND+classification:%22Class+I%22&limit=1000&skip=${skip}`;
    const d = await getJson(url, 30_000);
    out.push(...(d.results || []).map(fdaRecord));
    if (out.length >= (d.meta?.results?.total || 0)) break;
  }
  return out;
}
async function fetchAlerts() {
  return rssRecords(await getText("https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/recalls/rss.xml", 20_000));
}

function publish(data) {
  learnPrefixesFrom(data.products);
  addPictures(data.products);
  data.asOf = new Date().toISOString();
  data.sources = LIVE.sources;
  LIVE.data = data;
  LIVE.body = Buffer.from(JSON.stringify(data));
  LIVE.gzip = zlib.gzipSync(LIVE.body, { level: 6 });
  LIVE.etag = `"${data.asOf}"`;
}

async function refresh(full) {
  const base = LIVE.data || JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const byId = new Map(base.products.map((r) => [r.id, r]));
  const jobs = [
    ["cpsc", () => fetchCpsc(full ? 730 : 60)],
    ["fda", () => fetchFda(full ? 730 : 90)],
    ["alerts", fetchAlerts],
  ];
  let changed = 0;
  for (const [name, job] of jobs) {
    try {
      const rows = await job();
      for (const r of rows) {
        const old = byId.get(r.id);
        if (!old || JSON.stringify(old) !== JSON.stringify(r)) changed++;
        byId.set(r.id, { ...old, ...r });
      }
      LIVE.sources[name] = { ok: true, at: new Date().toISOString(), count: rows.length };
    } catch (e) {
      LIVE.sources[name] = { ok: false, at: new Date().toISOString(), error: String(e.message || e) };
      console.error(`refresh ${name} failed:`, e.message || e);
    }
  }
  // company alerts duplicate the formal notice once it arrives; keep them 45 days
  const cutoff = ymd(daysAgo(731)), alertCutoff = ymd(daysAgo(45));
  const products = [...byId.values()]
    .filter((r) => r.src === "seat" || (r.src === "alert" ? r.date >= alertCutoff : r.date >= cutoff))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  await loadAlertPictures(products).catch(() => {});
  publish({ ...base, products });
  console.log(`recall data refreshed (${full ? "full" : "quick"}): ${products.length} records, ${changed} new or changed`);
}

// serve the base file right away, then go live
try { publish(JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))); } catch (e) { console.error("couldn't read data.json", e); }
let lastFull = 0;
const tick = async () => {
  const full = Date.now() - lastFull > 12 * 3600_000;
  try { await refresh(full); if (full) lastFull = Date.now(); } catch (e) { console.error("refresh failed", e); }
};
setTimeout(tick, 2000);
setTimeout(() => loadExamplePictures().catch(() => {}), 500);
setInterval(tick, Math.max(5, +REFRESH_MINUTES) * 60_000);

app.get("/data/data.json", (req, res) => {
  if (!LIVE.body) return res.status(503).json({ error: "Recall data is loading. Try again in a moment." });
  res.set({ "Content-Type": "application/json", "Cache-Control": "no-cache", ETag: LIVE.etag, Vary: "Accept-Encoding" });
  if (req.get("if-none-match") === LIVE.etag) return res.status(304).end();
  if (/\bgzip\b/.test(req.get("accept-encoding") || "")) return res.set("Content-Encoding", "gzip").send(LIVE.gzip);
  res.send(LIVE.body);
});
app.get("/api/status", (req, res) => res.json({ asOf: LIVE.data?.asOf, records: LIVE.data?.products?.length, sources: LIVE.sources }));

// ---------------------------------------------------------------------------
// live vehicle recalls from NHTSA (cached 1 hour)
const carCache = new Map();
const carLimit = limiter(300);
app.get("/api/vehicle", async (req, res) => {
  const make = String(req.query.make || "").slice(0, 60), model = String(req.query.model || "").slice(0, 80), year = String(req.query.year || "").replace(/\D/g, "").slice(0, 4);
  if (!make || !model || year.length !== 4) return res.status(400).json({ error: "Pick a make, model and year." });
  if (!carLimit(clientIp(req))) return res.status(429).json({ error: "Too many lookups this hour." });
  const key = `${make}|${model}|${year}`.toUpperCase();
  const hit = carCache.get(key);
  if (hit && Date.now() - hit.at < 3600_000) return res.json(hit.value);
  try {
    const d = await getJson(`https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}&modelYear=${year}`, 10_000);
    const yes = (v) => v === true || String(v).toLowerCase() === "true";
    const recalls = (d.results || []).map((r) => {
      const [dd, mm, yy] = String(r.ReportReceivedDate || "").split("/");
      return {
        id: r.NHTSACampaignNumber, d: yy ? `${yy}-${mm}-${dd}` : "", c: clip(String(r.Component || "").replace(/:/g, ": ").toLowerCase().replace(/(^|\s)\S/g, (s) => s.toUpperCase()), 60),
        s: clip(r.Summary, 230), q: clip(r.Consequence, 170), r: clip(r.Remedy, 150), n: yes(r.parkIt), o: yes(r.parkOutSide), ota: yes(r.overTheAirUpdate),
      };
    });
    const photo = await wikiImage(`${make} ${model}`.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()).replace(/\bBmw\b/, "BMW").replace(/\bGmc\b/, "GMC")).catch(() => "");
    const value = { live: true, at: new Date().toISOString(), recalls, photo };
    carCache.set(key, { at: Date.now(), value });
    if (carCache.size > 3000) carCache.delete(carCache.keys().next().value);
    res.json(value);
  } catch (e) {
    res.status(502).json({ error: "NHTSA didn't answer. Showing saved data instead." });
  }
});

// ---------------------------------------------------------------------------
// barcode deep check: identify the product, then ask every recall source we can
const productCache = new Map();
const scanLimit = limiter(120);
const firstOk = async (tries) => {
  for (const t of tries) { try { const v = await t(); if (v) return v; } catch (e) { /* next source */ } }
  return null;
};
async function lookupProduct(code) {
  const variants = [...new Set([code, code.padStart(13, "0"), code.replace(/^0+/, "").padStart(12, "0")])];
  const facts = (host, kind) => async () => {
    for (const c of variants) {
      const d = await getJson(`https://${host}/api/v2/product/${c}.json?fields=product_name,product_name_en,brands,categories,image_front_url,image_front_small_url,image_url,manufacturing_places`, 6000);
      const p = d?.product, name = p?.product_name_en || p?.product_name;
      if (d?.status === 1 && name) {
        return { name, brand: (p.brands || "").split(",")[0].trim(), category: (p.categories || "").split(",").pop().trim(),
          image: p.image_front_url || p.image_url || p.image_front_small_url || "", kind, source: host.split(".")[1] };
      }
    }
    return null;
  };
  const upcItemDb = async () => {
    const d = await getJson(`https://api.upcitemdb.com/prod/trial/lookup?upc=${code}`, 6000);
    const it = d?.items?.[0];
    if (!it?.title) return null;
    const cat = it.category || "";
    return { name: it.title, brand: it.brand || "", category: cat.split(">").pop().trim(), kind: /food|beverage|grocery/i.test(cat) ? "food" : /health|medic|vitamin|supplement|pharm/i.test(cat) ? "drug" : "product",
      image: (it.images || []).find((u) => /^https:/.test(u)) || "", source: "upcitemdb" };
  };
  const fdaLabel = async () => { // over-the-counter medicines carry their barcode in the FDA drug label
    for (const c of [code.padStart(13, "0"), code.replace(/^0+/, "").padStart(12, "0"), code]) {
      try {
        const d = await getJson(`https://api.fda.gov/drug/label.json?search=openfda.upc:"${c}"&limit=1`, 6000);
        const o = d.results?.[0]?.openfda;
        if (o?.brand_name?.[0]) return { name: o.brand_name[0], brand: o.manufacturer_name?.[0] || "", category: (o.product_type?.[0] || "Medicine").replace(/HUMAN OTC DRUG/i, "Over-the-counter medicine"), kind: "drug", image: "", source: "openfda" };
      } catch (e) { /* not found */ }
    }
    return null;
  };
  // take the first source that names the product, then fill gaps (brand, picture) from the others
  const found = [];
  for (const src of [facts("world.openfoodfacts.org", "food"), facts("world.openproductsfacts.org", "product"), upcItemDb, fdaLabel]) {
    try { const v = await src(); if (v) found.push(v); } catch (e) { /* next source */ }
    if (found[0]?.brand && found[0]?.image) break;
  }
  if (!found.length) return null;
  const p = { ...found[0] };
  for (const f of found.slice(1)) { p.brand ||= f.brand; p.image ||= f.image; p.category ||= f.category; if (f.kind === "drug") p.kind = "drug"; }
  if (/\b(tablets?|caplets?|capsules?|gelcaps?|\d+\s?mg|pain reliever|medicine|antacid|allergy relief|vitamins?|supplement|cough|ibuprofen|acetaminophen|aspirin)\b/i.test(`${p.name} ${p.category}`)) p.kind = "drug";
  if (!p.brand) p.brand = (p.name.match(/^[A-Z][\w'&-]+/) || [""])[0]; // e.g. "Tylenol Extra Strength" -> Tylenol
  return p;
}

const cleanBrand = (b) => String(b || "").replace(/\b(inc|llc|ltd|co|corp|corporation|company|brands?|usa|us)\b\.?/gi, "").replace(/[^\p{L}\p{N} &'-]/gu, " ").replace(/\s+/g, " ").trim();
const fdaQ = (s) => encodeURIComponent(`"${String(s).replace(/"/g, "")}"`);
async function openFda(kind, search, limit = 10) {
  try {
    const d = await getJson(`https://api.fda.gov/${kind}/enforcement.json?search=${search}&limit=${limit}&sort=report_date:desc`, 9000);
    return d.results || [];
  } catch (e) {
    if (/^404/.test(e.message)) return []; // openFDA answers 404 when nothing matches
    throw e;
  }
}
function fdaGeneric(r, src, type) {
  const rec = fdaRecord(r);
  return { ...rec, src, type, remedy: type === "Food" ? rec.remedy : `Stop using it and check the lot number against the notice. Status: ${r.status}.` };
}

async function deepCheck(code, product, company) {
  const brand = cleanBrand(product?.brand || company?.name || "");
  const core = code.replace(/^0+/, "");
  const kind = product?.kind || "unknown";
  const checks = [], recalls = [];
  const run = async (id, label, applies, fn) => {
    if (!applies) { checks.push({ id, label, status: "skipped" }); return; }
    try {
      const rows = await fn();
      recalls.push(...rows.map((r) => ({ ...r, via: id })));
      checks.push({ id, label, status: rows.length ? "found" : "clear", count: rows.length });
    } catch (e) {
      checks.push({ id, label, status: "error", note: "didn't answer" });
    }
  };
  await Promise.all([
    run("fda-barcode", "FDA recalls that print this barcode (all years)", true,
      async () => (await openFda("food", encodeURIComponent(`product_description:"${core}" OR code_info:"${core}"`), 5)).map((r) => ({ ...fdaRecord(r), upc: [code], exact: true }))),
    run("fda-food-brand", `FDA food recalls from ${brand || "this brand"} (all years)`, brand && kind !== "drug" && kind !== "product",
      async () => (await openFda("food", `recalling_firm:${fdaQ(brand)}+OR+product_description:${fdaQ(brand)}`, 15)).map((r) => fdaGeneric(r, "fda", "Food"))),
    run("fda-drug-brand", `FDA medicine recalls from ${brand || "this brand"} (all years)`, brand && (kind === "drug" || kind === "unknown"),
      async () => (await openFda("drug", `recalling_firm:${fdaQ(brand)}+OR+product_description:${fdaQ(brand)}`, 10)).map((r) => fdaGeneric(r, "fdadrug", "Medicine"))),
    run("cpsc-brand", `CPSC product recalls from ${brand || "this brand"} (all years)`, brand && kind !== "food" && kind !== "drug",
      async () => {
        const [byMaker, byName] = await Promise.all([
          getJson(`https://www.saferproducts.gov/RestWebServices/Recall?format=json&Manufacturer=${encodeURIComponent(brand)}`, 12_000).catch(() => []),
          getJson(`https://www.saferproducts.gov/RestWebServices/Recall?format=json&ProductName=${encodeURIComponent(brand)}`, 12_000).catch(() => []),
        ]);
        const seen = new Set();
        return [...byMaker, ...byName].filter((r) => !seen.has(r.RecallNumber) && seen.add(r.RecallNumber)).slice(0, 25).map(cpscRecord);
      }),
  ]);
  return { checks, recalls };
}

app.get("/api/product/:code", async (req, res) => {
  const code = String(req.params.code || "").replace(/\D/g, "");
  if (code.length < 8 || code.length > 14) return res.status(400).json({ error: "That doesn't look like a product barcode." });
  if (!scanLimit(clientIp(req))) return res.status(429).json({ error: "Too many scans this hour. Try again later." });
  const cached = productCache.get(code);
  if (cached && Date.now() - cached.at < 6 * 3600_000) return res.json(cached.value);
  const product = await lookupProduct(code);
  if (product?.brand) learnPrefix(code, product.brand);
  const company = companyFor(code);
  const { checks, recalls } = await deepCheck(code, product, company);
  const value = { code, product, company, checks, recalls, fda: recalls.filter((r) => r.exact), at: new Date().toISOString() };
  productCache.set(code, { at: Date.now(), value });
  if (productCache.size > 5000) productCache.delete(productCache.keys().next().value);
  res.set("Cache-Control", "private, max-age=1800").json(value);
});

// ---------------------------------------------------------------------------
// Claude (signed-in users only, so strangers can't spend your API credit)
const aiLimit = limiter(40);
async function supabaseUser(token) {
  if (!token || !SUPABASE_URL) return null;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY }, signal: AbortSignal.timeout(6000) });
  return r.ok ? r.json() : null;
}
async function claude(prompt, maxTokens = 900) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL, max_tokens: maxTokens,
      system: "You are SIGI's product-safety assistant. You only help with consumer products, recalls and safer alternatives. Never invent recall facts. Reply with JSON only, no other text.",
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error?.message || `Anthropic ${r.status}`);
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
  return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
}
async function aiGate(req, res) {
  if (!ANTHROPIC_API_KEY) { res.status(503).json({ error: "Claude is turned off on this server." }); return false; }
  const user = await supabaseUser((req.get("authorization") || "").replace(/^Bearer\s+/i, "")).catch(() => null);
  if (!user?.id) { res.status(401).json({ error: "Sign in to use Claude features." }); return false; }
  if (!aiLimit(user.id)) { res.status(429).json({ error: "Too many Claude requests this hour. Try again later." }); return false; }
  return true;
}
// general endpoint: the app sends the task; the server adds the safety rules
app.post("/api/ai", async (req, res) => {
  if (!(await aiGate(req, res))) return;
  const prompt = String(req.body?.prompt || "").slice(0, 6000);
  if (!prompt.trim()) return res.status(400).json({ error: "Nothing to ask." });
  try { res.json(await claude(prompt)); }
  catch (e) { console.error("ai failed", e.message); res.status(502).json({ error: "Claude couldn't finish that. Try again in a moment." }); }
});
// kept for older versions of the app
app.post("/api/compare", async (req, res) => {
  if (!(await aiGate(req, res))) return;
  const { query, candidates } = req.body || {};
  if (typeof query !== "string" || !Array.isArray(candidates) || !candidates.length) return res.status(400).json({ error: "Missing query or candidates." });
  const prompt = `A shopper typed: "${query.slice(0, 200)}". Candidate recall notices (JSON): ${JSON.stringify(candidates.slice(0, 8)).slice(0, 4000)}
For each, judge SAME product, MAYBE, or DIFFERENT. Be strict. Return {"verdict":"skip"|"check"|"get","summary":"one or two plain sentences, including what to look for on the label","matches":[{"id":"...","fit":"same"|"maybe"|"different","reason":"short"}]}`;
  try { res.json(await claude(prompt, 800)); }
  catch (e) { res.status(502).json({ error: "Claude couldn't finish that check. Try again in a moment." }); }
});

// ---------------------------------------------------------------------------
// delete my account (needs SUPABASE_SERVICE_ROLE_KEY; never sent to the browser)
const deleteLimit = limiter(5);
app.post("/api/account/delete", async (req, res) => {
  if (!SUPABASE_SERVICE_ROLE_KEY || !SUPABASE_URL) return res.status(503).json({ error: "Account deletion isn't turned on yet. Email the app owner to delete your account." });
  const user = await supabaseUser((req.get("authorization") || "").replace(/^Bearer\s+/i, "")).catch(() => null);
  if (!user?.id) return res.status(401).json({ error: "Sign in again, then try deleting your account." });
  if (!deleteLimit(user.id)) return res.status(429).json({ error: "Too many tries. Wait a while and try again." });
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${user.id}`, {
      method: "DELETE", headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` }, signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`Supabase ${r.status}`);
    res.json({ ok: true }); // the watch list and checks are removed with the account (ON DELETE CASCADE)
  } catch (e) {
    console.error("account delete failed", e.message);
    res.status(502).json({ error: "Couldn't delete the account right now. Try again later." });
  }
});

// ---------------------------------------------------------------------------
app.get("/api/config", (req, res) => {
  res.json({
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    compareEnabled: Boolean(ANTHROPIC_API_KEY),
    aiEnabled: Boolean(ANTHROPIC_API_KEY),
    googleSignIn: /^(1|true|yes)$/i.test(GOOGLE_SIGN_IN),
    deleteEnabled: Boolean(SUPABASE_SERVICE_ROLE_KEY && SUPABASE_URL),
    amazonTag: AMAZON_TAG,
    refreshMinutes: +REFRESH_MINUTES,
  });
});
app.get("/healthz", (req, res) => res.send("ok"));

// ---------------------------------------------------------------------------
// App versions. Upload a file named like "SiGi-v1.0.2.html" (or "SiGi v1.0.2.html")
// into public/ and the server runs the highest version number automatically.
// Older versions stay reachable at /v/1.0.1 in case a new one breaks.
const PUBLIC = path.join(__dirname, "public");
const VERSION_FILE = /^sigi[\s_-]*vs?[\s_.-]*(\d+)\.(\d+)\.(\d+)\.html$/i;
let versions = { at: 0, list: [] };
function appVersions() {
  if (Date.now() - versions.at < 30_000) return versions.list;
  let list = [];
  try {
    list = fs.readdirSync(PUBLIC).map((f) => { const m = f.match(VERSION_FILE); return m && { file: f, version: `${+m[1]}.${+m[2]}.${+m[3]}`, n: [+m[1], +m[2], +m[3]] }; })
      .filter(Boolean).sort((a, b) => b.n[0] - a.n[0] || b.n[1] - a.n[1] || b.n[2] - a.n[2]);
  } catch (e) { /* no public folder */ }
  versions = { at: Date.now(), list };
  return list;
}
function sendApp(res, entry) {
  res.set("Cache-Control", "no-cache");
  if (entry) return res.set("X-SiGi-Version", entry.version).sendFile(path.join(PUBLIC, entry.file));
  res.sendFile(path.join(PUBLIC, "index.html")); // fallback before the first versioned file exists
}
app.get("/api/version", (req, res) => {
  const list = appVersions();
  res.set("Cache-Control", "no-cache").json({ version: list[0]?.version || null, versions: list.map((v) => v.version) });
});
app.get(["/", "/index.html"], (req, res) => sendApp(res, appVersions()[0]));
app.get("/v/:version", (req, res) => {
  const entry = appVersions().find((v) => v.version === req.params.version);
  if (!entry) return res.status(404).send("That version isn't on the server.");
  sendApp(res, entry);
});

app.use("/data", express.static(path.join(__dirname, "public", "data"), { maxAge: "1h" }));
app.use(express.static(PUBLIC, { maxAge: "10m", index: false }));
app.get("*", (req, res) => sendApp(res, appVersions()[0]));

app.listen(PORT, () => console.log(`SiGi running on http://localhost:${PORT} (app version ${appVersions()[0]?.version || "index.html"})`));
