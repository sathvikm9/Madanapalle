import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { Checker, TIMING } from "../src/checker.js";
import { memoryStore } from "../src/file-store.js";
import { base64 } from "../src/publish.js";
import { recordFailure, recordSuccess, BROKEN_AFTER } from "../src/health.js";
import { titleMatches } from "../src/match.js";
import { openingAlert } from "../src/messages.js";
import { Blocked, PageError, assertPage, extractInitialState, parseBmsVenueData, parseCityMovies, parseDistrictSessions, parseDistrictVenue, parseJsonAnswer, parseVenuePage } from "../src/parse.js";
import { stableKey } from "../src/publish.js";
import { parseCommand } from "../src/telegram.js";
import { addWatch, applyCityList, applyVenueScan, emptyState, finishBaseline, publicState, stopWatch } from "../src/watch.js";

const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const NOW = new Date("2026-12-29T03:00:00Z");

test("reads the real Madanapalle city list", () => {
  const movies = parseCityMovies(fixture("bms-city.json"));
  assert.deepEqual(movies.map((m) => m.title), ["Dada", "King", "Reality", "Rendu Aakashalu"]);
  assert.equal(movies.find((m) => m.title === "King").code, "ET00455480");
});

test("reads a real theatre page: open dates, versions and shows", () => {
  const scan = parseVenuePage(fixture("bms-venue-SKMD-20261229.json"), "SKMD", "20261229");
  assert.deepEqual(scan.openDates, ["20261229", "20261230", "20261231"]);
  assert.equal(scan.date, "2026-12-29");
  assert.equal(scan.movies[0].title, "King");
  assert.deepEqual(scan.movies[0].versions[0], {
    code: "ET00526667", language: "Telugu", format: "2D",
    shows: ["11:00 AM", "02:30 PM", "06:00 PM", "09:40 PM"].map((time, i) => ({ time, screen: "Sree Krishna A/C", sessionId: String(6821 + i) }))
  });
});

test("takes the date from BookMyShow's data when it answers a closed date with an open one", () => {
  const scan = parseVenuePage(fixture("bms-venue-SKMD-20261229.json"), "SKMD", "20270105");
  assert.equal(scan.date, "2026-12-29");
});

test("reads Sai Chitra on District once, even though District repeats the block", () => {
  const scan = parseDistrictVenue(fixture("district-SCM-2026-12-29.json"), 4903, "2026-12-29");
  assert.deepEqual(scan.openDates, ["2026-12-29", "2026-12-30", "2026-12-31"]);
  assert.equal(scan.movies.length, 1);
  assert.equal(scan.movies[0].title, "Avengers: Doomsday");
  assert.deepEqual(scan.movies[0].versions[0].shows.map((s) => s.time), ["11:00 AM", "02:00 PM", "06:00 PM", "09:00 PM"]);
});

test("verification pages and 403/429 count as blocked, never as 'not open'", () => {
  assert.throws(() => assertPage(403, "", "__INITIAL_STATE__"), Blocked);
  assert.throws(() => assertPage(429, "", "__INITIAL_STATE__"), Blocked);
  assert.throws(() => assertPage(200, "<title>Just a moment...</title>", "__INITIAL_STATE__"), Blocked);
  assert.throws(() => assertPage(200, "<html>nothing</html>", "__INITIAL_STATE__"), PageError);
  assert.throws(() => extractInitialState("<html></html>"), PageError);
});

test("movie name matching", () => {
  assert.ok(titleMatches("Peddi", "Peddi"));
  assert.ok(titleMatches("peddi", "Peddi (Telugu)"));
  assert.ok(titleMatches("King", "King"));
  assert.ok(!titleMatches("King", "Kingdom"));
  assert.ok(!titleMatches("King", "The Lion King Returns"));
  assert.ok(titleMatches("Doomsday", "Avengers: Doomsday"));
  assert.ok(titleMatches("Avengers Doomsday", "Avengers: Doomsday"));
  assert.ok(titleMatches("January 12 Vidudhala", "January 12 Vidudala"));
  assert.ok(!titleMatches("Dada", "Reality"));
});

