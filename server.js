// SIGI web server
// - serves the app from /public
// - keeps recall data fresh: CPSC + FDA every 30 minutes, NHTSA live per vehicle
// - looks up barcodes, and runs Claude on the server so the API key stays secret
import express from "express";
import compression from "compression";
import fs from "node:fs";
import zlib from "node:zlib";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as db from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const {
  PORT = 3000,
  ANTHROPIC_API_KEY = "",
  ANTHROPIC_MODEL = "claude-haiku-5-5",
  AMAZON_TAG = "",            // your Amazon Associates tracking ID, e.g. sigi-20
  VAPID_PUBLIC_KEY = "",      // push notification keys (see README); generated for you if missing
  VAPID_PRIVATE_KEY = "",
  CONTACT_EMAIL = "sigi@example.com",
  FDC_API_KEY = "",           // free USDA FoodData Central key (api.data.gov): ~400,000 branded foods by barcode
  GO_UPC_API_KEY = "",        // optional, paid: go-upc.com
  BARCODELOOKUP_API_KEY = "", // optional, paid: barcodelookup.com
  REFRESH_MINUTES = "30",
  ACCOUNTS_ENABLED = "",      // "true" turns sign-in on (needs DATABASE_URL). Off = guest-only app.
  AI_GUEST_PER_HOUR = "15",   // Claude requests per person (by network address) per hour
  AI_DAILY_CAP = "400",       // Claude requests per day for the whole app, to protect your API credit
} = process.env;

