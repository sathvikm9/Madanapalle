import assert from "node:assert/strict";
import test from "node:test";
import { latestCapturedPeriod, groupShowsByPeriod, showPeriodLabel } from "./showPeriods.js";

test("uses India show times at the notification boundaries, including early and late shows", () => {
  for (const [ist, expected] of [
    ["00:00", "Night"], ["02:59", "Night"], ["03:00", "EMS"], ["07:30", "EMS"],
    ["09:30", "EMS"], ["09:31", "Morning"], ["12:00", "Morning"], ["12:01", "Matinee"],
    ["15:30", "Matinee"], ["15:31", "Evening"], ["19:00", "Evening"],
    ["19:01", "Night"], ["23:59", "Night"]
  ]) {
    assert.equal(showPeriodLabel(`2026-12-14T${ist}:00+05:30`), expected);
  }
  assert.equal(showPeriodLabel("2026-12-14T02:00:00Z"), "EMS");
  assert.equal(showPeriodLabel(null, "07:30 AM"), "EMS");
});

test("auto-opening follows saved results, not scheduled times, pending attempts or missed shows", () => {
  const shows = ["07:30 AM", "11:00 AM", "11:10 AM", "02:00 PM", "06:00 PM", "09:00 PM"]
    .map(showTime => ({ showTime, status: "scheduled" }));
  const capture = index => {
    shows[index].status = "completed";
    shows[index].snapshot = { sold: 0, collectionPaise: 0 };
  };
  assert.equal(latestCapturedPeriod(shows), null);
  assert.equal(latestCapturedPeriod(shows.slice(1)), null);
  capture(0);
  shows[1].status = "missed";
  shows[2].status = "capturing";
  assert.equal(latestCapturedPeriod(shows), "EMS");
  capture(2);
  assert.equal(latestCapturedPeriod(shows), "Morning");
  capture(3);
  capture(1); // Late morning recovery after the matinee result.
  assert.equal(latestCapturedPeriod(shows), "Matinee");
  capture(4);
  assert.equal(latestCapturedPeriod(shows), "Evening");
  capture(5);
  assert.equal(latestCapturedPeriod(shows), "Night");
});

test("preserves ordered cards, distinguishes confirmed zero from pending and counts missing shows", () => {
  const shows = [
    { showTime: "11:00 AM", status: "completed", snapshot: { collectionPaise: 0, rawCollectionPaise: 50000 } },
    { showTime: "02:00 PM", status: "completed", snapshot: { collectionPaise: 300000 } },
    { showTime: "02:00 PM", status: "missed", manualTicketCount: 23 },
    { showTime: "02:30 PM", status: "capturing", snapshot: { collectionPaise: 90000 } },
    { showTime: "09:00 PM", status: "scheduled" },
    { showTime: "TBA", status: "scheduled" }
  ];
  const groups = groupShowsByPeriod(shows);
  assert.deepEqual(groups.flatMap(group => group.shows), shows);
  assert.deepEqual(groups.map(g => [g.label, g.finalized, g.missed, g.collectionPaise]), [
    ["Morning", 1, 0, 0], ["Matinee", 1, 1, 300000], ["Night", 0, 0, 0], ["Other", 0, 0, 0]
  ]);
  assert.deepEqual(groupShowsByPeriod([]), []);
});
