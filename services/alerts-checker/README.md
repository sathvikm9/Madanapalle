# Madanapalle booking alerts

Sends a Telegram alert when a movie you're watching opens bookings at any of the 6 Madanapalle
theatres: Sri Krishna, Ravi, ASR, Mini Siddartha and Sunil on BookMyShow, and Sai Chitra on District.
The dashboard's **Alerts** tab (`/Madanapalle/Alerts`) shows the same watchlist and status.

It is completely separate from the collection tracker: no shared Cloudflare account or database.
It saves the Alerts tab's data to this repo's `alerts-data` branch, and runs either:

- **on its own Cloudflare account** – see [`../alerts-worker`](../alerts-worker/README.md) (no PC needed), or
- **on an always-on device with a normal home or office connection** – the steps below.

Plain cloud servers (VPS, Oracle) aren't recommended: from a datacenter server, BookMyShow and
District answered HTTP 403 in testing.

## How it checks

- One real Chrome stays open, with the same profile and cookies. Pages are read from inside it.
- **BookMyShow's Madanapalle movie list, every ~1 minute**, while a watched movie hasn't opened yet.
  That one page lists every movie bookable anywhere in the city.
- When a watched movie appears there, it reads **the 5 BookMyShow theatre pages** to see which
  theatres and dates opened, then keeps re-checking them every ~10 minutes for new theatres, dates
  and shows.
- **Sai Chitra on District every ~5 minutes.**
- If a site asks for verification or answers 403/429, it pauses (2, 4, 8, 16, then 30 minutes) and
  tells you. It never tries to get around it: no proxies, no fingerprint tricks, no CAPTCHA solving.
- After 6 failed checks in a row you get a "BROKEN, check manually" alert, and a "working again" one
  when it recovers. A daily "still watching" message (9 AM India time) shows it's alive.

## Telegram commands

| Send | What happens |
|---|---|
| `Peddi` (any movie name) | Start watching it. You get a reply with what's already open. |
| `/list` | Movies you're watching |
| `/stop 3` | Stop watching #3 |
| `/status` | Checker health |
| `/check` | Check all 6 theatres now |
| `/help` | Commands and your chat ID |

Names match loosely: `Peddi` also matches "Peddi (Telugu)" and a 3D version; a 5+ letter word can
be one letter off (Vidudhala / Vidudala). Short one-word names must be the title's first word, so
`King` doesn't match "Kingdom".

## Quick setup

On the server (Ubuntu), run this and paste the two tokens when it asks. They're hidden while you type:

```bash
curl -fsSL https://raw.githubusercontent.com/sathvikm9/Madanapalle/main/services/alerts-checker/setup.sh | bash
```

It installs Docker, downloads the code, runs one test check and starts the checker. Run it again
any time to update. The bot is [@MPLAlertsbot](https://t.me/MPLAlertsbot).

## Setup on an Oracle Cloud free server (manual steps)

1. **Telegram bot.** In Telegram, message `@BotFather`, send `/newbot`, and copy the token.
2. **GitHub token.** GitHub → Settings → Developer settings → Fine-grained tokens → Generate.
   Repository access: only `sathvikm9/Madanapalle`. Permissions: **Contents: Read and write**.
3. **Server.** Create an Always Free *Ampere A1* instance with Ubuntu 24.04, then on it:

   ```bash
   sudo apt-get update && sudo apt-get install -y docker.io docker-compose-v2 git
   sudo usermod -aG docker $USER && newgrp docker
   git clone https://github.com/sathvikm9/Madanapalle.git
   cd Madanapalle/services/alerts-checker
   cp .env.example .env && nano .env        # paste the bot token and GitHub token
   ```

4. **Test once** (prints what it sees, sends nothing):

   ```bash
   docker compose run --rm alerts-checker node src/check-once.js
   ```

   Every theatre should show ✓. If BookMyShow shows "verification page" or 403, the server's address
   is being challenged; try again later, or run it on a device at the theatre instead.
5. **Start it:** `docker compose up -d --build`. Message your bot `/help`, copy the chat ID it shows,
   put it in `TELEGRAM_ALERT_CHAT_IDS` in `.env` (add a staff group's ID too if you like), then
   `docker compose up -d` again.

Logs: `docker compose logs -f`. Update: `git pull && docker compose up -d --build`.

The same steps work on a Raspberry Pi or any always-on Linux machine. Without Docker:
`npm ci && npx playwright install --with-deps chromium && npm start`.

## Files

- `src/checker.js` – timing, sweeps and Telegram commands
- `src/parse.js` – reads BookMyShow's and District's page data
- `src/watch.js` – watchlist and opening rules
- `src/check-once.js` – one test pass, no alerts
- `test/` – tests with trimmed real page data (`npm test`)
