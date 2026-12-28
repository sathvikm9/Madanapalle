#!/usr/bin/env bash
# One-step setup for the Madanapalle booking alerts checker on an Ubuntu server
# (Oracle Cloud Always Free, a Raspberry Pi, or any always-on Linux machine).
#
#   curl -fsSL https://raw.githubusercontent.com/sathvikm9/Madanapalle/main/services/alerts-checker/setup.sh | bash
#
# It installs Docker, downloads the code, asks for the Telegram bot token and the GitHub token
# (typed by you, never shown), runs one test check, and starts the checker. Safe to run again.
set -euo pipefail

REPO_URL="https://github.com/sathvikm9/Madanapalle.git"
DIR="$HOME/Madanapalle"
APP="$DIR/services/alerts-checker"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1/5 Installing Docker and Git (needs sudo)…"
if ! command -v docker >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y docker.io docker-compose-v2 git
fi
sudo systemctl enable --now docker >/dev/null 2>&1 || true
DOCKER="docker"
if ! docker info >/dev/null 2>&1; then DOCKER="sudo docker"; sudo usermod -aG docker "$USER" || true; fi

# Chrome needs memory; small servers get a swap file.
if [ "$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)" -lt 2500 ] && ! swapon --show | grep -q /swapfile; then
  say "Adding 2 GB of swap for Chrome…"
  sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile >/dev/null && sudo swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

say "2/5 Downloading the code…"
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone --depth 1 "$REPO_URL" "$DIR"; fi
cd "$APP"

say "3/5 Settings"
[ -f .env ] || cp .env.example .env
chmod 600 .env
setting() { grep -E "^$1=" .env | head -1 | cut -d= -f2-; }
put() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -vE "^$key=" .env > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" .env && chmod 600 .env
}
ask_secret() {
  local key="$1" prompt="$2" value=""
  if [ -n "$(setting "$key")" ]; then
    read -r -p "$key is already set. Replace it? [y/N] " again < /dev/tty
    [[ "$again" =~ ^[Yy]$ ]] || return 0
  fi
  while [ -z "$value" ]; do read -r -s -p "$prompt: " value < /dev/tty; echo; done
  put "$key" "$value"
}
ask_secret TELEGRAM_BOT_TOKEN "Paste the Telegram bot token from @BotFather (hidden)"
ask_secret GITHUB_TOKEN "Paste the GitHub fine-grained token (hidden)"
if [ -z "$(setting TELEGRAM_ALERT_CHAT_IDS)" ]; then
  echo "Open Telegram, send /help to your bot, and it will reply with your chat ID."
  read -r -p "Your chat ID (press Enter to add it later): " chat < /dev/tty
  [ -n "$chat" ] && put TELEGRAM_ALERT_CHAT_IDS "$chat"
fi

say "4/5 Building and running one test check (a few minutes the first time)…"
$DOCKER compose build
if $DOCKER compose run --rm alerts-checker node src/check-once.js; then
  echo "Test check worked."
else
  echo "Some checks failed (see above). The checker will still start and keep retrying."
fi

say "5/5 Starting the checker…"
$DOCKER compose up -d
echo
echo "Done. It keeps running and restarts with the server."
echo "  Logs:    cd $APP && $DOCKER compose logs -f"
echo "  Update:  re-run this script"
if [ -z "$(setting TELEGRAM_ALERT_CHAT_IDS)" ]; then
  echo
  echo "Next: send /help to your bot, then run this script again and enter the chat ID it shows."
fi
