// One real Chrome, kept open with the same profile and cookies. Pages are read by asking for
// them from inside an open BookMyShow or District tab, exactly as the site's own page would.
// No fingerprint tricks, no proxies, no CAPTCHA solving: a verification page stops the check.
import { Blocked } from "./parse.js";

// A tiny file on each site, so the tab belongs to that site without loading a heavy page.
const ORIGINS = {
  bms: "https://in.bookmyshow.com/robots.txt",
  district: "https://www.district.in/robots.txt"
};
const REWARM_MS = 6 * 60 * 60_000;

export class Browser {
  constructor({ profileDir, headless = true, executablePath = undefined, log = console }) {
    this.profileDir = profileDir;
    this.headless = headless;
    this.executablePath = executablePath;
    this.log = log;
    this.context = null;
    this.pages = {};
    this.warmedAt = {};
  }

  async start() {
    if (this.context) return;
    const { chromium } = await import("playwright");
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      headless: this.headless,
      executablePath: this.executablePath,
      viewport: { width: 1280, height: 900 },
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      // Chrome refuses its sandbox when run as root, as inside the Docker container.
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : []
    });
    // Images, video and fonts are not needed to read showtimes.
    await this.context.route("**/*", (route) => {
      const type = route.request().resourceType();
      return ["image", "media", "font"].includes(type) ? route.abort() : route.continue();
    });
    this.context.on("close", () => { this.context = null; this.pages = {}; });
  }

  async page(site) {
    await this.start();
    let page = this.pages[site];
    const stale = !this.warmedAt[site] || Date.now() - this.warmedAt[site] > REWARM_MS;
    if (!page || page.isClosed() || stale) {
      if (!page || page.isClosed()) page = this.pages[site] = await this.context.newPage();
      const response = await page.goto(ORIGINS[site], { waitUntil: "domcontentloaded", timeout: 45_000 });
      const status = response?.status() ?? 0;
      if (status === 403 || status === 429) throw new Blocked(`HTTP ${status} opening ${site}`, status);
      this.warmedAt[site] = Date.now();
    }
    return page;
  }

  // Fetches a same-site page from inside the open tab and returns its status and HTML.
  async get(site, url, { headers = {} } = {}) {
    const page = await this.page(site);
    try {
      return await page.evaluate(async ({ target, extra }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        try {
          // Ask for the page relative to the open tab, so www.district.in and district.in count as one site.
          const url = new URL(target);
          const sameSite = url.hostname.replace(/^www\./, "") === location.hostname.replace(/^www\./, "");
          const response = await fetch(sameSite ? url.pathname + url.search : target, { credentials: "include", signal: controller.signal, headers: { accept: "text/html", ...extra } });
          return { status: response.status, url: response.url, html: await response.text() };
        } finally {
          clearTimeout(timer);
        }
      }, { target: url, extra: headers });
    } catch (error) {
      this.warmedAt[site] = 0; // re-open the site before the next check
      throw error;
    }
  }

  async close() {
    const context = this.context;
    this.context = null;
    this.pages = {};
    if (context) await context.close().catch(() => {});
  }
}
