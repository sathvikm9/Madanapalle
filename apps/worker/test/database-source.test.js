import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { dashboardServerShowRow, dashboardSnapshotFromRow, recordCaptureEvent } from "../src/database.js";

const databaseUrl = new URL("../src/database.js", import.meta.url);

test("finalizing a protected backup preserves the last failed-final diagnostic", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");
  const start = source.indexOf("export async function finalizeExpiredShows");
  const end = source.indexOf("export async function dashboardData", start);
  const finalize = source.slice(start, end);

  assert.match(finalize, /THEN last_error ELSE COALESCE\(last_error, 'No successful capture before cutoff'\)/);
  assert.doesNotMatch(finalize, /THEN NULL ELSE COALESCE\(last_error/);
});

test("movie run labels derive their first show from the effective reporting source", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");
  const start = source.indexOf("async function firstTrackedStartByMovie");
  const end = source.indexOf("async function releaseDateByMovie", start);
  const lookup = source.slice(start, end);

  assert.match(lookup, /EFFECTIVE_SCHEDULES_CTE/);
  assert.match(lookup, /FROM effective_schedules/);
  assert.doesNotMatch(lookup, /FROM shows\s/);
});

test("daily dashboard prefers a verified server final and accepts zero unavailable seats", () => {
  const snapshot = dashboardSnapshotFromRow({
    snapshot_id: 10,
    captured_at: "2026-12-04T05:49:10.000Z",
    capacity: 271,
    available: 250,
    sold: 21,
    unknown: 0,
    collection_paise: 210_000,
    occupancy_percent: 7.75,
    categories_json: "[]",
    source: "local-chrome-extension",
    is_final: 1,
    server_snapshot_id: 20,
    server_captured_at: "2026-12-04T05:49:40.000Z",
    server_capacity: 271,
    server_available: 271,
    server_sold: 0,
    server_unknown: 0,
    server_collection_paise: 0,
    server_occupancy_percent: 0,
    server_categories_json: "[]",
    server_source: "bookmyshow-server-testing"
  }, true);

  assert.equal(snapshot.id, "20");
  assert.equal(snapshot.dataOrigin, "server");
  assert.equal(snapshot.sold, 0);
  assert.equal(snapshot.available, 271);
  assert.equal(snapshot.collectionPaise, 0);
  assert.equal(snapshot.isFinal, true);
});

test("daily dashboard never substitutes collector data after the server cutover", () => {
  const snapshot = dashboardSnapshotFromRow({
    snapshot_id: 10,
    captured_at: "2026-12-04T05:49:10.000Z",
    capacity: 271,
    available: 250,
    sold: 21,
    unknown: 0,
    collection_paise: 210_000,
    occupancy_percent: 7.75,
    categories_json: "[]",
    source: "local-chrome-extension",
    is_final: 1,
    server_snapshot_id: null
  }, true);

  assert.equal(snapshot, null);
});

test("Sai Chitra server counts below 25 retain raw evidence but report zero everywhere", () => {
  const snapshot = dashboardSnapshotFromRow({
    venue_code: "SCM",
    server_snapshot_id: 244,
    server_captured_at: "2026-12-08T05:44:33.959Z",
    server_capacity: 424,
    server_available: 405,
    server_sold: 19,
    server_unknown: 0,
    server_collection_paise: 190_000,
    server_occupancy_percent: 4.48,
    server_categories_json: JSON.stringify([
      { name: "FIRST CL", capacity: 107, available: 107, sold: 0, unknown: 0, collectionPaise: 0 },
      { name: "RESERVED CL", capacity: 317, available: 298, sold: 19, unknown: 0, collectionPaise: 190_000 }
    ]),
    server_source: "district-server-testing-seat-map"
  }, true);

  assert.equal(snapshot.sold, 0);
  assert.equal(snapshot.available, 424);
  assert.equal(snapshot.collectionPaise, 0);
  assert.equal(snapshot.occupancyPercent, 0);
  assert.equal(snapshot.rawSold, 19);
  assert.equal(snapshot.rawCollectionPaise, 190_000);
  assert.equal(snapshot.adjustmentReason, "sai-chitra-under-25");
  assert.deepEqual(snapshot.categories.map((category) => [category.available, category.sold, category.collectionPaise]), [
    [107, 0, 0],
    [317, 0, 0]
  ]);
});

test("Sai Chitra server counts of exactly 25 remain reportable", () => {
  const snapshot = dashboardSnapshotFromRow({
    venue_code: "SCM",
    server_snapshot_id: 245,
    server_capacity: 424,
    server_available: 399,
    server_sold: 25,
    server_unknown: 0,
    server_collection_paise: 250_000,
    server_occupancy_percent: 5.9,
    server_categories_json: "[]",
    server_source: "district-server-testing-seat-map"
  }, true);

  assert.equal(snapshot.sold, 25);
  assert.equal(snapshot.collectionPaise, 250_000);
  assert.equal(snapshot.adjustmentReason, undefined);
});