function venueScan(title, times, date = "2026-12-29", venueCode = "SKMD") {
  return { venueCode, date, dateCode: date.replaceAll("-", ""), openDates: [], movies: [{ title, code: "", versions: [{ code: "ET00526667", language: "Telugu", format: "2D", shows: times.map((time, i) => ({ time, screen: "S1", sessionId: String(100 + i) })) }] }] };
}

test("a new watch learns what is already open quietly, then alerts on new theatres, dates and shows", () => {
  const state = emptyState();
  const { watch } = addWatch(state, "King", { by: "42", now: NOW });
  assert.deepEqual(applyVenueScan(state, venueScan("King", ["11:00 AM"]), NOW), [], "baseline stays quiet");
  assert.deepEqual(finishBaseline(state).map((w) => w.id), [watch.id]);
  assert.deepEqual(applyVenueScan(state, venueScan("King", ["11:00 AM"]), NOW), [], "nothing new");
  const more = applyVenueScan(state, venueScan("King", ["11:00 AM", "02:30 PM"]), NOW);
  assert.deepEqual(more.map((e) => [e.kind, e.times]), [["more_shows", ["02:30 PM"]]]);
  const newDate = applyVenueScan(state, venueScan("King", ["11:00 AM"], "2026-12-30"), NOW);
  assert.deepEqual(newDate.map((e) => [e.kind, e.date]), [["opened", "2026-12-30"]]);
  const newVenue = applyVenueScan(state, venueScan("King", ["10:00 AM"], "2026-12-29", "RTDM"), NOW);
  assert.deepEqual(newVenue.map((e) => [e.kind, e.venueCode]), [["opened", "RTDM"]]);
  assert.deepEqual(applyVenueScan(state, venueScan("Dada", ["10:00 AM"]), NOW), [], "other movies are ignored");
  const text = openingAlert(watch, newVenue);
  assert.match(text, /King: bookings open in Madanapalle/);
  assert.match(text, /Ravi · Tue 29 Dec/);
  assert.match(text, /seat-layout\/ET00526667\/RTDM\/100\/20261229/);
});

test("the city list triggers a theatre scan when a watched movie first appears", () => {
  const state = emptyState();
  addWatch(state, "Peddi", { now: NOW });
  assert.equal(applyCityList(state, [{ code: "ET1", title: "King" }], NOW).length, 0);
  assert.equal(applyCityList(state, [{ code: "ET1", title: "King" }, { code: "ET00999999", title: "Peddi" }], NOW).length, 1);
  assert.equal(applyCityList(state, [{ code: "ET00999999", title: "Peddi" }], NOW).length, 0, "only the first appearance triggers");
});

test("watchlist add, duplicate and stop", () => {
  const state = emptyState();
  assert.equal(addWatch(state, "Peddi").watch.id, 1);
  assert.equal(addWatch(state, " peddi ").existed, true);
  assert.ok(addWatch(state, "!!!").error);
  assert.equal(stopWatch(state, "1").name, "Peddi");
  assert.equal(stopWatch(state, "1"), null);
});

test("Telegram commands", () => {
  assert.deepEqual(parseCommand("Peddi"), { command: "watch", arg: "Peddi" });
  assert.deepEqual(parseCommand("/watch Peddi"), { command: "watch", arg: "Peddi" });
  assert.deepEqual(parseCommand("/stop@MplAlertsBot 3"), { command: "stop", arg: "3" });
  assert.equal(parseCommand("/start").command, "help");
});

test("health: broken after repeated failures, paused when blocked, and a recovery message", () => {
  const state = emptyState();
  for (let i = 1; i < BROKEN_AFTER; i += 1) assert.equal(recordFailure(state, "bms", new PageError("x"), NOW), null);
  assert.match(recordFailure(state, "bms", new PageError("x"), NOW), /BROKEN/);
  assert.match(recordSuccess(state, "bms", NOW), /working again/);
  assert.match(recordFailure(state, "district", new Blocked("HTTP 429", 429), NOW), /Pausing checks for 2 min/);
  assert.ok(Date.parse(state.health.district.blockedUntil) > NOW.getTime());
  assert.equal(recordFailure(state, "district", new Blocked("HTTP 429", 429), NOW), null, "one message per block");
});

