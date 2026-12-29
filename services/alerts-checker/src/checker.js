// The alerts checker: watches BookMyShow's Madanapalle movie list and the 6 theatres for the
// movies on the watchlist, and sends Telegram alerts when their bookings open.
import { isPaused, recordFailure, recordSuccess } from "./health.js";
import { HELP, bookingButtons, healthLine, listMessage, niceDate, openingAlert, watchSummary } from "./messages.js";
import { assertPage, extractInitialState, parseBmsVenueData, parseCityMovies, parseDistrictSessions, parseJsonAnswer } from "./parse.js";
import { parseCommand } from "./telegram.js";
import { BMS_VENUES, DISTRICT_VENUES, venueByCode, bmsCityMoviesUrl, bmsVenueDataUrl, districtGuestHeaders, districtSessionsUrl } from "./venues.js";
import {
  activeWatches, addWatch, applyCityList, applyVenueScan, finishBaseline, finishWatches, logAlert, normalizeState,
  pruneOldOpenings, publicState, stopWatch, targetDate, waitingWatches
} from "./watch.js";

const MIN = 60_000;
export const TIMING = Object.freeze({
  cityWaitingMs: 60_000,          // city list, while a watched movie hasn't opened anywhere yet
  cityIdleMs: 15 * MIN,           // city list, otherwise (keeps health fresh)
  bmsSweepMatchedMs: 10 * MIN,    // theatre pages, once a watched movie is open somewhere
  bmsSweepWaitingMs: 30 * MIN,    // theatre pages, safety net while waiting
  districtActiveMs: 5 * MIN,      // Sai Chitra, while any watch is active
  districtIdleMs: 30 * MIN,
  dateRefreshMs: 25 * MIN,        // how long a theatre/date page stays fresh within sweeps
  requestGapMs: 2_000,            // pause between two page requests to the same site
  jitterMs: 10_000,
  useCityList: true,              // the theatre data already lists every movie; the city list is optional
  parallel: 1,                    // theatre requests at once
  extraDatesPerRun: Infinity      // already-known dates refreshed per sweep (new dates are always read)
});

export function indiaToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
const indiaHour = (now) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23" }).format(now));

export class Checker {
  // `store` keeps the state: a JSON file on a home device or server, Durable Object storage on Cloudflare.
  constructor({ browser, telegram, publisher, store, heartbeatHour = 9, timing = TIMING, log = console, clock = () => new Date(), sleep }) {
    this.browser = browser;
    this.telegram = telegram;
    this.publisher = publisher;
    this.store = store;
    this.heartbeatHour = heartbeatHour;
    this.timing = timing;
    this.log = log;
    this.now = clock;
    this.sleep = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.state = normalizeState(null);
    this.due = { city: 0, bms: 0, district: 0 };
    this.scannedAt = {}; // "SKMD|20270109" -> ms; kept with the state so a restart doesn't reread everything
    this.forceFull = false;
    this.stopping = false;
  }

  async init() {
    this.state = normalizeState(await this.store.load());
    this.forceFull = activeWatches(this.state).some((watch) => !watch.baselined);
    if (this.state.scannedAt && typeof this.state.scannedAt === "object") this.scannedAt = { ...this.state.scannedAt };
    const due = this.state.due;
    if (due && typeof due === "object") this.due = { ...this.due, ...due };
    return this;
  }

  async save() {
    this.state.due = this.due;
    const today = indiaToday(this.now()).replaceAll("-", "");
    for (const key of Object.keys(this.scannedAt)) if (key.split("|")[1] < today) delete this.scannedAt[key];
    this.state.scannedAt = this.scannedAt;
    await this.store.save(this.state);
  }

  async alert(text, options = {}) {
    logAlert(this.state, text, this.now());
    await this.save();
    const sent = await this.telegram.broadcast(text, options);
    if (!sent) this.log.warn(`alert not delivered to Telegram: ${text.split("\n")[0]}`);
  }

  jitter(ms) { return ms + Math.round((Math.random() * 2 - 1) * this.timing.jitterMs); }

  // ---- reading pages ----------------------------------------------------------------------

  async readBms(url) {
    const page = await this.browser.get("bms", url);
    assertPage(page.status, page.html, "__INITIAL_STATE__");
    return extractInitialState(page.html);
  }

  // The small data addresses the sites' own pages use (about 14 KB and 7 KB).
  async readBmsVenue(venue, dateCode) {
    const answer = await this.browser.get("bms", bmsVenueDataUrl(venue, dateCode), { headers: { accept: "application/json" } });
    return parseBmsVenueData(parseJsonAnswer(answer.status, answer.html), venue.code);
  }

