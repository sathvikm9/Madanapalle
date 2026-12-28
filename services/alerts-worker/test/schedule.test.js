import assert from "node:assert/strict";
import test from "node:test";
import { LIMITS, gapMs, isQuiet, planRun, recordRun } from "../src/schedule.js";

const ist = (text) => new Date(`${text}+05:30`);

test("rest hours: no runs from 12:00 AM to 6:30 AM India time, even when a check is asked for", () => {
  assert.equal(isQuiet(ist("2026-12-29T00:00:00")), true);
  assert.equal(isQuiet(ist("2026-12-29T06:29:00")), true);
  assert.equal(isQuiet(ist("2026-12-29T06:30:00")), false);
  assert.equal(isQuiet(ist("2026-12-29T23:59:00")), false);
  const plan = planRun(null, ist("2026-12-29T03:00:00"), { wanted: true });
  assert.equal(plan.run, false);
  assert.equal(plan.reason, "quiet_hours");
  assert.equal(plan.schedule.nextAt, ist("2026-12-29T06:30:00").toISOString());
});

test("spreads the free daily browser time over the active day", () => {
  // At 6:30 AM with a fresh day and ~2.5 s runs: 500 s / 2.5 s = 200 runs over 17.5 h ≈ every 5.25 min.
  const morning = ist("2026-12-29T06:30:00");
  const gap = gapMs({ usedMs: 0, avgRunMs: 2_500 }, morning);
  assert.ok(gap > 5 * 60_000 && gap < 5.5 * 60_000, `${gap}`);
  // Slower runs mean fewer, wider-spaced runs; never more often than every 2 minutes.
  assert.ok(gapMs({ usedMs: 0, avgRunMs: 6_000 }, morning) > gap);
  assert.equal(gapMs({ usedMs: 0, avgRunMs: 600 }, morning), LIMITS.minGapMs);
});

test("runs when the gap has passed, records time, and stops when the day's time is used", () => {
  let now = ist("2026-12-29T10:00:00");
  let plan = planRun(null, now);
  assert.equal(plan.run, true);
  let schedule = recordRun(plan.schedule, now, 3_000);
  assert.equal(schedule.usedMs, 3_000);
  now = new Date(now.getTime() + 60_000);
  plan = planRun(schedule, now);
  assert.equal(plan.run, false);
  assert.equal(plan.reason, "waiting");
  // A movie just added runs straight away from the reserve.
  assert.equal(planRun(schedule, now, { wanted: true }).run, true);
  // Plan used: scheduled runs stop, an asked-for check still fits the reserve.
  schedule = { ...schedule, usedMs: LIMITS.planMs - 1_000 };
  assert.equal(planRun(schedule, new Date(now.getTime() + 3_600_000)).reason, "daily_plan_used");
  assert.equal(planRun(schedule, now, { wanted: true }).run, true);
  schedule = { ...schedule, usedMs: LIMITS.stopMs };
  assert.equal(planRun(schedule, now, { wanted: true }).reason, "daily_browser_time_used");
});

test("Cloudflare's new day (5:30 AM India time) starts a fresh count; refused for the day stops until then", () => {
  const evening = ist("2026-12-29T22:00:00");
  let schedule = recordRun(null, evening, 2_000, { outOfTime: true });
  assert.equal(planRun(schedule, new Date(evening.getTime() + 10 * 60_000), { wanted: true }).reason, "out_of_browser_time");
  const nextMorning = ist("2026-12-30T07:00:00");
  const plan = planRun(schedule, nextMorning);
  assert.equal(plan.run, true);
  assert.equal(plan.schedule.usedMs, 0);
  assert.equal(plan.schedule.avgRunMs, schedule.avgRunMs, "keeps the measured run time");
});
