import { VENUES, venueForCode } from "./venues.js";

const API_NAME = "mpltalkies-schedule-v1";
const CITY = "Madanapalle";
const MAX_FUTURE_DAYS = 45;
const MAX_CHANGE_ROWS = 100;
const VENUE_CODES = Object.freeze(VENUES.map((venue) => venue.venueCode));

const jsonValue = (value, fallback) => {
  try { return value ? JSON.parse(value) : fallback; }
  catch { return fallback; }
};

function showTimeIsActionable(showDate, showTime, detectedAt) {
  const match = String(showTime || "").trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
  const detected = new Date(detectedAt);
  if (!match || !Number.isFinite(detected.getTime())) return true;
  let hour = Number(match[1]) % 12;
  if (match[3].toUpperCase() === "PM") hour += 12;
  const start = new Date(`${showDate}T${String(hour).padStart(2, "0")}:${match[2]}:00+05:30`);
  return !Number.isFinite(start.getTime()) || start.getTime() > detected.getTime();
}

function futureEventTimes(events, showDate, detectedAt) {
  return (Array.isArray(events) ? events : []).flatMap((event) => {
    const showTimes = (Array.isArray(event?.showTimes) ? event.showTimes : [])
      .filter((time) => showTimeIsActionable(showDate, time, detectedAt));
    return showTimes.length ? [{ ...event, showTimes }] : [];
  });
}

function bookingSlotKeys(events) {
  return new Set(events.flatMap((event) => event.showTimes.map((time) =>
    `${String(event.eventCode || event.movieTitle || "").toLowerCase()}|${String(time).toLowerCase()}`
  )));
}

function actionableChangePayload(payload, showDate, detectedAt) {
  if (payload?.kind !== "schedule_changed") return payload;
  const previous = futureEventTimes(payload.previous, showDate, detectedAt);
  const next = futureEventTimes(payload.next, showDate, detectedAt);
  const previousSlots = bookingSlotKeys(previous);
  const added = next.flatMap((event) => event.showTimes.filter((time) =>
    !previousSlots.has(`${String(event.eventCode || event.movieTitle || "").toLowerCase()}|${String(time).toLowerCase()}`)
  ));
  const removed = (Array.isArray(payload.removed) ? payload.removed : [])
    .filter((show) => showTimeIsActionable(showDate, show.showTime, detectedAt));
  if (!removed.length && !added.length) return null;
  return { ...payload, removed, previous, next };
}

function indiaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(now));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addDays(value, days) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new TypeError("Invalid schedule date");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return date.toISOString().slice(0, 10);
}

function venueCode(value = "ALL") {
  const code = String(value || "ALL").trim().toUpperCase();
  if (code !== "ALL" && !VENUE_CODES.includes(code)) throw new TypeError(`Unknown MPLTalkies venue ${code}`);
  return code;
}

function apiVenue(venue, shows = []) {
  const latestUpdatedAt = shows.reduce((latest, show) =>
    !latest || show.updatedAt > latest ? show.updatedAt : latest, null);
  return {
    code: venue.venueCode,
    name: venue.name,
    shortName: venue.shortName,
    platform: venue.platform,
    latestUpdatedAt,
    showCount: shows.length,
    movieCount: new Set(shows.map((show) => `${show.eventCode}:${show.movieTitle}`)).size,
    shows
  };
}

function apiShow(row) {
  return {
    eventCode: row.event_code,
    movieTitle: row.movie_title,
    movieVariant: row.movie_variant || "",
    showTime: row.show_time_label,
    startAt: row.start_at,
    cutoffAt: row.cutoff_at,
    sessionId: row.session_id,
    language: row.language || "",
    format: row.format || "",
    screenName: row.screen_name || "",
    provider: row.provider || (row.venue_code === "SCM" ? "district" : "bookmyshow"),
    bookingUrl: row.provider_url || null,
    lastSeenAt: row.last_seen_at,
    updatedAt: row.updated_at
  };
}

async function scheduleRows(db, { startDate, endDate, code }) {
  const placeholders = VENUE_CODES.map(() => "?").join(",");
  const filters = [
    "is_current=1",
    `venue_code IN (${placeholders})`,
    "show_date>=?",
    "show_date<=?"
  ];
  const values = [...VENUE_CODES, startDate, endDate];
  if (code !== "ALL") {
    filters.push("venue_code=?");
    values.push(code);
  }
  const result = await db.prepare(`SELECT
      venue_code, venue_name, show_date, show_time_label, start_at, cutoff_at,
      session_id, event_code, movie_title, movie_variant, language, format,
      screen_name, provider, provider_url, last_seen_at, updated_at
    FROM bms_testing_shows
    WHERE ${filters.join(" AND ")}
    ORDER BY show_date, venue_code, start_at, id`).bind(...values).all();
  return result.results || [];
}