test("BookMyShow server counts below 6 retain raw evidence but report zero", () => {
  const snapshot = dashboardSnapshotFromRow({
    venue_code: "RTDM",
    server_snapshot_id: 246,
    server_capacity: 720,
    server_available: 715,
    server_sold: 5,
    server_unknown: 0,
    server_collection_paise: 49_500,
    server_occupancy_percent: 0.69,
    server_categories_json: JSON.stringify([
      { name: "RESERVED", capacity: 720, available: 715, sold: 5, unknown: 0, collectionPaise: 49_500 }
    ]),
    server_source: "bookmyshow-server-testing"
  }, true);

  assert.equal(snapshot.sold, 0);
  assert.equal(snapshot.collectionPaise, 0);
  assert.equal(snapshot.rawSold, 5);
  assert.equal(snapshot.adjustmentReason, "bookmyshow-under-6");
});

test("BookMyShow server counts of exactly 6 remain reportable", () => {
  const snapshot = dashboardSnapshotFromRow({
    venue_code: "SKMD",
    server_snapshot_id: 247,
    server_capacity: 657,
    server_available: 651,
    server_sold: 6,
    server_unknown: 0,
    server_collection_paise: 47_400,
    server_occupancy_percent: 0.91,
    server_categories_json: "[]",
    server_source: "bookmyshow-server-testing"
  }, true);

  assert.equal(snapshot.sold, 6);
  assert.equal(snapshot.collectionPaise, 47_400);
  assert.equal(snapshot.adjustmentReason, undefined);
});

test("historical Chrome captures follow the same Sai Chitra low-count rule", () => {
  const snapshot = dashboardSnapshotFromRow({
    show_date: "2026-10-05",
    venue_code: "SCM",
    snapshot_id: 248,
    captured_at: "2026-10-05T12:14:33.000Z",
    capacity: 424,
    available: 400,
    sold: 24,
    unknown: 0,
    collection_paise: 240_000,
    occupancy_percent: 5.66,
    categories_json: JSON.stringify([
      { name: "RESERVED CL", capacity: 317, available: 293, sold: 24, unknown: 0, collectionPaise: 240_000 }
    ]),
    source: "local-chrome-extension",
    is_final: 1
  }, false);

  assert.equal(snapshot.dataOrigin, "collector");
  assert.equal(snapshot.sold, 0);
  assert.equal(snapshot.collectionPaise, 0);
  assert.equal(snapshot.rawSold, 24);
  assert.equal(snapshot.adjustmentReason, "sai-chitra-under-25");
});

test("historical Chrome captures follow the same BookMyShow low-count rule", () => {
  const snapshot = dashboardSnapshotFromRow({
    show_date: "2026-09-23",
    venue_code: "RTDM",
    snapshot_id: 249,
    capacity: 720,
    available: 719,
    sold: 1,
    unknown: 0,
    collection_paise: 10_000,
    occupancy_percent: 0.14,
    categories_json: "[]",
    source: "local-chrome-extension",
    is_final: 1
  }, false);

  assert.equal(snapshot.sold, 0);
  assert.equal(snapshot.collectionPaise, 0);
  assert.equal(snapshot.rawSold, 1);
  assert.equal(snapshot.adjustmentReason, "bookmyshow-under-6");
});

test("captures before the 21 August launch remain untouched", () => {
  const snapshot = dashboardSnapshotFromRow({
    show_date: "2026-08-20",
    venue_code: "SCM",
    snapshot_id: 250,
    capacity: 424,
    available: 405,
    sold: 19,
    unknown: 0,
    collection_paise: 190_000,
    occupancy_percent: 4.48,
    categories_json: "[]",
    source: "local-chrome-extension",
    is_final: 1
  }, false);

  assert.equal(snapshot.sold, 19);
  assert.equal(snapshot.adjustmentReason, undefined);
});

test("daily dashboard promotes a show discovered only by the server", () => {
  const row = dashboardServerShowRow({
    id: 735,
    final_capture_at: "2026-12-04T12:50:00.000Z",
    server_due_at: "2026-12-04T12:50:00.000Z",
    server_job_status: "pending",
    server_job_attempts: 0,
    server_snapshot_id: null
  });

  assert.equal(row.dashboard_id, "server:735");
  assert.equal(row.is_current, 1);
  assert.equal(row.status, "scheduled");
  assert.equal(row.capture_at, "2026-12-04T12:50:00.000Z");
});

test("server-first dashboard does not retain unmatched Chrome-only rows", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");
  assert.match(source, /filter\(\(row\) => row\.server_due_at \|\| row\.server_snapshot_id\)/);
  assert.match(source, /candidate\.is_current=1[\s\S]*candidate_snapshot\.phase='final'/);
  assert.match(source, /server_shows\.is_current=1 OR server_snapshots\.id IS NOT NULL/);
  assert.match(source, /latest\.is_current=1[\s\S]*latest_snapshot\.phase='final'/);
});

