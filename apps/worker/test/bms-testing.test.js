import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import fs from "node:fs";
import test from "node:test";
import {
  BMS_DISCOVERY_INTERVAL_MS,
  BMS_DISCOVERY_FINAL_PREFLIGHT_MS,
  BMS_DISCOVERY_PREFLIGHT_MS,
  BMS_BOOKING_WATCH_VENUE_CODES,
  BMS_TESTING_VENUE_CODES,
  BOOKING_WATCH_BROWSER_BUDGET_MS,
  BOOKING_WATCH_INTERVAL_MS,
  DISTRICT_BOOKING_WATCH_INTERVAL_MS,
  DISTRICT_BOOKING_WATCH_BROWSER_BUDGET_MS,
  activateDistrictSessionControl,
  bmsCaptureClaimHorizon,
  bmsCaptureClaimThrough,
  bmsCaptureReadyAt,
  bmsCaptureWaitMs,
  bmsDiscoveryIsActionable,
  bmsBookingAlertsEnabled,
  bmsTestingEnabled,
  bookingRemovalIsActionable,
  bookingWatchPlan,
  bookingWatchTargetDates,
  futureEmptyObservationState,
  captureClusterReadyAt,
  captureReservationLeaseExpiresAt,
  classifyBookingOpenings,
  decryptBmsSeatLayout,
  districtNewFutureDates,
  executeCaptureCluster,
  fetchBmsTestingCapture,
  fetchDistrictTheatreSchedule,
  fetchDistrictTestingCaptureBrowser,
  launchCaptureBrowser,
  normalizeServiceShows,
  nextBmsDiscoveryAt,
  parseBmsSeatCategories,
  parseBmsTheatreSchedule,
  parseDistrictSeatCategories,
  parseDistrictAvailableDates,
  parseDistrictTheatreSchedule,
  parseBmsReleaseDateText,
  serverCaptureWindow,
  validateServiceCapture
} from "../src/bms-testing.js";
import { venueForCode } from "../src/venues.js";

const KEY = "12345678901234567890123456789012";

test("one browser recovers a three-show cutoff after three transient startup failures", async () => {
  const jobs = ["ASRM", "RTDM", "SUTD"].map(venue_code => ({ venue_code, job_deadline_at: 45_000 }));
  let now = 0;
  const starts = [];
  const browser = {};
  const result = await launchCaptureBrowser({}, jobs, {
    clock: () => now, wait: async ms => { now += ms; },
    launch: async () => {
      starts.push(now);
      if (starts.length <= 3) throw new Error("temporary launch failure");
      return browser;
    }
  });
  assert.equal(result, browser);
  assert.deepEqual(starts, [0, 1500, 5000, 11000]);
});

test("browser starts stop at the deadline and do not retry quota errors", async () => {
  for (const status of [503, 429, 403]) {
    let now = 0;
    const starts = [];
    await assert.rejects(launchCaptureBrowser({}, [{ job_deadline_at: 5000 }], {
      clock: () => now, wait: async ms => { now += ms; },
      launch: async () => {
        starts.push(now);
        throw Object.assign(new Error("launch failed"), { status });
      }
    }), /launch failed/);
    assert.deepEqual(starts, status === 503 ? [0, 1500] : [0]);
  }
});
const seatTokens = (code, status, count, start = 1) => Array.from({ length: count }, (_, index) => `${code}${status}${start + index}+x`);
const layout = () => `BALCONY:A:BA:1|RESERVED:B:RE:2|FIRST CLASS:C:FC:3|SECOND CLASS:D:SC:4||1:A:${[
  ...seatTokens("A", 1, 100), ...seatTokens("A", 2, 32, 101), ...seatTokens("A", 0, 3, 900)
].join(":")}|2:B:${[...seatTokens("B", 4, 200), ...seatTokens("B", 2, 13, 201)].join(":")}|3:C:${[
  ...seatTokens("C", 1, 90), ...seatTokens("C", 2, 22, 91)
].join(":")}|4:D:${[...seatTokens("D", 1, 150), ...seatTokens("D", 2, 30, 151)].join(":")}|`;
const show = {
  venue_code: "RTDM", session_id: "6624",
  advertised_categories_json: JSON.stringify([
    { name: "BALCONY", listPricePaise: 10_500 },
    { name: "RESERVED", listPricePaise: 10_500 },
    { name: "FIRST CLASS", listPricePaise: 10_500 },
    { name: "SECOND CLASS", listPricePaise: 10_500 }
  ])
};
const sunilLayout = () => `RESERVED:A:RE:1|FIRST CLASS:B:FC:2||1:A:${[
  ...seatTokens("A", 1, 200), ...seatTokens("A", 2, 39, 201)
].join(":")}|2:B:${[...seatTokens("B", 1, 80), ...seatTokens("B", 2, 8, 81)].join(":")}|`;
const sunilShow = {
  venue_code: "SUTD", session_id: "7788",
  advertised_categories_json: JSON.stringify([
    { name: "RESERVED", listPricePaise: 10_500 },
    { name: "FIRST CLASS", listPricePaise: 8_400 }
  ])
};

async function encryptedLayout() {
  const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(KEY), { name: "AES-CBC" }, false, ["encrypt"]);
  const encrypted = await webcrypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, key, new TextEncoder().encode(layout()));
  return Buffer.from(encrypted).toString("base64");
}

