import assert from "node:assert/strict";
import test from "node:test";
import {
  EFFECTIVE_SHOWS_CTE,
  EFFECTIVE_SCHEDULES_CTE,
  BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS,
  BOOKMYSHOW_VENUE_CODES,
  LOW_COUNT_POLICY_FROM,
  SAI_CHITRA_MINIMUM_REPORTABLE_SEATS,
  SERVER_COLLECTION_FROM,
  lowCountAdjustment,
  usesServerCollection
} from "../src/source-policy.js";

test("uses Chrome through 3 December and server collection from 4 December", () => {
  assert.equal(SERVER_COLLECTION_FROM, "2026-12-04");
  assert.equal(usesServerCollection("2026-12-03"), false);
  assert.equal(usesServerCollection("2026-12-04"), true);
  assert.equal(usesServerCollection("2026-12-05"), true);
});

test("effective reporting rows never mix the two sources on the same date", () => {
  assert.match(EFFECTIVE_SHOWS_CTE, /shows\.show_date<'2026-12-04'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.show_date>='2026-12-04'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.phase='final'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.is_current=1 OR server_snapshots\.id IS NOT NULL/);
  assert.match(EFFECTIVE_SHOWS_CTE, /latest\.is_current=1[\s\S]*latest_snapshot\.phase='final'/);
});

test("effective schedule lookups use the same cutover without snapshot joins", () => {
  assert.match(EFFECTIVE_SCHEDULES_CTE, /shows\.show_date<'2026-12-04'/);
  assert.match(EFFECTIVE_SCHEDULES_CTE, /server_shows\.show_date>='2026-12-04'/);
  assert.match(EFFECTIVE_SCHEDULES_CTE, /server_shows\.is_current=1[\s\S]*retained_snapshot\.phase='final'/);
});

test("Sai Chitra low-count policy is shared by dashboard, reports and notifications", () => {
  assert.equal(SAI_CHITRA_MINIMUM_REPORTABLE_SEATS, 25);
  assert.equal(lowCountAdjustment("SCM", 19, "2026-08-21"), "sai-chitra-under-25");
  assert.equal(lowCountAdjustment("SCM", 25, "2026-08-21"), null);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.venue_code='SCM'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.sold<25/);
});

test("BookMyShow low-count policy is shared by dashboard, reports and notifications", () => {
  assert.equal(BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS, 6);
  assert.deepEqual(BOOKMYSHOW_VENUE_CODES, ["SKMD", "RTDM", "ASRM", "MSDR", "SUTD"]);
  assert.equal(lowCountAdjustment("RTDM", 5, "2026-08-21"), "bookmyshow-under-6");
  assert.equal(lowCountAdjustment("SUTD", 1, "2026-08-21"), "bookmyshow-under-6");
  assert.equal(lowCountAdjustment("SKMD", 6, "2026-08-21"), null);
  assert.equal(lowCountAdjustment("SCM", 5, "2026-08-21"), "sai-chitra-under-25");
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.venue_code IN \('SKMD','RTDM','ASRM','MSDR','SUTD'\)/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.sold<6/);
});

test("historical collector rows use the low-count policy from launch day", () => {
  assert.equal(LOW_COUNT_POLICY_FROM, "2026-08-21");
  assert.equal(lowCountAdjustment("SCM", 19, "2026-08-20"), null);
  assert.equal(lowCountAdjustment("SCM", 19, "2026-08-21"), "sai-chitra-under-25");
  assert.match(EFFECTIVE_SHOWS_CTE, /shows\.show_date>='2026-08-21'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /shows\.venue_code='SCM'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /snapshots\.sold<25/);
  assert.match(EFFECTIVE_SHOWS_CTE, /shows\.venue_code IN \('SKMD','RTDM','ASRM','MSDR','SUTD'\)/);
  assert.match(EFFECTIVE_SHOWS_CTE, /snapshots\.sold<6/);
});