test("the public status hides chat IDs and ignores timestamp-only changes", () => {
  const state = emptyState();
  addWatch(state, "Peddi", { by: "123456", now: NOW });
  const snapshot = publicState(state, NOW);
  assert.ok(!JSON.stringify(snapshot).includes("123456"));
  state.health.bms = { lastOkAt: NOW.toISOString(), failures: 0 };
  const a = stableKey(publicState(state, NOW));
  state.health.bms.lastOkAt = new Date(NOW.getTime() + 60_000).toISOString();
  assert.equal(stableKey(publicState(state, new Date(NOW.getTime() + 60_000))), a);
});

test("checker end to end with a fake browser: quiet baseline, then one alert when a theatre opens", async () => {
  const city = fixture("bms-city.json");
  const skmd = fixture("bms-data-SKMD-20261229.json");
  const district = fixture("district-data-SCM-2026-12-29.json");
  const html = (obj) => `<script>window.__INITIAL_STATE__ = ${JSON.stringify(obj)};</script>`;
  const emptyVenue = { ShowDatesArray: [], ShowDetails: [{ Date: "20261229", Event: [] }] };
  const requests = [];
  let raviKing = null;
  const browser = {
    async get(site, url, options = {}) {
      requests.push({ url, headers: options.headers || {} });
      if (site === "district") return { status: 200, html: JSON.stringify(district) };
      if (url.includes("/explore/movies-")) return { status: 200, html: html(city) };
      const code = url.match(/venueCode=([A-Z]+)/)[1];
      if (code === "RTDM" && raviKing) return { status: 200, html: JSON.stringify(raviKing) };
      return { status: 200, html: JSON.stringify(code === "SKMD" ? skmd : emptyVenue) };
    },
    async close() {}
  };
  const sent = [];
  const telegram = { enabled: true, isAllowed: () => true, send: async (chat, text) => { sent.push({ chat, text }); return true; }, broadcast: async (text) => { sent.push({ chat: "alerts", text }); return 1; } };
  let now = new Date("2026-12-29T03:00:00Z"); // 8:30 AM India, before the daily heartbeat
  const checker = new Checker({ browser, telegram, publisher: { publish: async () => false }, store: memoryStore(), clock: () => now, sleep: async () => {}, log: { info() {}, warn() {}, error() {} } });
  await checker.init();

  await checker.handleMessage({ chat: { id: 42 }, text: "King" });
  await checker.tick();
  assert.equal(sent.filter((m) => m.chat === "alerts").length, 0, "no alert for what was already open");
  assert.match(sent.find((m) => String(m.chat) === "42" && /open now/.test(m.text)).text, /📍 Sri Krishna: Tue 29 Dec/);
  assert.ok(requests.some((r) => r.url.includes("/api/v3/mobile/showtimes/byvenue?dateCode=20261229&venueCode=ASRM")), "BookMyShow theatres read from the small data address");
  const districtCall = requests.find((r) => r.url.includes("/gw/consumer/movies/v1/cinema/sessions") && r.url.includes("cinemaId=4903"));
  assert.ok(districtCall && /^\d{13}_\d{18}_[a-z0-9]{11}$/.test(districtCall.headers["x-guest-token"]), "District read with a guest token like its web page's");

  // Ravi adds King on 29 Dec; the next theatre sweep alerts once.
  raviKing = JSON.parse(JSON.stringify(skmd).replaceAll("Sree Krishna A/C", "Ravi Screen"));
  now = new Date(now.getTime() + 11 * 60_000);
  await checker.tick();
  const alerts = sent.filter((m) => m.chat === "alerts");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /📍 Ravi · Tue 29 Dec/);
  now = new Date(now.getTime() + 11 * 60_000);
  await checker.tick();
  assert.equal(sent.filter((m) => m.chat === "alerts").length, 1, "the same opening never alerts twice");
});

