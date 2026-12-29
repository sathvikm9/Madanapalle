// The watchlist and what has opened for each watched movie. Pure functions over a plain state
// object, so the checker, the Telegram bot and the tests all share one set of rules.
import { titleKey, titleMatches } from "./match.js";
import { VENUES, venueByCode } from "./venues.js";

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
    watch.aliases ||= [];
    watch.confirmed ||= [];
    watch.rejected ||= [];
    watch.pending ||= [];
    watch.keepWatching ??= true; // movies added before this option kept watching
  }
  state.alerts = Array.isArray(state.alerts) ? state.alerts.slice(-MAX_ALERT_LOG) : [];
  state.health ||= {};
  state.telegram ||= { offset: 0 };
  return state;
}

export const activeWatches = (state) => state.watches.filter((watch) => watch.active);
export const waitingWatches = (state) => activeWatches(state).filter((watch) => !Object.keys(watch.openings).length);

// A release date (YYYY-MM-DD, India time) narrows a watch to that one date: only that date is
// checked and alerted. Past dates are ignored, so the watch then covers every date again.
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const indiaDay = (now) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
export function checkReleaseDate(value, now = new Date()) {
  if (value === null || value === undefined || value === "") return { date: null };
  const text = String(value).trim();
  const parsed = new Date(`${text}T00:00:00Z`);
  if (!ISO_DAY.test(text) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text) return { error: "Use a date like 2027-01-01." };
  if (text < indiaDay(now)) return { error: "That date has already passed." };
  return { date: text };
}
export const targetDate = (watch, now = new Date()) => (watch.releaseDate && watch.releaseDate >= indiaDay(now) ? watch.releaseDate : null);

// Sets or clears a watch's release date. Openings and name matches on other dates are dropped.
export function setReleaseDate(state, id, value, now = new Date()) {
  const watch = watchById(state, id);
  if (!watch) return { error: "That movie isn't on the watchlist." };
  const checked = checkReleaseDate(value, now);
  if (checked.error) return checked;
  if (watch.anyMovie && !checked.date) return { error: "An any-movie alert needs a date." };
  if (watch.anyMovie && activeWatches(state).some((other) => other !== watch && other.key === `any:${checked.date}`)) return { error: "That date is already being watched." };
  if (watch.anyMovie) watch.key = `any:${checked.date}`;
  const changed = (watch.releaseDate || null) !== checked.date;
  watch.releaseDate = checked.date;
  if (checked.date) {
    for (const key of Object.keys(watch.openings)) if (watch.openings[key].date !== checked.date) delete watch.openings[key];
    watch.pending = watch.pending.filter((entry) => entry.date === checked.date);
  }
  return { watch, changed };
}

// "Any movie on a date": every movie that opens bookings for that date at any of the 6 theatres.
export function addAnyMovie(state, date, { by = "", now = new Date() } = {}) {
  if (!date) return { error: "Pick the date to watch." };
  const key = `any:${date}`;
  const existing = activeWatches(state).find((watch) => watch.key === key);
  if (existing) return { watch: existing, existed: true };
  if (activeWatches(state).length >= MAX_WATCHES) return { error: `You can watch up to ${MAX_WATCHES} movies at once. Stop one first.` };
  const watch = {
    id: state.nextId++, name: "Any movie", key, anyMovie: true, addedAt: now.toISOString(), addedBy: String(by),
    releaseDate: date, keepWatching: true, active: true, baselined: false,
    matchedCodes: [], matchedTitle: null, aliases: [], confirmed: [], rejected: [], pending: [], openings: {}
  };
  state.watches.push(watch);
  return { watch };
}

export function setKeepWatching(state, id, keep) {
  const watch = watchById(state, id);
  if (!watch) return { error: "That movie isn't on the watchlist." };
  watch.keepWatching = Boolean(keep);
  return { watch };
}

// Theatres where the watch is open with a version you confirmed is this movie.
export function confirmedTheatres(watch) {
  const codes = new Set((watch.confirmed || []).map((entry) => entry.code));
  return [...new Set(Object.values(watch.openings)
    .filter((opening) => opening.versions.some((version) => codes.has(version.code)))
    .map((opening) => opening.venueCode))];
}