  async readDistrictVenue(venue, isoDate, headers) {
    const answer = await this.browser.get("district", districtSessionsUrl(venue, isoDate), { headers });
    return parseDistrictSessions(parseJsonAnswer(answer.status, answer.html), venue.cinemaId, isoDate);
  }

  async guarded(site, work) {
    if (isPaused(this.state, site, this.now())) return false;
    try {
      await work();
      const message = recordSuccess(this.state, site, this.now());
      if (message) await this.alert(message);
      return true;
    } catch (error) {
      this.log.warn(`${site} check failed: ${error.message}`);
      const message = recordFailure(this.state, site, error, this.now());
      await this.save();
      if (message) await this.alert(message);
      return false;
    }
  }

  // ---- the three checks -------------------------------------------------------------------

  async checkCity() {
    let triggered = [];
    const ok = await this.guarded("bms", async () => {
      const movies = parseCityMovies(await this.readBms(bmsCityMoviesUrl()));
      triggered = applyCityList(this.state, movies, this.now());
    });
    if (ok && triggered.length) {
      this.log.info(`city list now has ${triggered.map((watch) => watch.name).join(", ")}; scanning theatres`);
      this.due.bms = 0;
    }
    return ok;
  }

  // Reads each theatre's first open date (its answer also lists the open dates), then dates that
  // newly opened, then a few already-known dates that are due for a refresh, oldest first.
  // Returns true/false (alerts sent), or with { send: false } { ok, events } for the caller to send.
  async sweepVenues(site, venues, force, { send = true } = {}) {
    const events = [];
    const ok = await this.guarded(site, async () => {
      const today = indiaToday(this.now()).replaceAll("-", "");
      const headers = site === "district" ? districtGuestHeaders() : null;
      const read = (venue, dateCode) => (site === "bms"
        ? this.readBmsVenue(venue, dateCode)
        : this.readDistrictVenue(venue, `${dateCode.slice(0, 4)}-${dateCode.slice(4, 6)}-${dateCode.slice(6, 8)}`, headers));
      const apply = (venue, scan) => {
        if (!scan.dateCode) return;
        this.markScanned(venue.code, scan.dateCode);
        events.push(...applyVenueScan(this.state, scan, this.now()));
      };
      // Every movie has a release date: read just those dates at each theatre (one small request
      // each). BookMyShow answers a date that isn't open with the nearest open date, so only an
      // answer for the date asked counts.
      const only = this.releaseDates();
      if (only) {
        const jobs = venues.flatMap((venue) => only.map((dateCode) => ({ venue, dateCode })));
        const scans = await this.inBatches(jobs, ({ venue, dateCode }) => read(venue, dateCode));
        jobs.forEach(({ venue, dateCode }, index) => {
          const scan = scans[index];
          if (scan.dateCode === dateCode) apply(venue, scan);
          else events.push(...applyVenueScan(this.state, { venueCode: venue.code, dateCode, date: `${dateCode.slice(0, 4)}-${dateCode.slice(4, 6)}-${dateCode.slice(6, 8)}`, openDates: [], movies: [] }, this.now()));
        });
        return;
      }
      const firsts = await this.inBatches(venues, (venue) => read(venue, today));
      const extras = [];
      const refresh = [];
      venues.forEach((venue, index) => {
        const first = firsts[index];
        apply(venue, first);
        const known = this.state.openDates?.[venue.code] || [];
        for (const dateCode of first.openDates.map((code) => code.replaceAll("-", "")).filter((code) => code !== first.dateCode).slice(0, 10)) {
          if (force || !known.includes(dateCode)) extras.push({ venue, dateCode });
          else if (this.isStale(venue.code, dateCode)) refresh.push({ venue, dateCode, at: this.scannedAt[`${venue.code}|${dateCode}`] || 0 });
        }
        (this.state.openDates ||= {})[venue.code] = first.openDates.map((code) => code.replaceAll("-", ""));
      });
      refresh.sort((a, b) => a.at - b.at);
      extras.push(...refresh.slice(0, this.timing.extraDatesPerRun));
      const scans = await this.inBatches(extras, ({ venue, dateCode }) => read(venue, dateCode));
      extras.forEach(({ venue }, index) => apply(venue, scans[index]));
    });
    if (!send) return { ok, events };
    await this.sendOpenings(events);
    return ok;
  }

  // The release dates to read (YYYYMMDD), when every movie on the watchlist has one; otherwise null.
  releaseDates() {
    const watches = activeWatches(this.state);
    const dates = watches.map((watch) => targetDate(watch, this.now()));
    if (!watches.length || dates.some((date) => !date)) return null;
    return [...new Set(dates)].sort().map((date) => date.replaceAll("-", ""));
  }

