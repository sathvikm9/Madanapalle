import { canonicalMovieTitle, indiaDateCode, isoDateFromCode, movieReleaseSchedule, movieTitleKey } from "@skct/core";
import { parseJson, resolveInternalMovieCodes } from "./logic.js";
import { publicVenues, venueForCode } from "./venues.js";
import { EFFECTIVE_SHOWS_CTE } from "./source-policy.js";

export const ANALYTICS_FIRST_DATE = "2026-08-21";

function canonicalShows(rows) {
  return resolveInternalMovieCodes(rows.map((row) => ({
    ...row,
    venueCode: row.venue_code,
    eventCode: row.event_code,
    movieTitle: row.movie_title,
    movieVariant: row.movie_variant
  }))).map((show) => ({
    ...show,
    movieTitle: canonicalMovieTitle(show.movieTitle)
  }));
}

function emptyTotals() {
  return {
    screenedShows: 0,
    capturedShows: 0,
    housefullShows: 0,
    ticketsSold: 0,
    capacity: 0,
    collectionPaise: 0
  };
}

export function buildCapacityProfiles(rows) {
  const profiles = new Map();
  for (const row of rows) {
    if (profiles.has(row.venue_code)) continue;
    const categories = parseJson(row.categories_json, []).filter((category) =>
      Number(category.capacity) > 0 && Number(category.listPricePaise) > 0
    );
    if (!categories.length) continue;

    const tiers = new Map();
    for (const category of categories) {
      const listPricePaise = Number(category.listPricePaise);
      const tier = tiers.get(listPricePaise) || {
        listPricePaise,
        capacity: 0,
        classes: []
      };
      tier.capacity += Number(category.capacity);
      tier.classes.push(String(category.name || "Class"));
      tiers.set(listPricePaise, tier);
    }

    const groupedTiers = Array.from(tiers.values()).sort((left, right) => right.listPricePaise - left.listPricePaise);
    profiles.set(row.venue_code, {
      venueCode: row.venue_code,
      theatreName: venueForCode(row.venue_code)?.shortName || row.venue_code,
      capacity: groupedTiers.reduce((total, tier) => total + tier.capacity, 0),
      sourceCapturedAt: row.captured_at,
      tiers: groupedTiers
    });
  }

  const order = new Map(["SCM", "ASRM", "RTDM", "SKMD", "MSDR", "SUTD"].map((code, index) => [code, index]));
  return Array.from(profiles.values()).sort((left, right) =>
    (order.get(left.venueCode) ?? 99) - (order.get(right.venueCode) ?? 99)
  );
}

export function buildAnalyticsCatalogMovies(rows, releaseDates = new Map(), activeDate = null) {
  const movies = new Map();
  for (const show of canonicalShows(rows || [])) {
    const key = movieTitleKey(show.movieTitle);
    if (!key) continue;
    const movie = movies.get(key) || {
      title: canonicalMovieTitle(show.movieTitle),
      firstTrackedDate: show.show_date,
      firstTrackedStartAt: show.start_at,
      lastTrackedDate: show.show_date,
      capturedShows: 0,
      ticketsSold: 0,
      collectionPaise: 0,
      // Running means the title is on the authoritative schedule for the
      // current India calendar day. A farther-out date can be stale while the
      // booking watcher is rotating through future dates, so it must never be
      // allowed to keep a replaced movie marked as Running.
      isRunning: false
    };
    // A District screening may precede the first BookMyShow row for a film.
    if (!movie.bmsEventCode && /^ET\d+$/i.test(show.eventCode)) {
      movie.bmsEventCode = show.eventCode.toUpperCase();
    }
    if (show.start_at < movie.firstTrackedStartAt) {
      movie.firstTrackedDate = show.show_date;
      movie.firstTrackedStartAt = show.start_at;
    }
    if (show.show_date > movie.lastTrackedDate) movie.lastTrackedDate = show.show_date;
    if (activeDate && show.show_date === activeDate) movie.isRunning = true;
    if (show.status === "completed" && show.snapshot_id) {
      movie.capturedShows += 1;
      movie.ticketsSold += Number(show.sold || 0);
      movie.collectionPaise += Number(show.collection_paise || 0);
    }
    movies.set(key, movie);
  }

  return Array.from(movies.values())
    .map((movie) => ({
      ...movie,
      ...movieReleaseSchedule(movie.firstTrackedStartAt, releaseDates.get(movieTitleKey(movie.title)))
    }))
    .sort((left, right) =>
      right.collectionPaise - left.collectionPaise
      || right.ticketsSold - left.ticketsSold
      || left.title.localeCompare(right.title)
    );
}

