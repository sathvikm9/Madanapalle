import test from "node:test";
import assert from "node:assert/strict";
import {
  analyticsCatalog,
  analyticsReportStatus,
  buildAnalyticsCatalogMovies,
  buildCapacityProfiles,
  summarizeAnalyticsRows
} from "../src/analytics.js";

function row(overrides = {}) {
  return {
    venue_code: "SCM",
    event_code: "IRUMUDI",
    movie_title: "Irumudi",
    movie_variant: "Irumudi",
    show_date: "2026-08-21",
    start_at: "2026-08-21T02:00:00.000Z",
    status: "completed",
    snapshot_id: 1,
    capacity: 424,
    sold: 424,
    collection_paise: 4_015_300,
    ...overrides
  };
}

test("summarizes captured, housefull, gross and theatre coverage", () => {
  const summary = summarizeAnalyticsRows([
    row(),
    row({ venue_code: "ASRM", event_code: "ET1", capacity: 520, sold: 400, collection_paise: 4_000_000 }),
    row({ venue_code: "RTDM", event_code: "ET1", status: "missed", snapshot_id: null, capacity: null, sold: null, collection_paise: null })
  ], {
    movieTitle: "Irumudi",
    startDate: "2026-08-21",
    endDate: "2026-08-27",
    now: new Date("2026-08-28T00:00:00.000Z")
  });

  assert.deepEqual(summary.total, {
    screenedShows: 3,
    capturedShows: 2,
    housefullShows: 1,
    ticketsSold: 824,
    capacity: 944,
    collectionPaise: 8_015_300
  });
  assert.deepEqual(summary.venues.map((venue) => venue.code), ["SCM", "ASRM", "RTDM"]);
  assert.equal(summary.venues[2].capturedShows, 0);
  assert.deepEqual(summary.days.map((day) => day.date), ["2026-08-21"]);
  assert.equal(summary.days[0].collectionPaise, 8_015_300);
  assert.deepEqual(summary.days[0].venues.map((venue) => [
    venue.code,
    venue.screenedShows,
    venue.collectionPaise
  ]), [
    ["SCM", 1, 4_015_300],
    ["ASRM", 1, 4_000_000],
    ["RTDM", 1, 0]
  ]);
});

test("builds the movie catalogue in highest-gross-first order", () => {
  const movies = buildAnalyticsCatalogMovies([
    row({ movie_title: "Lower", movie_variant: "Lower", event_code: "LOW", sold: 500, collection_paise: 2_000_000 }),
    row({ movie_title: "Highest", movie_variant: "Highest", event_code: "HIGH", sold: 300, collection_paise: 5_000_000 }),
    row({ movie_title: "Lower", movie_variant: "Lower", event_code: "LOW", show_date: "2026-08-22", start_at: "2026-08-22T02:00:00.000Z", sold: 100, collection_paise: 1_000_000 }),
    row({ movie_title: "Incomplete", movie_variant: "Incomplete", event_code: "MISS", status: "missed", snapshot_id: null, sold: null, collection_paise: null })
  ]);

  assert.deepEqual(movies.map((movie) => movie.title), ["Highest", "Lower", "Incomplete"]);
  assert.equal(movies[1].capturedShows, 2);
  assert.equal(movies[1].ticketsSold, 600);
  assert.equal(movies[1].collectionPaise, 3_000_000);
});

test("catalog keeps the first BMS poster code even if a District show comes first", () => {
  const movies = buildAnalyticsCatalogMovies(["MV123", "et00123456", "ET00987654"].map((event_code) =>
    row({ movie_title: "Example", event_code })
  ));
  assert.equal(movies.length, 1);
  assert.equal(movies[0].bmsEventCode, "ET00123456");
});

