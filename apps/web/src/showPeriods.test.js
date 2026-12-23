import assert from "node:assert/strict";
import test from "node:test";
import { latestCapturedPeriod, groupShowsByPeriod, showPeriodLabel } from "./showPeriods.js";

function sixShows(ems = "08:30") {
  return ["05:00", ems, "12:00", "15:30", "19:00", "22:30"].map(time => ({
    venueCode: "RTDM", status: "scheduled",
    startAt: new Date(`2026-12-24T${time}:00+05:30`).toISOString()
  }));
}

test("six-show days separate the benefit show from EMS and combine both evening screenings", () => {
  for (const ems of ["08:00", "08:30"]) {
    const shows = sixShows(ems);
    const labels = ["Benefit Show", "EMS", "Morning", "Matinee", "Evening", "Evening"];
    assert.equal(latestCapturedPeriod(shows), null);
    shows.forEach((show, index) => {
      show.status = "completed";
      show.snapshot = { collectionPaise: 100 * index };
      assert.equal(latestCapturedPeriod(shows), labels[index]);
    });
    const groups = groupShowsByPeriod(shows);
    assert.deepEqual(groups.map(group => group.label), labels.slice(0, 5));
    assert.deepEqual(groups.flatMap(group => group.shows), shows);
    assert.equal(groups.at(-1).collectionPaise, 900);
    assert.equal(groups.at(-1).finalized, 2);
  }
});

test("Dec 24: Ravi, ASR without a late show and Sunil with a 10:40 PM show split Benefit from EMS", () => {
  const ravi = sixShows();
  const asr = sixShows().slice(0, 5).map(show => ({ ...show, venueCode: "ASRM" }));
  const sunil = sixShows().map(show => ({ ...show, venueCode: "SUTD" }));
  sunil[5].startAt = "2026-12-24T17:10:00Z";
  const shows = [...ravi, ...asr, ...sunil].sort((a, b) => a.startAt.localeCompare(b.startAt));
  const groups = groupShowsByPeriod(shows);
  assert.deepEqual(groups.map(g => [g.label, g.shows.length]), [
    ["Benefit Show", 3], ["EMS", 3], ["Morning", 3], ["Matinee", 3], ["Evening", 5]
  ]);
  assert.deepEqual(groups[0].shows, [ravi[0], asr[0], sunil[0]]);
  assert.deepEqual(groups[1].shows, [ravi[1], asr[1], sunil[1]]);
  assert.equal(latestCapturedPeriod(shows, groups), null);
  asr[0].snapshot = { collectionPaise: 0 };
  assert.equal(latestCapturedPeriod(shows, groups), "Benefit Show");
  sunil[1].snapshot = { collectionPaise: 500 };
  assert.equal(latestCapturedPeriod(shows, groups), "EMS");
});

test("a benefit schedule never reclassifies another theatre's regular, partial or different day", () => {
  const special = sixShows();
  const other = sixShows().map(show => ({ ...show, venueCode: "ASRM" }));
  for (const regular of [
    other.slice(1), [...other, { venueCode: "ASRM", showTime: "10:00 AM" }],
    other.map((show, i) => i === 1 ? { venueCode: "ASRM", showTime: "11:00 AM" } : show),
    other.map((show, i) => ({ ...show, showDate: i === 0 ? "2026-12-23" : "2026-12-24" }))
  ]) {
    const groups = groupShowsByPeriod([...regular, ...special].reverse());
    assert.deepEqual(groups.find(group => group.label === "Benefit Show").shows, [special[0]]);
    assert.deepEqual(groups.find(group => group.label === "Night").shows.map(show => show.venueCode), ["ASRM"]);
  }
});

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