  // Requests `parallel` at a time, with the polite gap between rounds.
  async inBatches(items, fn) {
    const results = [];
    const size = Math.max(1, this.timing.parallel || 1);
    for (let start = 0; start < items.length; start += size) {
      if (start) await this.sleep(this.timing.requestGapMs);
      results.push(...await Promise.all(items.slice(start, start + size).map(fn)));
    }
    return results;
  }

  markScanned(venueCode, dateCode) { this.scannedAt[`${venueCode}|${dateCode}`] = this.now().getTime(); }
  isStale(venueCode, dateCode) {
    const at = this.scannedAt[`${venueCode}|${dateCode}`];
    return !at || this.now().getTime() - at >= this.timing.dateRefreshMs;
  }

  async sendOpenings(events) {
    const byWatch = new Map();
    for (const event of events) {
      if (!byWatch.has(event.watch.id)) byWatch.set(event.watch.id, { watch: event.watch, events: [] });
      byWatch.get(event.watch.id).events.push(event);
    }
    for (const { watch, events: list } of byWatch.values()) await this.alert(openingAlert(watch, list), { buttons: bookingButtons(list) });
    await this.closeFinished();
  }

  // Stops movies that are done and says so (see finishWatches).
  async closeFinished() {
    for (const { watch, reason, theatres } of finishWatches(this.state, this.now())) {
      const where = theatres.map((code) => venueByCode(code)?.name || code).join(", ");
      if (reason === "date_passed") continue;
      await this.alert(reason === "all"
        ? `✅ ${watch.matchedTitle || watch.name} is open at all 6 Madanapalle theatres, so I've stopped watching it.`
        : `✅ Stopped watching ${watch.matchedTitle || watch.name}: it's open at ${where}. It was set to stop after the first theatre. To hear about more theatres, add it again with "Keep watching" ticked.`);
    }
    await this.save();
  }

  // ---- scheduling -------------------------------------------------------------------------

  async tick() {
    const now = this.now().getTime();
    const active = activeWatches(this.state);
    const waiting = waitingWatches(this.state).length > 0;
    // A full check can be asked for from a Telegram message handled in another request (Cloudflare).
    // After a failed full check, wait a few minutes before trying again (browser time is limited).
    const retryWait = this.state.fullRetryAt && Date.parse(this.state.fullRetryAt) > now && !this.forceFull;
    const force = !retryWait && (this.forceFull || Boolean(this.state.pendingFull));
    this.forceFull = false;
    if (force) this.state.pendingFull = false;

    // Nothing on the watchlist: nothing to check. Checks start when a movie is added.
    if (!active.length) {
      await this.publish();
      return;
    }
    if (this.timing.useCityList && (now >= this.due.city || force)) {
      await this.checkCity();
      this.due.city = now + this.jitter(waiting ? this.timing.cityWaitingMs : this.timing.cityIdleMs);
    }
    // Both sites are read at the same time, and the browser is let go as soon as the reads are
    // done (Cloudflare counts browser time while it's open); alerts and saving come after.
    const doBms = force || now >= this.due.bms;
    const doDistrict = force || now >= this.due.district;
    const [bms, district] = await Promise.all([
      doBms ? this.sweepVenues("bms", BMS_VENUES, force, { send: false }) : null,
      doDistrict ? this.sweepVenues("district", DISTRICT_VENUES, force, { send: false }) : null
    ]);
    if (typeof this.browser.release === "function") await this.browser.release();
    if (bms) {
      const openSomewhere = activeWatches(this.state).some((watch) => Object.keys(watch.openings).length);
      this.due.bms = this.now().getTime() + this.jitter(openSomewhere ? this.timing.bmsSweepMatchedMs : this.timing.bmsSweepWaitingMs);
      if (!bms.ok && force) this.forceFull = true;
    }
    if (district) {
      this.due.district = this.now().getTime() + this.jitter(this.timing.districtActiveMs);
      if (!district.ok && force) this.forceFull = true;
    }
    await this.sendOpenings([...(bms?.events || []), ...(district?.events || [])]);
    if (this.forceFull) {
      this.forceFull = false;
      this.state.pendingFull = true;
      this.state.fullRetryAt = new Date(this.now().getTime() + 5 * 60_000).toISOString();
    } else if (force) {
      this.state.fullRetryAt = null;
      await this.replyBaselines();
    }
    await this.save();
    await this.dailyChores();
    await this.publish();
  }

