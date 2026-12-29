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
import { planRun, recordRun } from "./schedule.js";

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

// Opens Cloudflare's browser only when a check needs it and closes it after each run, because
// browser time is counted while it's open (the free plan allows 10 minutes a day). Each site is
// opened at its tiny robots.txt file, then the sites' own small data addresses are fetched from
// inside that tab, the same way their pages do: about a second per site instead of a full page.
const ORIGINS = {
  bms: "https://in.bookmyshow.com/robots.txt",
  district: "https://www.district.in/robots.txt"
};

// Cloudflare refuses new browsers for the rest of the UTC day once the daily browser time is used.
export class OutOfBrowserTime extends Error {}

class CloudflareBrowser {
  constructor(binding) { this.binding = binding; this.browser = null; this.pages = {}; this.openedAt = 0; this.usedMs = 0; this.sessions = 0; }

  async launch() {
    try {
      this.browser = await puppeteer.launch(this.binding);
    } catch (error) {
      if (/429|time limit|limit exceeded/i.test(String(error?.message || error))) {
        this.outOfTime = true;
        throw new OutOfBrowserTime(String(error?.message || error));
      }
      throw error;
    }
    this.openedAt = Date.now();
    this.sessions += 1;
  }

  page(site) {
    // Both sites can be opened at the same time; the promise is shared.
    if (!this.pages[site]) {
      this.pages[site] = (async () => {
        if (!this.browser) await (this.launching ||= this.launch().finally(() => { this.launching = null; }));
        const page = await this.browser.newPage();
        await page.setRequestInterception(true);
        page.on("request", (request) => (["image", "media", "font", "stylesheet", "script"].includes(request.resourceType()) ? request.abort() : request.continue()));
        const response = await page.goto(ORIGINS[site], { waitUntil: "domcontentloaded", timeout: 30_000 });
        const status = response?.status() ?? 0;
        if (status === 403 || status === 429) throw new Blocked(`HTTP ${status} opening ${site}`, status);
        return page;
      })();
      this.pages[site].catch(() => { delete this.pages[site]; });
    }
    return this.pages[site];
  }

  async get(site, url, { headers = {} } = {}) {
    const page = await this.page(site);
    return page.evaluate(async ({ target, extra }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 25_000);
      try {
        const address = new URL(target);
        const sameSite = address.hostname.replace(/^www\./, "") === location.hostname.replace(/^www\./, "");
        const response = await fetch(sameSite ? address.pathname + address.search : target, { credentials: "include", signal: controller.signal, headers: { accept: "text/html", ...extra } });
        return { status: response.status, url: response.url, html: await response.text() };
      } finally {
        clearTimeout(timer);
      }
    }, { target: url, extra: headers });
  }

  // The checker calls this as soon as its reads are done, so alerts and saving don't keep the
  // browser (and Cloudflare's clock) running.
  async release() { await this.close(); }

  // Opens both sites together, so a run's browser time is mostly one wait, not two.
  async warm(sites) { await Promise.allSettled(sites.map((site) => this.page(site))); }

  async close() {
    const browser = this.browser;
    this.browser = null;
    this.pages = {};
    if (browser) {
      await browser.close().catch(() => {});
      this.lastRunMs = Date.now() - this.openedAt;
      this.usedMs += this.lastRunMs;
    }
  }

  // Browser time used since the last call, with a small margin per session for Cloudflare's own count.
  takeUsage() {
    const used = this.usedMs + this.sessions * 400;
    this.usedMs = 0;
    this.sessions = 0;
    return used;
  }
}

export class AlertsChecker extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.running = null;
    this.ready = ctx.blockConcurrencyWhile(async () => {
      const storage = ctx.storage;
      this.browser = new CloudflareBrowser(env.BROWSER);
      const warm = this.browser.warm.bind(this.browser);
      this.checker = await new Checker({
        browser: this.browser,
        telegram: new Telegram({ token: env.TELEGRAM_BOT_TOKEN, alertChatIds: list(env.TELEGRAM_ALERT_CHAT_IDS), allowedChatIds: list(env.TELEGRAM_ALLOWED_CHAT_IDS) }),
        publisher: new Publisher({ token: env.GITHUB_TOKEN, repo: env.ALERTS_REPO || "sathvikm9/Madanapalle", branch: env.ALERTS_BRANCH || "alerts-data" }),
        store: { load: () => storage.get("state"), save: (state) => storage.put("state", state) },
        heartbeatHour: Number(env.HEARTBEAT_HOUR_IST || 9),
        // How often a run happens is decided by the browser-time plan (schedule.js), so every run
        // reads both sites. The theatre data already lists every movie, so the heavy city page is skipped.
        timing: {
          ...TIMING,
          useCityList: false,
          districtActiveMs: 0,
          bmsSweepMatchedMs: 0,
          bmsSweepWaitingMs: 0,
          dateRefreshMs: 20 * 60_000,
          extraDatesPerRun: 3,
          parallel: 5,
          requestGapMs: 150,
          jitterMs: 0
        }
      }).init();
      this.warm = warm;
    });
  }

  // One run at a time; a cron that fires while a run is still going is skipped. Scheduled runs
  // follow the plan: none 12:00–6:30 AM India time, and spread to fit the free daily browser time.
  async runOnce({ scheduled = false } = {}) {
    await this.ready;
    if (this.running) return "busy";
    const checker = this.checker;
    const now = new Date();
    const plan = planRun(checker.state.schedule, now, { wanted: Boolean(checker.state.pendingFull) });
    checker.state.schedule = plan.schedule;
    if (!plan.run) {
      if (scheduled) await checker.save();
      return plan.reason;
    }
    this.running = (async () => {
      let outOfTime = false;
      try {
        if (activeCount(checker.state)) await this.warm(["bms", "district"]);
        await checker.tick();
      } catch (error) {
        if (!(error instanceof OutOfBrowserTime)) throw error;
        outOfTime = true;
      } finally {
        await this.browser.close();
        // A launch refused for the day usually surfaces inside a check, as that check's error.
        outOfTime ||= Boolean(this.browser.outOfTime);
        this.browser.outOfTime = false;
        checker.state.schedule = recordRun(checker.state.schedule, new Date(), this.browser.takeUsage(), { outOfTime });
        await checker.save();
        this.running = null;
      }
    })();
    await this.running;
    return "ok";
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/tick") return json({ result: await this.runOnce({ scheduled: true }) });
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

const activeCount = (state) => (state.watches || []).filter((watch) => watch.active).length;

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
