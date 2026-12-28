// The watchlist and what has opened for each watched movie. Pure functions over a plain state
// object, so the checker, the Telegram bot and the tests all share one set of rules.
import { titleKey, titleMatches } from "./match.js";
import { venueByCode } from "./venues.js";

export const MAX_WATCHES = 20;
const MAX_ALERT_LOG = 100;

export function emptyState() {
  return {
    version: 1,
    nextId: 1,
    watches: [],
    cityMovies: [],
    cityCheckedAt: null,
    health: {},
    alerts: [],
    telegram: { offset: 0 },
    heartbeatDate: null
  };
}

export function normalizeState(raw) {
  const base = emptyState();
  const state = { ...base, ...(raw && typeof raw === "object" ? raw : {}) };
  state.watches = Array.isArray(state.watches) ? state.watches : [];
  for (const watch of state.watches) {
    watch.openings ||= {};
    watch.matchedCodes ||= [];
    watch.baselined ??= true;
  }
  state.alerts = Array.isArray(state.alerts) ? state.alerts.slice(-MAX_ALERT_LOG) : [];
  state.health ||= {};
  state.telegram ||= { offset: 0 };
  return state;
}

export const activeWatches = (state) => state.watches.filter((watch) => watch.active);
export const waitingWatches = (state) => activeWatches(state).filter((watch) => !Object.keys(watch.openings).length);

export function addWatch(state, name, { by = "", now = new Date() } = {}) {
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  const key = titleKey(clean);
  if (!key) return { error: "That doesn't look like a movie name." };
  const existing = activeWatches(state).find((watch) => watch.key === key);
  if (existing) return { watch: existing, existed: true };
  if (activeWatches(state).length >= MAX_WATCHES) return { error: `You can watch up to ${MAX_WATCHES} movies at once. Stop one first.` };
  const watch = {
    id: state.nextId++,
    name: clean,
    key,
    addedAt: now.toISOString(),
    addedBy: String(by),
    active: true,
    baselined: false,
    matchedCodes: [],
    matchedTitle: null,
    openings: {}
  };
  state.watches.push(watch);
  return { watch };
}

export function stopWatch(state, ref, now = new Date()) {
  const text = String(ref || "").trim().replace(/^#/, "");
  const active = activeWatches(state);
  const watch = /^\d+$/.test(text)
    ? active.find((candidate) => candidate.id === Number(text))
    : active.find((candidate) => candidate.key === titleKey(text)) || active.find((candidate) => titleMatches(text, candidate.name));
  if (!watch) return null;
  watch.active = false;
  watch.stoppedAt = now.toISOString();
  return watch;
}

// The city list says which BookMyShow movies are bookable somewhere in Madanapalle.
// Returns the watches that newly appear there, so the checker can scan the theatres at once.
export function applyCityList(state, movies, now = new Date()) {
  state.cityMovies = movies.map(({ code, title }) => ({ code, title }));
  state.cityCheckedAt = now.toISOString();
  const triggered = [];
  for (const watch of activeWatches(state)) {
    const hits = movies.filter((movie) => titleMatches(watch.name, movie.title));
    const codes = hits.map((movie) => movie.code).filter((code) => !watch.matchedCodes.includes(code));
    if (hits.length && !watch.matchedTitle) watch.matchedTitle = hits[0].title;
    if (codes.length) {
      watch.matchedCodes.push(...codes);
      triggered.push(watch);
    }
  }
  return triggered;
}

const openingKey = (venueCode, date) => `${venueCode}|${date}`;

// One parsed theatre page (one theatre, one date). Records what is open for each watched movie
// and returns the new openings to alert about. Shows already known stay quiet.
export function applyVenueScan(state, scan, now = new Date()) {
  const events = [];
  for (const watch of activeWatches(state)) {
    const movies = scan.movies.filter((movie) => titleMatches(watch.name, movie.title));
    if (!movies.length) continue;
    const key = openingKey(scan.venueCode, scan.date);
    const versions = movies.flatMap((movie) => movie.versions.map((version) => ({
      code: version.code,
      language: version.language,
      format: version.format,
      title: movie.title,
      shows: version.shows
    })));
    const times = [...new Set(versions.flatMap((version) => version.shows.map((show) => show.time)))];
    const previous = watch.openings[key];
    const knownTimes = new Set(previous?.times || []);
    const addedTimes = times.filter((time) => !knownTimes.has(time));
    watch.matchedTitle ||= movies[0].title;
    watch.openings[key] = {
      venueCode: scan.venueCode,
      date: scan.date,
      title: movies[0].title,
      times,
      versions: versions.map(({ code, language, format, shows }) => ({ code, language, format, shows })),
      firstSeenAt: previous?.firstSeenAt || now.toISOString(),
      lastSeenAt: now.toISOString()
    };
    if (!watch.baselined) continue;
    if (!previous) events.push({ kind: "opened", watch, venueCode: scan.venueCode, date: scan.date, title: movies[0].title, times, versions });
    else if (addedTimes.length) events.push({ kind: "more_shows", watch, venueCode: scan.venueCode, date: scan.date, title: movies[0].title, times: addedTimes, versions });
  }
  return events;
}

// After the first full scan of a new watch: what was already open goes in the reply, not as alerts.
export function finishBaseline(state) {
  const done = [];
  for (const watch of activeWatches(state)) {
    if (watch.baselined) continue;
    watch.baselined = true;
    done.push(watch);
  }
  return done;
}

export function pruneOldOpenings(state, todayIso) {
  for (const watch of state.watches) {
    for (const [key, opening] of Object.entries(watch.openings)) if (opening.date < todayIso) delete watch.openings[key];
  }
}

export function logAlert(state, text, now = new Date()) {
  state.alerts.push({ at: now.toISOString(), text });
  if (state.alerts.length > MAX_ALERT_LOG) state.alerts.splice(0, state.alerts.length - MAX_ALERT_LOG);
}

export function openingsByVenue(watch) {
  const byVenue = new Map();
  for (const opening of Object.values(watch.openings)) {
    if (!byVenue.has(opening.venueCode)) byVenue.set(opening.venueCode, []);
    byVenue.get(opening.venueCode).push(opening);
  }
  for (const list of byVenue.values()) list.sort((a, b) => a.date.localeCompare(b.date));
  return [...byVenue.entries()].map(([code, list]) => ({ venue: venueByCode(code), openings: list }));
}

// What the public Alerts tab may show: no chat IDs or bot details.
export function publicState(state, now = new Date()) {
  return {
    version: 1,
    generatedAt: now.toISOString(),
    cityCheckedAt: state.cityCheckedAt,
    cityMovies: state.cityMovies,
    health: state.health,
    watches: state.watches
      .filter((watch) => watch.active || (watch.stoppedAt && Date.parse(watch.stoppedAt) > now.getTime() - 7 * 864e5))
      .map((watch) => ({
        id: watch.id,
        name: watch.name,
        active: watch.active,
        addedAt: watch.addedAt,
        stoppedAt: watch.stoppedAt || null,
        matchedTitle: watch.matchedTitle,
        openings: Object.values(watch.openings).sort((a, b) => a.date.localeCompare(b.date) || a.venueCode.localeCompare(b.venueCode))
      })),
    alerts: state.alerts.slice(-50).reverse()
  };
}