  // Tell whoever added a movie what's already open, once the first full check has finished.
  async replyBaselines() {
    for (const watch of finishBaseline(this.state)) {
      const text = watch.anyMovie
        ? `${watchSummary(watch)}\n\nI'll alert you whenever any movie opens bookings for ${niceDate(watch.releaseDate)} at the 6 theatres.`
        : `${watchSummary(watch)}\n\nI'll alert you when it opens at more theatres or dates.`;
      // Added from Telegram: reply in that chat. Added on the Alerts page: tell the alert chats.
      if (/^-?\d+$/.test(String(watch.addedBy || ""))) await this.telegram.send(watch.addedBy, text).catch((error) => this.log.warn(error.message));
      else await this.alert(`👀 Now watching ${watch.anyMovie ? `any movie for ${niceDate(watch.releaseDate)}` : watch.name} (added on the Alerts page).\n${text}`);
    }
    await this.closeFinished();
  }

  async dailyChores() {
    const now = this.now();
    const today = indiaToday(now);
    if (this.state.heartbeatDate === today || indiaHour(now) < this.heartbeatHour) return;
    this.state.heartbeatDate = today;
    pruneOldOpenings(this.state, today);
    const watches = activeWatches(this.state);
    if (!watches.length) return; // the daily message only while something is being watched
    const lines = ["👀 Still watching Madanapalle bookings", "", listMessage(watches).split("\n\n")[0], "", healthLine("bms", this.state.health.bms, now), healthLine("district", this.state.health.district, now)];
    await this.alert(lines.join("\n"));
  }

  async publish() {
    try { await this.publisher.publish(publicState(this.state, this.now())); }
    catch (error) { this.log.warn(`publishing alerts status failed: ${error.message}`); }
  }

  // ---- Telegram commands ------------------------------------------------------------------

  // Asks for a check of all 6 theatres on the next run (the Alerts page and Telegram use this).
  async requestFullCheck() {
    this.forceFull = true;
    this.state.pendingFull = true;
    this.state.fullRetryAt = null;
    await this.save();
  }

  async handleMessage(message) {
    const chatId = message?.chat?.id;
    if (!chatId || typeof message.text !== "string") return;
    if (!this.telegram.isAllowed(chatId)) {
      await this.telegram.send(chatId, `This bot is private. Your chat ID is ${chatId}; ask the owner to add it.`)
        .catch((error) => this.log.warn(`reply to ${chatId} failed: ${error.message}`));
      return;
    }
    const { command, arg } = parseCommand(message.text);
    const reply = (text) => this.telegram.send(chatId, text).catch((error) => this.log.warn(error.message));
    if (command === "help") return reply(`${HELP}\n\nYour chat ID: ${chatId}`);
    if (command === "list") return reply(listMessage(activeWatches(this.state)));
    if (command === "status") {
      const now = this.now();
      return reply([`Watching ${activeWatches(this.state).length} movie(s).`, healthLine("bms", this.state.health.bms, now), healthLine("district", this.state.health.district, now)].join("\n"));
    }
    if (command === "check") { await this.requestFullCheck(); return reply("Checking all 6 theatres now."); }
    if (command === "stop") {
      if (!arg) return reply("Which one? Send /list, then /stop <number>.");
      const watch = stopWatch(this.state, arg, this.now());
      await this.save();
      return reply(watch ? `Stopped watching ${watch.name}.` : "I couldn't find that in your list. Send /list to see the numbers.");
    }
    if (command === "watch") {
      if (!arg) return reply("Send the movie name, for example: Peddi");
      const result = addWatch(this.state, arg, { by: chatId, now: this.now() });
      await this.save();
      if (result.error) return reply(result.error);
      if (result.existed) return reply(`Already watching ${result.watch.name}.\n\n${watchSummary(result.watch)}`);
      await this.requestFullCheck();
      return reply(`👀 Watching ${result.watch.name} at all 6 Madanapalle theatres. Checking now…`);
    }
    return reply(HELP);
  }

  async pollTelegram() {
    while (!this.stopping) {
      try {
        const updates = await this.telegram.updates(this.state.telegram.offset || 0);
        for (const update of updates || []) {
          this.state.telegram.offset = update.update_id + 1;
          await this.handleMessage(update.message);
        }
        if (updates?.length) await this.save();
      } catch (error) {
        this.log.warn(`Telegram polling failed: ${error.message}`);
        await this.sleep(10_000);
      }
    }
  }

  async run() {
    this.log.info(`alerts checker started; ${activeWatches(this.state).length} active watch(es)`);
    if (this.telegram.enabled) {
      this.telegram.setCommands?.().catch((error) => this.log.warn(`Telegram command menu not set: ${error.message}`));
      this.pollTelegram();
    }
    while (!this.stopping) {
      try { await this.tick(); }
      catch (error) { this.log.error(`check cycle failed: ${error.stack || error.message}`); }
      await this.sleep(5_000);
    }
  }

  async stop() {
    this.stopping = true;
    await this.save();
    await this.browser.close();
  }
}
