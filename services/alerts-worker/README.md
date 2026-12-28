# Booking alerts on Cloudflare

Runs the alerts checker (`../alerts-checker/src`) as a Cloudflare Worker on **its own Cloudflare
account**, separate from the collection tracker. No PC or server needed.

- A cron runs once a minute inside one Durable Object, which keeps the watchlist and history.
- BookMyShow and District pages are read with Cloudflare's own browser (Browser Rendering), the same
  way the collection tracker reads them successfully. Plain datacenter servers (tested from GitHub's
  servers) get HTTP 403, so a normal VPS or Oracle server isn't used.
- Telegram messages to @MPLAlertsbot arrive by webhook, so replies are instant.
- The Alerts tab (`/Madanapalle/Alerts`) still reads the `alerts-data` branch, which the Worker updates.
  `https://mpl-alerts.<your-subdomain>.workers.dev/status` shows the same data live.

## Cost

Cloudflare's free plan allows 10 browser minutes a day, enough for one city check about every
15 minutes: set the Actions variable `ALERTS_CITY_WAITING_SECONDS` to `900`. Checking every minute
needs the Workers Paid plan ($5 a month, 10 browser hours included, then $0.09 an hour): roughly
$5–8 a month extra while a watched movie is waiting to open, less otherwise.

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