const UA = "SIGI recall checker (https://github.com/kendrybautista/sigi)";
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1); // Render sits behind a proxy
app.use(compression({ filter: (req, res) => req.path !== "/data/data.json" && compression.filter(req, res) }));
const smallJson = express.json({ limit: "64kb" });
const BIG_JSON = new Set(["/api/identify", "/api/read"]);
app.use((req, res, next) => (BIG_JSON.has(req.path) ? next() : smallJson(req, res, next))); // photos get a bigger limit on their own route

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
  const dir = path.join(__dirname, "public", "data", "v"), byMake = {}, byMonth = {}, seen = new Set(), list = [];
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
        list.push({ id, make, d: c.d, c: c.c, s: c.s, n: c.n, o: c.o });
      }
    } catch (e) { /* skip a bad file */ }
  }
  const value = { byMake: Object.entries(byMake).sort((a, b) => b[1] - a[1]).slice(0, 12), byMonth, total12: Object.values(byMake).reduce((a, b) => a + b, 0) };
  carTrends = { at: Date.now(), value, list };
  return value;
}
app.get("/api/trends/vehicles", (req, res) => { res.set("Cache-Control", "public, max-age=3600").json(vehicleTrends()); });
// the recalls behind one bar of the vehicle charts (a brand, or a month)
app.get("/api/trends/vehicles/list", (req, res) => {
  vehicleTrends();
  const make = String(req.query.make || "").toUpperCase(), month = String(req.query.month || "");
  const year = ymd(daysAgo(365)), out = new Map();
  for (const c of carTrends.list) {
    if (make && (c.make !== make || c.d < year)) continue;
    if (month && c.d.slice(0, 7) !== month) continue;
    const prev = out.get(c.id);
    if (prev) { if (!prev.makes.includes(c.make)) prev.makes.push(c.make); } else out.set(c.id, { ...c, makes: [c.make] });
  }
  res.set("Cache-Control", "public, max-age=3600").json([...out.values()].sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 200));
});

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
  [/sausage|bratwurst|hot dog|frank/i, "Sausage"], [/jerky/i, "Jerky"], [/bacon/i, "Bacon"], [/\bham\b/i, "Ham"], [/beef|burger|steak/i, "Beef"], [/pork/i, "Pork"],
  [/chicken|poultry|turkey/i, "Chicken as food"], [/salmon/i, "Salmon as food"], [/tuna/i, "Tuna as food"], [/shrimp|prawn/i, "Shrimp as food"], [/crab/i, "Crab meat"],
  [/oyster|\bclams?\b|mussel|scallop/i, "Oyster"], [/sprat|smoked fish|herring|\bfish\b/i, "Smoked fish"],
  [/tortilla/i, "Tortilla"], [/bagel/i, "Bagel"], [/biscuit/i, "Biscuit (bread)"], [/muffin/i, "Muffin"], [/cookie/i, "Cookie"], [/cake/i, "Cake"], [/cracker/i, "Cracker (food)"],
  [/bread|buns?\b|rolls?\b|hoagie|baguette/i, "Bread"], [/flour/i, "Flour"], [/pasta|noodle|macaroni|spaghetti/i, "Noodle"], [/\brice\b/i, "Rice"], [/cereal|granola|\boats?\b|oatmeal/i, "Breakfast cereal"],
  [/chocolate|cocoa/i, "Chocolate"], [/candy|gumm|lollipop|confection/i, "Candy"], [/\bchips?\b|crisps/i, "Potato chip"], [/pretzel/i, "Pretzel"], [/popcorn/i, "Popcorn"],
  [/peanut butter/i, "Peanut butter"], [/almond/i, "Almond"], [/cashew/i, "Cashew"], [/pistachio/i, "Pistachio"], [/walnut|pecan|\bnuts?\b|trail mix/i, "Nut (fruit)"],
  [/date powder|dates\b/i, "Date palm"], [/raisin|dried fruit/i, "Dried fruit"], [/honey/i, "Honey"], [/jam|jelly|preserve/i, "Fruit preserves"],
  [/relish|pickle/i, "Relish"], [/salsa/i, "Salsa (sauce)"], [/hummus/i, "Hummus"], [/sauce|dressing|ketchup|mayonnaise/i, "Sauce"], [/soup|broth/i, "Soup"],
  [/spice|seasoning|cinnamon|pepper|paprika|cumin|turmeric|garlic powder/i, "Spice"], [/\btea\b/i, "Tea"], [/coffee/i, "Coffee"], [/juice/i, "Juice"],
  [/kombucha/i, "Kombucha"], [/\bwater\b/i, "Bottled water"], [/soda|soft drink|energy drink|beverage|drink/i, "Soft drink"],
  [/supplement|capsule|tablet|vitamin|enhancement|weight loss/i, "Dietary supplement"], [/tofu/i, "Tofu"], [/dumpling/i, "Dumpling"], [/sandwich|wrap\b/i, "Sandwich"],
  [/pizza/i, "Pizza"], [/burrito|taco|enchilada|tamale/i, "Burrito"], [/frozen (meal|entree|dinner)|meal kit|entree/i, "TV dinner"], [/nopal|cactus/i, "Nopal"],
  [/pet food|dog food|cat food|animal feed|treats for dogs/i, "Pet food"],
  [/pico de gallo/i, "Pico de gallo"], [/mole\b/i, "Mole (sauce)"], [/seitan|wheat gluten/i, "Wheat gluten (food)"], [/baba gh?anou/i, "Baba ghanoush"],
  [/caffeine|energy/i, "Energy drink"], [/seed/i, "Seed"], [/powder/i, "Powder (substance)"], [/fettuccine|alfredo|ravioli|lasagna/i, "Pasta"],
  [/snack|\bbars?\b/i, "Snack"], [/cuajada|curd|queso/i, "Curd"], [/fruit/i, "Fruit"], [/vegetable|produce/i, "Vegetable"],
  [/car seat|booster|child restraint/i, "Child safety seat"],
  [/\bcribs?\b|infant bed/i, "Infant bed"], [/stroller|\bpram\b|pushchair|jogger/i, "Baby transport"],
  [/bassinet|cradle|sleeper|rock\W{0,3}n\W{0,3}play/i, "Bassinet"], [/play ?yard|pack.?n.?play|pack and play|playpen/i, "Playpen"],
  [/baby carrier|\bsling\b|baby wrap|ergobaby|bjorn/i, "Baby sling"], [/bouncer|baby swing|rocker/i, "Infant bouncer"],
  [/walker/i, "Baby walker"],
  [/\btoys?\b/i, "Toy"],
  [/high chair/i, "High chair"],
  [/baby monitor/i, "Baby monitor"],
  [/toaster/i, "Toaster"],
  [/dresser|chest of drawers/i, "Chest of drawers"],
  [/television|\btv\b/i, "Television"],
  [/laptop|notebook computer/i, "Laptop"],
  [/bunk bed/i, "Bunk bed"],
  [/bicycle|\bbike/i, "Bicycle"],
  [/mower/i, "Lawn mower"],
  [/pressure cooker|instant pot/i, "Pressure cooker"],
  [/air fryer/i, "Air fryer"],
  [/hair dryer|blow dryer/i, "Hair dryer"],
  [/vacuum/i, "Vacuum cleaner"],
  [/appliance/i, "Home appliance"],
  [/headphone|earbud/i, "Headphones"],
  [/kettle/i, "Kettle"],
  [/coffee maker|coffeemaker|espresso/i, "Coffeemaker"],
  [/refrigerator|fridge/i, "Refrigerator"],
  [/smoke alarm|smoke detector|carbon monoxide alarm/i, "Smoke detector"],
  [/candle/i, "Candle"],
  [/plush|stuffed/i, "Stuffed toy"],
  [/pacifier/i, "Pacifier"],
  [/baby bottle/i, "Baby bottle"],
  [/treadmill/i, "Treadmill"],
  [/grill/i, "Barbecue grill"],
  [/ladder/i, "Ladder"],
  [/\bfan\b/i, "Mechanical fan"],
  [/humidifier/i, "Humidifier"],
  [/generator/i, "Engine-generator"],
  [/mattress/i, "Mattress"],
  [/swing/i, "Swing (seat)"],
  [/dishwasher/i, "Dishwasher"],
  [/washer|washing machine/i, "Washing machine"],
  [/cosmetic|lotion|shampoo|makeup|sunscreen/i, "Cosmetics"],
  [/jewelry|necklace|bracelet/i, "Jewellery"],
  [/shirt|pajama|jacket|hoodie|clothing|apparel/i, "Clothing"],
  [/tablet\b|ipad/i, "Tablet computer"],
  [/phone\b|smartphone/i, "Mobile phone"],
  [/furniture|chair|\btable\b|cabinet|bookcase/i, "Furniture"], [/stroller/i, "Baby transport"], [/crib|bassinet/i, "Infant bed"], [/helmet/i, "Bicycle helmet"],
  [/e-?bike|electric bicycle/i, "Electric bicycle"], [/scooter/i, "Motorized scooter"], [/heater/i, "Space heater"], [/power bank|battery pack/i, "Battery charger"],
];
const WIKI = new Map(); // title -> image url ("" = none)
async function wikiImage(title) {
  if (WIKI.has(title)) return WIKI.get(title);
  try {
    const d = await getJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`, 8000);
    const url = (d.thumbnail?.source || "").replace(/\/\d+px-/, "/500px-").replace(/\?.*$/, "");
    WIKI.set(title, url);
  } catch (e) { WIKI.set(title, ""); }
  return WIKI.get(title);
}
// Example photos, looked up once and stored here so a cold start never waits on Wikipedia.
// Wikimedia only serves certain widths (500px works; 480px is refused).
const PHOTOS = {"Infant formula": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/29/Infant_formula.jpg/500px-Infant_formula.jpg", "Baby food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8d/US_Navy_100201-N-2100S-082_ailors_from_the_Nimitz-class_aircraft_carrier_USS_Carl_Vinson_%28CVN_70%29_move_jars_of_baby_food_onto_an_aid_truck.jpg/500px-US_Navy_100201-N-2100S-082_ailors_from_the_Nimitz-class_aircraft_carrier_USS_Carl_Vinson_%28CVN_70%29_move_jars_of_baby_food_onto_an_aid_truck.jpg", "Sprouting": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/97/Organic_mixed_beans_shoots.jpg/500px-Organic_mixed_beans_shoots.jpg", "Salad": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/94/Salad_platter.jpg/500px-Salad_platter.jpg", "Spinach": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/37/Spinacia_oleracea_Spinazie_bloeiend.jpg/500px-Spinacia_oleracea_Spinazie_bloeiend.jpg", "Kale": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/20/Boerenkool.jpg/500px-Boerenkool.jpg", "Cucumber": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/96/ARS_cucumber.jpg/500px-ARS_cucumber.jpg", "Tomato": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/89/Tomato_je.jpg/500px-Tomato_je.jpg", "Onion": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a2/Mixed_onions.jpg/500px-Mixed_onions.jpg", "Celery": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0d/Celery_1.jpg/500px-Celery_1.jpg", "Coriander": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/13/Coriandrum_sativum_-_K%C3%B6hler%E2%80%93s_Medizinal-Pflanzen-193.jpg/500px-Coriandrum_sativum_-_K%C3%B6hler%E2%80%93s_Medizinal-Pflanzen-193.jpg", "Cantaloupe": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ae/Meloen_vrucht_met_bloem.jpg/500px-Meloen_vrucht_met_bloem.jpg", "Strawberry": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4c/Garden_strawberry_%28Fragaria_%C3%97_ananassa%29_single2.jpg/500px-Garden_strawberry_%28Fragaria_%C3%97_ananassa%29_single2.jpg", "Blueberry": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/15/Blueberries.jpg/500px-Blueberries.jpg", "Berry": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e4/Berberis_thunbergii_berries.jpg/500px-Berberis_thunbergii_berries.jpg", "Peach": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/92/Illustration_Prunus_persica_clean_no_descr.jpg/500px-Illustration_Prunus_persica_clean_no_descr.jpg", "Applesauce": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/fa/Applesauce.jpg/500px-Applesauce.jpg", "Mango": "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/74/Mangos_-_single_and_halved.jpg/500px-Mangos_-_single_and_halved.jpg", "Guacamole": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/64/Guacamole_IMGP1271.jpg/500px-Guacamole_IMGP1271.jpg", "Carrot": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a2/Vegetable-Carrot-Bundle-wStalks.jpg/500px-Vegetable-Carrot-Bundle-wStalks.jpg", "Edible mushroom": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/18/Edible_fungi_in_basket_2009_G1_%28cropped%29.jpg/500px-Edible_fungi_in_basket_2009_G1_%28cropped%29.jpg", "Ice cream": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f3/Vanilla_Ice_Cream_Cone_at_Camp_Manitoulin.jpg/500px-Vanilla_Ice_Cream_Cone_at_Camp_Manitoulin.jpg", "Cheese": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/2f/International_cheese_platters.jpg/500px-International_cheese_platters.jpg", "Yogurt": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b8/Joghurt.jpg/500px-Joghurt.jpg", "Milk": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a5/Glass_of_Milk_%2833657535532%29.jpg/500px-Glass_of_Milk_%2833657535532%29.jpg", "Butter": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d3/%C5%A0v%C3%A9dsk%C3%BD_kol%C3%A1%C4%8D_naruby_904_%28cropped%29.JPG/500px-%C5%A0v%C3%A9dsk%C3%BD_kol%C3%A1%C4%8D_naruby_904_%28cropped%29.JPG", "Egg as food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/Huevo_frito.jpg/500px-Huevo_frito.jpg", "Sausage": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/29/Wurstplatte.jpg/500px-Wurstplatte.jpg", "Jerky": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/64/Jerky_%281%29.jpg/500px-Jerky_%281%29.jpg", "Bacon": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/31/Made20bacon.png/500px-Made20bacon.png", "Ham": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a9/Ham_%284%29.jpg/500px-Ham_%284%29.jpg", "Beef": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/60/Standing-rib-roast.jpg/500px-Standing-rib-roast.jpg", "Pork": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/49/Schweinebauch-2.jpg/500px-Schweinebauch-2.jpg", "Chicken as food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/57/Chickens_in_market.jpg/500px-Chickens_in_market.jpg", "Salmon as food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/4e/Sashimi_-_Maguro_Restaurant%2C_Bangna%2C_Bangkok_%2844856596864%29.jpg/500px-Sashimi_-_Maguro_Restaurant%2C_Bangna%2C_Bangkok_%2844856596864%29.jpg", "Tuna as food": "https://upload.wikimedia.org/wikipedia/commons/2/21/Tuna_assortment.png", "Shrimp as food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c3/Spicy_fried_King_Prawns.jpg/500px-Spicy_fried_King_Prawns.jpg", "Crab meat": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f9/Ristet_br%C3%B8d_med_krabbekl%C3%B8er_%284898535215%29.jpg/500px-Ristet_br%C3%B8d_med_krabbekl%C3%B8er_%284898535215%29.jpg", "Oyster": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b0/Crassostrea_gigas_p1040848.jpg/500px-Crassostrea_gigas_p1040848.jpg", "Smoked fish": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f7/Arbroath_Smokies_-_geograph.org.uk_-_481678.jpg/500px-Arbroath_Smokies_-_geograph.org.uk_-_481678.jpg", "Tortilla": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/ca/Stacks_of_corn_tortillas_and_flour_tortillas%2C_with_the_top_one_rolled%2C_side_view_%282%29.jpg/500px-Stacks_of_corn_tortillas_and_flour_tortillas%2C_with_the_top_one_rolled%2C_side_view_%282%29.jpg", "Bagel": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/85/Bagel_with_sesame_3.jpg/500px-Bagel_with_sesame_3.jpg", "Biscuit (bread)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/be/Loveless_Cafe_Biscuits.jpg/500px-Loveless_Cafe_Biscuits.jpg", "Muffin": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/25/NCI_Visuals_Food_Muffins.jpg/500px-NCI_Visuals_Food_Muffins.jpg", "Cookie": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f1/2ChocolateChipCookies.jpg/500px-2ChocolateChipCookies.jpg", "Cake": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/04/Pound_layer_cake.jpg/500px-Pound_layer_cake.jpg", "Cracker (food)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/79/Crackers_with_herring_and_garlic_sauce.jpg/500px-Crackers_with_herring_and_garlic_sauce.jpg", "Bread": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c7/Korb_mit_Br%C3%B6tchen.JPG/500px-Korb_mit_Br%C3%B6tchen.JPG", "Flour": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0e/Soy_powder.jpg/500px-Soy_powder.jpg", "Noodle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b5/Dalian_Liaoning_China_Noodlemaker-01.jpg/500px-Dalian_Liaoning_China_Noodlemaker-01.jpg", "Rice": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0a/20201102.Hengnan.Hybrid_rice_Sanyou-1.6.jpg/500px-20201102.Hengnan.Hybrid_rice_Sanyou-1.6.jpg", "Breakfast cereal": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9b/NCI_Visuals_Food_Meal_Breakfast.jpg/500px-NCI_Visuals_Food_Meal_Breakfast.jpg", "Chocolate": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/11/Three_Bars_%281%29.jpg/500px-Three_Bars_%281%29.jpg", "Candy": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/10/Candy_in_Damascus.jpg/500px-Candy_in_Damascus.jpg", "Potato chip": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/69/Potato-Chips.jpg/500px-Potato-Chips.jpg", "Pretzel": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/30/BrezelnSalz02_%28cropped%29.JPG/500px-BrezelnSalz02_%28cropped%29.JPG", "Popcorn": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d6/Popcorn_-_Studio_-_2011.jpg/500px-Popcorn_-_Studio_-_2011.jpg", "Peanut butter": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/11/2020-03-24_20_57_22_An_open_jar_of_Skippy_Creamy_Peanut_Butter_in_the_Dulles_section_of_Sterling%2C_Loudoun_County%2C_Virginia.jpg/500px-2020-03-24_20_57_22_An_open_jar_of_Skippy_Creamy_Peanut_Butter_in_the_Dulles_section_of_Sterling%2C_Loudoun_County%2C_Virginia.jpg", "Almond": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/37/Almonds_-_in_shell%2C_shell_cracked_open%2C_shelled%2C_blanched.jpg/500px-Almonds_-_in_shell%2C_shell_cracked_open%2C_shelled%2C_blanched.jpg", "Cashew": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/64/Cashew_apples.jpg/500px-Cashew_apples.jpg", "Pistachio": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b5/Pistachio_vera.jpg/500px-Pistachio_vera.jpg", "Nut (fruit)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a9/Caov2_002_phd.jpg/500px-Caov2_002_phd.jpg", "Date palm": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/45/Dates005.jpg/500px-Dates005.jpg", "Dried fruit": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b2/DriedfruitS.jpg/500px-DriedfruitS.jpg", "Honey": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cc/Runny_hunny.jpg/500px-Runny_hunny.jpg", "Fruit preserves": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/21/Fruits_jam_variants.jpg/500px-Fruits_jam_variants.jpg", "Relish": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1d/Nsima_Relishes.JPG/500px-Nsima_Relishes.JPG", "Salsa (sauce)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/9c/Various_salsas.jpg/500px-Various_salsas.jpg", "Hummus": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bf/Lebanese_style_hummus.jpg/500px-Lebanese_style_hummus.jpg", "Sauce": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/84/Lunch_sauces.jpg/500px-Lunch_sauces.jpg", "Soup": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/ff/Asparagus_soup_%28spargelsuppe%29.jpg/500px-Asparagus_soup_%28spargelsuppe%29.jpg", "Spice": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b6/Spices1.jpg/500px-Spices1.jpg", "Tea": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d3/Longjing_tea_steeping_in_gaiwan.jpg/500px-Longjing_tea_steeping_in_gaiwan.jpg", "Coffee": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e4/Latte_and_dark_coffee.jpg/500px-Latte_and_dark_coffee.jpg", "Juice": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/fd/Orange_juice_1.jpg/500px-Orange_juice_1.jpg", "Kombucha": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/48/Kombucha_Mature.jpg/500px-Kombucha_Mature.jpg", "Bottled water": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/ce/Water_Bottle_%2851308317077%29.jpg/500px-Water_Bottle_%2851308317077%29.jpg", "Soft drink": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cf/Tumbler_of_cola_with_ice.jpg/500px-Tumbler_of_cola_with_ice.jpg", "Dietary supplement": "https://thumb.wikimedia.org/wikipedia/commons/thumb/f/f1/Iodine_pills.jpg/500px-Iodine_pills.jpg", "Tofu": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/03/Japanese_SilkyTofu_%28Kinugoshi_Tofu%29.JPG/500px-Japanese_SilkyTofu_%28Kinugoshi_Tofu%29.JPG", "Dumpling": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/40/HK_SYP_%E8%A5%BF%E7%87%9F%E7%9B%A4_Sai_Ying_Pun_Kwan_Yick_Building_%E5%90%8D%E6%98%9F%E6%B5%B7%E9%AE%AE%E9%85%92%E5%AE%B6_Star_Seafood_Restaurant_food_%E5%90%9E%E9%BA%B5_Wonton_dim_sum_October_2020_SS2_01.jpg/500px-HK_SYP_%E8%A5%BF%E7%87%9F%E7%9B%A4_Sai_Ying_Pun_Kwan_Yick_Building_%E5%90%8D%E6%98%9F%E6%B5%B7%E9%AE%AE%E9%85%92%E5%AE%B6_Star_Seafood_Restaurant_food_%E5%90%9E%E9%BA%B5_Wonton_dim_sum_October_2020_SS2_01.jpg", "Sandwich": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0b/Bacon%2C_lettuce%2C_tomato%2C_and_avocado.jpg/500px-Bacon%2C_lettuce%2C_tomato%2C_and_avocado.jpg", "Pizza": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/91/Pizza-3007395.jpg/500px-Pizza-3007395.jpg", "Burrito": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/60/Burrito.JPG/500px-Burrito.JPG", "TV dinner": "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5e/Ready_to_eat_microwave_food_%28TV_dinner%29_Currywurst_with_French_fries.JPG/500px-Ready_to_eat_microwave_food_%28TV_dinner%29_Currywurst_with_French_fries.JPG", "Nopal": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/0a/Prickly_Pear_5half.JPG/500px-Prickly_Pear_5half.JPG", "Pet food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e6/Pet_Food_Aisle.jpg/500px-Pet_Food_Aisle.jpg", "Pico de gallo": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/33/Mmm..._Pico_de_Gallo_%285923456035%29.jpg/500px-Mmm..._Pico_de_Gallo_%285923456035%29.jpg", "Mole (sauce)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/30/ChickRedMole.JPG/500px-ChickRedMole.JPG", "Wheat gluten (food)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/17/Seitan_Platter_%284139727246%29.jpg/500px-Seitan_Platter_%284139727246%29.jpg", "Baba ghanoush": "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/5f/Baba_Ganoush_05of05_%288735238183%29.jpg/500px-Baba_Ganoush_05of05_%288735238183%29.jpg", "Energy drink": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/35/Energy_Drink_Display.jpg/500px-Energy_Drink_Display.jpg", "Seed": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/dc/%D0%A0%D0%B0%D0%B7%D0%BD%D0%BE%D0%BE%D0%B1%D1%80%D0%B0%D0%B7%D0%B8%D0%B5_%D1%81%D0%B5%D0%BC%D1%8F%D0%BD.jpg/500px-%D0%A0%D0%B0%D0%B7%D0%BD%D0%BE%D0%BE%D0%B1%D1%80%D0%B0%D0%B7%D0%B8%D0%B5_%D1%81%D0%B5%D0%BC%D1%8F%D0%BD.jpg", "Powder (substance)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/Iron_powder.JPG/500px-Iron_powder.JPG", "Pasta": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/%28Pasta%29_by_David_Adam_Kess_%28pic.2%29.jpg/500px-%28Pasta%29_by_David_Adam_Kess_%28pic.2%29.jpg", "Snack": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/91/Gorp.jpg/500px-Gorp.jpg", "Curd": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ed/Curd_Setting.jpg/500px-Curd_Setting.jpg", "Fruit": "https://thumb.wikimedia.org/wikipedia/commons/thumb/3/35/Fruit_Platter-_Seasonal_Fruits.jpg/500px-Fruit_Platter-_Seasonal_Fruits.jpg", "Vegetable": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/24/Marketvegetables.jpg/500px-Marketvegetables.jpg", "Child safety seat": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ec/Volvo_child_safety_seat.jpg/500px-Volvo_child_safety_seat.jpg", "Baby transport": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d0/Baby_pram.jpg/500px-Baby_pram.jpg", "Infant bed": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e1/Crib_%28PSF%29.png/500px-Crib_%28PSF%29.png", "Bicycle helmet": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/ba/Bicycle_Helmet_0085.jpg/500px-Bicycle_Helmet_0085.jpg", "Electric bicycle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b4/Electric_Wheels_in_Fort_Lauderdale%2C_Florida.jpg/500px-Electric_Wheels_in_Fort_Lauderdale%2C_Florida.jpg", "Motorized scooter": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a7/Xiaomi_M365_blanche.jpg/500px-Xiaomi_M365_blanche.jpg", "Space heater": "https://upload.wikimedia.org/wikipedia/commons/e/e7/Carbon_heater.jpg", "Battery charger": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/69/Car_Battery_Charger.jpg/500px-Car_Battery_Charger.jpg", "Food": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6d/Good_Food_Display_-_NCI_Visuals_Online.jpg/500px-Good_Food_Display_-_NCI_Visuals_Online.jpg", "Baby walker": "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/54/Learning_to_walk.png/500px-Learning_to_walk.png", "Toy": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c0/Toy_car_%28AM_1996.165.95%29.jpg/500px-Toy_car_%28AM_1996.165.95%29.jpg", "High chair": "https://upload.wikimedia.org/wikipedia/commons/9/9a/High_chair.jpg", "Baby monitor": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d5/Babymonitor.JPG/500px-Babymonitor.JPG", "Toaster": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ec/Consumer_Reports_-_Hamilton_Beach_Digital_toaster.tiff/lossless-page1-330px-Consumer_Reports_-_Hamilton_Beach_Digital_toaster.tiff.png", "Chest of drawers": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6d/Luikse_Commode%2C_KBS-FRB_01.jpg/500px-Luikse_Commode%2C_KBS-FRB_01.jpg", "Television": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/40/Cptvdisplay.jpg/500px-Cptvdisplay.jpg", "Laptop": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/68/Laptop_collage.jpg/500px-Laptop_collage.jpg", "Bunk bed": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/00/Bunk_bed.jpg/500px-Bunk_bed.jpg", "Bicycle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/41/Left_side_of_Flying_Pigeon.jpg/500px-Left_side_of_Flying_Pigeon.jpg", "Lawn mower": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/68/Lawn_Mowing_DVIDS119604.jpg/500px-Lawn_Mowing_DVIDS119604.jpg", "Pressure cooker": "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/58/Pressure_cooker.jpg/500px-Pressure_cooker.jpg", "Air fryer": "https://thumb.wikimedia.org/wikipedia/commons/thumb/4/41/Tabletop_convection_oven.jpg/500px-Tabletop_convection_oven.jpg", "Hair dryer": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ea/Hairdryer_20101109.jpg/500px-Hairdryer_20101109.jpg", "Vacuum cleaner": "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/7a/Numatic_Henry_vacuum_cleaner_%283308986870%29_%28cropped%29.jpg/500px-Numatic_Henry_vacuum_cleaner_%283308986870%29_%28cropped%29.jpg", "Home appliance": "https://thumb.wikimedia.org/wikipedia/commons/thumb/6/67/Breville.jpg/500px-Breville.jpg", "Headphones": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/00/S%C5%82uchawki_referencyjne_K-701_firmy_AKG.jpg/500px-S%C5%82uchawki_referencyjne_K-701_firmy_AKG.jpg", "Kettle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c8/Bernadotte_Wasserkessel.jpg/500px-Bernadotte_Wasserkessel.jpg", "Coffeemaker": "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cd/Moka_Express_sideview.png/500px-Moka_Express_sideview.png", "Refrigerator": "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/7b/Open_refrigerator_with_food_at_night.jpg/500px-Open_refrigerator_with_food_at_night.jpg", "Smoke detector": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d9/Smoke_detector.JPG/500px-Smoke_detector.JPG", "Candle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/aa/LA2_Skultuna_kontorsljusstake.jpg/500px-LA2_Skultuna_kontorsljusstake.jpg", "Stuffed toy": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ac/Nachbildung_55PB_Steiff_Museum_Giengen.jpg/500px-Nachbildung_55PB_Steiff_Museum_Giengen.jpg", "Pacifier": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/07/Pacifier_for_newborn%2C_2015-08-03.jpg/500px-Pacifier_for_newborn%2C_2015-08-03.jpg", "Baby bottle": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e1/Transparante_kunststof_zuigfles_met_blauwe_dop_en_siliconen_speen%2C_antilekplaatje_en_schroefbevestiging%2C_objectnr_83556-A-E.JPG/500px-Transparante_kunststof_zuigfles_met_blauwe_dop_en_siliconen_speen%2C_antilekplaatje_en_schroefbevestiging%2C_objectnr_83556-A-E.JPG", "Treadmill": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/95/Exercise_Treadmill_Convey_Motion.jpg/500px-Exercise_Treadmill_Convey_Motion.jpg", "Barbecue grill": "https://thumb.wikimedia.org/wikipedia/commons/thumb/0/08/Grilling.jpg/500px-Grilling.jpg", "Ladder": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/28/Ladder.webp/500px-Ladder.webp", "Mechanical fan": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/1a/Hatari_18_inch_fan.jpg/500px-Hatari_18_inch_fan.jpg", "Humidifier": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/83/Furnace_humidifier.jpg/500px-Furnace_humidifier.jpg", "Engine-generator": "https://thumb.wikimedia.org/wikipedia/commons/thumb/7/73/Engine_Generator_Cart.jpg/500px-Engine_Generator_Cart.jpg", "Mattress": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bb/Shifman_Mattress_Set.JPG/500px-Shifman_Mattress_Set.JPG", "Swing (seat)": "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a9/MoSchaukel.jpg/500px-MoSchaukel.jpg", "Dishwasher": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e0/Dishwasher_with_dishes.JPG/500px-Dishwasher_with_dishes.JPG", "Washing machine": "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/ec/LG_%EB%93%9C%EB%9F%BC%EC%84%B8%ED%83%81%EA%B8%B0%EC%99%80_%EC%8B%9D%EA%B8%B0%EC%84%B8%EC%B2%99%EA%B8%B0%2C_%EC%98%81%EA%B5%AD%EC%84%9C_%EB%AC%BC%EC%82%AC%EC%9A%A9_%ED%9A%A8%EC%9C%A8_%EC%B5%9C%EC%9A%B0%EC%88%98_%EC%A0%9C%ED%92%88_%EC%88%98%EC%83%81.jpg/500px-LG_%EB%93%9C%EB%9F%BC%EC%84%B8%ED%83%81%EA%B8%B0%EC%99%80_%EC%8B%9D%EA%B8%B0%EC%84%B8%EC%B2%99%EA%B8%B0%2C_%EC%98%81%EA%B5%AD%EC%84%9C_%EB%AC%BC%EC%82%AC%EC%9A%A9_%ED%9A%A8%EC%9C%A8_%EC%B5%9C%EC%9A%B0%EC%88%98_%EC%A0%9C%ED%92%88_%EC%88%98%EC%83%81.jpg", "Cosmetics": "https://thumb.wikimedia.org/wikipedia/commons/thumb/b/bc/Cosmetics.JPG/500px-Cosmetics.JPG", "Jewellery": "https://thumb.wikimedia.org/wikipedia/commons/thumb/1/11/Pectoral_and_Necklace_of_Sithathoryunet_with_the_Name_of_Senwosret_II_MET_DT531.jpg/500px-Pectoral_and_Necklace_of_Sithathoryunet_with_the_Name_of_Senwosret_II_MET_DT531.jpg", "Clothing": "https://thumb.wikimedia.org/wikipedia/commons/thumb/9/96/Clothes.jpg/500px-Clothes.jpg", "Tablet computer": "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/db/12.9_iPad_Pro_1st_Gen_And_Galaxy_Tab_S8_Ultra_Size_Comparison.jpg/500px-12.9_iPad_Pro_1st_Gen_And_Galaxy_Tab_S8_Ultra_Size_Comparison.jpg", "Mobile phone": "https://thumb.wikimedia.org/wikipedia/commons/thumb/8/8d/Mobile_Phone_Evolution_1992_-_2014.jpg/500px-Mobile_Phone_Evolution_1992_-_2014.jpg", "Furniture": "https://thumb.wikimedia.org/wikipedia/commons/thumb/2/24/8th_Century_BCE_Assyrian_Plaque_from_Fort_Shalmaneser._in_Nimrud.jpg/500px-8th_Century_BCE_Assyrian_Plaque_from_Fort_Shalmaneser._in_Nimrud.jpg"};
for (const [t, u] of Object.entries(PHOTOS)) if (u) WIKI.set(t, u);
const photoFor = (text, fallback = "Food") => { const hit = EXAMPLES.find(([re]) => re.test(text)); return (hit && PHOTOS[hit[1]]) || PHOTOS[fallback] || ""; };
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
    const text = r.src === "seat" ? "car seat" : `${r.products} ${r.title}`;
    const example = photoFor(text, r.src === "cpsc" || r.src === "seat" ? "Home appliance" : "Food");
    r.img2 = example;                                   // backup picture if the main one won't load
    if (r.img && r.imgKind !== "example") continue;
    const twin = r.src === "fda" && alertsByFirm.get(firstWord(r.firm));
    if (twin && Math.abs(new Date(twin.date) - new Date(r.date)) < 90 * 864e5) { r.img = twin.img; r.imgKind = "product"; continue; }
    if (example) { r.img = example; r.imgKind = "example"; }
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
let lastFull = 0, refreshing = null, lastRefresh = 0;
function runRefresh(full) {               // one refresh at a time; callers share it
  if (!refreshing) refreshing = refresh(full).then(() => { lastRefresh = Date.now(); if (full) lastFull = Date.now(); })
    .catch((e) => console.error("refresh failed", e)).finally(() => { refreshing = null; notifyUsers().catch(() => {}); });
  return refreshing;
}
const tick = () => runRefresh(Date.now() - lastFull > 12 * 3600_000);
// pull-to-refresh in the app asks for fresh data right now (at most every 2 minutes)
app.post("/api/refresh", async (req, res) => {
  if (Date.now() - lastRefresh > 120_000) await Promise.race([runRefresh(false), new Promise((r) => setTimeout(r, 20_000))]);
  res.set("Cache-Control", "no-store").json({ asOf: LIVE.data?.asOf });
});
setTimeout(tick, 2000);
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
  const fdc = async () => {   // USDA's database of branded foods lists each product's barcode
    if (!FDC_API_KEY) return null;
    const d = await getJson(`https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${FDC_API_KEY}&query=${code.replace(/^0+/, "")}&dataType=Branded&pageSize=5`, 7000);
    const f = (d.foods || []).find((x) => String(x.gtinUpc || "").replace(/^0+/, "") === code.replace(/^0+/, ""));
    if (!f) return null;
    const tc = (t) => String(t || "").toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
    return { name: tc(f.description), brand: tc(f.brandName || f.brandOwner), category: f.brandedFoodCategory || "Food", kind: "food", image: "", source: "usda" };
  };
  const goUpc = async () => {
    if (!GO_UPC_API_KEY) return null;
    const d = await getJson(`https://go-upc.com/api/v1/code/${code}?key=${GO_UPC_API_KEY}`, 7000);
    const p = d?.product; if (!p?.name) return null;
    return { name: p.name, brand: p.brand || "", category: p.category || "", kind: /food|beverage|grocery/i.test(p.category || "") ? "food" : "product", image: p.imageUrl || "", source: "go-upc" };
  };
  const barcodeLookup = async () => {
    if (!BARCODELOOKUP_API_KEY) return null;
    const d = await getJson(`https://api.barcodelookup.com/v3/products?barcode=${code}&formatted=y&key=${BARCODELOOKUP_API_KEY}`, 7000);
    const p = d?.products?.[0]; if (!p?.title) return null;
    return { name: p.title, brand: p.brand || p.manufacturer || "", category: (p.category || "").split(">").pop().trim(), kind: /food|beverage|grocery/i.test(p.category || "") ? "food" : "product", image: (p.images || [])[0] || "", source: "barcodelookup" };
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
  // 1) anything SiGi has already identified (from any source, or named by a person) is saved for good
  const saved = await barcodeCacheGet(code);
  if (saved) return saved;
  // 2) free databases first, then paid ones if a key is set; fill gaps (brand, picture) from the others
  const found = [];
  for (const src of [facts("world.openfoodfacts.org", "food"), facts("world.openproductsfacts.org", "product"), facts("world.openbeautyfacts.org", "product"),
    facts("world.openpetfoodfacts.org", "food"), fdc, upcItemDb, goUpc, barcodeLookup, fdaLabel]) {
    try { const v = await src(); if (v) found.push(v); } catch (e) { /* next source */ }
    if (found[0]?.brand && found[0]?.image) break;
  }
  if (!found.length) return null;
  const p = { ...found[0] };
  for (const f of found.slice(1)) { p.brand ||= f.brand; p.image ||= f.image; p.category ||= f.category; if (f.kind === "drug") p.kind = "drug"; }
  if (/\b(tablets?|caplets?|capsules?|gelcaps?|\d+\s?mg|pain reliever|medicine|antacid|allergy relief|vitamins?|supplement|cough|ibuprofen|acetaminophen|aspirin)\b/i.test(`${p.name} ${p.category}`)) p.kind = "drug";
  if (!p.brand) p.brand = (p.name.match(/^[A-Z][\w'&-]+/) || [""])[0]; // e.g. "Tylenol Extra Strength" -> Tylenol
  barcodeCacheSet(code, p).catch(() => {});
  return p;
}

// Shared barcode memory in the database: every barcode SiGi identifies,
// and every name people give an unknown barcode, so the next scan anywhere finds it instantly.
async function barcodeCacheGet(code) {
  if (!db.dbReady) return null;
  try {
    const rows = await db.q("select name, brand, category, image, kind, source from barcode_products where code = $1", [code]);
    return rows[0]?.name ? { ...rows[0], cached: true } : null;
  } catch (e) { return null; }
}
async function barcodeCacheSet(code, p) {
  if (!db.dbReady || !p?.name) return;
  await db.q(`insert into barcode_products (code, name, brand, category, image, kind, source, updated_at) values ($1, $2, $3, $4, $5, $6, $7, now())
    on conflict (code) do update set name = excluded.name, brand = excluded.brand, category = excluded.category, image = excluded.image, kind = excluded.kind, source = excluded.source, updated_at = now()`,
    [code, p.name.slice(0, 160), (p.brand || "").slice(0, 80), (p.category || "").slice(0, 80), (p.image || "").slice(0, 500), p.kind || "product", p.source || ""]);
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

// a person names a barcode SiGi couldn't identify (signed in, so names can't be spammed anonymously)
const nameLimit = limiter(30);
app.post("/api/product/:code/name", async (req, res) => {
  const code = String(req.params.code || "").replace(/\D/g, "");
  const name = String(req.body?.name || "").replace(/\s+/g, " ").trim().slice(0, 160), brand = String(req.body?.brand || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (code.length < 8 || code.length > 14 || name.length < 2) return res.status(400).json({ error: "Give the product a name." });
  if (!db.dbReady) return res.status(503).json({ error: "saved-locally" });
  const user = await db.userFromReq(req).catch(() => null);
  if (!user?.id) return res.status(401).json({ error: "saved-locally" });
  if (!nameLimit(user.id)) return res.status(429).json({ error: "That's a lot of names for one hour. Try again later." });
  const existing = await barcodeCacheGet(code);
  if (existing && existing.source !== "community") return res.status(409).json({ error: "SiGi already knows this barcode.", product: existing });
  const p = { name, brand, category: String(req.body?.category || "").slice(0, 80), kind: req.body?.kind === "food" ? "food" : "product", image: "", source: "community" };
  try { await barcodeCacheSet(code, p); productCache.delete(code); if (brand) learnPrefix(code, brand); res.json({ ok: true, product: p }); }
  catch (e) { res.status(502).json({ error: "Couldn't save the name. Try again." }); }
});

// ---------------------------------------------------------------------------
// Claude (signed-in users only, so strangers can't spend your API credit)
const aiLimit = limiter(40);
async function claude(prompt, maxTokens = 900) { // prompt: text, or an array of content blocks (text + image)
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
const aiGuestLimit = limiter(+AI_GUEST_PER_HOUR || 15);
const aiDay = { day: "", n: 0 };
async function aiGate(req, res) {
  if (!ANTHROPIC_API_KEY) { res.status(503).json({ error: "Claude is turned off on this server." }); return false; }
  const user = await db.userFromReq(req).catch(() => null);
  const ok = user?.id ? aiLimit(user.id) : aiGuestLimit("ip:" + req.ip);
  if (!ok) { res.status(429).json({ error: "Too many Claude requests this hour. Try again later." }); return false; }
  const today = new Date().toISOString().slice(0, 10);
  if (aiDay.day !== today) Object.assign(aiDay, { day: today, n: 0 });
  if (++aiDay.n > (+AI_DAILY_CAP || 400)) { res.status(429).json({ error: "SiGi's Claude features are resting until tomorrow. Everything else still works." }); return false; }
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
// read a resale listing or a receipt / order email (text or a photo) and pull out the products
const READ_PROMPTS = {
  listing: `This is a used-item listing (Facebook Marketplace, Craigslist, OfferUp, a yard sale sign, or similar). Pull out what is being sold.
Return {"item":"brand + product + model as a shopper would search it, e.g. Fisher-Price Rock 'n Play Sleeper","brand":"","model":"model number if visible, else empty","category":"one of: car seat, crib, bassinet, inclined sleeper, crib bumper, stroller, high chair, play yard, baby carrier, baby walker, bouncer, swing, toy, dresser, helmet, e-bike, space heater, other","price":"e.g. $20 or empty","year":"year made or age if stated, else empty","flags":["short notes on anything risky the listing reveals, e.g. drop-side, missing parts, no label, been in a crash, very old"]}`,
  receipt: `This is a store receipt, an online order confirmation (Amazon, Walmart, Target...) or an order email. List the physical products bought. Expand store abbreviations into normal product names when you can (e.g. "GV WHL MLK" -> "Great Value Whole Milk"). Skip tax, fees, bags, discounts, gift cards, shipping and services.
Return {"items":[{"name":"brand + product as you would search it","brand":"brand or empty","kind":"food or product"}]}`,
};
app.post("/api/read", express.json({ limit: "3mb" }), async (req, res) => {
  const kind = req.body?.kind === "receipt" ? "receipt" : "listing";
  const text = String(req.body?.text || "").slice(0, 8000).trim();
  const m = String(req.body?.image || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!text && !m) return res.status(400).json({ error: kind === "receipt" ? "Paste the email or add a photo of the receipt." : "Paste the listing or add a screenshot." });
  if (m && m[2].length > 2_800_000) return res.status(400).json({ error: "That photo is too big." });
  if (!(await aiGate(req, res))) return;
  const content = [];
  if (m) content.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
  content.push({ type: "text", text: `${READ_PROMPTS[kind]}${text ? `\n\nThe text:\n"""${text}"""` : ""}\nIf you can't tell, use empty strings or an empty list. Never guess a brand that isn't shown.` });
  try { res.json(await claude(content, 1200)); }
  catch (e) { console.error("read failed", e.message); res.status(502).json({ error: "Claude couldn't read that. Try again, or type it in." }); }
});

// identify a product from a photo of its package (for barcodes no database knows)
app.post("/api/identify", express.json({ limit: "3mb" }), async (req, res) => {
  if (!(await aiGate(req, res))) return;
  const m = String(req.body?.image || "").match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m || m[2].length > 2_800_000) return res.status(400).json({ error: "Send a photo of the front of the package." });
  try {
    const out = await claude([
      { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } },
      { type: "text", text: 'This is a photo of a product a shopper scanned. Identify it from the packaging. Return {"brand":"brand name as printed","name":"product name with size or model if visible","category":"short category like Snack crackers or Space heater","kind":"food"|"product","confidence":"high"|"medium"|"low"}. If you can\'t tell what it is, use confidence "low" and leave name empty. Never guess a brand that isn\'t visible.' },
    ], 300);
    res.json(out);
  } catch (e) { console.error("identify failed", e.message); res.status(502).json({ error: "Couldn't read that photo. Try again with the front of the package in good light." }); }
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
// pictures through SiGi's own server: phones get one reliable address, cached for a week
const IMG_HOSTS = /(^|\.)(wikimedia\.org|fda\.gov|cpsc\.gov|saferproducts\.gov|openfoodfacts\.org|openproductsfacts\.org|upcitemdb\.com)$/i;
const imgCache = new Map(); let imgBytes = 0;
app.get("/api/img", async (req, res) => {
  let u; try { u = new URL(String(req.query.u || "")); } catch (e) { return res.status(400).end(); }
  if (u.protocol !== "https:" || !IMG_HOSTS.test(u.hostname)) return res.status(400).end();
  const key = u.href, hit = imgCache.get(key);
  const send = (v) => res.set({ "Content-Type": v.type, "Cache-Control": "public, max-age=604800, immutable" }).send(v.buf);
  if (hit) { imgCache.delete(key); imgCache.set(key, hit); return send(hit); }
  try {
    const r = await fetch(key, { headers: { "User-Agent": UA, Accept: "image/*" }, signal: AbortSignal.timeout(10_000) });
    const type = r.headers.get("content-type") || "";
    if (!r.ok || !/^image\//.test(type)) return res.status(404).end();
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 3_000_000) return res.redirect(key);
    const v = { type, buf }; imgCache.set(key, v); imgBytes += buf.length;
    while (imgBytes > 60_000_000) { const [k, old] = imgCache.entries().next().value; imgCache.delete(k); imgBytes -= old.buf.length; }
    send(v);
  } catch (e) { res.status(404).end(); }
});
// a photo for any words ("baby walker", "Taylor Farms salad") when SiGi has no product picture
// photos not in the built-in list are looked up on Wikipedia once, then remembered
const WIKI_PHOTO = new Map();
async function wikiPhoto(title) {
  if (WIKI_PHOTO.has(title)) return WIKI_PHOTO.get(title);
  let url = "";
  try {
    const d = await getJson(`https://en.wikipedia.org/w/api.php?action=query&format=json&prop=pageimages&piprop=thumbnail&pithumbsize=500&redirects=1&titles=${encodeURIComponent(title)}`, 8000);
    url = Object.values(d?.query?.pages || {})[0]?.thumbnail?.source || "";
  } catch (e) { /* try again next time */ return ""; }
  WIKI_PHOTO.set(title, url);
  return url;
}
app.get("/api/photo", async (req, res) => {
  const q = String(req.query.q || "").slice(0, 200);
  const hit = EXAMPLES.find(([re]) => re.test(q));
  let url = hit ? PHOTOS[hit[1]] || (await wikiPhoto(hit[1])) : "";
  if (!url) url = photoFor(q, "Home appliance");
  res.set("Cache-Control", url ? "public, max-age=86400" : "no-cache").json({ url });
});

// ---------------------------------------------------------------------------
// push notifications (Web Push with VAPID; the message itself is fetched by the
// service worker from /api/push/pending, so pushes carry no encrypted payload)
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64u = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
let VAPID = null;
(function setupVapid() {
  try {
    if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
      const pub = fromB64u(VAPID_PUBLIC_KEY);
      const key = crypto.createPrivateKey({ key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: VAPID_PRIVATE_KEY }, format: "jwk" });
      VAPID = { pub: VAPID_PUBLIC_KEY, key, saved: true };
    } else {
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const jwk = privateKey.export({ format: "jwk" });
      const pub = b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)]));
      VAPID = { pub, key: privateKey, saved: false };
      console.log(`\nPush keys were generated for this run. To keep notifications working after restarts, add these in Render > Environment:\n  VAPID_PUBLIC_KEY=${pub}\n  VAPID_PRIVATE_KEY=${jwk.d}\n`);
    }
  } catch (e) { console.error("push keys failed:", e.message); }
})();
function vapidAuth(endpoint) {
  const aud = new URL(endpoint).origin;
  const head = b64u(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: `mailto:${CONTACT_EMAIL}` }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: VAPID.key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${VAPID.pub}`;
}
const pending = new Map(); // endpoint -> [{title, body, url, tag}]
async function pushTo(sub, msg) {
  const list = pending.get(sub.endpoint) || []; list.push(msg); pending.set(sub.endpoint, list.slice(-10));
  const r = await fetch(sub.endpoint, { method: "POST", headers: { TTL: "86400", Urgency: "high", Authorization: vapidAuth(sub.endpoint), "Content-Length": "0" }, signal: AbortSignal.timeout(10_000) });
  return r.status;
}
app.get("/api/push/pending", (req, res) => {
  const e = String(req.query.e || ""); const list = pending.get(e) || []; pending.delete(e);
  res.set("Cache-Control", "no-store").json(list);
});
// the service worker: shows the alert and opens SiGi when it's tapped
app.get("/sw.js", (req, res) => {
  res.set({ "Content-Type": "text/javascript", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" }).send(`
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => e.waitUntil((async () => {
  let list = [];
  try { const sub = await self.registration.pushManager.getSubscription(); list = await (await fetch('/api/push/pending?e=' + encodeURIComponent(sub.endpoint), { cache:'no-store' })).json(); } catch (err) {}
  if (!list.length) list = [{ title: 'SiGi recall alert', body: 'A new recall matches something you follow. Tap to see it.', url: '/#mine' }];
  for (const m of list) await self.registration.showNotification(m.title, { body: m.body, tag: m.tag || m.url, icon: '/img/icon-192.png', badge: '/img/icon-192.png', data: { url: m.url || '/' } });
})()));
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil((async () => {
  const url = e.notification.data?.url || '/'; const all = await self.clients.matchAll({ type:'window', includeUncontrolled:true });
  for (const c of all) { if ('focus' in c) { await c.focus(); c.navigate && c.navigate(url); return; } }
  await self.clients.openWindow(url);
})()); });
`);
});

const STOPW = new Set("the and for with of a an in on to by from inc llc co ltd corp company brands brand foods food usa us recall recalls recalled due".split(" "));
const words = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 1 && !STOPW.has(w));
function matchItem(it, r) {
  const rec = new Set(words(`${r.title} ${r.products} ${r.firm || ""} ${r.model || ""}`));
  if (it.kind === "company") { const w = words(it.q || it.label); return w.length > 0 && w.every((x) => rec.has(x)); }
  const w = [...new Set(words(it.q || it.label))]; if (w.length < 2) return false;
  const hit = w.filter((x) => rec.has(x)).length;
  const brandOk = !it.brand || words(it.brand).every((x) => rec.has(x));
  return brandOk && hit >= 2 && hit / w.length >= 0.75;
}
const ALLERGENS = { milk: /milk|dairy/i, eggs: /\begg/i, peanuts: /peanut/i, treenuts: /tree nut|almond|cashew|walnut|pecan|pistachio|hazelnut/i, soy: /\bsoy/i, wheat: /wheat|gluten/i, fish: /\bfish\b|anchov|salmon|tuna|cod\b/i, shellfish: /shellfish|shrimp|crab|lobster/i, sesame: /sesame/i };
let notifyBusy = false;
async function notifyUsers() {
  if (notifyBusy || !db.dbReady || !VAPID || !LIVE.data) return;
  notifyBusy = true;
  try {
    const subs = await db.q("select user_id, endpoint from push_subscriptions");
    if (!subs?.length) return;
    const userIds = [...new Set(subs.map((s) => s.user_id))];
    const [items, sent, users] = await Promise.all([
      db.q("select user_id, kind, label, q, brand, make, model, year, notify, status from watch_items where user_id = any($1::uuid[])", [userIds]),
      db.q("select user_id, recall_id from notifications_sent where sent_at > now() - interval '45 days'"),
      db.q("select id, meta from users where id = any($1::uuid[])", [userIds]), // state and allergens live in each account's settings
    ]);
    const prefs = Object.fromEntries(users.map((u) => [u.id, u.meta || {}]));
    const done = new Set((sent || []).map((x) => `${x.user_id}|${x.recall_id}`));
    const fresh = LIVE.data.products.filter((r) => r.src !== "seat" && Date.now() - new Date(r.date + "T12:00:00") < 4 * 864e5);
    for (const uid of userIds) {
      const mine = (items || []).filter((i) => i.user_id === uid && i.notify !== false);
      const p = prefs[uid] || {}, msgs = [];
      for (const r of fresh) {
        if (done.has(`${uid}|${r.id}`)) continue;
        const it = mine.find((i) => i.kind !== "car" && !(i.status?.dismissed || []).includes(r.id) && matchItem(i, r));
        const allergen = p.alertAllergens !== false && (p.allergens || []).find((a) => ALLERGENS[a]?.test(r.hazard) && /undeclared|allergen/i.test(r.hazard));
        const near = !p.state || r.src !== "fda" || /nation|all states/i.test(r.sold || "") || new RegExp(`\\b${p.state}\\b`).test(r.sold || "");
        if (it) msgs.push({ r, title: it.kind === "company" ? `New recall from ${it.label}` : `Recall may affect your ${it.label}`, body: r.title });
        else if (allergen && near) msgs.push({ r, title: `Allergy alert: undeclared ${allergen.replace("treenuts", "tree nuts")}`, body: r.title });
      }
      // cars: new NHTSA campaigns for the exact make, model and year
      for (const c of mine.filter((i) => i.kind === "car")) {
        try {
          const d = await getJson(`https://api.nhtsa.gov/recalls/recallsByVehicle?make=${encodeURIComponent(c.make)}&model=${encodeURIComponent(c.model)}&modelYear=${c.year}`, 10_000);
          for (const x of d.results || []) {
            const [dd, mm, yy] = String(x.ReportReceivedDate || "").split("/"); const when = new Date(`${yy}-${mm}-${dd}T12:00:00`);
            const id = "V" + x.NHTSACampaignNumber;
            if (Date.now() - when < 10 * 864e5 && !done.has(`${uid}|${id}`)) msgs.push({ r: { id, url: `https://www.nhtsa.gov/recalls?nhtsaId=${x.NHTSACampaignNumber}` }, title: `New recall for your ${c.label}`, body: clip(`${x.Component}: ${x.Summary}`, 160) });
          }
        } catch (e) { /* try again next round */ }
      }
      if (!msgs.length) continue;
      const out = msgs.slice(0, 5);
      for (const s of subs.filter((x) => x.user_id === uid)) {
        for (const m of out) {
          const status = await pushTo(s, { title: m.title, body: clip(m.body, 170), url: `/#mine`, tag: m.r.id }).catch(() => 0);
          if (status === 404 || status === 410) { await db.q("delete from push_subscriptions where endpoint = $1", [s.endpoint]).catch(() => {}); break; }
        }
      }
      await db.q("insert into notifications_sent (user_id, recall_id) select $1, unnest($2::text[]) on conflict do nothing", [uid, out.map((m) => m.r.id)]).catch(() => {});
      console.log(`sent ${out.length} alert(s) to one account`);
    }
  } catch (e) { console.error("notify failed:", e.message); }
  finally { notifyBusy = false; }
}
// "Send me a test alert"
const testLimit = limiter(6);
app.post("/api/push/test", async (req, res) => {
  if (!VAPID || !db.dbReady) return res.status(503).json({ error: "Notifications need one more setting on the server (see the README)." });
  const user = await db.userFromReq(req).catch(() => null);
  if (!user?.id) return res.status(401).json({ error: "Sign in again, then try." });
  if (!testLimit(user.id)) return res.status(429).json({ error: "That's enough tests for now." });
  try {
    const subs = await db.q("select endpoint from push_subscriptions where user_id = $1", [user.id]);
    if (!subs?.length) return res.status(404).json({ error: "This device isn't signed up for alerts yet." });
    for (const s of subs) await pushTo(s, { title: "SiGi alerts are on", body: "This is a test. You'll get alerts like this when a recall matches your stuff or a company you follow.", url: "/#account", tag: "test" });
    res.json({ ok: true, devices: subs.length });
  } catch (e) { res.status(502).json({ error: "Couldn't send the test. Try again later." }); }
});