// Stops watches that are done: opened (and confirmed) somewhere when only the first theatre was
// wanted, or open at all 6 theatres. A match by name alone waits for your yes first.
export function finishWatches(state, now = new Date()) {
  const done = [];
  for (const watch of activeWatches(state)) {
    if (watch.anyMovie) {
      if (!targetDate(watch, now)) {
        watch.active = false;
        watch.stoppedAt = now.toISOString();
        watch.stoppedReason = "date_passed";
        done.push({ watch, reason: "date_passed", theatres: [] });
      }
      continue;
    }
    if (!watch.baselined) continue;
    const theatres = confirmedTheatres(watch);
    const reason = theatres.length >= VENUES.length ? "all" : !watch.keepWatching && theatres.length ? "first" : null;
    if (!reason) continue;
    watch.active = false;
    watch.stoppedAt = now.toISOString();
    watch.stoppedReason = reason;
    done.push({ watch, reason, theatres });
  }
  return done;
}

export function addWatch(state, name, { by = "", now = new Date(), releaseDate = null, keepWatching = false, anyMovie = false } = {}) {
  const checked = checkReleaseDate(releaseDate, now);
  if (checked.error) return checked;
  if (anyMovie) return addAnyMovie(state, checked.date, { by, now });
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
    releaseDate: checked.date,
    // false: stop after the first theatre opens; true: keep watching for more theatres.
    keepWatching: Boolean(keepWatching),
    active: true,
    baselined: false,
    matchedCodes: [],
    matchedTitle: null,
    aliases: [],
    confirmed: [],   // codes you said are this movie (per site): matched exactly from then on
    rejected: [],    // codes you said are a different movie: never alerted again
    pending: [],     // codes matched by name only, waiting for your yes/no
    openings: {}
  };
  state.watches.push(watch);
  return { watch };
}

export const watchById = (state, id) => activeWatches(state).find((watch) => watch.id === Number(id)) || null;

// Every name this watch answers to: the one you typed plus any extra names you added.
export const watchNames = (watch) => [watch.name, ...(watch.aliases || [])];
const nameMatches = (watch, title) => watchNames(watch).some((name) => titleMatches(name, title));

export function addAlias(state, id, name) {
  const watch = watchById(state, id);
  if (!watch) return { error: "That movie isn't on the watchlist." };
  const clean = String(name || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!titleKey(clean)) return { error: "That doesn't look like a movie name." };
  if (watchNames(watch).some((existing) => titleKey(existing) === titleKey(clean))) return { watch };
  if (watch.aliases.length >= 5) return { error: "A movie can have up to 5 extra names." };
  watch.aliases.push(clean);
  return { watch, added: true };
}

export function removeAlias(state, id, name) {
  const watch = watchById(state, id);
  if (!watch) return { error: "That movie isn't on the watchlist." };
  watch.aliases = watch.aliases.filter((alias) => titleKey(alias) !== titleKey(name));
  return { watch };
}