function addShow(totals, show) {
  totals.screenedShows += 1;
  if (!show.snapshot_id || show.status !== "completed") return;
  totals.capturedShows += 1;
  totals.ticketsSold += Number(show.sold || 0);
  totals.capacity += Number(show.capacity || 0);
  totals.collectionPaise += Number(show.collection_paise || 0);
  if (Number(show.capacity) > 0 && Number(show.sold) >= Number(show.capacity)) {
    totals.housefullShows += 1;
  }
}

export function summarizeAnalyticsRows(rows, {
  movieTitle,
  venueCode = "ALL",
  startDate,
  endDate,
  completeDaysOnly = false,
  now = new Date()
}) {
  const shows = canonicalShows(rows);
  const wantedTitle = movieTitleKey(movieTitle);
  const allMovies = movieTitle === "ALL";
  const nowMs = now.getTime();
  const venues = new Map();
  const days = new Map();
  const total = emptyTotals();
  let resolvedTitle = allMovies ? "All movies" : movieTitle;

  // A "till now" report must not mix an actively running day into historical
  // totals. Once every show is terminal, retain the captured collection even
  // when one provider read was missed; screened/captured coverage makes that
  // partial total explicit instead of hiding the whole day.
  const dateCompletion = new Map();
  for (const show of shows) {
    if (show.show_date < startDate || show.show_date > endDate) continue;
    const state = dateCompletion.get(show.show_date) || { total: 0, terminal: 0 };
    state.total += 1;
    if ((show.status === "completed" && show.snapshot_id) || show.status === "missed") {
      state.terminal += 1;
    }
    dateCompletion.set(show.show_date, state);
  }
  const latestDateState = dateCompletion.get(endDate);
  const latestDateIsSettled = Boolean(
    latestDateState?.total > 0 && latestDateState.terminal === latestDateState.total
  );
  const excludedIncompleteDates = completeDaysOnly && !latestDateIsSettled ? [endDate] : [];

  for (const show of shows) {
    if (!allMovies && movieTitleKey(show.movieTitle) !== wantedTitle) continue;
    if (show.show_date < startDate || show.show_date > endDate) continue;
    if (venueCode !== "ALL" && show.venue_code !== venueCode) continue;
    if (completeDaysOnly && show.show_date === endDate && !latestDateIsSettled) continue;
    if (new Date(show.start_at).getTime() > nowMs) continue;

    if (!allMovies) resolvedTitle = canonicalMovieTitle(show.movieTitle);
    const venue = venues.get(show.venue_code) || {
      code: show.venue_code,
      name: venueForCode(show.venue_code)?.shortName || show.venue_code,
      movies: new Map(),
      ...emptyTotals()
    };
    const movieKey = movieTitleKey(show.movieTitle);
    const venueMovie = venue.movies.get(movieKey) || {
      title: canonicalMovieTitle(show.movieTitle),
      ...emptyTotals()
    };
    const day = days.get(show.show_date) || {
      date: show.show_date,
      venues: new Map(),
      ...emptyTotals()
    };
    const dayVenue = day.venues.get(show.venue_code) || {
      code: show.venue_code,
      name: venueForCode(show.venue_code)?.shortName || show.venue_code,
      ...emptyTotals()
    };
    addShow(total, show);
    addShow(venue, show);
    addShow(venueMovie, show);
    addShow(day, show);
    addShow(dayVenue, show);
    day.venues.set(show.venue_code, dayVenue);
    venue.movies.set(movieKey, venueMovie);
    venues.set(show.venue_code, venue);
    days.set(show.show_date, day);
  }

  const venueOrder = new Map(["SCM", "ASRM", "RTDM", "SKMD", "MSDR", "SUTD"].map((code, index) => [code, index]));
  const byVenue = Array.from(venues.values())
    .sort((left, right) => (venueOrder.get(left.code) ?? 99) - (venueOrder.get(right.code) ?? 99))
    .map(({ movies, ...venue }) => ({
      ...venue,
      movies: Array.from(movies.values()).sort((left, right) => left.title.localeCompare(right.title))
    }));
  const includedDates = Array.from(days.keys()).sort();
  const byDay = Array.from(days.values())
    .sort((left, right) => left.date.localeCompare(right.date))
    .map(({ venues: dayVenues, ...day }) => ({
      ...day,
      venues: Array.from(dayVenues.values()).sort((left, right) =>
        right.collectionPaise - left.collectionPaise
        || right.screenedShows - left.screenedShows
        || left.name.localeCompare(right.name)
      )
    }));

  return {
    movieTitle: resolvedTitle,
    venueCode,
    startDate,
    endDate: completeDaysOnly && includedDates.length ? includedDates.at(-1) : endDate,
    requestedEndDate: endDate,
    completeDaysOnly,
    excludedIncompleteDates,
    total,
    venues: byVenue,
    days: byDay
  };
}

