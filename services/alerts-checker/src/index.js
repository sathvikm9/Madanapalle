#!/usr/bin/env node
// Starts the Madanapalle booking alerts checker. Settings come from environment variables
// (see .env.example); nothing is shared with the collection tracker.
import path from "node:path";
import { Browser } from "./browser.js";
import { Checker } from "./checker.js";
import { fileStore } from "./file-store.js";
import { Publisher } from "./publish.js";
import { Telegram } from "./telegram.js";

const env = process.env;
const list = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
const dataDir = path.resolve(env.ALERTS_DATA_DIR || "./data");

const telegram = new Telegram({
  token: env.TELEGRAM_BOT_TOKEN,
  alertChatIds: list(env.TELEGRAM_ALERT_CHAT_IDS),
  allowedChatIds: list(env.TELEGRAM_ALLOWED_CHAT_IDS)
});
if (!telegram.enabled) console.warn("TELEGRAM_BOT_TOKEN is not set: no alerts will be sent and no commands read.");
else if (!telegram.alertChatIds.length) console.warn("TELEGRAM_ALERT_CHAT_IDS is empty: message the bot, send /help to see your chat ID, then set it.");

const publisher = new Publisher({ token: env.GITHUB_TOKEN, repo: env.ALERTS_REPO || "sathvikm9/Madanapalle", branch: env.ALERTS_BRANCH || "alerts-data" });
if (!publisher.enabled) console.warn("GITHUB_TOKEN is not set: the dashboard's Alerts tab won't be updated.");

const checker = new Checker({
  browser: new Browser({ profileDir: path.join(dataDir, "chrome-profile"), headless: env.HEADLESS !== "false", executablePath: env.CHROME_PATH || undefined }),
  telegram,
  publisher,
  store: fileStore(path.join(dataDir, "state.json")),
  heartbeatHour: Number(env.HEARTBEAT_HOUR_IST || 9)
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    console.info(`${signal}: stopping`);
    await checker.stop();
    process.exit(0);
  });
}

await checker.init();
await checker.run();
