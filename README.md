# SIGI · Should I Get It?

Check products, food and cars for recalls before you buy, and keep watch over what you already own.

- **Check:** search a product, brand, model number or barcode, or pick a car by make, model and year. You get a verdict (GET IT / CHECK IT / SKIP IT) with the matching official notices.
- **My stuff:** a watch list that flags anything with a matching recall, including recalls issued after you added it.
- **Latest:** new recalls with filters (kids & baby, food, home, batteries & fire, outdoor).
- **Account:** email sign-in, recent checks, theme, data sources.
- **Ask Claude to compare** (optional): Claude reads the candidate notices and says which ones are really your product.

Data comes from the CPSC, FDA (Class I food) and NHTSA (vehicles and child seats). A GitHub Action refreshes it every Monday.

## How it fits together

| Piece | Job |
|---|---|
| GitHub | Holds the code and refreshes the recall data weekly |
| Render | Runs `server.js`: serves the app and keeps your Claude API key secret |
| Neon | The PostgreSQL database (accounts, watch lists, recent checks, alert devices, barcode memory) |
| Brevo (optional) | Sends password-reset and sign-in-link emails |

```
public/            the app (index.html, app.js, styles.css)
public/img/        logo and icons
public/data/       recall data (data.json + one file per vehicle make in v/)
scripts/           build_data.py, which downloads and rebuilds public/data
server.js          Express server
db.js              database connection, tables, accounts and saved lists
render.yaml        Render setup
```

## Guest-only mode (current)

Right now SiGi runs **without accounts**: it opens straight into the app and saves each person's list on their phone. You don't need a database to run it.

- To turn accounts on later, set `ACCOUNTS_ENABLED=true` and `DATABASE_URL` (see Neon below) in Render.
- Claude features (reading listings and receipts, comparing recalls, photo ID) work for everyone when `ANTHROPIC_API_KEY` is set. To protect your API credit there are two limits: `AI_GUEST_PER_HOUR` (default 15 per person per hour) and `AI_DAILY_CAP` (default 400 per day for the whole app).
- Push alerts need accounts, so they're hidden in guest-only mode.

## Pages for marketing

- `/flyer.html`: a printable letter-size flyer with a QR code to your site, for parent groups and kids' consignment sales.
- `/business.html`: the plans page for resale and consignment stores, with an early-access form.
- `/#store`: opens the app straight into store mode.

"I'm interested" taps from the business page and the SiGi Family card are written to the Render log as lines starting with `INTEREST` (open **Logs** and search for it). Set `CONTACT_EMAIL` so stores see your email after they sign up.

## Setup

### 1. Neon (database)

1. Sign up at [neon.com](https://neon.com) and create a project (any name, Postgres 17, the region closest to your Render service).
2. Click **Connect**, keep **Connection pooling** on, and copy the connection string (it starts with `postgresql://` and ends with `?sslmode=require&channel_binding=require`).

SiGi creates its own tables the first time it connects. There is no SQL to run, and no certificate file is needed.

### 2. GitHub

1. Create a new repository (for example `sigi`) and upload this folder.
2. Under **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**, so the weekly data refresh can commit.

### 3. Render (hosting)

1. Create a **Web Service** from the repo: build `npm ci`, start `npm start`, health check `/healthz`.
2. Under **Environment** add:
   - `DATABASE_URL`: the connection string from Neon. **Secret.**
   - `ANTHROPIC_API_KEY`: optional; turns on the Claude features.
3. Deploy. In the logs you should see `Database: connected, tables ready.` You can also open `/api/db-status`.

### 4. Email links (optional, recommended)

Without this, sign-in and accounts still work, but "Forgot password?" and "Email me a sign-in link" are hidden.

1. Create a free account at [brevo.com](https://www.brevo.com) (300 emails a day).
2. Under **Senders, domains & dedicated IPs → Senders**, add and verify the address emails come from.
3. Under **SMTP & API → API keys**, create a key.
4. In Render add `BREVO_API_KEY` (secret), `EMAIL_FROM` (the verified address), and `APP_URL` (your site, for example `https://shouldigetit.onrender.com`).

## Run it on your computer

```bash
cp .env.example .env      # then fill in the values
npm install
npm run dev               # http://localhost:3000
```

Refresh the recall data by hand with `npm run data` (needs Python 3).

## Good to know

- **Free Render plans sleep** after about 15 minutes idle. The first visit after that takes 30 to 60 seconds to wake up. A paid plan avoids this.
- **Only the server talks to the database.** The browser never sees `DATABASE_URL`; every request is checked against the signed-in account, so people only see their own lists.
- **Passwords are never stored**, only scrypt hashes. Sessions last 60 days; changing a password or "Sign out everywhere" ends all other sessions.
- **Neon's free plan sleeps after 5 idle minutes** and wakes in under a second on the next request, so the first sign-in after a quiet spell can take a moment.
- **The Claude API key never reaches the browser.** `/api/compare` only works for signed-in users, with a limit of 30 checks per user per hour.
- **Emails from a Gmail or Outlook address can land in spam.** For launch, verify your own domain in Brevo.
- **Matching is keyword based.** SIGI can miss a recall or flag one that isn't yours. The app tells users to confirm on the official notice; keep that.
- **Vehicle recalls are by make, model and year, not VIN.** The app links to NHTSA's VIN lookup for an exact answer.

SIGI is not affiliated with the CPSC, FDA or NHTSA.

## Updating the app (versions)

The app is one file named with its version, for example `public/SiGi-v1.0.1.html`.

1. Upload the new file (for example `SiGi-v1.0.2.html`) into the `public` folder on GitHub.
2. Commit. Render redeploys, and the server runs the highest version number it finds.
3. Keep the older files. Each stays reachable at `/v/1.0.1` (and so on), so you can roll back by deleting the newest file.

People who have SiGi open see a "new version is ready" bar within about 10 minutes. The version number shows in the Account tab, on the sign-in screen and in the browser tab.

For developers: the page is built from `src/` with `node src/build.cjs` (bump `src/VERSION` first).

## Recall alerts (push notifications)

Alerts reach a phone when a recall matches something in My stuff, a company the person follows, or one of their allergens.

1. Make sure `DATABASE_URL` is set (alerts are stored in the database).
2. Open your Render logs once after deploying. The server prints `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`; add both in Render > Environment so alerts keep working after restarts. Optional: set `CONTACT_EMAIL` to your email.
3. Render's free plan sleeps after 15 minutes, and a sleeping server can't send alerts. A free pinger such as cron-job.org or UptimeRobot calling `https://YOUR-SITE.onrender.com/healthz` every 10 minutes keeps it awake (one free service fits inside Render's monthly free hours).

On iPhone, alerts work only after SiGi is added to the Home Screen (Share > Add to Home Screen) and opened from there.

## Barcode matching

SiGi tries these in order until one knows the barcode: its own shared barcode memory (the `barcode_products` table), Open Food Facts, Open Products Facts, Open Beauty Facts, Open Pet Food Facts, USDA FoodData Central, UPCitemdb, Go-UPC, Barcode Lookup, then FDA drug labels. Every barcode it identifies is saved to `barcode_products`, so the next scan is instant and works for everyone.

- **Add `FDC_API_KEY`** in Render, under Environment. It's free from fdc.nal.usda.gov/api-key-signup and covers most branded US groceries.
- **Shared names need the database.** Without it, names people type are saved on their own phone only.
- **Photo identification needs `ANTHROPIC_API_KEY`** and a signed-in user.
- `GO_UPC_API_KEY` and `BARCODELOOKUP_API_KEY` are optional paid databases for near-complete coverage.