test("merges punctuation-only movie title variants in the catalogue and reports", () => {
  const rows = [
    row({ movie_title: "O.M:", movie_variant: "O.M:", event_code: "OM1", sold: 100, collection_paise: 1_000_000 }),
    row({
      movie_title: "O.M",
      movie_variant: "O.M",
      event_code: "OM2",
      venue_code: "ASRM",
      show_date: "2026-08-22",
      start_at: "2026-08-22T02:00:00.000Z",
      sold: 200,
      collection_paise: 2_000_000
    })
  ];

  const movies = buildAnalyticsCatalogMovies(rows);
  assert.equal(movies.length, 1);
  assert.equal(movies[0].title, "O.M");
  assert.equal(movies[0].capturedShows, 2);
  assert.equal(movies[0].ticketsSold, 300);
  assert.equal(movies[0].collectionPaise, 3_000_000);

  const summary = summarizeAnalyticsRows(rows, {
    movieTitle: "O.M",
    venueCode: "ALL",
    startDate: "2026-08-21",
    endDate: "2026-08-22",
    now: new Date("2026-08-23T00:00:00.000Z")
  });
  assert.equal(summary.movieTitle, "O.M");
  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.ticketsSold, 300);
  assert.deepEqual(summary.venues.map((venue) => venue.movies[0].title), ["O.M", "O.M"]);
});

test("merges AOT title aliases and preserves the original release day", () => {
  const rows = [
    row({
      movie_title: "Aakasamlo Oka Tara",
      movie_variant: "Aakasamlo Oka Tara - Telugu",
      event_code: "ET00482388",
      show_date: "2026-11-20",
      start_at: "2026-11-20T05:30:00.000Z",
      sold: 100,
      collection_paise: 1_000_000
    }),
    row({
      movie_title: "AOT - Aakasamlo Oka Tara",
      movie_variant: "AOT - Aakasamlo Oka Tara - Telugu",
      event_code: "ET00482388",
      venue_code: "ASRM",
      show_date: "2026-11-22",
      start_at: "2026-11-22T05:30:00.000Z",
      sold: 200,
      collection_paise: 2_000_000
    })
  ];
  const releases = new Map([["aakasamlo oka tara", "2026-11-20"]]);
  const movies = buildAnalyticsCatalogMovies(rows, releases);

  assert.equal(movies.length, 1);
  assert.equal(movies[0].title, "Aakasamlo Oka Tara");
  assert.equal(movies[0].firstTrackedDate, "2026-11-20");
  assert.equal(movies[0].dayOneDate, "2026-11-20");
  assert.equal(movies[0].capturedShows, 2);
  assert.equal(movies[0].ticketsSold, 300);

  const summary = summarizeAnalyticsRows(rows, {
    movieTitle: "AOT - Aakasamlo Oka Tara",
    venueCode: "ALL",
    startDate: "2026-11-20",
    endDate: "2026-11-22",
    now: new Date("2026-11-23T00:00:00.000Z")
  });
  assert.equal(summary.movieTitle, "Aakasamlo Oka Tara");
  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.ticketsSold, 300);
});

test("theatre report status advances after every show is completed or missed", async () => {
  const db = {
    prepare(sql) {
      assert.match(sql, /effective_shows/);
      assert.match(sql, /server_shows\.show_date>='2026-12-04'/);
      assert.match(sql, /WHEN status='completed' AND snapshot_id IS NOT NULL/);
      assert.match(sql, /WHEN status='missed' THEN 1/);
      return {
        bind(firstLiveDate) {
          assert.equal(firstLiveDate, "2026-08-21");
          return {
            async first() {
              return { latest_completed_date: "2026-10-22" };
            }
          };
        }
      };
    }
  };

  assert.deepEqual(await analyticsReportStatus(db, new Date("2026-10-22T18:00:00.000Z")), {
    firstLiveDate: "2026-08-21",
    latestCompletedDate: "2026-10-22",
    latestReportableDate: "2026-10-22",
    generatedAt: "2026-10-22T18:00:00.000Z"
  });
});

