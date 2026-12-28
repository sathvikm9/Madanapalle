// Madanapalle booking alerts on Cloudflare (a Cloudflare account separate from the collection tracker).
// A cron every minute runs the shared checker inside one Durable Object, which holds the watchlist.
// Telegram messages arrive by webhook. BookMyShow and District pages are read with Cloudflare's own
// browser (Browser Rendering); verification pages and 403/429 pause the checks, never get bypassed.
import puppeteer from "@cloudflare/puppeteer";
import { DurableObject } from "cloudflare:workers";
import { Checker, TIMING } from "../../alerts-checker/src/checker.js";
import { Publisher } from "../../alerts-checker/src/publish.js";
import { Telegram } from "../../alerts-checker/src/telegram.js";
import { bearer, handleApi } from "../../alerts-checker/src/api.js";
import { Blocked } from "../../alerts-checker/src/parse.js";

const list = (value) => String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
// The Alerts page (GitHub Pages) may call the API from the browser; other sites may only read /status.
const PAGE_ORIGINS = ["https://sathvikm9.github.io", "http://localhost:5173"];
function corsHeaders(request) {
  const origin = request?.headers.get("origin") || "";
  return {
    "access-control-allow-origin": PAGE_ORIGINS.includes(origin) ? origin : "*",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "600",
    vary: "origin"
  };
}
const json = (body, status = 200, request = null) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(request) }
});

// Opens Cloudflare's browser only when a check needs a page, and closes it after each run,
// because browser time is billed while it's open. Each site is opened once per run; further pages
// are fetched from inside that open tab (same site), which is lighter than loading each page and
// doesn't depend on navigation responses, which the browser sometimes reports without a status.
const ORIGINS = {
  bms: "https://in.bookmyshow.com/explore/home/madanapalle",
  district: "https://www.district.in/movies/"
};

class CloudflareBrowser {
  constructor(binding) { this.binding = binding; this.browser = null; this.pages = {}; }

