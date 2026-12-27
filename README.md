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
| Supabase | Email sign-in and the database (watch lists, recent checks) |

```
public/            the app (index.html, app.js, styles.css)
public/img/        logo and icons
public/data/       recall data (data.json + one file per vehicle make in v/)
scripts/           build_data.py, which downloads and rebuilds public/data
supabase/          schema.sql, the database tables and security rules
server.js          Express server
render.yaml        Render setup
```

## Setup

### 1. Supabase (database and sign-in)

1. Create a project at [supabase.com](https://supabase.com).
2. Open **SQL Editor → New query**, paste all of `supabase/schema.sql`, and click **Run**.
3. Go to **Authentication → Sign In / Providers** and make sure **Email** is on.
4. Go to **Project Settings → API** and copy the **Project URL** and the **anon public** key.

### 2. GitHub

1. Create a new repository (for example `sigi`).
2. Push this folder to it.
3. Under **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**, so the weekly data refresh can commit.

### 3. Render (hosting)

1. At [render.com](https://render.com), choose **New → Blueprint** and pick your repo. Render reads `render.yaml`.
2. When it asks for environment variables, enter:
   - `SUPABASE_URL`: the Project URL from step 1
   - `SUPABASE_ANON_KEY`: the anon public key from step 1
   - `ANTHROPIC_API_KEY`: optional. This turns on **Ask Claude to compare**. Get a key at [console.anthropic.com](https://console.anthropic.com). Leave it blank to hide that button.
3. Deploy, then copy your site address (for example `https://sigi.onrender.com`).

### 4. Connect sign-in to your site

In Supabase, open **Authentication → URL Configuration**:

- **Site URL:** your Render address
- **Redirect URLs:** add your Render address, and `http://localhost:3000` if you'll run it locally

Without this, the emailed sign-in link sends people to the wrong place.

## Run it on your computer

```bash
cp .env.example .env      # then fill in the values
npm install
npm run dev               # http://localhost:3000
```

Refresh the recall data by hand with `npm run data` (needs Python 3).

## Good to know

- **Free Render plans sleep** after about 15 minutes idle. The first visit after that takes 30 to 60 seconds to wake up. A paid plan avoids this.
- **The anon key is meant to be public.** Row-level security in `schema.sql` means each person can only read and change their own rows.
- **The Claude API key never reaches the browser.** `/api/compare` only works for signed-in users, with a limit of 30 checks per user per hour.
- **Supabase's built-in email sender is rate limited** (a few emails per hour) and meant for testing. Before launching, add your own SMTP provider under **Authentication → Emails → SMTP Settings**.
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

## Sign-in setup (Supabase)

SiGi supports email + password accounts, password reset by email, one-tap sign-in links and (optionally) Google.

1. **Authentication → Sign In / Providers → Email**: on, with "Confirm email" on. Set the minimum password length to 8.
2. **Authentication → URL Configuration**: Site URL = your Render address; add `https://YOUR-SITE.onrender.com/**` under Redirect URLs. Password-reset and sign-in emails send people here.
3. **Authentication → Emails → SMTP Settings**: connect your own email sender before real users sign up (the built-in one only sends a few emails an hour).
4. Optional, **Google sign-in**: turn on Google under Providers (it needs a client ID and secret from Google Cloud Console), then add `GOOGLE_SIGN_IN=true` in Render.
5. Optional, **"Delete my account"**: add `SUPABASE_SERVICE_ROLE_KEY` in Render (Project Settings → API Keys → service_role / secret key). It stays on the server and is never sent to the browser. Without it, the button tells people to contact you.

## Recall alerts (push notifications)

Alerts reach a phone when a recall matches something in My stuff, a company the person follows, or one of their allergens.

1. Run `supabase/schema.sql` again in the Supabase SQL Editor (it adds the alert tables and is safe to re-run).
2. In Render, add `SUPABASE_SERVICE_ROLE_KEY` (the same secret key used for account deletion).
3. Open your Render logs once after deploying. The server prints `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`; add both in Render > Environment so alerts keep working after restarts. Optional: set `CONTACT_EMAIL` to your email.
4. Render's free plan sleeps after 15 minutes, and a sleeping server can't send alerts. A free pinger such as cron-job.org or UptimeRobot calling `https://YOUR-SITE.onrender.com/healthz` every 10 minutes keeps it awake (one free service fits inside Render's monthly free hours).

On iPhone, alerts work only after SiGi is added to the Home Screen (Share > Add to Home Screen) and opened from there.

## Barcode matching

SiGi tries these in order until one knows the barcode: its own shared barcode memory (the `barcode_products` table), Open Food Facts, Open Products Facts, Open Beauty Facts, Open Pet Food Facts, USDA FoodData Central, UPCitemdb, Go-UPC, Barcode Lookup, then FDA drug labels. Every barcode it identifies is saved to `barcode_products`, so the next scan is instant and works for everyone.

- **Run `supabase/schema.sql` again** in Supabase (SQL Editor, paste, Run). It is safe to re-run; it adds the `barcode_products` table.
- **Add `FDC_API_KEY`** in Render, under Environment. It's free from fdc.nal.usda.gov/api-key-signup and covers most branded US groceries.
- **Shared names need `SUPABASE_SERVICE_ROLE_KEY`.** Without it, names people type are saved on their own phone only.
- **Photo identification needs `ANTHROPIC_API_KEY`** and a signed-in user.
- `GO_UPC_API_KEY` and `BARCODELOOKUP_API_KEY` are optional paid databases for near-complete coverage.