test("keeps a movie running when today's detected shows have not started yet", () => {
  const movies = buildAnalyticsCatalogMovies([
    row({
      movie_title: "Jailer 2",
      movie_variant: "Jailer 2",
      event_code: "JAILER2",
      show_date: "2026-10-22",
      start_at: "2026-10-22T15:45:00.000Z",
      sold: 146,
      collection_paise: 1_450_000
    }),
    row({
      movie_title: "Jailer 2",
      movie_variant: "Jailer 2",
      event_code: "JAILER2",
      show_date: "2026-10-23",
      start_at: "2026-10-23T05:30:00.000Z",
      status: "scheduled",
      snapshot_id: null,
      sold: null,
      collection_paise: null
    })
  ], new Map(), "2026-10-23");

  assert.equal(movies[0].lastTrackedDate, "2026-10-23");
  assert.equal(movies[0].capturedShows, 1);
  assert.equal(movies[0].ticketsSold, 146);
  assert.equal(movies[0].collectionPaise, 1_450_000);
  assert.equal(movies[0].isRunning, true);
});

test("does not let a stale farther-out schedule outrank today's replacement", () => {
  const movies = buildAnalyticsCatalogMovies([
    row({
      movie_title: "O.M: Operation Mole",
      movie_variant: "O.M: Operation Mole",
      event_code: "OM",
      venue_code: "SCM",
      show_date: "2026-12-13",
      start_at: "2026-12-13T05:30:00.000Z",
      status: "scheduled",
      snapshot_id: null
    }),
    row({
      movie_title: "Mr. Bhaarath",
      movie_variant: "Mr. Bhaarath",
      event_code: "MRB",
      venue_code: "SCM",
      show_date: "2026-12-17",
      start_at: "2026-12-17T05:30:00.000Z",
      status: "scheduled",
      snapshot_id: null
    }),
    row({
      movie_title: "Oo Torture Prema",
      movie_variant: "Oo Torture Prema",
      event_code: "OTP",
      venue_code: "SCM",
      show_date: "2026-12-17",
      start_at: "2026-12-17T12:30:00.000Z",
      status: "scheduled",
      snapshot_id: null
    })
  ], new Map(), "2026-12-13");

  assert.equal(movies.find((movie) => movie.title === "O.M: Operation Mole").isRunning, true);
  assert.equal(movies.find((movie) => movie.title === "Mr. Bhaarath").isRunning, false);
  assert.equal(movies.find((movie) => movie.title === "Oo Torture Prema").isRunning, false);
});

test("catalog query includes detected future shows without adding them to gross", async () => {
  const catalogRows = [
    row({
      movie_title: "Jailer 2",
      movie_variant: "Jailer 2",
      event_code: "JAILER2",
      show_date: "2026-10-22",
      start_at: "2026-10-22T15:45:00.000Z",
      sold: 146,
      collection_paise: 1_450_000
    }),
    row({
      movie_title: "Jailer 2",
      movie_variant: "Jailer 2",
      event_code: "JAILER2",
      show_date: "2026-10-23",
      start_at: "2026-10-23T05:30:00.000Z",
      status: "scheduled",
      snapshot_id: null,
      sold: null,
      collection_paise: null
    })
  ];
  const statements = [];
  const db = {
    prepare(sql) {
      const statement = { sql, values: [] };
      statements.push(statement);
      const result = () => ({ results: sql.includes("shows.movie_title") ? catalogRows : [] });
      return {
        async all() {
          return result();
        },
        bind(...values) {
          statement.values = values;
          return {
            async all() {
              return result();
            }
          };
        }
      };
    }
  };

  const catalog = await analyticsCatalog(db, new Date("2026-10-23T03:41:15.000Z"));
  const movieQuery = statements.find((statement) => statement.sql.includes("shows.movie_title"));

  assert.ok(movieQuery);
  assert.doesNotMatch(movieQuery.sql, /start_at\s*<=/);
  assert.deepEqual(movieQuery.values, ["2026-08-21"]);
  assert.equal(catalog.movies[0].lastTrackedDate, "2026-10-23");
  assert.equal(catalog.movies[0].isRunning, true);
  assert.equal(catalog.movies[0].capturedShows, 1);
  assert.equal(catalog.movies[0].collectionPaise, 1_450_000);
});

