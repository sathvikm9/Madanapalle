// Madanapalle booking alerts on Cloudflare (a Cloudflare account separate from the collection tracker).
// A cron every minute runs the shared checker inside one Durable Object, which holds the watchlist.
// Telegram messages arrive by webhook. BookMyShow and District pages are read with Cloudflare's own
// browser (Browser Rendering); verification pages and 403/429 pause the checks, never get bypassed.
import puppeteer from "@cloudflare/puppeteer";
import { DurableObject } from "cloudflare:workers";
import { Checker, TIMING } from "../../alerts-checker/src/checker.js";
import { Publisher } from "../../alerts-checker/src/publish.js";
import { Telegram } from "../../alerts-checker/src/telegram.js";
import { publicState } from "../../alerts-checker/src/watch.js";

const list = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "no-store" }
});

// Opens Cloudflare's browser only when a check needs a page, and closes it after each run,
// because browser time is billed while it's open.
class CloudflareBrowser {
  constructor(binding) { this.binding = binding; this.browser = null; this.pages = {}; }

  async page(site) {
    if (!this.browser) this.browser = await puppeteer.launch(this.binding);
    if (!this.pages[site]) {
      const page = await this.browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (request) => (["image", "media", "font", "stylesheet"].includes(request.resourceType()) ? request.abort() : request.continue()));
      this.pages[site] = page;
    }
    return this.pages[site];
  }

  async get(site, url) {
    const page = await this.page(site);
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    return { status: response?.status() ?? 0, url: page.url(), html: await page.content() };
  }

  async close() {
    const browser = this.browser;
    this.browser = null;
    this.pages = {};
    if (browser) await browser.close().catch(() => {});
  }
}

export class AlertsChecker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.running = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const storage = ctx.storage;
      const seconds = Number(env.CITY_WAITING_SECONDS || 60);
      this.browser = new CloudflareBrowser(env.BROWSER);
      this.checker = await new Checker({
        browser: this.browser,
        telegram: new Telegram({ token: env.TELEGRAM_BOT_TOKEN, alertChatIds: list(env.TELEGRAM_ALERT_CHAT_IDS), allowedChatIds: list(env.TELEGRAM_ALLOWED_CHAT_IDS) }),
        publisher: new Publisher({ token: env.GITHUB_TOKEN, repo: env.ALERTS_REPO || "sathvikm9/Madanapalle", branch: env.ALERTS_BRANCH || "alerts-data" }),
        store: { load: () => storage.get("state"), save: (state) => storage.put("state", state) },
        heartbeatHour: Number(env.HEARTBEAT_HOUR_IST || 9),
        // The cron fires once a minute, so no random spread on the city check.
        timing: { ...TIMING, cityWaitingMs: Math.max(55, seconds - 5) * 1000, jitterMs: 0 }
      }).init();
    });
  }

  // One run at a time; a cron that fires while a run is still going is skipped.
  async runOnce() {
    await this.ready;
    if (this.running) return "busy";
    this.running = (async () => {
      try { await this.checker.tick(); }
      finally { await this.browser.close(); this.running = null; }
    })();
    await this.running;
    return "ok";
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/tick") return json({ result: await this.runOnce() });
    if (url.pathname === "/telegram") {
      const update = await request.json().catch(() => null);
      if (update?.message) await this.checker.handleMessage(update.message);
      // A new movie or /check starts the full check now instead of at the next cron.
      if (this.checker.state.pendingFull) this.ctx.waitUntil(this.runOnce().catch((error) => console.error(error)));
      return json({ ok: true });
    }
    if (url.pathname === "/status") return json(publicState(this.checker.state));
    return json({ error: "not_found" }, 404);
  }
}

function checker(env) {
  return env.CHECKER.get(env.CHECKER.idFromName("madanapalle"));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/telegram") {
      // Only Telegram knows this secret: it was given to Telegram when the webhook was set.
      if (!env.TELEGRAM_WEBHOOK_SECRET || request.headers.get("x-telegram-bot-api-secret-token") !== env.TELEGRAM_WEBHOOK_SECRET) {
        return json({ error: "forbidden" }, 403);
      }
      return checker(env).fetch("https://checker/telegram", { method: "POST", body: await request.text() });
    }
    if (request.method === "GET" && url.pathname === "/status") return checker(env).fetch("https://checker/status");
    if (request.method === "GET" && url.pathname === "/") return new Response("Madanapalle booking alerts are running. Status: /status\n");
    return json({ error: "not_found" }, 404);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(checker(env).fetch("https://checker/tick").then((response) => response.text()).catch((error) => console.error("alerts run failed", error)));
  }
};