test("discovery pairs a delayed shifted show with its removed predecessor", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");
  const start = source.indexOf("export async function reconcileDiscovery");
  const end = source.indexOf("export async function currentShow", start);
  const reconcile = source.slice(start, end);

  assert.match(reconcile, /previous\.status='removed'/);
  assert.match(reconcile, /replacement\.previous_show_id=previous\.id/);
  assert.match(reconcile, /const delayed = classifyScheduleChanges/);
  assert.match(reconcile, /replaced: \[\.\.\.classified\.replaced, \.\.\.delayed\.replaced\]/);
  assert.match(reconcile, /DELETE FROM schedule_events[\s\S]*event_type='removed'[\s\S]*previous_show_id=\?/);
});

test("schedule push waits for a matched replacement instead of notifying on removal", () => {
  const database = fs.readFileSync(databaseUrl, "utf8");
  const start = database.indexOf("export async function reconcileDiscovery");
  const end = database.indexOf("export async function currentShow", start);
  const discovery = database.slice(start, end);

  assert.match(discovery, /event_type, show_date, venue_code, payload_json/);
  assert.match(discovery, /VALUES \(\?, 'schedule_change'/);
  assert.match(discovery, /for \(const change of changes\.replaced\)/);
  const removedStart = discovery.indexOf("for (const removed of changes.removed)");
  assert.doesNotMatch(discovery.slice(removedStart), /'schedule_change'/);
});

test("schedule audit exposes both sides of a shifted showtime", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");

  assert.match(source, /previous\.show_time_label AS previous_show_time/);
  assert.match(source, /next_show\.show_time_label AS next_show_time/);
  assert.match(source, /events\.event_type IN \('replaced','removed','added'\)/);
  assert.match(source, /reconcileHistoricalScheduleChanges/);
  assert.match(source, /previousShowTime: event\.previous_show_time/);
  assert.match(source, /nextShowTime: event\.next_show_time/);
});

test("the Worker finalizes shows and checks server completeness before notifications", () => {
  const source = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(source, /await finalizeExpiredShows\(env\.DB\);[\s\S]*await runEndOfDayCompletenessCheck\(env\.DB\);[\s\S]*await dispatchNotifications\(env\.DB, env\);/);
  assert.doesNotMatch(source, /evaluateCollectorHealth\(env\.DB\)/);
  assert.match(source, /\/api\/notifications\/subscriptions/);
  assert.match(source, /\/api\/notifications\/receipts/);
  assert.match(source, /\/api\/installations/);
  assert.match(source, /\/api\/adoption/);
  assert.match(source, /\/api\/agent\/heartbeat/);
  assert.match(source, /\/api\/collector-status/);
});

test("failed captures enqueue idempotent initial and final alert events", () => {
  const database = fs.readFileSync(databaseUrl, "utf8");
  const worker = fs.readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  const start = database.indexOf("export async function recordCaptureEvent");
  const end = database.indexOf("export async function finalizeExpiredShows", start);
  const captureEvents = database.slice(start, end);

  assert.match(captureEvents, /capture-alert:\$\{show\.id\}:\$\{event\.alertPhase\}/);
  assert.match(captureEvents, /'capture_alert'/);
  assert.match(captureEvents, /cutoffAt \+ 65_000/);
  assert.match(captureEvents, /venue\?\.platform === "bookmyshow"/);
  assert.match(worker, /alertPhase must be initial or final for a failed capture/);
  assert.match(worker, /Capture failure notification dispatch failed/);
});

test("BookMyShow final alerts wait until its recovery grace period has ended", async () => {
  const prepared = [];
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          const statement = { sql, values };
          prepared.push(statement);
          return statement;
        }
      };
    },
    async batch(statements) {
      return statements.map(() => ({ success: true }));
    }
  };
  const now = new Date("2026-10-20T16:19:23.000Z");
  await recordCaptureEvent(db, {
    id: 74121,
    venue_code: "RTDM",
    show_date: "2026-10-20",
    show_time_label: "09:30 PM",
    movie_title: "Jailer 2",
    cutoff_at: "2026-10-20T16:20:00.000Z"
  }, {
    eventType: "capture_failed",
    clientAt: now.toISOString(),
    attemptId: "attempt-1",
    stage: "watchdog_timeout",
    error: "Seat layout timed out",
    alertPhase: "final",
    diagnostics: null
  }, now);

  const alertInsert = prepared.find((statement) => statement.sql.includes("'capture_alert'"));
  assert.ok(alertInsert);
  assert.equal(alertInsert.values[4], "2026-10-20T16:21:05.000Z");
});

test("movie release metadata supports exact BookMyShow and District provider identities", () => {
  const source = fs.readFileSync(databaseUrl, "utf8");
  const migration = fs.readFileSync(
    new URL("../migrations/0009_provider_movie_release_metadata.sql", import.meta.url),
    "utf8"
  );

  assert.match(migration, /ADD COLUMN metadata_provider TEXT/);
  assert.match(migration, /ADD COLUMN metadata_event_code TEXT/);
  assert.match(migration, /ADD COLUMN metadata_movie_url TEXT/);
  assert.match(source, /COALESCE\(metadata_event_code, bms_event_code\)/);
  assert.match(source, /source=\?, status='verified'/);
  assert.match(source, /metadata provider event does not match this movie/);
});
