import assert from "node:assert/strict";
import test from "node:test";
import { addMovie, describeHealth, isAlertsPath, loadAlertsStatus } from "./alerts.js";

test("the Alerts tab has its own address under the site base", () => {
  assert.equal(isAlertsPath("/Madanapalle/Alerts", "/Madanapalle/"), true);
  assert.equal(isAlertsPath("/Madanapalle/Alerts/", "/Madanapalle/"), true);
  assert.equal(isAlertsPath("/Madanapalle/", "/Madanapalle/"), false);
  assert.equal(isAlertsPath("/Alerts", "/"), true);
});

test("alerts health wording", () => {
  const now = Date.parse("2026-12-29T06:00:00Z");
  assert.equal(describeHealth(undefined, now).tone, "idle");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T05:50:00Z", failures: 0 }, now).tone, "ok");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T01:00:00Z", failures: 0 }, now).tone, "warn", "stale checker");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T05:50:00Z", failures: 6, broken: true }, now).tone, "bad");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T05:50:00Z", blockedUntil: "2026-12-29T06:10:00Z" }, now).tone, "warn");
});

test("reads live status from the alerts service, and falls back to the saved GitHub copy", async () => {
  const sha = "a".repeat(40);
  const live = async (url) => (url.includes("workers.dev") ? new Response(JSON.stringify({ watches: [] }), { status: 200 }) : new Response("", { status: 500 }));
  assert.deepEqual(await loadAlertsStatus(live), { watches: [], live: true });
  const calls = [];
  const down = async (url) => {
    calls.push(url);
    if (url.includes("workers.dev")) throw new TypeError("offline");
    if (url.includes("api.github.com")) return new Response(sha, { status: 200 });
    return new Response(JSON.stringify({ watches: [] }), { status: 200 });
  };
  assert.deepEqual(await loadAlertsStatus(down), { watches: [], live: false });
  assert.ok(calls.some((url) => url.includes(`/${sha}/alerts/state.json`)));
  const nothing = async (url) => (url.includes("workers.dev") ? Promise.reject(new TypeError("offline")) : new Response("", { status: 404 }));
  assert.equal(await loadAlertsStatus(nothing), null);
});

test("owner-key actions send the key and report the service's message on failure", async () => {
  const seen = [];
  const ok = async (url, init) => { seen.push([url, init.method, init.headers.authorization, init.body]); return new Response(JSON.stringify({ state: { watches: [] } }), { status: 201 }); };
  await addMovie("k1", "Peddi", { releaseDate: "2027-01-01", keepWatching: true }, ok);
  assert.deepEqual(seen[0], ["https://mpl-alerts.mpl-alerts.workers.dev/api/watches", "POST", "Bearer k1", JSON.stringify({ name: "Peddi", keepWatching: true, releaseDate: "2027-01-01" })]);
  const wrong = async () => new Response(JSON.stringify({ message: "That owner key isn't right." }), { status: 401 });
  await assert.rejects(addMovie("bad", "Peddi", {}, wrong), (error) => error.status === 401 && /owner key/.test(error.message));
});

test("describes the check plan: rest hours, how often, and the day's free browser time", async () => {
  const { describeSchedule } = await import("./alerts.js");
  const at = (text) => Date.parse(`${text}+05:30`);
  assert.equal(describeSchedule(null), null);
  assert.match(describeSchedule({ usedMs: 0 }, at("2026-12-29T02:00:00")).text, /Resting until 6:30 AM/);
  const day = describeSchedule({ usedMs: 150_000, gapMinutes: 5.3 }, at("2026-12-29T14:00:00"));
  assert.equal(day.text, "Checking every 5.5 min or so, until midnight India time. Free browser time used today: 2.5 of 10 min.");
  assert.match(describeSchedule({ usedMs: 570_000, reason: "daily_browser_time_used" }, at("2026-12-29T22:00:00")).text, /used up, so checks start again at 6:30 AM/);
});