// ---------------------------------------------------------------------------
// accounts, each person's list, alert devices (db.js) - only when ACCOUNTS_ENABLED=true
const ACCOUNTS_ON = /^(1|true|yes|on)$/i.test(ACCOUNTS_ENABLED);
if (ACCOUNTS_ON) db.mountAccountRoutes(app, limiter);

// "I'm interested" taps for the store version and the family plan: counted in memory and written to the log
const interest = { business: 0, family: 0 }, interestLimit = limiter(10);
app.post("/api/interest", (req, res) => {
  const plan = req.body?.plan === "family" ? "family" : "business";
  if (!interestLimit("ip:" + req.ip)) return res.status(429).json({ error: "Got it already, thanks!" });
  interest[plan]++;
  const email = String(req.body?.email || "").trim().slice(0, 120), store = String(req.body?.store || "").replace(/\s+/g, " ").trim().slice(0, 120);
  console.log(`INTEREST ${plan} #${interest[plan]}${store ? ` store="${store}"` : ""}${/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? ` email=${email}` : ""}`);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
app.get("/api/config", (req, res) => {
  res.json({
    accounts: ACCOUNTS_ON && db.dbReady,
    accountsStarting: ACCOUNTS_ON && db.dbEnabled && !db.dbReady,
    contactEmail: /@example\.com$/i.test(CONTACT_EMAIL) ? "" : CONTACT_EMAIL,
    emailLinks: db.dbReady && db.emailEnabled,
    compareEnabled: Boolean(ANTHROPIC_API_KEY),
    aiEnabled: Boolean(ANTHROPIC_API_KEY),
    sharedNames: db.dbReady,
    googleSignIn: false,
    deleteEnabled: db.dbReady,
    pushKey: VAPID && db.dbReady ? VAPID.pub : "",
    amazonTag: AMAZON_TAG,
    refreshMinutes: +REFRESH_MINUTES,
  });
});
app.get("/healthz", (req, res) => res.send("ok"));
app.get("/api/db-status", (req, res) => res.json({ configured: db.dbEnabled, connected: db.dbReady, email: db.emailEnabled }));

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

if (ACCOUNTS_ON) { db.connect(); db.initDb(); } // connects in the background; sign-in turns on as soon as the database answers
else console.log("Accounts are off (guest-only). Set ACCOUNTS_ENABLED=true and DATABASE_URL to turn sign-in on.");
app.listen(PORT, () => console.log(`SiGi running on http://localhost:${PORT} (app version ${appVersions()[0]?.version || "index.html"})`));