test("reads the sites' small data: BookMyShow theatre data and District cinema data", () => {
  const bms = parseBmsVenueData(fixture("bms-data-SKMD-20261229.json"), "SKMD");
  assert.equal(bms.date, "2026-12-29");
  assert.deepEqual(bms.openDates, ["20261229", "20261230", "20261231"]);
  assert.equal(bms.movies[0].versions[0].shows.length, 4);
  assert.deepEqual(parseBmsVenueData({ ShowDatesArray: [], ShowDetails: [] }, "SKMD").movies, [], "a theatre with nothing open");
  const sc = parseDistrictSessions(fixture("district-data-SCM-2026-12-29.json"), 4903, "2026-12-29");
  assert.deepEqual(sc.openDates, ["2026-12-29", "2026-12-30", "2026-12-31"]);
  assert.equal(sc.movies[0].title, "Avengers: Doomsday");
  assert.throws(() => parseJsonAnswer(403, ""), Blocked);
  assert.throws(() => parseJsonAnswer(200, "<html><title>Just a moment...</title>"), Blocked);
  assert.throws(() => parseJsonAnswer(200, "<html>oops</html>"), PageError);
});

test("base64 for GitHub keeps Telugu and emoji intact", () => {
  assert.equal(Buffer.from(base64("సిద్ధార్థ 🎟️ ok"), "base64").toString("utf8"), "సిద్ధార్థ 🎟️ ok");
});

test("a /check or new movie from Telegram survives into the next run (separate requests on Cloudflare)", async () => {
  const store = memoryStore();
  const telegram = { enabled: true, isAllowed: () => true, send: async () => true, broadcast: async () => 1 };
  const quiet = { info() {}, warn() {}, error() {} };
  const first = await new Checker({ browser: {}, telegram, publisher: { publish: async () => false }, store, log: quiet }).init();
  await first.handleMessage({ chat: { id: 7 }, text: "Peddi" });
  const second = await new Checker({ browser: {}, telegram, publisher: { publish: async () => false }, store, log: quiet }).init();
  assert.equal(second.state.pendingFull, true);
  assert.equal(second.state.watches[0].name, "Peddi");
});

test("Telegram and GitHub calls never call fetch as a method (Cloudflare Workers forbid it)", async () => {
  const { Telegram } = await import("../src/telegram.js");
  const { Publisher } = await import("../src/publish.js");
  const seen = [];
  function strictFetch(url) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    seen.push(String(url));
    return Promise.resolve(new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 }));
  }
  await new Telegram({ token: "t", fetchImpl: strictFetch }).send(1, "hi");
  await new Publisher({ token: "g", repo: "o/r", fetchImpl: strictFetch }).request("GET", "/x");
  assert.equal(seen.length, 2);
});

