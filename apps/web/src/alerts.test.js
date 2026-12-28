import assert from "node:assert/strict";
import test from "node:test";
import { describeHealth, isAlertsPath, loadAlertsStatus } from "./alerts.js";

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
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T03:00:00Z", failures: 0 }, now).tone, "warn", "stale checker");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T05:50:00Z", failures: 6, broken: true }, now).tone, "bad");
  assert.equal(describeHealth({ lastOkAt: "2026-12-29T05:50:00Z", blockedUntil: "2026-12-29T06:10:00Z" }, now).tone, "warn");
});

test("reads the status at the branch's latest commit, and treats a missing branch as not set up", async () => {
  const sha = "a".repeat(40);
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    if (url.includes("api.github.com")) return new Response(sha, { status: 200 });
    return new Response(JSON.stringify({ watches: [] }), { status: 200 });
  };
  assert.deepEqual(await loadAlertsStatus(fake), { watches: [] });
  assert.ok(calls[1].includes(`/${sha}/alerts/state.json`));
  assert.equal(await loadAlertsStatus(async () => new Response("", { status: 404 })), null);
});