// Your answer to "Is this your movie?" for one site's code.
export function confirmMatch(state, id, code, isThisMovie) {
  const watch = watchById(state, id);
  if (!watch) return { error: "That movie isn't on the watchlist." };
  const entry = watch.pending.find((candidate) => candidate.code === code);
  if (!entry) return { error: "That match was already answered." };
  watch.pending = watch.pending.filter((candidate) => candidate.code !== code);
  if (isThisMovie) {
    watch.confirmed.push({ code, site: entry.site, title: entry.title, language: entry.language, format: entry.format });
    watch.matchedTitle = entry.title;
  } else {
    watch.rejected.push(code);
    // Forget whatever was recorded only because of the wrong movie.
    for (const [key, opening] of Object.entries(watch.openings)) {
      opening.versions = opening.versions.filter((version) => version.code !== code);
      if (!opening.versions.length) delete watch.openings[key];
      else opening.times = [...new Set(opening.versions.flatMap((version) => version.shows.map((show) => show.time)))];
    }
    if (!Object.keys(watch.openings).length && !watch.confirmed.length) watch.matchedTitle = null;
  }
  return { watch, entry };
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
    if (watch.anyMovie) continue;
    const hits = movies.filter((movie) => nameMatches(watch, movie.title));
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
// An any-movie watch keeps one opening per theatre, date and movie, so a second movie opening at a
// theatre that already shows another one still alerts.
function applyAnyMovie(watch, scan, now) {
  const events = [];
  const prefix = openingKey(scan.venueCode, scan.date);
  const seen = new Set();
  for (const movie of scan.movies) {
    const versions = movie.versions.filter((version) => version.shows.length);
    if (!versions.length) continue;
    const movieCode = movie.code || versions[0].code;
    const key = `${prefix}|${movieCode}`;
    seen.add(key);
    const previous = watch.openings[key];
    const times = [...new Set(versions.flatMap((version) => version.shows.map((show) => show.time)))];
    const knownTimes = new Set(previous?.times || []);
    const addedTimes = times.filter((time) => !knownTimes.has(time));
    watch.openings[key] = {
      venueCode: scan.venueCode, date: scan.date, title: movie.title, times,
      versions: versions.map(({ code, language, format, shows }) => ({ code, language, format, shows })),
      firstSeenAt: previous?.firstSeenAt || now.toISOString(), lastSeenAt: now.toISOString()
    };
    if (!watch.baselined) continue;
    const event = { watch, venueCode: scan.venueCode, date: scan.date, title: movie.title, versions, needsConfirm: false };
    if (!previous) events.push({ ...event, kind: "opened", times });
    else if (addedTimes.length) events.push({ ...event, kind: "more_shows", times: addedTimes });
  }
  for (const key of Object.keys(watch.openings)) if (key.startsWith(`${prefix}|`) && !seen.has(key)) delete watch.openings[key];
  return events;
}

export function applyVenueScan(state, scan, now = new Date()) {
  const events = [];
  const site = venueByCode(scan.venueCode)?.provider || "bookmyshow";
  for (const watch of activeWatches(state)) {
    // A watch with a release date only looks at that date.
    const only = targetDate(watch, now);
    if (only && only !== scan.date) continue;
    if (watch.anyMovie) {
      if (only) events.push(...applyAnyMovie(watch, scan, now));
      continue;
    }
    const key = openingKey(scan.venueCode, scan.date);
    const confirmedCodes = new Set(watch.confirmed.map((entry) => entry.code));
    const versions = [];
    for (const movie of scan.movies) {
      for (const version of movie.versions) {
        if (!version.code || watch.rejected.includes(version.code)) continue;
        let status = null;
        if (confirmedCodes.has(version.code)) status = "confirmed";
        else if (nameMatches(watch, movie.title)) status = "pending";
        if (!status) continue;
        if (status === "pending" && !watch.pending.some((entry) => entry.code === version.code)) {
          watch.pending.push({ code: version.code, site, title: movie.title, language: version.language, format: version.format, venueCode: scan.venueCode, date: scan.date, seenAt: now.toISOString() });
        }
        versions.push({ code: version.code, language: version.language, format: version.format, title: movie.title, shows: version.shows, status });
      }
    }
    const previous = watch.openings[key];
    if (!versions.length) {
      // Gone from this theatre on this date (removed, or answered "not my movie").
      if (previous) delete watch.openings[key];
      continue;
    }
    const title = versions[0].title;
    const times = [...new Set(versions.flatMap((version) => version.shows.map((show) => show.time)))];
    const knownTimes = new Set(previous?.times || []);
    const addedTimes = times.filter((time) => !knownTimes.has(time));
    watch.matchedTitle ||= title;
    watch.openings[key] = {
      venueCode: scan.venueCode,
      date: scan.date,
      title,
      times,
      versions: versions.map(({ code, language, format, shows }) => ({ code, language, format, shows })),
      firstSeenAt: previous?.firstSeenAt || now.toISOString(),
      lastSeenAt: now.toISOString()
    };
    if (!watch.baselined) continue;
    const needsConfirm = versions.some((version) => version.status === "pending");
    if (!previous) events.push({ kind: "opened", watch, venueCode: scan.venueCode, date: scan.date, title, times, versions, needsConfirm });
    else if (addedTimes.length) events.push({ kind: "more_shows", watch, venueCode: scan.venueCode, date: scan.date, title, times: addedTimes, versions, needsConfirm });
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
    schedule: state.schedule || null,
    watches: state.watches
      .filter((watch) => watch.active || (watch.stoppedAt && Date.parse(watch.stoppedAt) > now.getTime() - 7 * 864e5))
      .map((watch) => ({
        id: watch.id,
        name: watch.name,
        aliases: watch.aliases || [],
        releaseDate: watch.releaseDate || null,
        keepWatching: watch.keepWatching !== false,
        anyMovie: Boolean(watch.anyMovie),
        active: watch.active,
        baselined: watch.baselined,
        confirmed: watch.confirmed || [],
        pending: watch.pending || [],
        rejectedCount: (watch.rejected || []).length,
        addedAt: watch.addedAt,
        stoppedAt: watch.stoppedAt || null,
        matchedTitle: watch.matchedTitle,
        openings: Object.values(watch.openings).sort((a, b) => a.date.localeCompare(b.date) || a.venueCode.localeCompare(b.venueCode))
      })),
    alerts: state.alerts.slice(-50).reverse()
  };
}