test("first match by name waits for a yes/no; yes locks the code, no silences it", async () => {
  const { confirmMatch } = await import("../src/watch.js");
  const state = emptyState();
  const { watch } = addWatch(state, "King", { now: NOW });
  finishBaseline(state);
  const telugu = venueScan("King", ["11:00 AM"]);
  const first = applyVenueScan(state, telugu, NOW);
  assert.equal(first[0].needsConfirm, true);
  assert.match(openingAlert(watch, first), /Confirm it's the right movie on the Alerts page/);
  assert.deepEqual(watch.pending.map((p) => [p.code, p.site]), [["ET00526667", "bookmyshow"]]);
  confirmMatch(state, watch.id, "ET00526667", true);
  assert.deepEqual(watch.pending, []);
  const later = applyVenueScan(state, venueScan("King", ["11:00 AM", "06:00 PM"]), NOW);
  assert.equal(later[0].needsConfirm, false, "after yes, the code is followed exactly");
  // A different "King" (another code) at another theatre: asked again; answering no silences it.
  const other = { ...venueScan("King", ["09:00 PM"], "2026-12-29", "RTDM") };
  other.movies[0].versions[0].code = "ET00999999";
  assert.equal(applyVenueScan(state, other, NOW)[0].needsConfirm, true);
  confirmMatch(state, watch.id, "ET00999999", false);
  assert.ok(!watch.openings["RTDM|2026-12-29"], "the wrong movie's opening is forgotten");
  assert.deepEqual(applyVenueScan(state, other, NOW), [], "a rejected code never alerts again");
});

test("an extra name matches a title the main name misses", async () => {
  const { addAlias } = await import("../src/watch.js");
  const state = emptyState();
  const { watch } = addWatch(state, "Peddi", { now: NOW });
  finishBaseline(state);
  assert.deepEqual(applyVenueScan(state, venueScan("Big Man", ["10:00 AM"]), NOW), []);
  addAlias(state, watch.id, "Big Man");
  assert.equal(applyVenueScan(state, venueScan("Big Man", ["10:00 AM"]), NOW).length, 1);
});

test("Alerts page API: reading is public, changes need the owner key", async () => {
  const { handleApi, sameKey } = await import("../src/api.js");
  const checker = await new Checker({ browser: {}, telegram: { enabled: false, broadcast: async () => 0, send: async () => true }, publisher: { publish: async () => false }, store: memoryStore(), log: { info() {}, warn() {}, error() {} } }).init();
  const call = (method, path, body, key = "secret-key") => handleApi(checker, { method, path, body: body ? JSON.stringify(body) : "", key, ownerKey: "secret-key", now: NOW });
  assert.equal((await call("GET", "/status", null, "")).status, 200);
  assert.equal((await call("POST", "/api/watches", { name: "Peddi" }, "wrong")).status, 401);
  assert.equal((await handleApi(checker, { method: "GET", path: "/api/check-key", key: "x", ownerKey: "" })).status, 503);
  const added = await call("POST", "/api/watches", { name: "Peddi" });
  assert.equal(added.status, 201);
  assert.equal(checker.state.pendingFull, true, "adding starts a full check");
  assert.equal((await call("POST", "/api/watches", { name: "peddi" })).body.existed, true);
  assert.equal((await call("POST", "/api/watches", { name: "!!" })).status, 400);
  assert.equal((await call("POST", "/api/watches/1/aliases", { name: "Big Man" })).status, 200);
  assert.deepEqual(checker.state.watches[0].aliases, ["Big Man"]);
  assert.equal((await call("POST", "/api/watches/1/confirm", { code: "ET1", yes: true })).status, 409, "nothing to answer yet");
  assert.equal((await call("DELETE", "/api/watches/1")).status, 200);
  assert.equal(checker.state.watches[0].active, false);
  assert.equal((await call("DELETE", "/api/watches/1")).status, 404);
  assert.ok(sameKey("abc", "abc") && !sameKey("abc", "abd") && !sameKey("ab", "abc") && !sameKey("", ""));
});

test("nothing is checked while the watchlist is empty", async () => {
  const requests = [];
  const checker = await new Checker({ browser: { get: async (site, url) => { requests.push(url); throw new Error("should not be called"); } }, telegram: { enabled: false, broadcast: async () => 0, send: async () => true }, publisher: { publish: async () => false }, store: memoryStore(), log: { info() {}, warn() {}, error() {} } }).init();
  await checker.tick();
  assert.deepEqual(requests, []);
});

test("a failed first check retries after a pause, not every minute", async () => {
  let now = new Date("2026-12-29T03:00:00Z");
  let fail = true;
  let calls = 0;
  const browser = { get: async () => { calls += 1; if (fail) throw new PageError("HTTP 0"); return { status: 200, html: "" }; } };
  const hour = 3_600_000;
  const timing = { ...TIMING, cityWaitingMs: hour, cityIdleMs: hour, bmsSweepMatchedMs: hour, bmsSweepWaitingMs: hour, districtActiveMs: hour, jitterMs: 0 };
  const checker = await new Checker({ browser, telegram: { enabled: false, broadcast: async () => 0, send: async () => true }, publisher: { publish: async () => false }, store: memoryStore(), timing, clock: () => now, sleep: async () => {}, log: { info() {}, warn() {}, error() {} } }).init();
  addWatch(checker.state, "Reality", { now });
  await checker.requestFullCheck();
  await checker.tick();
  const afterFirst = calls;
  assert.ok(checker.state.pendingFull && checker.state.fullRetryAt, "remembers to retry later");
  now = new Date(now.getTime() + 60_000);
  await checker.tick();
  assert.equal(calls, afterFirst, "no retry one minute later");
  now = new Date(now.getTime() + 5 * 60_000);
  await checker.tick();
  assert.ok(calls > afterFirst, "retries after the pause");
});

test("light sweeps: theatres read together, new dates always, only a few known dates refreshed per run", async () => {
  const skmd = fixture("bms-data-SKMD-20261229.json");
  const days = (codes) => codes.map((code) => ({ DateCode: code, isDisabled: false }));
  const answer = (dateCode, dates) => ({ ...skmd, ShowDatesArray: days(dates), ShowDetails: [{ ...skmd.ShowDetails[0], Date: dateCode }] });
  let dates = ["20261229", "20261230", "20261231"];
  const reads = [];
  let inFlight = 0;
  let most = 0;
  const browser = {
    async get(site, url) {
      inFlight += 1; most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      if (site === "district") return { status: 200, html: JSON.stringify(fixture("district-data-SCM-2026-12-29.json")) };
      const dateCode = url.match(/dateCode=(\d+)/)[1];
      reads.push(`${url.match(/venueCode=([A-Z]+)/)[1]}|${dateCode}`);
      return { status: 200, html: JSON.stringify(answer(dateCode, dates)) };
    },
    async close() {}
  };
  const telegram = { enabled: true, isAllowed: () => true, send: async () => true, broadcast: async () => 1 };
  let now = new Date("2026-12-29T05:00:00Z");
  const checker = new Checker({
    browser, telegram, publisher: { publish: async () => false }, store: memoryStore(), clock: () => now, sleep: async () => {},
    timing: { ...TIMING, useCityList: false, parallel: 5, extraDatesPerRun: 1, bmsSweepMatchedMs: 0, bmsSweepWaitingMs: 0, districtActiveMs: 0, dateRefreshMs: 60_000 },
    log: { info() {}, warn() {}, error() {} }
  });
  await checker.init();
  await checker.handleMessage({ chat: { id: 42 }, text: "King" });
  await checker.tick();
  assert.equal(reads.length, 15, "first check reads every open date (5 theatres × 3)");
  assert.ok(most >= 5, "theatres are read together");
  assert.ok(!reads.some((r) => r.includes("explore")), "no city page");

  reads.length = 0;
  now = new Date(now.getTime() + 2 * 60_000);
  dates = ["20261229", "20261230", "20261231", "20270101"];
  await checker.tick();
  const extra = reads.filter((r) => !r.endsWith("|20261229"));
  assert.equal(extra.filter((r) => r.endsWith("|20270101")).length, 5, "a newly opened date is read at every theatre");
  assert.equal(extra.length - 5, 1, "plus only one already-known date due for a refresh");
});

test("release date: reads only that date at each theatre and alerts once it opens there", async () => {
  const { setReleaseDate, checkReleaseDate } = await import("../src/watch.js");
  const skmd = fixture("bms-data-SKMD-20261229.json");
  const days = (codes) => codes.map((code) => ({ DateCode: code, isDisabled: false }));
  // BookMyShow answers a closed date with its nearest open date (29 Dec here).
  let openJan1 = new Set();
  const reads = [];
  const browser = {
    async get(site, url) {
      if (site === "district") {
        reads.push(`SCM|${url.match(/date=([\d-]+)/)[1]}`);
        return { status: 200, html: JSON.stringify({ serverTime: "x", meta: {}, data: { sessionDates: ["2026-12-29"] }, pageData: { sessions: [] } }) };
      }
      const code = url.match(/venueCode=([A-Z]+)/)[1];
      const dateCode = url.match(/dateCode=(\d+)/)[1];
      reads.push(`${code}|${dateCode}`);
      const shown = dateCode === "20270101" && openJan1.has(code) ? "20270101" : "20261229";
      const dates = openJan1.has(code) ? ["20261229", "20270101"] : ["20261229"];
      const body = JSON.stringify({ ...skmd, ShowDatesArray: days(dates), ShowDetails: [{ ...skmd.ShowDetails[0], Date: shown }] });
      return { status: 200, html: shown === "20270101" ? body.replaceAll('"ShowDateCode":"20261229"', '"ShowDateCode":"20270101"') : body };
    },
    async close() {}
  };
  const sent = [];
  const telegram = { enabled: true, isAllowed: () => true, send: async (chat, text) => { sent.push({ chat, text }); return true; }, broadcast: async (text) => { sent.push({ chat: "alerts", text }); return 1; } };
  let now = new Date("2026-12-29T02:00:00Z"); // 7:30 AM India, before the daily heartbeat
  const checker = new Checker({
    browser, telegram, publisher: { publish: async () => false }, store: memoryStore(), clock: () => now, sleep: async () => {},
    timing: { ...TIMING, useCityList: false, parallel: 6, bmsSweepMatchedMs: 0, bmsSweepWaitingMs: 0, districtActiveMs: 0 },
    log: { info() {}, warn() {}, error() {} }
  });
  await checker.init();
  assert.equal(checkReleaseDate("2026-12-28", now).error, "That date has already passed.");
  assert.equal(checkReleaseDate("2027-02-30", now).error, "Use a date like 2027-01-01.");
  await checker.handleMessage({ chat: { id: 42 }, text: "King" });
  const watch = checker.state.watches[0];
  assert.ok(setReleaseDate(checker.state, watch.id, "2027-01-01", now).changed);
  await checker.tick();
  assert.deepEqual([...new Set(reads)].sort(), ["ASRM|20270101", "MSDR|20270101", "RTDM|20270101", "SCM|2027-01-01", "SKMD|20270101", "SUTD|20270101"], "just the release date, at all 6 theatres");
  assert.equal(Object.keys(watch.openings).length, 0, "29 Dec shows (the nearest open date) don't count");
  assert.match(sent.find((m) => /not open yet/.test(m.text)).text, /not open yet for Fri 1 Jan/);

  openJan1 = new Set(["RTDM"]);
  now = new Date(now.getTime() + 3 * 60_000);
  await checker.tick();
  const alerts = sent.filter((m) => m.chat === "alerts");
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /📍 Ravi · Fri 1 Jan/);
  // Clearing the date goes back to every date.
  setReleaseDate(checker.state, watch.id, "", now);
  assert.equal(checker.releaseDates(), null);
});

