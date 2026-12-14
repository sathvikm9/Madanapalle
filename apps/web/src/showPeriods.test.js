import assert from "node:assert/strict";
import test from "node:test";
import { defaultShowPeriod, groupShowsByPeriod, showPeriodLabel } from "./showPeriods.js";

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

test("IST midnight resets the dashboard to EMS or Morning without changing Night screenings", () => {
  const groups = groupShowsByPeriod([{ showTime: "11:00 AM" }, { showTime: "09:00 PM" }]);
  const withEMS = [{ label: "EMS" }, ...groups];
  assert.equal(defaultShowPeriod(groups, new Date("2026-12-14T18:29:59Z")), "Night");
  for (const time of ["00:00", "02:31", "02:59", "03:00", "09:30"]) {
    const now = new Date(`2026-12-15T${time}:00+05:30`);
    assert.equal(defaultShowPeriod(groups, now), "Morning");
    assert.equal(defaultShowPeriod(withEMS, now), "EMS");
    assert.equal(defaultShowPeriod([{ label: "Night" }], now), null);
  }
  assert.equal(defaultShowPeriod(withEMS, new Date("2026-12-15T09:31:00+05:30")), "Morning");
  assert.equal(defaultShowPeriod(groups, new Date("2026-12-15T19:01:00+05:30")), "Night");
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
