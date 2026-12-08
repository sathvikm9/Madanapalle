import assert from "node:assert/strict";
import test from "node:test";
import {
  EFFECTIVE_SHOWS_CTE,
  BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS,
  BOOKMYSHOW_VENUE_CODES,
  SAI_CHITRA_MINIMUM_REPORTABLE_SEATS,
  SERVER_COLLECTION_FROM,
  serverLowCountAdjustment,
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
  assert.doesNotMatch(EFFECTIVE_SHOWS_CTE, /server_shows\.is_current=1/);
});

test("Sai Chitra low-count policy is shared by dashboard, reports and notifications", () => {
  assert.equal(SAI_CHITRA_MINIMUM_REPORTABLE_SEATS, 25);
  assert.equal(serverLowCountAdjustment("SCM", 19), "sai-chitra-under-25");
  assert.equal(serverLowCountAdjustment("SCM", 25), null);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.venue_code='SCM'/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.sold<25/);
});

test("BookMyShow low-count policy is shared by dashboard, reports and notifications", () => {
  assert.equal(BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS, 6);
  assert.deepEqual(BOOKMYSHOW_VENUE_CODES, ["SKMD", "RTDM", "ASRM", "MSDR", "SUTD"]);
  assert.equal(serverLowCountAdjustment("RTDM", 5), "bookmyshow-under-6");
  assert.equal(serverLowCountAdjustment("SUTD", 1), "bookmyshow-under-6");
  assert.equal(serverLowCountAdjustment("SKMD", 6), null);
  assert.equal(serverLowCountAdjustment("SCM", 5), "sai-chitra-under-25");
  assert.match(EFFECTIVE_SHOWS_CTE, /server_shows\.venue_code IN \('SKMD','RTDM','ASRM','MSDR','SUTD'\)/);
  assert.match(EFFECTIVE_SHOWS_CTE, /server_snapshots\.sold<6/);
});