test("keep watching: off stops after the first confirmed theatre; on keeps going until all 6 are open", async () => {
  const { addWatch, finishWatches, normalizeState } = await import("../src/watch.js");
  const now = new Date("2026-12-29T05:00:00Z");
  const opening = (venueCode, code = "ET1") => ({ venueCode, date: "2027-01-01", title: "Mysaa", times: ["10:00 AM"], versions: [{ code, shows: [] }] });
  const state = normalizeState(null);
  const first = addWatch(state, "Mysaa", { now }).watch;
  const keep = addWatch(state, "Peddi", { now, keepWatching: true }).watch;
  for (const watch of [first, keep]) { watch.baselined = true; watch.confirmed = [{ code: "ET1" }]; }
  // A match by name only (code not confirmed) never stops a watch.
  first.openings["RTDM|2027-01-01"] = opening("RTDM", "ET9");
  assert.deepEqual(finishWatches(state, now), []);
  first.openings["RTDM|2027-01-01"] = opening("RTDM");
  keep.openings["RTDM|2027-01-01"] = opening("RTDM");
  const done = finishWatches(state, now);
  assert.deepEqual(done.map((item) => [item.watch.name, item.reason]), [["Mysaa", "first"]]);
  assert.equal(keep.active, true, "keep watching stays on after one theatre");
  for (const code of ["SKMD", "ASRM", "MSDR", "SUTD", "SCM"]) keep.openings[`${code}|2027-01-01`] = opening(code);
  assert.deepEqual(finishWatches(state, now).map((item) => item.reason), ["all"]);
  // Movies added before this option keep watching.
  assert.equal(normalizeState({ watches: [{ id: 1, name: "Old", active: true }] }).watches[0].keepWatching, true);
});