test("returns day-wise totals across a selected range", () => {
  const summary = summarizeAnalyticsRows([
    row(),
    row({ show_date: "2026-08-22", start_at: "2026-08-22T02:00:00.000Z", sold: 300, collection_paise: 3_000_000 })
  ], {
    movieTitle: "Irumudi",
    venueCode: "ALL",
    startDate: "2026-08-21",
    endDate: "2026-08-22",
    now: new Date("2026-08-23T00:00:00.000Z")
  });

  assert.deepEqual(summary.days.map((day) => day.date), ["2026-08-21", "2026-08-22"]);
  assert.deepEqual(summary.days.map((day) => day.collectionPaise), [4_015_300, 3_000_000]);
});

test("excludes future, other-movie and other-theatre shows", () => {
  const summary = summarizeAnalyticsRows([
    row(),
    row({ start_at: "2026-08-30T18:00:00.000Z" }),
    row({ event_code: "TOXIC", movie_title: "Toxic: A Fairy Tale for Grown-ups" }),
    row({ venue_code: "ASRM" })
  ], {
    movieTitle: "Irumudi",
    venueCode: "SCM",
    startDate: "2026-08-21",
    endDate: "2026-08-30",
    now: new Date("2026-08-30T12:00:00.000Z")
  });

  assert.equal(summary.total.screenedShows, 1);
  assert.equal(summary.total.housefullShows, 1);
});

test("summarizes every movie when the daily report requests ALL", () => {
  const summary = summarizeAnalyticsRows([
    row(),
    row({ event_code: "TOXIC", movie_title: "Toxic: A Fairy Tale for Grown-ups", venue_code: "ASRM", sold: 300, capacity: 520, collection_paise: 3_000_000 })
  ], {
    movieTitle: "ALL",
    venueCode: "ALL",
    startDate: "2026-08-21",
    endDate: "2026-08-21",
    now: new Date("2026-08-22T00:00:00.000Z")
  });

  assert.equal(summary.movieTitle, "All movies");
  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.collectionPaise, 7_015_300);
  assert.deepEqual(summary.venues.map((venue) => venue.code), ["SCM", "ASRM"]);
  assert.deepEqual(summary.venues.map((venue) => venue.movies.map((movie) => movie.title)), [
    ["Irumudi"],
    ["Toxic: A Fairy Tale for Grown-ups"]
  ]);
});

test("groups multiple movies inside each theatre for a daily report", () => {
  const summary = summarizeAnalyticsRows([
    row({ venue_code: "ASRM", sold: 300, capacity: 520, collection_paise: 3_000_000 }),
    row({ venue_code: "ASRM", event_code: "TOXIC", movie_title: "Toxic", sold: 200, capacity: 520, collection_paise: 2_000_000 })
  ], {
    movieTitle: "ALL",
    venueCode: "ALL",
    startDate: "2026-08-21",
    endDate: "2026-08-21",
    now: new Date("2026-08-22T00:00:00.000Z")
  });

  assert.deepEqual(summary.venues[0].movies.map((movie) => [movie.title, movie.screenedShows, movie.collectionPaise]), [
    ["Irumudi", 1, 3_000_000],
    ["Toxic", 1, 2_000_000]
  ]);
});

test("till-now mode excludes an entire date until every scheduled show is captured", () => {
  const summary = summarizeAnalyticsRows([
    row({ show_date: "2026-08-31", start_at: "2026-08-31T02:00:00.000Z" }),
    row({ show_date: "2026-09-01", start_at: "2026-09-01T02:00:00.000Z" }),
    row({
      show_date: "2026-09-01",
      start_at: "2026-09-01T10:00:00.000Z",
      venue_code: "ASRM",
      status: "scheduled",
      snapshot_id: null,
      sold: null,
      capacity: null,
      collection_paise: null
    })
  ], {
    movieTitle: "Irumudi",
    venueCode: "ALL",
    startDate: "2026-08-31",
    endDate: "2026-09-01",
    completeDaysOnly: true,
    now: new Date("2026-09-01T12:00:00.000Z")
  });

  assert.equal(summary.endDate, "2026-08-31");
  assert.equal(summary.total.screenedShows, 1);
  assert.deepEqual(summary.excludedIncompleteDates, ["2026-09-01"]);
});

