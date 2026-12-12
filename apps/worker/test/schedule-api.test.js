import assert from "node:assert/strict";
import test from "node:test";
import {
  scheduleApiChanges,
  scheduleApiForDate,
  scheduleApiFutureBookings,
  scheduleApiVenues
} from "../src/schedule-api.js";

function database({ scheduleRows = [], changeRows = [] } = {}) {
  const statements = [];
  return {
    statements,
    prepare(sql) {
      return {
        bind(...values) {
          statements.push({ sql, values });
          return {
            all: async () => ({
              results: sql.includes("FROM bms_testing_shows") ? scheduleRows : changeRows
            })
          };
        }
      };
    }
  };
}

const asrShow = {
  venue_code: "ASRM",
  venue_name: "ASR",
  show_date: "2026-12-13",
  show_time_label: "06:00 PM",
  start_at: "2026-12-13T12:30:00.000Z",
  cutoff_at: "2026-12-13T12:50:00.000Z",
  session_id: "9370",
  event_code: "ET00526528",
  movie_title: "Idupu Kayitham",
  movie_variant: "Telugu",
  language: "Telugu",
  format: "2D",
  screen_name: "",
  provider: "bookmyshow",
  provider_url: "https://in.bookmyshow.com/example",
  last_seen_at: "2026-12-12T14:05:56.833Z",
  updated_at: "2026-12-12T14:05:56.833Z"
};

test("schedule API exposes only the six configured MPLTalkies theatres", () => {
  const result = scheduleApiVenues(new Date("2026-12-12T12:00:00.000Z"));
  assert.equal(result.api, "mpltalkies-schedule-v1");
  assert.deepEqual(result.venues.map((venue) => venue.code), ["SKMD", "SCM", "RTDM", "ASRM", "MSDR", "SUTD"]);
  assert.equal(result.venues.some((venue) => venue.code === "ALL"), false);
});

test("one-date schedule API groups shows by theatre without seat or collection data", async () => {
  const db = database({ scheduleRows: [asrShow] });
  const result = await scheduleApiForDate(db, {
    date: "2026-12-13",
    venue: "ALL",
    now: new Date("2026-12-12T12:00:00.000Z")
  });
  assert.deepEqual(result.totals, { venues: 1, movies: 1, shows: 1 });
  assert.equal(result.venues.length, 6);
  assert.equal(result.venues.find((venue) => venue.code === "ASRM").shows[0].movieTitle, "Idupu Kayitham");
  assert.equal("sold" in result.venues.find((venue) => venue.code === "ASRM").shows[0], false);
  assert.equal("collection" in result.venues.find((venue) => venue.code === "ASRM").shows[0], false);
  assert.match(db.statements[0].sql, /venue_code IN \(\?,\?,\?,\?,\?,\?\)/);
});

test("future bookings API stays inside the requested venue and 45-day boundary", async () => {
  const db = database({ scheduleRows: [asrShow] });
  const result = await scheduleApiFutureBookings(db, {
    fromDate: "2026-12-13",
    days: 45,
    venue: "ASRM",
    now: new Date("2026-12-12T12:00:00.000Z")
  });
  assert.equal(result.throughDate, "2027-01-26");
  assert.equal(result.venueCode, "ASRM");
  assert.deepEqual(result.totals, { dates: 1, venues: 1, movies: 1, shows: 1 });
  assert.equal(result.dates[0].venues.length, 1);
  assert.equal(db.statements[0].values.at(-1), "ASRM");
});

test("schedule changes API returns normalized booking-opening events", async () => {
  const db = database({ changeRows: [{
    event_key: "booking-opened:ASRM:2026-12-13:date",
    show_date: "2026-12-13",
    venue_code: "ASRM",
    payload_json: JSON.stringify({ kind: "new_date", movies: [{ movieTitle: "Idupu Kayitham" }] }),
    created_at: "2026-12-12T14:05:56.833Z"
  }] });
  const result = await scheduleApiChanges(db, {
    fromDate: "2026-12-13",
    throughDate: "2026-12-20",
    venue: "ALL",
    limit: 25,
    now: new Date("2026-12-12T12:00:00.000Z")
  });
  assert.equal(result.count, 1);
  assert.equal(result.changes[0].venueName, "ASR");
  assert.equal(result.changes[0].kind, "new_date");
  assert.equal(db.statements[0].values.at(-1), 25);
});

test("schedule changes API hides stale removals detected after the show started", async () => {
  const db = database({ changeRows: [{
    event_key: "booking-opened:ASRM:2026-12-12:stale",
    show_date: "2026-12-12",
    venue_code: "ASRM",
    payload_json: JSON.stringify({
      kind: "schedule_changed",
      removed: [{ eventCode: "ET1", movieTitle: "Past Movie", showTime: "06:00 PM" }],
      previous: [{ eventCode: "ET1", movieTitle: "Past Movie", showTimes: ["06:00 PM", "09:00 PM"] }],
      next: [{ eventCode: "ET1", movieTitle: "Past Movie", showTimes: ["09:00 PM"] }]
    }),
    created_at: "2026-12-12T14:30:00.000Z"
  }] });
  const result = await scheduleApiChanges(db, {
    fromDate: "2026-12-12",
    throughDate: "2026-12-12",
    now: new Date("2026-12-12T14:30:00.000Z")
  });
  assert.equal(result.count, 0);
  assert.deepEqual(result.changes, []);
});

test("schedule API rejects theatres outside MPLTalkies", async () => {
  await assert.rejects(
    () => scheduleApiForDate(database(), { date: "2026-12-13", venue: "OTHER" }),
    /Unknown MPLTalkies venue OTHER/
  );
});