test("any movie on a date: alerts each movie that opens that date at any theatre", async () => {
  const { addWatch, applyVenueScan, finishBaseline, finishWatches, normalizeState } = await import("../src/watch.js");
  const { openingAlert } = await import("../src/messages.js");
  let now = new Date("2026-12-29T05:00:00Z");
  const state = normalizeState(null);
  const watch = addWatch(state, "", { now, anyMovie: true, releaseDate: "2027-01-01" }).watch;
  assert.equal(watch.anyMovie, true);
  assert.equal(addWatch(state, "", { now, anyMovie: true }).error, "Pick the date to watch.");
  const movie = (title, code) => ({ title, code, versions: [{ code, language: "Telugu", format: "2D", shows: [{ time: "10:00 AM" }] }] });
  const scan = (venueCode, movies, date = "2027-01-01") => ({ venueCode, date, dateCode: date.replaceAll("-", ""), openDates: [], movies });
  // Already open at the first check: quiet.
  assert.deepEqual(applyVenueScan(state, scan("RTDM", [movie("Mysaa", "ET1")]), now), []);
  finishBaseline(state);
  // Another date never counts.
  assert.deepEqual(applyVenueScan(state, scan("RTDM", [movie("Other", "ET7")], "2026-12-31"), now), []);
  // A second movie at the same theatre, and a movie at another theatre, both alert.
  const events = [
    ...applyVenueScan(state, scan("RTDM", [movie("Mysaa", "ET1"), movie("VISA", "ET2")]), now),
    ...applyVenueScan(state, scan("SCM", [movie("Mysaa", "ET1")]), now)
  ];
  assert.deepEqual(events.map((event) => [event.title, event.venueCode, event.kind]), [["VISA", "RTDM", "opened"], ["Mysaa", "SCM", "opened"]]);
  const text = openingAlert(watch, events);
  assert.match(text, /^🎟️ New bookings for Fri 1 Jan in Madanapalle/);
  assert.match(text, /🎬 VISA\n📍 Ravi · Fri 1 Jan/);
  // It never stops for openings, only once the date has passed.
  assert.deepEqual(finishWatches(state, now), []);
  now = new Date("2027-01-02T05:00:00Z");
  assert.deepEqual(finishWatches(state, now).map((item) => item.reason), ["date_passed"]);
});