function groupSchedules(rows, code) {
  const byDate = new Map();
  for (const row of rows) {
    if (!byDate.has(row.show_date)) byDate.set(row.show_date, new Map());
    const byVenue = byDate.get(row.show_date);
    if (!byVenue.has(row.venue_code)) byVenue.set(row.venue_code, []);
    byVenue.get(row.venue_code).push(apiShow(row));
  }
  const selectedVenues = code === "ALL" ? VENUES : [venueForCode(code)];
  return [...byDate.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([date, byVenue]) => {
    const venues = selectedVenues.map((venue) => apiVenue(venue, byVenue.get(venue.venueCode) || []));
    const shows = venues.flatMap((venue) => venue.shows);
    return {
      date,
      showCount: shows.length,
      movieCount: new Set(shows.map((show) => `${show.eventCode}:${show.movieTitle}`)).size,
      venueCount: venues.filter((venue) => venue.showCount).length,
      venues
    };
  });
}

function totals(dates) {
  const venues = new Set();
  const movies = new Set();
  let shows = 0;
  for (const date of dates) {
    for (const venue of date.venues) {
      if (venue.showCount) venues.add(venue.code);
      for (const show of venue.shows) movies.add(`${show.eventCode}:${show.movieTitle}`);
      shows += venue.showCount;
    }
  }
  return { dates: dates.length, venues: venues.size, movies: movies.size, shows };
}

export function scheduleApiVenues(now = new Date()) {
  return {
    api: API_NAME,
    city: CITY,
    generatedAt: new Date(now).toISOString(),
    venues: VENUES.map((venue) => ({
      code: venue.venueCode,
      name: venue.name,
      shortName: venue.shortName,
      platform: venue.platform
    }))
  };
}

export async function scheduleApiForDate(db, { date, venue = "ALL", now = new Date() }) {
  const code = venueCode(venue);
  const rows = await scheduleRows(db, { startDate: date, endDate: date, code });
  const dates = groupSchedules(rows, code);
  const emptyVenues = (code === "ALL" ? VENUES : [venueForCode(code)]).map((item) => apiVenue(item));
  const day = dates[0] || { date, showCount: 0, movieCount: 0, venueCount: 0, venues: emptyVenues };
  return {
    api: API_NAME,
    city: CITY,
    generatedAt: new Date(now).toISOString(),
    date,
    venueCode: code,
    totals: { venues: day.venueCount, movies: day.movieCount, shows: day.showCount },
    venues: day.venues
  };
}

export async function scheduleApiFutureBookings(db, {
  fromDate = null,
  days = MAX_FUTURE_DAYS,
  venue = "ALL",
  now = new Date()
} = {}) {
  const code = venueCode(venue);
  const today = indiaDate(now);
  const startDate = fromDate || addDays(today, 1);
  const dayCount = Math.max(1, Math.min(MAX_FUTURE_DAYS, Math.trunc(Number(days) || MAX_FUTURE_DAYS)));
  const endDate = addDays(startDate, dayCount - 1);
  const rows = await scheduleRows(db, { startDate, endDate, code });
  const dates = groupSchedules(rows, code);
  return {
    api: API_NAME,
    city: CITY,
    generatedAt: new Date(now).toISOString(),
    fromDate: startDate,
    throughDate: endDate,
    venueCode: code,
    totals: totals(dates),
    dates
  };
}

export async function scheduleApiChanges(db, {
  fromDate = null,
  throughDate = null,
  venue = "ALL",
  limit = 50,
  now = new Date()
} = {}) {
  const code = venueCode(venue);
  const startDate = fromDate || indiaDate(now);
  const endDate = throughDate || addDays(startDate, MAX_FUTURE_DAYS);
  const rowLimit = Math.max(1, Math.min(MAX_CHANGE_ROWS, Math.trunc(Number(limit) || 50)));
  const placeholders = VENUE_CODES.map(() => "?").join(",");
  const filters = [
    "event_type='booking_opened'",
    `venue_code IN (${placeholders})`,
    "show_date>=?",
    "show_date<=?"
  ];
  const values = [...VENUE_CODES, startDate, endDate];
  if (code !== "ALL") {
    filters.push("venue_code=?");
    values.push(code);
  }
  values.push(rowLimit);
  const result = await db.prepare(`SELECT event_key, show_date, venue_code, payload_json, created_at
    FROM notification_events WHERE ${filters.join(" AND ")}
    ORDER BY created_at DESC, id DESC LIMIT ?`).bind(...values).all();
  const changes = (result.results || []).flatMap((row) => {
    const payload = actionableChangePayload(jsonValue(row.payload_json, {}), row.show_date, row.created_at);
    if (!payload) return [];
    const venueConfig = venueForCode(row.venue_code);
    return [{
      id: row.event_key,
      kind: payload.kind || "booking_opened",
      detectedAt: row.created_at,
      showDate: row.show_date,
      venueCode: row.venue_code,
      venueName: venueConfig?.shortName || payload.venueName || row.venue_code,
      details: payload
    }];
  });
  return {
    api: API_NAME,
    city: CITY,
    generatedAt: new Date(now).toISOString(),
    fromDate: startDate,
    throughDate: endDate,
    venueCode: code,
    count: changes.length,
    changes
  };
}