test("automatic BMS testing remains explicitly disabled by default", () => {
  assert.deepEqual(BMS_TESTING_VENUE_CODES, ["RTDM", "ASRM", "SKMD", "MSDR", "SUTD", "SCM"]);
  assert.equal(BMS_DISCOVERY_INTERVAL_MS, 6 * 60 * 60_000);
  assert.equal(BMS_DISCOVERY_PREFLIGHT_MS, 30 * 60_000);
  assert.equal(BMS_DISCOVERY_FINAL_PREFLIGHT_MS, 5 * 60_000);
  assert.equal(bmsTestingEnabled({ BMS_CAPTURE_SERVICE_URL: "https://capture.example", BMS_CAPTURE_SERVICE_TOKEN: KEY }), false);
  assert.equal(bmsTestingEnabled({ BMS_TESTING_ENABLED: "true", BMS_CAPTURE_SERVICE_URL: "https://capture.example", BMS_CAPTURE_SERVICE_TOKEN: KEY }), true);
  assert.equal(bmsTestingEnabled({ BMS_TESTING_ENABLED: "true", BMS_CAPTURE_SERVICE_URL: "http://capture.example", BMS_CAPTURE_SERVICE_TOKEN: KEY }), false);
  assert.equal(bmsTestingEnabled({ BMS_TESTING_ENABLED: "true", BMS_CAPTURE_SERVICE_URL: "internal" }), false);
  assert.equal(bmsTestingEnabled({ BMS_TESTING_ENABLED: "true", BMS_CAPTURE_SERVICE_URL: "internal", BMS_LAYOUT_KEY: KEY }), true);
});

test("booking alerts watch only BMS theatres and remain separately gated", () => {
  assert.deepEqual(BMS_BOOKING_WATCH_VENUE_CODES, ["RTDM", "ASRM", "SKMD", "MSDR", "SUTD", "SCM"]);
  assert.equal(BOOKING_WATCH_INTERVAL_MS, 90 * 60_000);
  assert.equal(BOOKING_WATCH_BROWSER_BUDGET_MS, 8 * 60_000);
  assert.equal(DISTRICT_BOOKING_WATCH_INTERVAL_MS, 15 * 60_000);
  assert.equal(DISTRICT_BOOKING_WATCH_BROWSER_BUDGET_MS, 9.5 * 60_000);
  const env = {
    BMS_TESTING_ENABLED: "true",
    BMS_CAPTURE_SERVICE_URL: "internal",
    BMS_LAYOUT_KEY: KEY
  };
  assert.equal(bmsBookingAlertsEnabled(env), false);
  assert.equal(bmsBookingAlertsEnabled({ ...env, BMS_BOOKING_ALERTS_ENABLED: "true" }), true);
});