test("District seats left in the alert, with a Book on District button", async () => {
  const { openingAlert, bookingButtons } = await import("../src/messages.js");
  const data = {
    serverTime: "x", meta: { movies: [{ id: "OBEP3G", name: "Reality" }] }, data: { sessionDates: ["2027-01-01"] },
    pageData: { sessions: [{
      sid: "35480__1", mid: "OBEP3G", showDate: "2027-01-01", showTimeText: "11:00 AM", lang: "Telugu", scrnFmt: "2D", audi: "SP SAI CHITRA",
      areas: [
        { label: "RESERVED CL (3D CHARGES INCLUSIVE)", sAvail: 298, sTotal: 317, price: 135 },
        { label: "FIRST CL", sAvail: 107, sTotal: 107, price: 114 }
      ]
    }] }
  };
  const scan = parseDistrictSessions(data, 4903, "2027-01-01");
  assert.deepEqual(scan.movies[0].versions[0].shows[0].seats[0], { label: "RESERVED CL", avail: 298, total: 317, price: 135 });
  const version = scan.movies[0].versions[0];
  const event = { kind: "opened", venueCode: "SCM", date: "2027-01-01", title: "Reality", times: ["11:00 AM"], versions: [version] };
  const text = openingAlert({ name: "Reality" }, [event]);
  assert.match(text, /💺 Seats left\n11:00 AM Telugu 2D: RESERVED CL 298, FIRST CL 107/);
  assert.doesNotMatch(text, /👉/, "the link is in the button");
  const buttons = bookingButtons([event]);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].text, "🎟️ Book on District");
  assert.match(buttons[0].url, /^https:\/\/www\.district\.in\/movies\/sai-chitra.*fromdate=2027-01-01/);
  // BookMyShow alerts stay as they were: link in the text, no button.
  const bms = { ...event, venueCode: "RTDM", versions: [{ code: "ET1", language: "Telugu", format: "2D", shows: [{ time: "11:00 AM", sessionId: "9" }] }] };
  assert.match(openingAlert({ name: "Reality" }, [bms]), /👉 https:\/\/in\.bookmyshow\.com/);
  assert.deepEqual(bookingButtons([bms]), []);
});

test("Telegram link buttons go on the message", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return new Response(JSON.stringify({ ok: true, result: {} })); };
  const { Telegram } = await import("../src/telegram.js");
  const telegram = new Telegram({ token: "t", alertChatIds: ["1"], fetchImpl });
  await telegram.broadcast("hi", { buttons: [{ text: "🎟️ Book on District", url: "https://www.district.in/x" }] });
  assert.deepEqual(calls[0].reply_markup, { inline_keyboard: [[{ text: "🎟️ Book on District", url: "https://www.district.in/x" }]] });
});