export async function analyticsCatalog(db, now = new Date()) {
  const result = await db.prepare(
    `WITH ${EFFECTIVE_SHOWS_CTE}
     SELECT venue_code, event_code, movie_title, movie_variant, show_date,
       start_at, status, snapshot_id, sold, collection_paise, categories_json, captured_at
     FROM effective_shows
     WHERE show_date>=?
     ORDER BY show_date ASC, start_at ASC`
  ).bind(ANALYTICS_FIRST_DATE).all();
  const releaseResult = await db.prepare(
    `SELECT movie_key, status, release_date, district_poster, district_banner
     FROM movie_releases
     WHERE (status='verified' AND release_date IS NOT NULL)
       OR district_poster IS NOT NULL OR district_banner IS NOT NULL`
  ).all();
  const releaseDates = new Map();
  const artwork = new Map();
  for (const row of releaseResult.results || []) {
    const key = movieTitleKey(row.movie_key);
    if (row.status === "verified" && row.release_date) releaseDates.set(key, row.release_date);
    if (row.district_poster || row.district_banner) {
      artwork.set(key, { districtPoster: row.district_poster, districtBanner: row.district_banner });
    }
  }

  return {
    firstLiveDate: ANALYTICS_FIRST_DATE,
    generatedAt: now.toISOString(),
    venues: publicVenues(),
    capacityProfiles: buildCapacityProfiles([...(result.results || [])].sort((left, right) =>
      String(right.captured_at || "").localeCompare(String(left.captured_at || ""))
    )),
    movies: buildAnalyticsCatalogMovies(
      result.results || [],
      releaseDates,
      isoDateFromCode(indiaDateCode(now))
    ).map(movie => ({ ...movie, ...artwork.get(movieTitleKey(movie.title)) }))
  };
}

export async function analyticsReportStatus(db, now = new Date()) {
  const row = await db.prepare(
    `WITH ${EFFECTIVE_SHOWS_CTE}
     SELECT MAX(completed.show_date) AS latest_completed_date
     FROM (
       SELECT show_date
       FROM effective_shows
       WHERE show_date>=?
       GROUP BY show_date
       HAVING COUNT(*)>0
         AND SUM(CASE
           WHEN status='completed' AND snapshot_id IS NOT NULL THEN 1
           WHEN status='missed' THEN 1
           ELSE 0
         END)=COUNT(*)
     ) completed`
  ).bind(ANALYTICS_FIRST_DATE).first();

  const latestReportableDate = row?.latest_completed_date || null;
  return {
    firstLiveDate: ANALYTICS_FIRST_DATE,
    latestCompletedDate: latestReportableDate,
    latestReportableDate,
    generatedAt: now.toISOString()
  };
}

export async function analyticsSummary(db, filters, now = new Date()) {
  const result = await db.prepare(
    `WITH ${EFFECTIVE_SHOWS_CTE}
     SELECT venue_code, event_code, movie_title, movie_variant, show_date,
       start_at, status, snapshot_id, capacity, sold, collection_paise
     FROM effective_shows
     WHERE show_date BETWEEN ? AND ?
     ORDER BY start_at ASC, venue_code ASC`
  ).bind(filters.startDate, filters.endDate).all();

  return {
    ...summarizeAnalyticsRows(result.results || [], { ...filters, now }),
    generatedAt: now.toISOString()
  };
}