test("Sai Chitra schedule watcher reads District directly without Chromium", async () => {
  const state = { props: { pageProps: { initialState: { movies: { cinemaSessions: {
    "49032026-11-29": {
      meta: { cinema: { id: 4903 } },
      data: { sessionDates: ["2026-11-29", "2026-12-02", "2026-12-05"] },
      arrangedSessions: [{
        entityName: "Test Movie",
        data: { name: "Test Movie", contentId: 1, lang: "Telugu", formatGroupIds: ["fmt"] },
        sessions: [{
          sid: "session-1", mid: "MOVIE1", fid: "fmt", showDate: "2026-11-29",
          showTime: "2026-11-29T05:30", closeTime: "2026-11-29T05:45",
          showTimeISO: "2026-11-29T11:00:00+05:30", showTimeText: "11:00 AM",
          encSessionId: "4903-session-1-movie1-fmt",
          areas: [
            { code: "A", label: "RESERVED CL", price: 105 },
            { code: "B", label: "FIRST CL", price: 84 }
          ]
        }]
      }]
    }
  } } } } } };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script>`;
  let requestedUrl = "";
  const shows = await fetchDistrictTheatreSchedule(venueForCode("SCM"), "2026-11-29", {
    now: new Date("2026-11-29T00:00:00.000Z"),
    fetchImpl: async (url) => {
      requestedUrl = String(url);
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }
  });

  assert.match(requestedUrl, /fromdate=2026-11-29/);
  assert.equal(shows.length, 1);
  assert.equal(shows[0].venueCode, "SCM");
  assert.deepEqual(parseDistrictAvailableDates(html, venueForCode("SCM")), [
    "2026-11-29", "2026-12-02", "2026-12-05"
  ]);
});

test("Sai Chitra watcher detects non-contiguous newly opened future dates", () => {
  assert.deepEqual(districtNewFutureDates(
    ["2026-12-16", "2026-12-20", "2026-12-23"],
    ["2026-12-16"],
    "2026-12-12",
    "2026-12-17"
  ), ["2026-12-20", "2026-12-23"]);
});

test("booking watcher always checks the frontier and rotates older future dates", () => {
  assert.deepEqual(bookingWatchPlan("2026-12-11", []), ["2026-12-12"]);
  assert.deepEqual(bookingWatchPlan("2026-12-11", ["2026-12-16", "2026-12-17"], {
    "2026-12-16": "2026-12-11T05:00:00.000Z",
    "2026-12-17": "2026-12-11T04:00:00.000Z"
  }), ["2026-12-17", "2026-12-18"]);
  assert.deepEqual(bookingWatchPlan("2026-12-11", ["2026-12-16", "2026-12-17"], {
    "2026-12-16": "2026-12-11T03:00:00.000Z",
    "2026-12-17": "2026-12-11T04:00:00.000Z"
  }), ["2026-12-16", "2026-12-18"]);
});

test("booking watcher follows the latest known date and probes one unopened frontier date", () => {
  assert.deepEqual(bookingWatchTargetDates("2026-12-11"), ["2026-12-12"]);
  assert.deepEqual(bookingWatchTargetDates("2026-12-11", "2026-12-15"), ["2026-12-15", "2026-12-16"]);
  assert.deepEqual(bookingWatchTargetDates("2026-12-11", "2026-12-11"), ["2026-12-12"]);
});

test("booking watcher baselines silently and detects dates, movies, and added shows", () => {
  const baseShows = [
    { eventCode: "ET1", movieTitle: "Movie One", showTimeLabel: "11:00 AM" }
  ];
  assert.deepEqual(classifyBookingOpenings(null, baseShows).openings, []);
  assert.equal(classifyBookingOpenings(null, baseShows).baseline, true);

  const newDate = classifyBookingOpenings([], baseShows);
  assert.equal(newDate.openings[0].kind, "new_date");

  const changed = classifyBookingOpenings(
    [{ eventCode: "ET1", movieTitle: "Movie One", showTimes: ["11:00 AM"] }],
    [
      ...baseShows,
      { eventCode: "ET1", movieTitle: "Movie One", showTimeLabel: "2:30 PM" },
      { eventCode: "ET2", movieTitle: "Movie Two", showTimeLabel: "6:00 PM" }
    ]
  );
  assert.deepEqual(changed.openings.map((opening) => opening.kind), ["new_shows", "new_movie"]);
  assert.deepEqual(changed.openings[0].showTimes, ["2:30 PM"]);

  const replaced = classifyBookingOpenings(
    [{ eventCode: "ET1", movieTitle: "Old Movie", showTimes: ["6:00 PM"] }],
    [{ eventCode: "ET2", movieTitle: "New Movie", showTimeLabel: "6:30 PM" }]
  );
  assert.equal(replaced.openings.length, 1);
  assert.equal(replaced.openings[0].kind, "schedule_changed");
  assert.deepEqual(replaced.openings[0].removed, [
    { eventCode: "ET1", movieTitle: "Old Movie", showTime: "6:00 PM" }
  ]);
});

test("booking watcher silently expires past shows but still alerts for upcoming changes", () => {
  const previous = [{
    eventCode: "ET1",
    movieTitle: "Movie One",
    showTimes: ["06:00 PM", "09:00 PM"]
  }];
  const remaining = [{ eventCode: "ET1", movieTitle: "Movie One", showTimeLabel: "09:00 PM" }];

  assert.equal(bookingRemovalIsActionable("2026-12-12", "06:00 PM", "2026-12-12T14:30:00.000Z"), false);
  assert.equal(bookingRemovalIsActionable("2026-12-12", "09:00 PM", "2026-12-12T14:30:00.000Z"), true);
  assert.deepEqual(classifyBookingOpenings(previous, remaining, {
    showDate: "2026-12-12",
    now: "2026-12-12T14:30:00.000Z"
  }).openings, []);

  const upcomingRemoval = classifyBookingOpenings(previous, [
    { eventCode: "ET1", movieTitle: "Movie One", showTimeLabel: "06:00 PM" }
  ], {
    showDate: "2026-12-12",
    now: "2026-12-12T12:00:00.000Z"
  });
  assert.equal(upcomingRemoval.openings[0].kind, "schedule_changed");
  assert.deepEqual(upcomingRemoval.openings[0].removed, [{
    eventCode: "ET1",
    movieTitle: "Movie One",
    showTime: "09:00 PM"
  }]);
});

test("future schedules close only after two independent empty observations", () => {
  const first = futureEmptyObservationState({
    showDate: "2026-12-17",
    now: "2026-12-13T00:00:00.000Z"
  });
  assert.equal(first.retain, true);
  assert.equal(first.emptyStreak, 1);

  const duplicate = futureEmptyObservationState({
    showDate: "2026-12-17",
    now: "2026-12-13T00:02:00.000Z",
    emptyStreak: first.emptyStreak,
    lastEmptyAt: first.lastEmptyAt
  });
  assert.equal(duplicate.retain, true);
  assert.equal(duplicate.emptyStreak, 1);

  const confirmed = futureEmptyObservationState({
    showDate: "2026-12-17",
    now: "2026-12-13T00:06:00.000Z",
    emptyStreak: duplicate.emptyStreak,
    lastEmptyAt: duplicate.lastEmptyAt
  });
  assert.equal(confirmed.retain, false);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.emptyStreak, 2);
});

test("current-day empty pages never erase the known schedule", () => {
  assert.deepEqual(futureEmptyObservationState({
    showDate: "2026-12-13",
    now: "2026-12-13T15:30:00.000Z",
    emptyStreak: 1,
    lastEmptyAt: "2026-12-13T15:20:00.000Z"
  }), {
    retain: true,
    confirmed: false,
    emptyStreak: 0,
    lastEmptyAt: null
  });
});

test("server discovery refreshes before a pending show without excessive polling", () => {
  const shows = [
    { startAt: "2026-11-28T05:30:00.000Z" },
    { startAt: "2026-11-28T08:45:00.000Z" }
  ];
  assert.equal(
    nextBmsDiscoveryAt(shows, "2026-11-28T00:31:00.000Z"),
    "2026-11-28T05:00:00.000Z",
    "the 11 AM show receives a 10:30 AM IST schedule preflight"
  );
  assert.equal(
    nextBmsDiscoveryAt(shows, "2026-11-28T05:01:00.000Z"),
    "2026-11-28T05:25:00.000Z",
    "a late movie change is checked again five minutes before the show"
  );
  assert.equal(
    nextBmsDiscoveryAt(shows, "2026-11-28T05:26:00.000Z"),
    "2026-11-28T08:15:00.000Z",
    "after both morning preflights, discovery advances to the next show"
  );
  assert.equal(
    nextBmsDiscoveryAt([], "2026-11-28T00:31:00.000Z"),
    "2026-11-28T02:31:00.000Z",
    "an empty schedule is checked again sooner instead of waiting half a day"
  );
});

test("minute cron reserves two ticks early and waits for the exact due time", () => {
  assert.equal(bmsCaptureClaimThrough("2026-11-27T08:43:56.800Z"), "2026-11-27T08:45:45.000Z");
  assert.equal(bmsCaptureClaimThrough("2026-11-27T08:44:00.000Z"), "2026-11-27T08:46:45.000Z");
  assert.equal(bmsCaptureWaitMs("2026-11-27T08:44:00.000Z", "2026-11-27T08:43:56.800Z"), 3_200);
  assert.equal(bmsCaptureWaitMs("2026-11-27T08:44:00.000Z", "2026-11-27T08:44:02.000Z"), 0);
  assert.equal(
    bmsCaptureClaimHorizon("2026-11-27T08:44:45.000Z", "2026-11-27T08:44:38.000Z"),
    "2026-11-27T08:44:45.000Z"
  );
  assert.equal(
    bmsCaptureClaimHorizon("2026-11-27T08:44:45.000Z", "2026-11-27T08:44:49.000Z"),
    "2026-11-27T08:44:49.000Z"
  );
});

test("an early capture reservation expires in time for the next cron to take over", () => {
  const job = {
    job_due_at: "2026-12-13T12:50:00.000Z",
    job_next_attempt_at: "2026-12-13T12:50:00.000Z"
  };
  assert.equal(
    captureReservationLeaseExpiresAt(job, "2026-12-13T12:48:56.000Z"),
    "2026-12-13T12:49:41.000Z"
  );
  assert.equal(
    captureReservationLeaseExpiresAt(job, "2026-12-13T12:49:40.000Z"),
    "2026-12-13T12:52:40.000Z"
  );
});

test("a retry waits for its retry time without delaying the rest of the cutoff cluster", () => {
  assert.equal(bmsCaptureReadyAt({
    job_due_at: "2026-12-05T15:59:30.000Z",
    job_next_attempt_at: "2026-12-05T15:59:38.000Z"
  }), "2026-12-05T15:59:38.000Z");
  assert.equal(bmsCaptureReadyAt({
    job_due_at: "2026-12-05T15:59:40.000Z",
    job_next_attempt_at: "2026-12-05T15:59:40.000Z"
  }), "2026-12-05T15:59:40.000Z");
  assert.equal(captureClusterReadyAt([
    { job_due_at: "2026-12-05T15:59:40.000Z", job_next_attempt_at: "2026-12-05T15:59:40.000Z" },
    { job_due_at: "2026-12-05T15:59:30.000Z", job_next_attempt_at: "2026-12-05T15:59:38.000Z" }
  ]), "2026-12-05T15:59:38.000Z");
});

test("two or three theatres in one cutoff cluster start without waiting for each other", async () => {
  let started = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = executeCaptureCluster(["ASRM", "RTDM", "SUTD"], async (venue) => {
    started += 1;
    await gate;
    return venue;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 3);
  release();
  assert.deepEqual(await pending, ["ASRM", "RTDM", "SUTD"]);
});

test("provider capture windows use BMS cutoff while protecting Mini and District from early closure", () => {
  assert.deepEqual(serverCaptureWindow("RTDM", "2026-11-27T05:50:00.000Z"), {
    dueAt: "2026-11-27T05:50:00.000Z",
    deadlineAt: "2026-11-27T05:50:45.000Z"
  });
  assert.deepEqual(serverCaptureWindow("MSDR", "2026-11-27T06:00:00.000Z"), {
    dueAt: "2026-11-27T05:59:35.000Z",
    deadlineAt: "2026-11-27T05:59:55.000Z"
  });
  assert.deepEqual(serverCaptureWindow("SCM", "2026-11-27T05:45:00.000Z"), {
    dueAt: "2026-11-27T05:44:20.000Z",
    deadlineAt: "2026-11-27T05:44:50.000Z"
  });
});

test("one cron reservation contains adjacent Sai Chitra and Mini captures", () => {
  const reservedThrough = bmsCaptureClaimThrough("2026-12-04T15:57:56.000Z");
  const district = serverCaptureWindow("SCM", "2026-12-04T16:00:00.000Z");
  const mini = serverCaptureWindow("MSDR", "2026-12-04T16:00:00.000Z");
  assert.equal(reservedThrough, "2026-12-04T15:59:45.000Z");
  assert.ok(district.dueAt <= reservedThrough);
  assert.ok(mini.dueAt <= reservedThrough);
  assert.equal(
    bmsCaptureClaimHorizon(reservedThrough, "2026-12-04T15:59:34.000Z"),
    reservedThrough,
    "after Sai Chitra finishes, Mini remains claimable without waiting for another cron"
  );
});

test("the scheduler claims the whole cutoff cluster and captures it concurrently", () => {
  const source = fs.readFileSync(new URL("../src/bms-testing.js", import.meta.url), "utf8");
  assert.match(source, /async function claimCaptureBatch/);
  assert.match(source, /LIMIT \?`\)\.bind\(claimThrough, now, limit\)\.all\(\)/);
  assert.match(source, /executeCaptureCluster\(ownedJobs/);
  assert.match(source, /renewCaptureBatch\(env\.DB, jobs/);
  assert.match(source, /launchCaptureBrowser\(env, ownedJobs\)/);
  assert.match(source, /captureWorkIsProtected\(env\.DB/);
  assert.match(source, /protectedCapture \|\| discovery[\s\S]*runDistrictBookingWatch/);
  assert.match(source, /if \(clusterWaitMs\) await sleep\(clusterWaitMs\);[\s\S]*renewCaptureBatch\(env\.DB, jobs[\s\S]*launchCaptureBrowser\(env, ownedJobs\)/);
  assert.match(source, /separate pages in one browser/);
  assert.match(source, /DELETE FROM bms_testing_capture_jobs[\s\S]*is_current=0/);
  assert.doesNotMatch(source, /CAPTURE_SPACING_MS/);
});

test("server final captures enqueue the production notification event", () => {
  const source = fs.readFileSync(new URL("../src/bms-testing.js", import.meta.url), "utf8");
  assert.match(source, /server-finalize:\$\{job\.show_id \|\| job\.id\}/);
  assert.match(source, /await enqueueServerFinalizedEvent\(env\.DB, job, captured\)/);
});

test("completed historical dates do not expose stale discovery failures", () => {
  const completed = [{ jobs: { final: { status: "succeeded", deadlineAt: "2026-11-27T16:20:00.000Z" } } }];
  assert.equal(bmsDiscoveryIsActionable("2026-11-27", completed, "2026-11-27T23:30:00.000Z"), false);
  assert.equal(bmsDiscoveryIsActionable("2026-11-28", [], "2026-11-27T23:30:00.000Z"), true);
  assert.equal(bmsDiscoveryIsActionable("2026-11-28", [{ jobs: { final: { status: "pending" } } }], "2026-11-27T23:30:00.000Z"), true);
});

test("all six server testing theatres require their verified real-seat capacities", () => {
  const expectedCapacities = { RTDM: 637, ASRM: 520, SKMD: 657, MSDR: 271, SUTD: 327, SCM: 424 };
  for (const venueCode of BMS_TESTING_VENUE_CODES) {
    const venue = venueForCode(venueCode);
    const definitions = venue.layoutCategories.map((category, index) => `${category.name}:${String.fromCharCode(65 + index)}:X:${index + 1}`);
    const rows = venue.layoutCategories.map((category, index) => {
      const code = String.fromCharCode(65 + index);
      return `${index + 1}:${code}:${[
        ...seatTokens(code, 1, category.capacity - 1),
        ...seatTokens(code, 2, 1, category.capacity)
      ].join(":")}`;
    });
    const venueShow = {
      venue_code: venueCode,
      advertised_categories_json: JSON.stringify(venue.layoutCategories.map((category) => ({
        name: category.name,
        listPricePaise: 10_500
      })))
    };
    const result = parseBmsSeatCategories(`${definitions.join("|")}||${rows.join("|")}|`, venueShow);
    assert.equal(result.capacity, expectedCapacities[venueCode], venue.shortName);
    assert.equal(result.sold, venue.layoutCategories.length, venue.shortName);
  }
});

test("Mini Siddartha excludes the blocked Silver section until BMS opens it", () => {
  const silver = [
    ...seatTokens("B", 1, 25),
    ...seatTokens("B", 2, 8, 26),
    ...seatTokens("B", 2, 16, 34)
  ];
  const miniLayout = `GOLD CLASS:A:GO:1|SILVER CLASS:B:SI:2||1:A:${[
    ...seatTokens("A", 1, 200), ...seatTokens("A", 2, 38, 201)
  ].join(":")}|2:B:${silver.join(":")}|`;
  const miniShow = {
    venue_code: "MSDR",
    advertised_categories_json: JSON.stringify([
      { name: "GOLD CLASS", listPricePaise: 10_500 },
      { name: "SILVER CLASS", listPricePaise: 8_400 }
    ])
  };
  const current = parseBmsSeatCategories(miniLayout, miniShow);
  assert.equal(current.capacity, 271);
  assert.equal(current.sold, 46);
  assert.equal(current.collectionPaise, 443_200);

  const expanded = parseBmsSeatCategories(miniLayout.replace("B234+x", "B134+x"), miniShow);
  assert.equal(expanded.capacity, 287);
  assert.equal(expanded.sold, 61);
});

test("Mini Siddartha stores a complete all-available layout as zero unavailable seats", () => {
  const miniLayout = `GOLD CLASS:A:GO:1|SILVER CLASS:B:SI:2||1:A:${
    seatTokens("A", 1, 238).join(":")
  }|2:B:${[
    ...seatTokens("B", 1, 33),
    ...seatTokens("B", 3, 16, 34)
  ].join(":")}|`;
  const result = parseBmsSeatCategories(miniLayout, {
    venue_code: "MSDR",
    advertised_categories_json: JSON.stringify([
      { name: "GOLD CLASS", listPricePaise: 10_500 },
      { name: "SILVER CLASS", listPricePaise: 8_400 }
    ])
  });
  assert.equal(result.capacity, 271);
  assert.equal(result.available, 271);
  assert.equal(result.sold, 0);
  assert.equal(result.collectionPaise, 0);
});

test("Mini Siddartha excludes all 16 state-3 Silver positions even when interspersed", () => {
  const silver = [
    ...seatTokens("B", 1, 8),
    ...seatTokens("B", 3, 5, 9),
    ...seatTokens("B", 2, 12, 14),
    ...seatTokens("B", 3, 6, 26),
    ...seatTokens("B", 1, 13, 32),
    ...seatTokens("B", 3, 5, 45)
  ];
  const miniLayout = `GOLD CLASS:A:GO:1|SILVER CLASS:B:SI:2||1:A:${[
    ...seatTokens("A", 1, 200), ...seatTokens("A", 2, 38, 201)
  ].join(":")}|2:B:${silver.join(":")}|`;
  const miniShow = {
    venue_code: "MSDR",
    advertised_categories_json: JSON.stringify([
      { name: "GOLD CLASS", listPricePaise: 10_500 },
      { name: "SILVER CLASS", listPricePaise: 8_400 }
    ])
  };
  const result = parseBmsSeatCategories(miniLayout, miniShow);
  assert.equal(result.capacity, 271);
  assert.equal(result.sold, 50);
  assert.equal(result.categories.find((category) => category.name === "SILVER CLASS").capacity, 33);
});

test("Mini Siddartha rejects an ambiguous partial state-3 Silver block", () => {
  const silver = [
    ...seatTokens("B", 1, 32),
    ...seatTokens("B", 3, 15, 33),
    ...seatTokens("B", 2, 2, 48)
  ];
  const miniLayout = `GOLD CLASS:A:GO:1|SILVER CLASS:B:SI:2||1:A:${seatTokens("A", 1, 238).join(":")}|2:B:${silver.join(":")}|`;
  const miniShow = {
    venue_code: "MSDR",
    advertised_categories_json: JSON.stringify([
      { name: "GOLD CLASS", listPricePaise: 10_500 },
      { name: "SILVER CLASS", listPricePaise: 8_400 }
    ])
  };
  assert.throws(() => parseBmsSeatCategories(miniLayout, miniShow), /unknown seat state/);
});

test("Sunil parser requires its verified 239 plus 88 seat layout", () => {
  const result = parseBmsSeatCategories(sunilLayout(), sunilShow);
  assert.equal(result.capacity, 327);
  assert.equal(result.sold, 47);
  assert.equal(result.collectionPaise, 453_200);
  assert.throws(() => parseBmsSeatCategories(sunilLayout().replace("A2239+x", "A0239+x"), sunilShow), /expected 239/);
});

test("seat parser ignores phantom positions and preserves verified capacities", () => {
  const result = parseBmsSeatCategories(layout(), show);
  assert.equal(result.capacity, 637);
  assert.equal(result.sold, 97);
  assert.equal(result.collectionPaise, 970_000);
});

test("seat parser rejects partial layouts instead of saving incorrect counts", () => {
  assert.throws(() => parseBmsSeatCategories(layout().replace("B2201+x", "B0201+x"), show), /expected 213/);
});

test("historical encrypted fixture decoding remains available for offline verification", async () => {
  const encoded = await encryptedLayout();
  assert.equal(await decryptBmsSeatLayout(encoded, KEY, webcrypto), layout());
  const result = await fetchBmsTestingCapture(show, {
    keyText: KEY,
    cryptoImpl: webcrypto,
    fetchImpl: async (_url, options) => {
      assert.equal(options.body.get("strVenueCode"), "RTDM");
      assert.equal(options.body.get("strParam1"), "6624");
      return { ok: true, async json() { return { BookMyShow: { blnSuccess: "true", strData: encoded } }; } };
    }
  });
  assert.equal(result.sold, 97);
});

test("explicit BMS sold-out responses become verified full-capacity captures", async () => {
  const soldOutResponse = (message) => async () => ({
    ok: true,
    async json() { return { BookMyShow: { blnSuccess: "false", strException: message } }; }
  });
  const ravi = await fetchBmsTestingCapture(show, {
    fetchImpl: soldOutResponse("It seems seats are sold out hence we can't proceed further. Please check another show. (#159)")
  });
  assert.equal(ravi.capacity, 637);
  assert.equal(ravi.available, 0);
  assert.equal(ravi.sold, 637);
  assert.equal(ravi.occupancyPercent, 100);
  assert.equal(ravi.collectionPaise, 6_370_000);
  assert.equal(ravi.captureEvidence, "provider_sold_out");

  const sunil = await fetchBmsTestingCapture(sunilShow, {
    fetchImpl: soldOutResponse("No available seats for this show")
  });
  assert.equal(sunil.capacity, 327);
  assert.equal(sunil.available, 0);
  assert.equal(sunil.sold, 327);
  assert.equal(sunil.occupancyPercent, 100);
  assert.equal(sunil.collectionPaise, 3_085_200);
  assert.equal(sunil.captureEvidence, "provider_sold_out");
});

test("generic missing BMS data is never treated as sold out", async () => {
  await assert.rejects(() => fetchBmsTestingCapture(show, {
    fetchImpl: async () => ({
      ok: true,
      async json() { return { BookMyShow: { blnSuccess: "false", strException: "Seat data is temporarily unavailable" } }; }
    })
  }), /temporarily unavailable/);
});

test("theatre page discovery produces server capture timings", () => {
  const state = {
    venueShowtimesFunctionalApi: { queries: {
      "getShowtimesByVenue-RTDM-20261116": { data: { showDetailsTransformed: { Event: [{
        EventTitle: "Test Movie",
        ChildEvents: [{ EventCode: "ET001", EventName: "Test Movie - Telugu", EventLanguage: "Telugu", EventDimension: "2D", ShowTimes: [{
          SessionId: "6624", ShowTimeCode: "1100", ShowTime: "11:00 AM",
          ShowDateTime: "202611161100", CutOffDateTime: "202611161115",
          Categories: [{ PriceDesc: "BALCONY", PriceCode: "A", CurPrice: 105 }]
        }] }]
      }] } } }
    } }
  };
  const html = `<script>window.__INITIAL_STATE__ = ${JSON.stringify(state)};</script>`;
  const shows = parseBmsTheatreSchedule(html, venueForCode("RTDM"), "2026-11-16", new Date("2026-11-15T23:00:00.000Z"));
  assert.equal(shows.length, 1);
  assert.equal(shows[0].captureAt, "2026-11-16T05:45:00.000Z");
  assert.equal(shows[0].finalCaptureAt, "2026-11-16T05:45:00.000Z");
  assert.equal(shows[0].categories[0].listPricePaise, 10_500);
});

test("District discovery preserves Sai Chitra's exact session route and class prices", () => {
  const state = {
    props: { pageProps: { initialState: { movies: { cinemaSessions: {
      "49032026-11-28": {
        meta: { cinema: { id: 4903 } },
        arrangedSessions: [{
          entityName: "O.M: Operation Mole",
          data: {
            name: "O.M: Operation Mole", contentId: 225928, lang: "Telugu", formatGroupIds: ["wtxilzqzsr"],
            appImgPath: "https://cdn.district.in/movies-assets/images/cinema/OM.jpg?im=Resize,width=400",
            bannerImageApp: "https://example.org/wrong-host.jpg",
            appCvrPath: "https://cdn.district.in/movies-assets/images/cinema/OM banner.webp",
            releaseDate: "2026-11-28", entityUrl: "/o-m-operation-mole-movie-tickets-in--MV225928"
          },
          sessions: [{
            sid: "35453__1795843800__753__2326006", cid: 4903, mid: "OBAVDF", fid: "WTxilZqZsr",
            showTime: "2026-11-28T05:30", closeTime: "2026-11-28T05:45",
            showTimeISO: "2026-11-28T11:00:00+05:30", showTimeText: "11:00 AM", showDate: "2026-11-28",
            lang: "Telugu", scrnFmt: "2D", audi: "SP SAI CHITRA 4K LASER", contentId: 225928,
            encSessionId: "4903-35453__1795843800__753__2326006-obavdf-wtxilzqzsr",
            areas: [
              { code: "1419", label: "RESERVED CL", price: 105, sAvail: 279, sTotal: 317 },
              { code: "1420", label: "FIRST CL", price: 84, sAvail: 107, sTotal: 107 }
            ]
          }]
        }]
      }
    } } } } }
  };
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(state)}</script>`;
  const shows = parseDistrictTheatreSchedule(html, venueForCode("SCM"), "2026-11-28", new Date("2026-11-27T23:30:00.000Z"));
  assert.equal(shows.length, 1);
  assert.equal(shows[0].provider, "district");
  assert.equal(shows[0].sessionId, "35453__1795843800__753__2326006");
  assert.equal(shows[0].startAt, "2026-11-28T05:30:00.000Z");
  assert.equal(shows[0].cutoffAt, "2026-11-28T05:45:00.000Z");
  assert.equal(shows[0].finalCaptureAt, "2026-11-28T05:44:20.000Z");
  assert.equal(shows[0].releaseDate, "2026-11-28");
  assert.equal(shows[0].movieMetadataProvider, "district");
  assert.equal(shows[0].movieMetadataEventCode, "MV225928");
  assert.equal(shows[0].districtPoster, "OM.jpg");
  assert.equal(shows[0].districtBanner, "OM%20banner.webp");
  assert.equal(shows[0].movieMetadataUrl, "https://www.district.in/o-m-operation-mole-movie-tickets-in--MV225928");
  assert.match(shows[0].providerUrl, /^https:\/\/www\.district\.in\/movies\/seat-layout\/wtxilzqzsr\?/);
  assert.match(shows[0].providerUrl, /encsessionid=4903-35453__1795843800__753__2326006-obavdf-wtxilzqzsr/);
  assert.deepEqual(shows[0].categories.map((item) => item.listPricePaise), [10_500, 8_400]);

});

test("BookMyShow movie-page copy yields an official release date", () => {
  assert.equal(parseBmsReleaseDateText("2h 41m • UA16+ • 11 Dec, 2026"), "2026-12-11");
  assert.equal(parseBmsReleaseDateText("No release date here"), null);
});

test("District seat parser counts Sai Chitra unavailable seats and rejects partial maps", () => {
  const labels = [
    ...Array.from({ length: 300 }, (_, index) => `available seat ${index + 1}, class RESERVED CL, price 105`),
    ...Array.from({ length: 17 }, (_, index) => `unavailable seat ${index + 301}, class RESERVED CL, price 105`),
    ...Array.from({ length: 100 }, (_, index) => `available seat ${index + 1}, class FIRST CL, price 84`),
    ...Array.from({ length: 7 }, (_, index) => `unavailable seat ${index + 101}, class FIRST CL, price 84`)
  ];
  const districtShow = {
    venue_code: "SCM",
    advertised_categories_json: JSON.stringify([
      { name: "RESERVED CL", listPricePaise: 10_500 },
      { name: "FIRST CL", listPricePaise: 8_400 }
    ])
  };
  const result = parseDistrictSeatCategories(labels, districtShow);
  assert.equal(result.capacity, 424);
  assert.equal(result.sold, 24);
  assert.equal(result.collectionPaise, 225_300);
  assert.equal(result.captureEvidence, "rendered_seat_map");
  assert.throws(() => parseDistrictSeatCategories(labels.slice(0, -1), districtShow), /expected 107/);
});

test("District capture waits for the exact show control to hydrate", async () => {
  let checks = 0, waits = 0;
  const page = {
    evaluate: async (_callback, target) => {
      assert.equal(target.encodedSession, "4903-session-exact");
      assert.equal(target.showTimeLabel, "02:15 PM");
      checks += 1;
      return { match: checks === 3 ? "session" : null };
    }
  };
  const selected = await activateDistrictSessionControl(page, {
    encodedSession: "4903-session-exact",
    showTimeLabel: "02:15 PM"
  }, {
    attempts: 4,
    sleepImpl: async (duration) => {
      assert.equal(duration, 250);
      waits += 1;
    }
  });
  assert.equal(selected, true);
  assert.equal(checks, 3);
  assert.equal(waits, 2);
});

test("District capture fails closed when the exact show control never appears", async () => {
  let waits = 0;
  const selected = await activateDistrictSessionControl({ evaluate: async () => ({ match: null }) }, {
    encodedSession: "missing-session",
    showTimeLabel: "09:15 PM"
  }, {
    attempts: 3,
    sleepImpl: async () => { waits += 1; }
  });
  assert.equal(selected, false);
  assert.equal(waits, 2);
});

function districtReplay(outcomes, remaining = 40_000) {
  const cutoff = Date.parse("2026-12-16T16:00:00Z");
  let now = cutoff - remaining;
  const show = {
    venue_code: "SCM", show_date: "2026-12-16", show_time_label: "09:15 PM", session_id: "night",
    cutoff_at: new Date(cutoff).toISOString(),
    provider_url: "https://www.district.in/movies/seat-layout/test?encsessionid=4903-night-test",
    advertised_categories_json: JSON.stringify([
      { name: "RESERVED CL", listPricePaise: 10500 }, { name: "FIRST CL", listPricePaise: 8400 }
    ])
  };
  const pages = [], opened = [], closed = [], clicked = [];
  const browser = {
    async newPage() {
      const index = opened.length;
      const outcome = outcomes[index];
      opened.push(cutoff - now);
      return {
        setViewport() {}, setExtraHTTPHeaders() {},
        async close() { closed.push(index); },
        async goto(_url, options) {
          assert.ok(options.timeout <= 6000);
          if (outcome === "timeout") {
            now += options.timeout;
            throw new Error("Navigation timed out");
          }
          return { status: () => typeof outcome === "number" ? outcome : 200 };
        },
        async content() {
          const sessions = [{ showDate: show.show_date, sid: outcome === "removed" ? "other" : "night" }];
          const cinemaSessions = { "49032026-12-16": { pageData: { sessions } } };
          const state = { props: { pageProps: { initialState: { cinemaSessions } } } };
          return '<script id="__NEXT_DATA__">' + JSON.stringify(state) + '</script>';
        },
        async evaluate(_fn, target) {
          if (target) {
            if (outcome === "removed" || outcome === "missing") return { match: null, links: 0 };
            clicked.push(cutoff - now);
            return { match: "session", links: 1 };
          }
          const labels = Array.from({ length: 424 }, (_, i) => i < 317
            ? "available seat " + (i + 1) + ", class RESERVED CL, price 105"
            : "available seat " + (i - 316) + ", class FIRST CL, price 84");
          if (outcome === "partial") labels.pop();
          return {
            href: outcome === "wrong" ? show.provider_url.replace("night", "day") : show.provider_url,
            text: "", labels
          };
        }
      };
    }
  };
  return { pages, opened, closed, clicked, run: () => fetchDistrictTestingCaptureBrowser({ BROWSER: {} }, show, {
    browser, districtPages: pages, clock: () => now, sleepImpl: async ms => { now += ms; }
  }) };
}

test("Sai Chitra opens early but waits until T-30 to read, retrying missing controls on a fresh page", async () => {
  const replay = districtReplay(["missing", "ok"]);
  const result = await replay.run();
  assert.equal(result.capacity, 424);
  assert.equal(result.sold, 0);
  assert.deepEqual(replay.opened, [40000, 27000]);
  assert.deepEqual(replay.closed, [0, 1]);
  assert.deepEqual(replay.clicked, [27000]);
  assert.equal(replay.pages[0].listing, "listed");
  assert.equal(replay.pages[0].errorCode, "session_control_missing");
  assert.equal(replay.pages[1].sessionMatched, true);
  assert.equal(replay.pages[1].seatCount, 424);
});

test("District diagnostics separate navigation timeout from absent listing; no unsafe retries", async () => {
  const replay = districtReplay(["timeout", "removed"]);
  await assert.rejects(replay.run(), { code: "session_control_missing" });
  assert.equal(replay.pages[0].stage, "navigation");
  assert.equal(replay.pages[1].listing, "absent_from_schedule");
  assert.deepEqual(replay.closed, [0, 1]);
  for (const outcome of [403, 429, "wrong"]) {
    const blocked = districtReplay([outcome]);
    await assert.rejects(blocked.run(), outcome === "wrong" ? { code: "session_route_mismatch" } : { status: outcome });
    assert.equal(blocked.pages.length, 1);
  }
  const late = districtReplay(["missing"], 13000);
  await assert.rejects(late.run(), { code: "session_control_missing" });
  assert.equal(late.pages.length, 1);
  const expired = districtReplay([], 9000);
  await assert.rejects(expired.run(), { code: "capture_window_expired" });
  assert.equal(expired.pages.length, 0);
});

test("District does not record partial seat maps and never opens a third page", async () => {
  const replay = districtReplay(["partial", "partial"]);
  await assert.rejects(replay.run(), { code: "seat_layout_not_ready" });
  assert.deepEqual(replay.clicked, [30000, 22000]);
  assert.equal(replay.pages[1].seatCount, 423);
  assert.deepEqual(replay.closed, [0, 1]);
});

test("capture-service discovery schedules Ravi in the twentieth minute", () => {
  const shows = normalizeServiceShows({
    venueCode: "RTDM",
    showDate: "2026-11-27",
    shows: [{
      showTimeCode: "1100", showTimeLabel: "11:00 AM", startAt: "2026-11-27T05:30:00.000Z",
      cutoffAt: "2026-11-27T05:50:00.000Z", sessionId: "1234", eventCode: "ET001",
      movieTitle: "Test Movie", categories: [{ name: "BALCONY", listPricePaise: 10_500 }]
    }]
  }, venueForCode("RTDM"), "2026-11-27", "2026-11-26T23:00:00.000Z");
  assert.equal(shows[0].finalCaptureAt, "2026-11-27T05:50:00.000Z");
  assert.equal(shows[0].captureAt, shows[0].finalCaptureAt);
});

test("Worker accepts only a complete Ravi service result", () => {
  const categories = [
    ["BALCONY", 132, 100, 32], ["RESERVED", 213, 200, 13],
    ["FIRST CLASS", 112, 90, 22], ["SECOND CLASS", 180, 150, 30]
  ].map(([name, capacity, available, unavailable]) => ({ name, capacity, available, unavailable, unknown: 0, listPricePaise: 10_500 }));
  const result = validateServiceCapture({ venueCode: "RTDM", sessionId: "6624", categories }, show);
  assert.equal(result.capacity, 637);
  assert.equal(result.sold, 97);
  assert.throws(() => validateServiceCapture({ venueCode: "RTDM", sessionId: "6624", categories: categories.map((item, index) => index ? item : { ...item, capacity: 131 }) }, show), /expected 132/);
});

test("Worker accepts only Sunil's verified 327-seat service result", () => {
  const categories = [
    { name: "RESERVED", capacity: 239, available: 200, unavailable: 39, unknown: 0, listPricePaise: 10_500 },
    { name: "FIRST CLASS", capacity: 88, available: 80, unavailable: 8, unknown: 0, listPricePaise: 8_400 }
  ];
  const result = validateServiceCapture({ venueCode: "SUTD", sessionId: "7788", categories }, sunilShow);
  assert.equal(result.capacity, 327);
  assert.equal(result.sold, 47);
  assert.throws(() => validateServiceCapture({ venueCode: "SUTD", sessionId: "7788", categories: categories.map((item, index) => index ? item : { ...item, capacity: 238 }) }, sunilShow), /expected 239/);
});