  async page(site) {
    if (!this.browser) this.browser = await puppeteer.launch(this.binding);
    if (!this.pages[site]) {
      const page = await this.browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (request) => (["image", "media", "font", "stylesheet"].includes(request.resourceType()) ? request.abort() : request.continue()));
      const response = await page.goto(ORIGINS[site], { waitUntil: "domcontentloaded", timeout: 30_000 });
      const status = response?.status() ?? 0;
      if (status === 403 || status === 429) throw new Blocked(`HTTP ${status} opening ${site}`, status);
      this.pages[site] = page;
    }
    return this.pages[site];
  }

  async get(site, url) {
    const page = await this.page(site);
    return page.evaluate(async (target) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      try {
        const address = new URL(target);
        const sameSite = address.hostname.replace(/^www\./, "") === location.hostname.replace(/^www\./, "");
        const response = await fetch(sameSite ? address.pathname + address.search : target, { credentials: "include", signal: controller.signal, headers: { accept: "text/html" } });
        return { status: response.status, url: response.url, html: await response.text() };
      } finally {
        clearTimeout(timer);
      }
    }, url);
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
      // Cloudflare's free plan allows 10 browser minutes a day: a slow city check also slows the rest.
      const free = seconds >= 600;
      const minutes = (value) => value * 60_000;
      this.browser = new CloudflareBrowser(env.BROWSER);
      this.checker = await new Checker({
        browser: this.browser,
        telegram: new Telegram({ token: env.TELEGRAM_BOT_TOKEN, alertChatIds: list(env.TELEGRAM_ALERT_CHAT_IDS), allowedChatIds: list(env.TELEGRAM_ALLOWED_CHAT_IDS) }),
        publisher: new Publisher({ token: env.GITHUB_TOKEN, repo: env.ALERTS_REPO || "sathvikm9/Madanapalle", branch: env.ALERTS_BRANCH || "alerts-data" }),
        store: { load: () => storage.get("state"), save: (state) => storage.put("state", state) },
        heartbeatHour: Number(env.HEARTBEAT_HOUR_IST || 9),
        // The cron fires once a minute, so no random spread on the city check.
        timing: {
          ...TIMING,
          cityWaitingMs: Math.max(55, seconds - 5) * 1000,
          cityIdleMs: Math.max(minutes(15), (seconds - 5) * 1000),
          districtActiveMs: free ? minutes(60) : minutes(5),
          bmsSweepMatchedMs: free ? minutes(180) : minutes(10),
          bmsSweepWaitingMs: free ? minutes(180) : minutes(30),
          jitterMs: 0
        }
      }).init();
    });
  }

  // One-time test of the lighter ways to check (kept at /probe): District's and BookMyShow's small
  // data addresses with plain requests, and BookMyShow's data inside a lightly opened browser tab.
  async probePlainFetch() {
    if (await this.ctx.storage.get("probe2")) return;
    const istDate = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const rnd = (n, chars) => Array.from({ length: n }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
    const summarize = async (response, started) => {
      const text = await response.text();
      return { status: response.status, ms: Date.now() - started, kb: Math.round(text.length / 1024), shows: (text.match(/"(?:showTimeText|ShowTime)"/g) || []).length };
    };
    const result = { at: new Date().toISOString() };
    try {
      const started = Date.now();
      const token = `${Date.now()}_${rnd(18, "0123456789")}_${rnd(11, "abcdefghijklmnopqrstuvwxyz0123456789")}`;
      result.districtData = await summarize(await fetch(`https://www.district.in/gw/consumer/movies/v1/cinema/sessions?meta=1&reqData=1&version=3&site_id=1&channel=mweb&child_site_id=1&platform=district&cinemaId=4903&date=${istDate}`, {
        headers: { accept: "application/json", "x-guest-token": token, "x-app-type": "ed_mweb", "x-request-id": crypto.randomUUID() }
      }), started);
    } catch (error) { result.districtData = { error: String(error?.message || error).slice(0, 200) }; }
    const byVenue = `https://in.bookmyshow.com/api/v3/mobile/showtimes/byvenue?dateCode=${istDate.replaceAll("-", "")}&venueCode=ASRM&regionCode=MDNP`;
    try {
      const started = Date.now();
      result.bmsDataPlain = await summarize(await fetch(byVenue, { headers: { accept: "application/json" } }), started);
    } catch (error) { result.bmsDataPlain = { error: String(error?.message || error).slice(0, 200) }; }
    let browser;
    try {
      const started = Date.now();
      browser = await puppeteer.launch(this.env.BROWSER);
      const launched = Date.now();
      const page = await browser.newPage();
      const opened = await page.goto("https://in.bookmyshow.com/robots.txt", { waitUntil: "domcontentloaded", timeout: 30_000 });
      const openedAt = Date.now();
      const data = await page.evaluate(async (path) => {
        const response = await fetch(path, { headers: { accept: "application/json" } });
        const text = await response.text();
        return { status: response.status, kb: Math.round(text.length / 1024), shows: (text.match(/"ShowTime"/g) || []).length };
      }, new URL(byVenue).pathname + new URL(byVenue).search);
      result.bmsDataInBrowser = { ...data, openStatus: opened?.status() ?? 0, launchMs: launched - started, openMs: openedAt - launched, totalMs: Date.now() - started };
    } catch (error) {
      result.bmsDataInBrowser = { error: String(error?.message || error).slice(0, 200) };
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
    await this.ctx.storage.put("probe2", result);
  }

  // One run at a time; a cron that fires while a run is still going is skipped.
  async runOnce() {
    await this.ready;
    await this.probePlainFetch().catch((error) => console.error("probe failed", error));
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
    if (url.pathname === "/probe") return json((await this.ctx.storage.get("probe2")) || { pending: true });
    if (url.pathname === "/telegram") {
      const update = await request.json().catch(() => null);
      if (update?.message) await this.checker.handleMessage(update.message);
      // A new movie or /check starts the full check now instead of at the next cron.
      if (this.checker.state.pendingFull) this.ctx.waitUntil(this.runOnce().catch((error) => console.error(error)));
      return json({ ok: true });
    }
    const result = await handleApi(this.checker, {
      method: request.method,
      path: url.pathname,
      body: request.method === "POST" ? await request.text() : "",
      key: bearer(request.headers.get("authorization")),
      ownerKey: this.env.ALERTS_OWNER_KEY
    });
    // A new movie or extra name starts the full check now instead of at the next cron.
    if (this.checker.state.pendingFull) this.ctx.waitUntil(this.runOnce().catch((error) => console.error(error)));
    return json(result.body, result.status);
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
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    if (request.method === "GET" && url.pathname === "/") return new Response("Madanapalle booking alerts are running. Status: /status\n");
    if (request.method === "GET" && url.pathname === "/probe") {
      const response = await checker(env).fetch("https://checker/probe");
      return new Response(response.body, { status: response.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(request) } });
    }
    if (url.pathname === "/status" || url.pathname.startsWith("/api/")) {
      if (!["GET", "POST", "DELETE"].includes(request.method)) return json({ error: "not_allowed" }, 405, request);
      const response = await checker(env).fetch(`https://checker${url.pathname}`, {
        method: request.method,
        headers: { authorization: request.headers.get("authorization") || "" },
        body: request.method === "POST" ? await request.text() : undefined
      });
      return new Response(response.body, { status: response.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(request) } });
    }
    return json({ error: "not_found" }, 404, request);
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(checker(env).fetch("https://checker/tick").then((response) => response.text()).catch((error) => console.error("alerts run failed", error)));
  }
};
