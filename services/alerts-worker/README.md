# Booking alerts on Cloudflare

Runs the alerts checker (`../alerts-checker/src`) as a Cloudflare Worker on **its own Cloudflare
account**, separate from the collection tracker. No PC or server needed.

- A cron runs once a minute inside one Durable Object, which keeps the watchlist and history.
- Cloudflare's browser (Browser Rendering) opens each site at its tiny `robots.txt`, then reads the
  sites' own small data addresses from inside that tab, as their pages do: BookMyShow's theatre
  showtimes (about 14 KB per theatre and date) and District's cinema sessions for Sai Chitra (about
  7 KB). A run takes about 2–4 seconds of browser time. Plain requests from Cloudflare or other
  datacenter servers get HTTP 403 from both sites, so the browser is needed.
- Verification pages and 403/429 pause the checks with back-off; they're never bypassed.
- Telegram messages to @MPLAlertsbot arrive by webhook, so replies are instant.
- The Alerts page (`/Madanapalle/Alerts`) reads `https://mpl-alerts.mpl-alerts.workers.dev/status`
  live, and the `alerts-data` branch as a fallback.

## Schedule and cost (free plan)

`src/schedule.js` keeps everything inside Cloudflare's free 10 browser minutes a day:

- No checks from 12:00 AM to 6:30 AM India time.
- Checks only while at least one movie is on the watchlist.
- Each run's browser time is measured, and the rest of the day's plan (500 s) is spread evenly until
  midnight India time: about every 4–6 minutes with normal runs, never more often than every 2.
- Adding a movie (or `/check`) checks straight away, from a small reserve kept outside the plan.
- Cloudflare resets the count at 5:30 AM India time; if it refuses a browser for the day anyway,
  checks wait for 6:30 AM.

The Alerts page shows how often it's checking and the browser time used today. Checking every
minute would need the Workers Paid plan ($5 a month, 10 browser hours included).

## One-time setup

1. **Cloudflare (new account).** Open *Workers & Pages* once so Cloudflare asks you to pick a
   `workers.dev` subdomain. Note the **Account ID** shown on that page.
2. **Cloudflare API token.** My Profile → API Tokens → Create Token → template
   **Edit Cloudflare Workers** → Account Resources: your new account → Zone Resources: All zones →
   Create, and copy the token.
3. **GitHub secrets.** In this repo: Settings → Secrets and variables → Actions → New repository secret:
   - `CLOUDFLARE_API_TOKEN` – the token from step 2
   - `CLOUDFLARE_ACCOUNT_ID` – the Account ID from step 1
   - `ALERTS_TELEGRAM_BOT_TOKEN` – the bot token from @BotFather
   - `ALERTS_GITHUB_TOKEN` – a fine-grained token for this repo only, Contents: Read and write
4. **Deploy.** Actions → *Deploy booking alerts (Cloudflare)* → Run workflow. It also connects the bot.
5. **Your chat.** Send `/help` to @MPLAlertsbot; it replies with your chat ID. Add it as the Actions
   **variable** `ALERTS_TELEGRAM_CHAT_IDS` (comma-separate a staff group's ID too), then run the
   workflow again. Now send a movie name to the bot.

Later changes deploy by themselves when code under `services/alerts-checker/src` or
`services/alerts-worker` is pushed to `main`.