test("till-now mode retains earlier partial historical dates while withholding today", () => {
  const summary = summarizeAnalyticsRows([
    row({ show_date: "2026-08-28", start_at: "2026-08-28T02:00:00.000Z" }),
    row({
      show_date: "2026-08-28",
      start_at: "2026-08-28T10:00:00.000Z",
      venue_code: "ASRM",
      status: "missed",
      snapshot_id: null,
      sold: null,
      capacity: null,
      collection_paise: null
    }),
    row({
      show_date: "2026-09-01",
      start_at: "2026-09-01T02:00:00.000Z",
      status: "scheduled",
      snapshot_id: null,
      sold: null,
      capacity: null,
      collection_paise: null
    })
  ], {
    movieTitle: "Irumudi",
    venueCode: "ALL",
    startDate: "2026-08-28",
    endDate: "2026-09-01",
    completeDaysOnly: true,
    now: new Date("2026-09-01T12:00:00.000Z")
  });

  assert.equal(summary.endDate, "2026-08-28");
  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.capturedShows, 1);
  assert.deepEqual(summary.excludedIncompleteDates, ["2026-09-01"]);
});

test("till-now mode includes the date after its final scheduled show is captured", () => {
  const summary = summarizeAnalyticsRows([
    row({ show_date: "2026-09-01", start_at: "2026-09-01T02:00:00.000Z" }),
    row({ show_date: "2026-09-01", start_at: "2026-09-01T10:00:00.000Z", venue_code: "ASRM" })
  ], {
    movieTitle: "Irumudi",
    venueCode: "ALL",
    startDate: "2026-09-01",
    endDate: "2026-09-01",
    completeDaysOnly: true,
    now: new Date("2026-09-02T00:00:00.000Z")
  });

  assert.equal(summary.endDate, "2026-09-01");
  assert.equal(summary.total.screenedShows, 2);
  assert.deepEqual(summary.excludedIncompleteDates, []);
});

test("till-now mode includes captured collection after the day settles with a missed show", () => {
  const summary = summarizeAnalyticsRows([
    row({ show_date: "2026-09-01", start_at: "2026-09-01T02:00:00.000Z" }),
    row({
      show_date: "2026-09-01",
      start_at: "2026-09-01T10:00:00.000Z",
      venue_code: "ASRM",
      status: "missed",
      snapshot_id: null,
      sold: null,
      capacity: null,
      collection_paise: null
    })
  ], {
    movieTitle: "Irumudi",
    venueCode: "ALL",
    startDate: "2026-09-01",
    endDate: "2026-09-01",
    completeDaysOnly: true,
    now: new Date("2026-09-02T00:00:00.000Z")
  });

  assert.equal(summary.endDate, "2026-09-01");
  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.capturedShows, 1);
  assert.deepEqual(summary.excludedIncompleteDates, []);
});

test("resolves a TicketNew internal event code before grouping", () => {
  const summary = summarizeAnalyticsRows([
    row({ event_code: "OBAV6L" }),
    row({ event_code: "OBAV6L", movie_title: "OBAV6L", movie_variant: "OBAV6L", sold: 300, collection_paise: 3_000_000 })
  ], {
    movieTitle: "Irumudi",
    startDate: "2026-08-21",
    endDate: "2026-08-21",
    now: new Date("2026-08-22T00:00:00.000Z")
  });

  assert.equal(summary.total.screenedShows, 2);
  assert.equal(summary.total.collectionPaise, 7_015_300);
});

test("builds two price tiers while combining same-price theatre classes", () => {
  const profiles = buildCapacityProfiles([
    {
      venue_code: "RTDM",
      captured_at: "2026-08-30T16:49:10.553Z",
      categories_json: JSON.stringify([
        { name: "BALCONY", listPricePaise: 17000, capacity: 132 },
        { name: "RESERVED", listPricePaise: 17000, capacity: 213 },
        { name: "FIRST CLASS", listPricePaise: 17000, capacity: 112 },
        { name: "SECOND CLASS", listPricePaise: 10000, capacity: 180 }
      ])
    }
  ]);

  assert.equal(profiles[0].capacity, 637);
  assert.deepEqual(profiles[0].tiers.map((tier) => [tier.listPricePaise, tier.capacity]), [
    [17000, 457],
    [10000, 180]
  ]);
});
