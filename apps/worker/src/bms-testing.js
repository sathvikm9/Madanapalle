import { calculateCollection, movieRunIsAvailable, movieTitleKey } from "@skct/core";
import puppeteer from "@cloudflare/puppeteer";
import { venueForCode } from "./venues.js";
import { serverSlotSql } from "./source-policy.js";

const BMS_BASE = "https://in.bookmyshow.com";
const BMS_HOME = `${BMS_BASE}/explore/home/madanapalle`;
const BMS_SEAT_ENDPOINT = "https://services-in.bookmyshow.com/doTrans.aspx";
const DISTRICT_BASE = "https://www.district.in";
// Refresh periodically, then schedule one last theatre-page read before every
// show. The preflight catches same-day movie/session replacements without the
// cost of polling all six Browser Rendering pages every few minutes.
export const BMS_DISCOVERY_INTERVAL_MS = 6 * 60 * 60_000;
export const BMS_DISCOVERY_PREFLIGHT_MS = 30 * 60_000;
export const BMS_DISCOVERY_FINAL_PREFLIGHT_MS = 5 * 60_000;
export const BOOKING_WATCH_INTERVAL_MS = 90 * 60_000;
export const BOOKING_WATCH_BROWSER_BUDGET_MS = 8 * 60_000;
export const BOOKING_WATCH_EMPTY_CONFIRMATION_MS = 5 * 60_000;
export const DISTRICT_BOOKING_WATCH_INTERVAL_MS = 15 * 60_000;
export const DISTRICT_BOOKING_WATCH_BROWSER_BUDGET_MS = 9.5 * 60_000;
const DISCOVERY_RETRY_MS = 2 * 60 * 60_000;
const RATE_LIMIT_RETRY_MS = 30 * 60_000;
const MAX_CAPTURES_PER_RUN = 8;
const CAPTURE_LEASE_MS = 180_000;
const CAPTURE_EARLY_LEASE_MS = 45_000;
const CAPTURE_BROWSER_BACKOFF_MS = [0, 1_500, 3_500, 6_000, 12_000];
const CAPTURE_CLAIM_SECOND = 45;
const CAPTURE_RETRY_MS = 5_000;
const BMS_CAPTURE_DEADLINE_AFTER_CUTOFF_MS = 45_000;
const MINI_CAPTURE_BEFORE_CUTOFF_MS = 25_000;
const MINI_CAPTURE_DEADLINE_BEFORE_CUTOFF_MS = 5_000;
// Prepare the theatre page early, but only request the live seat map at T-30s.
const DISTRICT_CAPTURE_BEFORE_CUTOFF_MS = 40_000;
const DISTRICT_SEAT_READ_BEFORE_CUTOFF_MS = 30_000;
const DISTRICT_CAPTURE_DEADLINE_BEFORE_CUTOFF_MS = 10_000;
export const BMS_TESTING_VENUE_CODES = Object.freeze(["RTDM", "ASRM", "SKMD", "MSDR", "SUTD", "SCM"]);
export const BMS_BOOKING_WATCH_VENUE_CODES = Object.freeze(["RTDM", "ASRM", "SKMD", "MSDR", "SUTD", "SCM"]);
const VENUE_SET = new Set(BMS_TESTING_VENUE_CODES);

export class BmsUpstreamError extends Error {
  constructor(message, { status = null, code = "bms_upstream_error", retryAfterMs = null, stage = null } = {}) {
    super(message);
    this.name = "BmsUpstreamError";
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.stage = stage;
  }
}

const jsonValue = (value, fallback) => { try { return value ? JSON.parse(value) : fallback; } catch { return fallback; } };
const addMs = (value, ms) => new Date(new Date(value).getTime() + ms).toISOString();
const elapsedMs = (started, finished) => Math.max(0, new Date(finished).getTime() - new Date(started).getTime());
const dateCode = (value) => String(value || "").replaceAll("-", "");
const normalizedName = (value) => String(value || "").trim().replace(/\s+/g, " ").toUpperCase();
const sleep = (ms) => ms ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

function addIndiaDays(value, days) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) throw new TypeError("Invalid India calendar date");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  return date.toISOString().slice(0, 10);
}

export function bookingWatchTargetDates(today, latestKnownDate = null) {
  const tomorrow = addIndiaDays(today, 1);
  const latest = String(latestKnownDate || "") >= tomorrow ? String(latestKnownDate) : null;
  return [...new Set(latest ? [latest, addIndiaDays(latest, 1)] : [tomorrow])];
}

export function bookingWatchPlan(today, knownDates = [], lastSeenByDate = {}) {
  const tomorrow = addIndiaDays(today, 1);
  const futureDates = [...new Set(knownDates.map(String).filter((date) => date >= tomorrow))].sort();
  if (!futureDates.length) return [tomorrow];
  const frontier = addIndiaDays(futureDates.at(-1), 1);
  const audit = [...futureDates].sort((left, right) => {
    const leftSeen = String(lastSeenByDate[left] || "");
    const rightSeen = String(lastSeenByDate[right] || "");
    if (leftSeen !== rightSeen) return leftSeen.localeCompare(rightSeen);
    return left.localeCompare(right);
  })[0];
  return [...new Set([audit, frontier])];
}

function bookingWatchEvents(shows = []) {
  const events = new Map();
  for (const show of shows) {
    const eventCode = String(show.eventCode || show.event_code || "").trim().toUpperCase();
    const movieTitle = String(show.movieTitle || show.movie_title || "Untitled movie").trim();
    if (!eventCode) continue;
    if (!events.has(eventCode)) events.set(eventCode, { eventCode, movieTitle, showTimes: [] });
    const showTime = String(show.showTimeLabel || show.show_time_label || "").trim();
    if (showTime && !events.get(eventCode).showTimes.includes(showTime)) events.get(eventCode).showTimes.push(showTime);
  }
  return [...events.values()]
    .map((event) => ({ ...event, showTimes: event.showTimes.sort() }))
    .sort((left, right) => left.eventCode.localeCompare(right.eventCode));
}

export function bookingRemovalIsActionable(showDate, showTime, now = new Date()) {
  const date = String(showDate || "");
  const match = String(showTime || "").trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)$/i);
  const current = new Date(now);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !match || !Number.isFinite(current.getTime())) return true;
  let hour = Number(match[1]) % 12;
  if (match[3].toUpperCase() === "PM") hour += 12;
  const start = new Date(`${date}T${String(hour).padStart(2, "0")}:${match[2]}:00+05:30`);
  return !Number.isFinite(start.getTime()) || start.getTime() > current.getTime();
}

export function classifyBookingOpenings(previousEvents, nextShows = [], options = {}) {
  const nextEvents = bookingWatchEvents(nextShows);
  if (!Array.isArray(previousEvents)) return { baseline: true, events: nextEvents, openings: [] };
  const previous = new Map(previousEvents.map((event) => [String(event.eventCode || "").toUpperCase(), event]));
  const openings = [];
  if (!previousEvents.length && nextEvents.length) {
    openings.push({ kind: "new_date", movies: nextEvents });
    return { baseline: false, events: nextEvents, openings };
  }
  const nextSlots = new Set(nextEvents.flatMap((event) =>
    event.showTimes.map((time) => `${event.eventCode}\u0000${time}`)
  ));
  const removedSlots = previousEvents.flatMap((event) =>
    (Array.isArray(event.showTimes) ? event.showTimes : [])
      .filter((time) => !nextSlots.has(`${String(event.eventCode || "").toUpperCase()}\u0000${time}`))
      .map((time) => ({ eventCode: event.eventCode, movieTitle: event.movieTitle, showTime: time }))
  );
  const actionableRemoved = options.showDate
    ? removedSlots.filter((show) => bookingRemovalIsActionable(options.showDate, show.showTime, options.now))
    : removedSlots;
  if (actionableRemoved.length && nextEvents.length) {
    return {
      baseline: false,
      events: nextEvents,
      openings: [{ kind: "schedule_changed", removed: actionableRemoved, previous: previousEvents, next: nextEvents }]
    };
  }
  for (const event of nextEvents) {
    const existing = previous.get(event.eventCode);
    if (!existing) {
      openings.push({ kind: "new_movie", ...event });
      continue;
    }
    const knownTimes = new Set(Array.isArray(existing.showTimes) ? existing.showTimes : []);
    const addedTimes = event.showTimes.filter((time) => !knownTimes.has(time));
    if (addedTimes.length) openings.push({ kind: "new_shows", ...event, showTimes: addedTimes });
  }
  return { baseline: false, events: nextEvents, openings };
}

function providerReleaseDate(...values) {
  for (const value of values.flat()) {
    const text = String(value || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  }
  return null;
}

function absoluteProviderUrl(base, value) {
  if (!value) return null;
  try { return new URL(String(value), base).toString(); }
  catch { return null; }
}

export function parseBmsReleaseDateText(value) {
  const months = new Map([
    ["jan", "01"], ["feb", "02"], ["mar", "03"], ["apr", "04"],
    ["may", "05"], ["jun", "06"], ["jul", "07"], ["aug", "08"],
    ["sep", "09"], ["oct", "10"], ["nov", "11"], ["dec", "12"]
  ]);
  const match = String(value || "").match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s+(\d{4})\b/i);
  if (!match) return null;
  const day = String(Number(match[1])).padStart(2, "0");
  return `${match[3]}-${months.get(match[2].slice(0, 3).toLowerCase())}-${day}`;
}

function movieSlug(value) {
  return String(value || "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function indiaHour(value) {
  return Number(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", hour: "2-digit", hourCycle: "h23"
  }).format(new Date(value)));
}

// Cloudflare cron can drift by a full minute. Reserve two ticks ahead, wait
// without a browser session, then launch Chrome at the exact provider time.
// A missing/delayed intermediate tick therefore cannot lose a narrow cutoff.
export function bmsCaptureClaimThrough(now = new Date()) {
  const value = new Date(now);
  if (!Number.isFinite(value.getTime())) throw new TypeError("Invalid scheduler time");
  value.setUTCMinutes(value.getUTCMinutes() + 2, 0, 0);
  value.setUTCSeconds(CAPTURE_CLAIM_SECOND, 0);
  return value.toISOString();
}

export function bmsCaptureWaitMs(dueAt, now = new Date()) {
  const due = new Date(dueAt).getTime();
  const current = new Date(now).getTime();
  if (!Number.isFinite(due) || !Number.isFinite(current)) throw new TypeError("Invalid capture time");
  return Math.max(0, due - current);
}

export function bmsCaptureReadyAt(job) {
  const due = new Date(job?.job_due_at || 0).getTime();
  const retry = new Date(job?.job_next_attempt_at || 0).getTime();
  if (!Number.isFinite(due)) throw new TypeError("Invalid capture due time");
  return new Date(Math.max(due, Number.isFinite(retry) ? retry : due)).toISOString();
}

export function executeCaptureCluster(jobs, capture) {
  return Promise.all(jobs.map((job) => capture(job)));
}

export function captureClusterReadyAt(jobs) {
  const readyTimes = (Array.isArray(jobs) ? jobs : [])
    .map((job) => new Date(bmsCaptureReadyAt(job)).getTime())
    .filter(Number.isFinite);
  if (!readyTimes.length) throw new TypeError("Capture cluster has no valid jobs");
  return new Date(Math.min(...readyTimes)).toISOString();
}

export function bmsCaptureClaimHorizon(reservedThrough, now = new Date()) {
  const current = new Date(now);
  const reserved = new Date(reservedThrough);
  if (!Number.isFinite(current.getTime()) || !Number.isFinite(reserved.getTime())) {
    throw new TypeError("Invalid capture claim horizon");
  }
  return new Date(Math.max(current.getTime(), reserved.getTime())).toISOString();
}

export function captureReservationLeaseExpiresAt(job, now = new Date()) {
  const current = new Date(now);
  const ready = new Date(bmsCaptureReadyAt(job));
  if (!Number.isFinite(current.getTime()) || !Number.isFinite(ready.getTime())) {
    throw new TypeError("Invalid capture reservation time");
  }
  const leaseMs = ready.getTime() - current.getTime() > 30_000
    ? CAPTURE_EARLY_LEASE_MS
    : CAPTURE_LEASE_MS;
  return new Date(current.getTime() + leaseMs).toISOString();
}

export function serverCaptureWindow(venueCode, cutoffAt) {
  const cutoff = new Date(cutoffAt);
  if (!Number.isFinite(cutoff.getTime())) throw new TypeError("Invalid provider cutoff time");
  const code = String(venueCode || "").toUpperCase();
  const district = code === "SCM";
  const mini = code === "MSDR";
  return {
    dueAt: addMs(cutoff, district
      ? -DISTRICT_CAPTURE_BEFORE_CUTOFF_MS
      : mini ? -MINI_CAPTURE_BEFORE_CUTOFF_MS : 0),
    deadlineAt: addMs(cutoff, district
      ? -DISTRICT_CAPTURE_DEADLINE_BEFORE_CUTOFF_MS
      : mini ? -MINI_CAPTURE_DEADLINE_BEFORE_CUTOFF_MS : BMS_CAPTURE_DEADLINE_AFTER_CUTOFF_MS)
  };
}

function indiaDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

export function futureEmptyObservationState({ showDate, now, emptyStreak = 0, lastEmptyAt = null }) {
  const observedAt = new Date(now);
  if (!Number.isFinite(observedAt.getTime())) throw new TypeError("Invalid empty observation time");
  if (String(showDate || "") <= indiaDate(observedAt)) {
    return { retain: true, confirmed: false, emptyStreak: 0, lastEmptyAt: null };
  }
  const previousEmptyAt = lastEmptyAt ? new Date(lastEmptyAt) : null;
  const independent = !previousEmptyAt
    || !Number.isFinite(previousEmptyAt.getTime())
    || observedAt.getTime() - previousEmptyAt.getTime() >= BOOKING_WATCH_EMPTY_CONFIRMATION_MS;
  const nextStreak = independent ? Number(emptyStreak || 0) + 1 : Number(emptyStreak || 0);
  return {
    retain: nextStreak < 2,
    confirmed: nextStreak >= 2,
    emptyStreak: nextStreak,
    lastEmptyAt: independent ? observedAt.toISOString() : lastEmptyAt
  };
}

export function bmsDiscoveryIsActionable(showDate, shows = [], now = new Date()) {
  const current = new Date(now);
  if (!Number.isFinite(current.getTime())) throw new TypeError("Invalid discovery health time");
  if (String(showDate || "") < indiaDate(current)) return false;
  if (!shows.length) return true;
  return shows.some((show) => {
    const job = show?.jobs?.final || {};
    if (job.status === "pending" || job.status === "running") return true;
    const deadline = new Date(job.deadlineAt || 0).getTime();
    return Number.isFinite(deadline) && deadline >= current.getTime();
  });
}

export function nextBmsDiscoveryAt(shows = [], now = new Date()) {
  const current = new Date(now);
  if (!Number.isFinite(current.getTime())) throw new TypeError("Invalid discovery schedule time");
  const fallback = current.getTime() + (shows.length ? BMS_DISCOVERY_INTERVAL_MS : DISCOVERY_RETRY_MS);
  const upcomingPreflights = shows.flatMap((show) => {
    const start = new Date(show?.startAt || show?.start_at || 0).getTime();
    return [start - BMS_DISCOVERY_PREFLIGHT_MS, start - BMS_DISCOVERY_FINAL_PREFLIGHT_MS];
  })
    .filter((time) => Number.isFinite(time) && time > current.getTime());
  return new Date(Math.min(fallback, ...upcomingPreflights)).toISOString();
}

function codeToDate(code) {
  const value = String(code || "");
  if (!/^\d{12}$/.test(value)) throw new BmsUpstreamError("BMS returned an invalid show timestamp", { code: "schema_changed" });
  return new Date(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:00+05:30`);
}

function retryAfterMs(response) {
  const value = response.headers?.get?.("retry-after");
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const at = new Date(value).getTime();
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

export function isBmsTestingVenue(code) { return VENUE_SET.has(String(code || "").toUpperCase()); }
export function bmsTestingEnabled(env) {
  if (String(env.BMS_TESTING_ENABLED || "").toLowerCase() !== "true") return false;
  if (String(env.BMS_CAPTURE_SERVICE_URL || "").trim() === "internal") {
    return String(env.BMS_LAYOUT_KEY || "").length === 32;
  }
  if (String(env.BMS_CAPTURE_SERVICE_TOKEN || "").trim().length < 24) return false;
  try {
    const url = new URL(String(env.BMS_CAPTURE_SERVICE_URL || ""));
    return url.protocol === "https:" || ["127.0.0.1", "localhost"].includes(url.hostname);
  } catch {
    return false;
  }
}

export function bmsBookingAlertsEnabled(env) {
  return bmsTestingEnabled(env) && String(env.BMS_BOOKING_ALERTS_ENABLED || "").toLowerCase() === "true";
}

function internalCaptureService(env) {
  return String(env.BMS_CAPTURE_SERVICE_URL || "").trim() === "internal";
}

function captureServiceUrl(env, path) {
  return new URL(path, `${String(env.BMS_CAPTURE_SERVICE_URL).replace(/\/$/, "")}/`).toString();
}

async function callCaptureService(env, path, payload, options = {}) {
  const response = await (options.fetchImpl || fetch)(captureServiceUrl(env, path), {
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${env.BMS_CAPTURE_SERVICE_TOKEN}`,
      "content-type": "application/json"
    },
    body: JSON.stringify(payload),
    // A cold Chromium adapter may need time to start and warm the normal BMS
    // pages before returning schedule data. The D1 lease remains the outer
    // bound, so this timeout only protects a genuinely stalled adapter.
    signal: options.signal || AbortSignal.timeout(90_000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new BmsUpstreamError(result.message || `BMS capture service returned HTTP ${response.status}`, {
      status: response.status,
      code: result.code || (response.status === 429 ? "rate_limited" : response.status === 403 ? "forbidden" : "capture_service_error"),
      retryAfterMs: retryAfterMs(response)
    });
  }
  return result;
}

export async function decryptBmsSeatLayout(encryptedText, keyText, cryptoImpl = crypto) {
  if (!encryptedText) throw new Error("BMS did not return encrypted seat data");
  if (String(keyText || "").length !== 32) throw new Error("BMS_LAYOUT_KEY must be exactly 32 characters");
  const bytes = Uint8Array.from(atob(encryptedText), (character) => character.charCodeAt(0));
  const key = await cryptoImpl.subtle.importKey("raw", new TextEncoder().encode(keyText), { name: "AES-CBC" }, false, ["decrypt"]);
  const decrypted = await cryptoImpl.subtle.decrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, key, bytes);
  return new TextDecoder().decode(decrypted);
}

function definitions(header) {
  const parsed = String(header || "").split("|").filter(Boolean).map((item) => {
    const [name, code] = item.split(":");
    return { name: normalizedName(name), code: String(code || "").trim().toUpperCase() };
  }).filter((item) => item.name && item.code);
  if (!parsed.length || new Set(parsed.map((item) => item.code)).size !== parsed.length) {
    throw new Error("BMS returned invalid seat categories");
  }
  return parsed;
}

export function parseBmsSeatCategories(text, show) {
  const [header, body] = String(text || "").split("||");
  const categoryDefinitions = definitions(header);
  const rows = String(body || "").split("|").filter(Boolean);
  if (!rows.length) throw new Error("BMS returned an unknown seat-layout format");
  const counts = new Map(categoryDefinitions.map((item) => [item.code, {
    available: 0, sold: 0, unknown: 0, statuses: []
  }]));
  for (const row of rows) {
    const [, , ...seats] = row.split(":");
    for (const seat of seats) {
      const token = String(seat.split("+")[0] || "");
      const count = counts.get(token.charAt(0).toUpperCase());
      const status = Number.parseInt(token.charAt(1), 10);
      if (!count || !Number.isInteger(status)) throw new Error("BMS returned an unrecognized seat token");
      if (status === 1 || status === 4) { count.available += 1; count.statuses.push(status); }
      else if (status === 2) { count.sold += 1; count.statuses.push(status); }
      else if (status !== 0) { count.unknown += 1; count.statuses.push(status); }
    }
  }
  const venue = venueForCode(show.venue_code || show.venueCode);
  if (!venue || !isBmsTestingVenue(venue.venueCode)) throw new Error("Venue is not approved for BMS testing");
  const expected = new Map(venue.layoutCategories.map((item) => [normalizedName(item.name), item]));
  const prices = new Map(jsonValue(show.advertised_categories_json, []).map((item) => [normalizedName(item.name), Number(item.listPricePaise || 0)]));
  if (categoryDefinitions.length !== expected.size) throw new Error(`Rejected ${venue.shortName} layout: expected ${expected.size} categories, received ${categoryDefinitions.length}`);
  const categories = categoryDefinitions.map((item) => {
    const layout = expected.get(item.name);
    if (!layout) throw new Error(`Rejected ${venue.shortName} layout: unknown category ${item.name}`);
    const observed = counts.get(item.code);
    const observedCapacity = observed.available + observed.sold + observed.unknown;
    const physicalCapacity = Number(layout.physicalCapacity || layout.capacity);
    if (observedCapacity !== layout.capacity && observedCapacity !== physicalCapacity) {
      throw new Error(`Rejected ${venue.shortName} ${layout.name}: counted ${observedCapacity} real seats, expected ${layout.capacity}${physicalCapacity !== layout.capacity ? ` or ${physicalCapacity}` : ""}`);
    }
    let count = observed;
    // Mini Siddartha has 49 physical Silver positions, but BMS currently marks
    // exactly 16 of them as state 3 (not offered for sale). Those positions can
    // appear between bookable seats, so identify them by state instead of row
    // order. If BMS later opens the block, accept the complete 49-seat section.
    if (physicalCapacity !== layout.capacity && observedCapacity === physicalCapacity) {
      const optionalCapacity = Number(layout.optionalCapacity || physicalCapacity - layout.capacity);
      const blockedStatuses = observed.statuses.filter((status) => status === 3);
      if (blockedStatuses.length === optionalCapacity) {
        count = observed.statuses.filter((status) => status !== 3).reduce((result, status) => {
          if (status === 1 || status === 4) result.available += 1;
          else if (status === 2) result.sold += 1;
          else result.unknown += 1;
          return result;
        }, { available: 0, sold: 0, unknown: 0 });
      } else if (!blockedStatuses.length) {
        // Retain compatibility with the older layout, where the same 16
        // positions were returned as unavailable at the end of the category.
        const baseStatuses = observed.statuses.slice(0, physicalCapacity - optionalCapacity);
        const optionalStatuses = observed.statuses.slice(-optionalCapacity);
        const optionalSectionOpen = optionalStatuses.some((status) => status === 1 || status === 4);
        if (!optionalSectionOpen) {
          count = baseStatuses.reduce((result, status) => {
            if (status === 1 || status === 4) result.available += 1;
            else if (status === 2) result.sold += 1;
            else result.unknown += 1;
            return result;
          }, { available: 0, sold: 0, unknown: 0 });
        }
      }
    }
    const capacity = count.available + count.sold + count.unknown;
    if (count.unknown) throw new Error(`Rejected ${venue.shortName} ${layout.name}: unknown seat state`);
    const listPricePaise = prices.get(item.name);
    if (!Number.isSafeInteger(listPricePaise) || listPricePaise <= 0 || listPricePaise > 100_000) throw new Error(`Rejected ${venue.shortName} ${layout.name}: no verified ticket price was available`);
    return { name: layout.name, listPricePaise, capacity, available: count.available, sold: count.sold, unknown: 0 };
  });
  return calculateCollection(categories);
}

export function parseDistrictSeatCategories(labels, show) {
  const venue = venueForCode(show.venue_code || show.venueCode);
  if (venue?.venueCode !== "SCM") throw new Error("District seat parsing is approved only for Sai Chitra");
  const prices = new Map(jsonValue(show.advertised_categories_json, show.categories || [])
    .map((item) => [normalizedName(item.name), Number(item.listPricePaise || 0)]));
  const observed = new Map();
  for (const rawLabel of labels || []) {
    const label = String(rawLabel || "").trim();
    const status = /^available\s+seat/i.test(label)
      ? "available"
      : (/^unavailable\s+seat/i.test(label) ? "sold" : null);
    const classMatch = label.match(/class\s+([^,]+)/i);
    if (!status || !classMatch) continue;
    const name = normalizedName(classMatch[1]);
    const priceMatch = label.match(/price\s+(\d+(?:\.\d+)?)/i);
    const current = observed.get(name) || {
      name,
      available: 0,
      sold: 0,
      unknown: 0,
      listPricePaise: prices.get(name) || 0
    };
    current[status] += 1;
    if (priceMatch) current.listPricePaise = Math.round(Number(priceMatch[1]) * 100);
    observed.set(name, current);
  }
  const expected = new Map(venue.layoutCategories.map((item) => [normalizedName(item.name), item]));
  if (observed.size !== expected.size) {
    throw new Error(`Rejected ${venue.shortName} layout: expected ${expected.size} categories, received ${observed.size}`);
  }
  const categories = venue.layoutCategories.map((layout) => {
    const category = observed.get(normalizedName(layout.name));
    if (!category) throw new Error(`Rejected ${venue.shortName} layout: missing ${layout.name}`);
    const capacity = category.available + category.sold;
    if (capacity !== Number(layout.capacity)) {
      throw new Error(`Rejected ${venue.shortName} ${layout.name}: counted ${capacity} real seats, expected ${layout.capacity}`);
    }
    const expectedPrice = prices.get(normalizedName(layout.name));
    if (!Number.isSafeInteger(category.listPricePaise) || category.listPricePaise <= 0 ||
        (expectedPrice && category.listPricePaise !== expectedPrice)) {
      throw new Error(`Rejected ${venue.shortName} ${layout.name}: live price did not match discovery`);
    }
    return { ...category, name: layout.name, capacity };
  });
  return { ...calculateCollection(categories), captureEvidence: "rendered_seat_map" };
}

function isExplicitSoldOutMessage(message) {
  const normalized = String(message || "").trim().toLowerCase().replace(/\s+/g, " ");
  return /\b(?:seats?|show)\s+(?:are|is)\s+sold\s*out\b/.test(normalized)
    || /\bno\s+(?:available\s+)?seats?\b/.test(normalized)
    || /\bno\s+seats?\s+(?:are\s+)?available\b/.test(normalized);
}

function fullCapacityCapture(show, providerMessage) {
  if (!isExplicitSoldOutMessage(providerMessage)) return null;
  const venue = venueForCode(show.venue_code || show.venueCode);
  if (!venue || !isBmsTestingVenue(venue.venueCode)) {
    throw new BmsUpstreamError("Venue is not approved for BMS testing", {
      code: "venue_not_approved",
      stage: "sold_out_validation"
    });
  }
  const prices = new Map(jsonValue(show.advertised_categories_json, [])
    .map((item) => [normalizedName(item.name), Number(item.listPricePaise || 0)]));
  const categories = venue.layoutCategories.map((layout) => {
    const listPricePaise = prices.get(normalizedName(layout.name));
    if (!Number.isSafeInteger(listPricePaise) || listPricePaise <= 0 || listPricePaise > 100_000) {
      throw new BmsUpstreamError(`Rejected ${venue.shortName} ${layout.name}: no verified ticket price was available`, {
        code: "price_mismatch",
        stage: "sold_out_validation"
      });
    }
    return {
      name: layout.name,
      listPricePaise,
      capacity: layout.capacity,
      available: 0,
      sold: layout.capacity,
      unknown: 0
    };
  });
  return { ...calculateCollection(categories), captureEvidence: "provider_sold_out" };
}

export async function fetchBmsTestingCapture(show, options = {}) {
  const body = new FormData();
  for (const [name, value] of Object.entries({
    strAppCode: "WEB", lngTransactionIdentifier: "0", strCommand: "GETSEATLAYOUT",
    strVenueCode: show.venue_code, strParam1: show.session_id, strParam2: "WEB",
    strParam3: "", strParam4: "", strParam5: "Y", strParam6: "N", strParam7: "N",
    strParam8: "", strParam9: "", strParam10: "", strFormat: "json"
  })) body.append(name, value);
  const response = await (options.fetchImpl || fetch)(BMS_SEAT_ENDPOINT, {
    method: "POST",
    headers: {
      accept: "application/json, text/plain, */*",
      origin: "https://in.bookmyshow.com",
      referer: "https://in.bookmyshow.com/",
      "x-app-code": "WEB",
      "x-bms-id": `1.${Date.now()}.${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`
    },
    signal: options.signal || AbortSignal.timeout(10_000),
    body
  });
  if (!response.ok) throw new BmsUpstreamError(`BMS seat API returned HTTP ${response.status}`, {
    status: response.status,
    code: response.status === 429 ? "rate_limited" : response.status === 403 ? "forbidden" : "http_error",
    retryAfterMs: retryAfterMs(response)
  });
  const result = (await response.json())?.BookMyShow;
  if (String(result?.blnSuccess).toLowerCase() !== "true" || !result?.strData) {
    const full = fullCapacityCapture(show, result?.strException);
    if (full) return full;
    throw new BmsUpstreamError(result?.strException || "BMS returned no seat data", { code: "no_seat_data" });
  }
  const plaintext = await decryptBmsSeatLayout(result.strData, options.keyText, options.cryptoImpl || crypto);
  return parseBmsSeatCategories(plaintext, show);
}

function assertBrowserPage(html, status, stage, provider = "BMS") {
  if (status === 403 || status === 429) {
    throw new BmsUpstreamError(`${provider} blocked ${stage} in Chromium with HTTP ${status}`, {
      status,
      code: status === 403 ? "forbidden" : "rate_limited",
      stage
    });
  }
  if (!status || status >= 400) {
    throw new BmsUpstreamError(`${provider} ${stage} returned HTTP ${status || "unknown"} in Chromium`, {
      status: status || null,
      code: "http_error",
      stage
    });
  }
  const lower = String(html || "").toLowerCase();
  if (["cf-chl-", "just a moment", "attention required", "access denied"].some((marker) => lower.includes(marker))) {
    throw new BmsUpstreamError(`${provider} presented a browser verification page during ${stage}`, {
      status: 403,
      code: "browser_verification_required",
      stage
    });
  }
}

async function launchBmsBrowser(env) {
  try {
    return await puppeteer.launch(env.BROWSER, { keep_alive: 120_000 });
  } catch (error) {
    throw new BmsUpstreamError(`Cloudflare could not start the BMS browser: ${error.message || error}`, {
      status: error.status || error.response?.status || null,
      code: "browser_launch_failed",
      stage: "browser_launch"
    });
  }
}

async function gotoInBrowser(page, url, stage) {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
  const html = await page.content();
  assertBrowserPage(html, response?.status(), stage);
  return html;
}

async function withBmsBrowser(env, task, sharedBrowser = null, options = {}) {
  if (!env.BROWSER) throw new BmsUpstreamError("Cloudflare Browser Rendering is not configured", {
    code: "browser_not_configured",
    stage: "browser_configuration"
  });
  const browser = sharedBrowser || await launchBmsBrowser(env);
  let page = null;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await page.setExtraHTTPHeaders({ "accept-language": "en-IN,en;q=0.9" });
    if (!options.skipWarmup) await gotoInBrowser(page, BMS_HOME, "Madanapalle browser warm-up");
    return await task(page);
  } catch (error) {
    if (error instanceof BmsUpstreamError) throw error;
    throw new BmsUpstreamError(`Chromium could not complete the BMS request: ${error.message || error}`, {
      code: "browser_request_failed",
      stage: "browser_request"
    });
  } finally {
    if (page) await page.close().catch(() => {});
    if (!sharedBrowser) await browser.close();
  }
}

async function withDistrictBrowser(env, task, sharedBrowser = null) {
  if (!env.BROWSER) throw new BmsUpstreamError("Cloudflare Browser Rendering is not configured", {
    code: "browser_not_configured",
    stage: "browser_configuration"
  });
  const browser = sharedBrowser || await launchBmsBrowser(env);
  let page = null;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await page.setExtraHTTPHeaders({ "accept-language": "en-IN,en;q=0.9" });
    return await task(page);
  } catch (error) {
    if (error instanceof BmsUpstreamError) throw error;
    throw new BmsUpstreamError(`Chromium could not complete the District request: ${error.message || error}`, {
      code: "browser_request_failed",
      stage: "district_browser_request"
    });
  } finally {
    if (page) await page.close().catch(() => {});
    if (!sharedBrowser) await browser.close();
  }
}

async function fetchBmsTheatreScheduleBrowser(env, venue, showDate, options = {}) {
  const url = `${BMS_BASE}/cinemas/mdnp/${venue.slug}/buytickets/${venue.venueCode}/${dateCode(showDate)}`;
  return withBmsBrowser(env, async (page) => {
    const html = await gotoInBrowser(page, url, `${venue.shortName} schedule request`);
    let shows;
    try {
      shows = parseBmsTheatreSchedule(html, venue, showDate, options.now || new Date());
    } catch (error) {
      if (options.allowMissingSchedule && error?.code === "schedule_missing") return [];
      throw error;
    }
    if (options.skipReleaseMetadata) return shows;
    const eventCodes = [...new Set(shows.map((show) => show.eventCode))];
    const eventUrls = await page.evaluate((codes) => Object.fromEntries(codes.map((code) => {
      const href = Array.from(document.querySelectorAll("a[href]")).find((link) =>
        String(link.getAttribute("href") || "").toUpperCase().includes(String(code).toUpperCase()))?.href;
      return [code, href || null];
    })), eventCodes);
    for (const eventCode of eventCodes) {
      const eventShows = shows.filter((show) => show.eventCode === eventCode);
      if (eventShows.some((show) => show.releaseDate)) continue;
      const movieKey = movieTitleKey(eventShows[0]?.movieTitle);
      const known = movieKey ? await env.DB.prepare(
        "SELECT release_date, source FROM movie_releases WHERE movie_key=? AND status='verified' LIMIT 1"
      ).bind(movieKey).first() : null;
      if (known?.release_date) {
        for (const show of eventShows) show.releaseDate = known.release_date;
        continue;
      }
      // An official date is only required when the first local show is in the
      // evening; morning/afternoon starts are unambiguously Day 1 already.
      if (Math.min(...eventShows.map((show) => indiaHour(show.startAt))) < 18) continue;
      const movieUrl = eventUrls[eventCode] ||
        `${BMS_BASE}/movies/madanapalle/${movieSlug(eventShows[0].movieTitle)}/${eventCode}`;
      try {
        await gotoInBrowser(page, movieUrl, `${eventShows[0].movieTitle} release-date request`);
        const releaseDate = parseBmsReleaseDateText(await page.evaluate(() => document.body?.innerText || ""));
        if (!releaseDate) continue;
        for (const show of eventShows) {
          show.releaseDate = releaseDate;
          show.movieMetadataUrl = movieUrl;
        }
      } catch {
        // Release metadata is supplementary. Never discard a valid theatre
        // schedule when a movie detail page is temporarily unavailable.
      }
    }
    return shows;
  }, options.browser, options);
}

async function fetchDistrictTheatreScheduleBrowser(env, venue, showDate, options = {}) {
  const url = new URL(venue.districtUrl);
  url.searchParams.set("fromdate", showDate);
  return withDistrictBrowser(env, async (page) => {
    const response = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 });
    const html = await page.content();
    assertBrowserPage(html, response?.status(), `${venue.shortName} schedule request`, "District");
    try {
      return parseDistrictTheatreSchedule(html, venue, showDate, options.now || new Date());
    } catch (error) {
      if (options.allowMissingSchedule && error?.code === "schedule_missing") return [];
      throw error;
    }
  }, options.browser);
}

async function probeDistrictTheatreScheduleBrowser(env, venue, showDate, options = {}) {
  const url = new URL(venue.districtUrl);
  url.searchParams.set("fromdate", showDate);
  return withDistrictBrowser(env, async (page) => {
    const response = await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: 20_000 });
    const html = await page.content();
    assertBrowserPage(html, response?.status(), `${venue.shortName} future-date request`, "District");
    const availableDates = parseDistrictAvailableDates(html, venue);
    let shows;
    try {
      shows = parseDistrictTheatreSchedule(html, venue, showDate, options.now || new Date());
    } catch (error) {
      if (options.allowMissingSchedule && error?.code === "schedule_missing") shows = [];
      else throw error;
    }
    return { availableDates, shows };
  }, options.browser);
}

export async function fetchDistrictTheatreSchedule(venue, showDate, options = {}) {
  if (venue?.venueCode !== "SCM") {
    throw new BmsUpstreamError("Direct District schedule discovery is approved only for Sai Chitra", {
      code: "venue_not_approved",
      stage: "district_schedule"
    });
  }
  const url = new URL(venue.districtUrl);
  url.searchParams.set("fromdate", showDate);
  const response = await (options.fetchImpl || fetch)(url.toString(), {
    headers: {
      accept: "text/html",
      "accept-language": "en-IN,en;q=0.9",
      "cache-control": "no-cache",
      "user-agent": "MPLTalkies-ScheduleWatcher/1.0"
    },
    signal: options.signal || AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new BmsUpstreamError(`District theatre page returned HTTP ${response.status}`, {
    status: response.status,
    code: response.status === 429 ? "rate_limited" : response.status === 403 ? "forbidden" : "http_error",
    retryAfterMs: retryAfterMs(response),
    stage: "district_schedule"
  });
  try {
    return parseDistrictTheatreSchedule(await response.text(), venue, showDate, options.now || new Date());
  } catch (error) {
    if (options.allowMissingSchedule && error?.code === "schedule_missing") return [];
    throw error;
  }
}

async function fetchBmsTestingCaptureBrowser(env, show, options = {}) {
  const venue = venueForCode(show.venue_code || show.venueCode);
  const pageUrl = `${BMS_BASE}/cinemas/mdnp/${venue.slug}/buytickets/${venue.venueCode}/${show.show_date_code || dateCode(show.show_date)}`;
  return withBmsBrowser(env, async (page) => {
    const html = await gotoInBrowser(page, pageUrl, "show warm-up request");
    if (!html.includes("window.__INITIAL_STATE__")) {
      throw new BmsUpstreamError("BMS show warm-up page did not expose schedule state", {
        code: "verification_or_schema_changed",
        stage: "show_warmup"
      });
    }
    const fields = {
      strAppCode: "WEB", lngTransactionIdentifier: "0", strCommand: "GETSEATLAYOUT",
      strVenueCode: show.venue_code, strParam1: show.session_id, strParam2: "WEB",
      strParam3: "", strParam4: "", strParam5: "Y", strParam6: "N", strParam7: "N",
      strParam8: "", strParam9: "", strParam10: "", strFormat: "json"
    };
    const requestId = `1.${Date.now()}.${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const cookies = await page.cookies(BMS_BASE, BMS_SEAT_ENDPOINT);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    const seatResponse = await (options.fetchImpl || fetch)(BMS_SEAT_ENDPOINT, {
      method: "POST",
      headers: {
        accept: "application/json, text/plain, */*",
        cookie: cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
        origin: BMS_BASE,
        referer: pageUrl,
        "user-agent": userAgent,
        "x-app-code": "WEB",
        "x-bms-id": requestId
      },
      body,
      signal: AbortSignal.timeout(15_000)
    });
    const browserResult = { status: seatResponse.status, text: await seatResponse.text() };
    assertBrowserPage(browserResult.text, browserResult.status, "seat-layout request");
    let response;
    try { response = JSON.parse(browserResult.text); }
    catch {
      throw new BmsUpstreamError("BMS seat response was not JSON", {
        code: "schema_changed",
        stage: "seat_layout_response"
      });
    }
    const result = response?.BookMyShow;
    if (String(result?.blnSuccess).toLowerCase() !== "true" || !result?.strData) {
      const full = fullCapacityCapture(show, result?.strException);
      if (full) return full;
      throw new BmsUpstreamError(result?.strException || "BMS returned no seat data", {
        code: "no_seat_data",
        stage: "seat_layout_response"
      });
    }
    let plaintext;
    try {
      plaintext = await decryptBmsSeatLayout(result.strData, options.keyText, options.cryptoImpl || crypto);
    } catch (error) {
      throw new BmsUpstreamError(`BMS seat layout could not be decoded: ${error.message || error}`, {
        code: "seat_layout_decode_failed",
        stage: "seat_layout_decode"
      });
    }
    try {
      return parseBmsSeatCategories(plaintext, show);
    } catch (error) {
      throw new BmsUpstreamError(error.message || "BMS seat layout validation failed", {
        code: "seat_layout_validation_failed",
        stage: "seat_layout_validation"
      });
    }
  }, options.browser);
}

export async function activateDistrictSessionControl(page, show, options = {}) {
  const attempts = Number.isInteger(options.attempts) ? options.attempts : 13;
  const sleepImpl = options.sleepImpl || sleep;
  const clock = options.clock || Date.now;
  const until = Math.min(clock() + 3_000, options.deadline ?? Infinity);
  const target = {
    encodedSession: String(show.encodedSession || ""),
    showTimeLabel: String(show.showTimeLabel || show.show_time_label || "")
  };
  for (let attempt = 0; attempt < attempts && clock() < until; attempt += 1) {
    const evaluation = page.evaluate((expected) => {
      const normalizeTime = (value) => {
        const match = String(value || "").toUpperCase().match(/\b(\d{1,2}):(\d{2})\s*(AM|PM)\b/);
        return match ? `${String(Number(match[1])).padStart(2, "0")}:${match[2]} ${match[3]}` : "";
      };
      const anchors = Array.from(document.querySelectorAll('a[href*="/movies/seat-layout/"]'));
      const exactAnchor = anchors.find((anchor) => {
        try {
          const candidate = new URL(anchor.href, location.origin);
          return candidate.searchParams.get("encsessionid") === expected.encodedSession;
        } catch { return false; }
      });
      if (exactAnchor) {
        const control = exactAnchor.closest('[role="button"],button') || exactAnchor;
        if (!control.matches(':disabled,[aria-disabled="true"]')) {
          control.click();
          return { match: "session", links: anchors.length };
        }
        return { match: null, disabled: true, links: anchors.length };
      }
      const expectedTime = normalizeTime(expected.showTimeLabel);
      const controls = Array.from(document.querySelectorAll('[role="button"],button')).filter((control) =>
        expectedTime && normalizeTime(control.innerText || control.textContent) === expectedTime
      );
      const stats = { links: anchors.length, timeMatches: controls.length, match: null };
      const control = controls[0];
      if (controls.length === 1 && !control.matches(':disabled,[aria-disabled="true"]') &&
          !anchors.some(anchor => control.contains(anchor) || anchor.contains(control))) {
        control.click();
        stats.match = "time";
      }
      return stats;
    }, target);
    // A stalled browser evaluation must not consume the fresh-page retry window.
    let timer;
    let result;
    try {
      result = await Promise.race([evaluation, new Promise(resolve => {
        timer = setTimeout(() => resolve({ match: null, timedOut: true }), Math.max(0, until - clock()));
      })]);
    } finally {
      clearTimeout(timer);
    }
    if (options.diagnostics) Object.assign(options.diagnostics, result, { checks: attempt + 1 });
    if (result.timedOut) return false;
    if (result.match) return true;
    const remaining = until - clock();
    if (attempt + 1 < attempts && remaining > 0) await sleepImpl(Math.min(250, remaining));
  }
  return false;
}

function districtListingEvidence(html, venue, show) {
  try {
    const date = show.show_date || show.showDate;
    const payload = districtCinemaPayload(districtNextData(html), venue, date);
    const sessions = [
      ...(payload.pageData?.sessions || []),
      ...(payload.pageData?.arrangedSessions || payload.arrangedSessions || []).flatMap(group => group.sessions || [])
    ].filter(session => session.showDate === date && session.sid);
    if (sessions.some(session => String(session.sid) === String(show.session_id))) return "listed";
    return sessions.length ? "absent_from_schedule" : "unknown";
  } catch {
    return "unknown";
  }
}

export async function fetchDistrictTestingCaptureBrowser(env, show, options = {}) {
  const venue = venueForCode(show.venue_code || show.venueCode);
  if (venue?.venueCode !== "SCM") {
    throw new BmsUpstreamError("District capture is approved only for Sai Chitra", {
      code: "venue_not_approved",
      stage: "district_capture"
    });
  }
  let url;
  try { url = new URL(String(show.provider_url || show.providerUrl || "")); }
  catch {
    throw new BmsUpstreamError("Sai Chitra testing show has no exact District seat route", {
      code: "session_route_missing",
      stage: "district_capture"
    });
  }
  const encodedSession = String(url.searchParams.get("encsessionid") || "");
  const districtHost = url.hostname === "district.in" || url.hostname === "www.district.in" || url.hostname.endsWith(".district.in");
  if (url.protocol !== "https:" || !districtHost || !url.pathname.includes("/movies/seat-layout/") ||
      !encodedSession.startsWith(`${venue.cinemaId}-${show.session_id}-`)) {
    throw new BmsUpstreamError("Sai Chitra testing show did not retain its exact District session route", {
      code: "session_route_mismatch",
      stage: "district_capture"
    });
  }
  const clock = options.clock || Date.now;
  const wait = options.sleepImpl || sleep;
  const cutoff = Date.parse(show.cutoff_at || show.cutoffAt);
  const readAt = cutoff - DISTRICT_SEAT_READ_BEFORE_CUTOFF_MS;
  const deadline = Math.min(cutoff - DISTRICT_CAPTURE_DEADLINE_BEFORE_CUTOFF_MS,
    show.job_deadline_at ? Date.parse(show.job_deadline_at) : Infinity);
  if (!Number.isFinite(deadline) || deadline <= clock()) {
    throw new BmsUpstreamError("District capture window expired", {
      code: "capture_window_expired", stage: "district_capture"
    });
  }
  // Retry within this job, not after other theatres in the cluster finish.
  // Each pass closes its own page, while retaining the same browser and lease.
  const pages = options.districtPages || [];
  for (let pass = 1; pass <= 2; pass++) {
    const started = clock();
    const diagnostics = { page: pass, stage: "open", startedAt: new Date(started).toISOString() };
    pages.push(diagnostics);
    try {
      return await withDistrictBrowser(env, async page => {
        let timer;
        try {
          return await Promise.race([
            readDistrictPage(page, show, venue, encodedSession, { clock, wait, readAt, deadline, diagnostics }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new BmsUpstreamError("District capture deadline reached", {
                code: "capture_window_expired", stage: diagnostics.stage
              })), Math.max(0, deadline - clock()));
            })
          ]);
        } finally {
          clearTimeout(timer);
        }
      }, options.browser);
    } catch (error) {
      diagnostics.errorCode = error.code;
      const transient = ["browser_request_failed", "session_control_missing", "seat_layout_not_ready"].includes(error.code)
        || (error.code === "http_error" && error.status >= 500);
      if (!transient || [403, 429].includes(error.status) || pass === 2 || deadline - clock() < 5_000) throw error;
    } finally {
      diagnostics.durationMs = clock() - started;
    }
  }
}

async function readDistrictPage(page, show, venue, encodedSession, timing) {
  const { clock, wait, readAt, deadline, diagnostics } = timing;
  // District does not initialize its seat-map state when a fresh browser is
  // sent directly to the seat URL. Start at the theatre page and activate the
  // exact show control, matching the same client-side path a user follows.
  const theatreUrl = new URL(venue.districtUrl);
  theatreUrl.searchParams.set("fromdate", show.show_date || show.showDate);
  diagnostics.stage = "navigation";
  const response = await page.goto(theatreUrl.toString(), {
    waitUntil: "domcontentloaded", timeout: Math.max(1, Math.min(6_000, deadline - clock()))
  });
  diagnostics.httpStatus = response?.status() ?? null;
  diagnostics.loadedMs = clock() - Date.parse(diagnostics.startedAt);
  assertBrowserPage("", diagnostics.httpStatus, "theatre schedule request", "District");
  const html = await page.content();
  assertBrowserPage(html, diagnostics.httpStatus, "theatre schedule request", "District");
  diagnostics.listing = districtListingEvidence(html, venue, show);
  if (clock() < readAt) await wait(readAt - clock());
  diagnostics.stage = "show_control";
  // Never use the server-rendered session summary as a final capture. District's
  // sAvail values can lag behind the rendered seat map by dozens of seats. The
  // extension's authoritative captures and the 29-30 Nov production audit both
  // proved that only the hydrated seat map reflects the live final state.
  // Wait for the exact session control and count every rendered seat instead.
  const selected = await activateDistrictSessionControl(page, {
    encodedSession,
    showTimeLabel: show.show_time_label || show.showTimeLabel
  }, { clock, sleepImpl: wait, deadline, diagnostics });
  if (!selected) {
    throw new BmsUpstreamError("District theatre page did not expose the exact Sai Chitra show control", {
      code: "session_control_missing",
      stage: "district_capture"
    });
  }
  diagnostics.stage = "seat_map";
  const expectedCapacity = venue.layoutCategories.reduce((sum, item) => sum + Number(item.capacity), 0);
  let labels = [];
  let providerMessage = "";
  let currentSession = "";
  const mapDeadline = Math.min(deadline, clock() + 8_000);
  while (clock() < mapDeadline) {
    const state = await page.evaluate(() => ({
      href: location.href,
      labels: Array.from(
        document.querySelectorAll('[aria-label^="available" i], [aria-label^="unavailable" i]')
      ).map((seat) => seat.getAttribute("aria-label")).filter(Boolean),
      text: document.body?.innerText || ""
    }));
    labels = state.labels;
    providerMessage = state.text;
    currentSession = "";
    try { currentSession = new URL(state.href).searchParams.get("encsessionid") || ""; } catch { /* Keep waiting. */ }
    diagnostics.sessionMatched = currentSession === encodedSession;
    diagnostics.seatCount = labels.length;
    if (currentSession === encodedSession && labels.length === expectedCapacity) break;
    await wait(Math.max(0, Math.min(250, mapDeadline - clock())));
  }
  if (clock() >= deadline) {
    throw new BmsUpstreamError("District seat read exceeded its capture deadline", {
      code: "capture_window_expired", stage: "district_seat_layout"
    });
  }
  if (!labels.length && currentSession === encodedSession &&
      /\bsold\s*out\b|\bno available seats?\b|\bno seats? (?:are )?available\b/i.test(providerMessage)) {
    const full = fullCapacityCapture(show, providerMessage);
    if (full) return full;
  }
  if (labels.length !== expectedCapacity) {
    throw new BmsUpstreamError("District live seat map did not render before the capture deadline", {
      code: "seat_layout_not_ready",
      stage: "district_seat_layout"
    });
  }
  if (currentSession !== encodedSession) {
    throw new BmsUpstreamError("District live seat map opened a different Sai Chitra session", {
      code: "session_route_mismatch",
      stage: "district_seat_layout"
    });
  }
  try { return parseDistrictSeatCategories(labels, show); }
  catch (error) {
    throw new BmsUpstreamError(error.message || "District seat layout validation failed", {
      code: "seat_layout_validation_failed",
      stage: "district_seat_layout"
    });
  }
}

function extractJson(text, marker) {
  const start = text.indexOf("{", marker);
  let depth = 0, inString = false, escaped = false;
  for (let index = start; index >= 0 && index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return text.slice(start, index + 1);
  }
  return null;
}

export function parseBmsTheatreSchedule(html, venue, showDate, now = new Date()) {
  const marker = String(html || "").indexOf("window.__INITIAL_STATE__");
  const encoded = marker >= 0 ? extractJson(String(html), marker) : null;
  if (!encoded) throw new BmsUpstreamError("BMS theatre page did not expose schedule data", { code: "verification_or_schema_changed" });
  let state;
  try { state = JSON.parse(encoded); } catch { throw new BmsUpstreamError("BMS theatre schedule was not valid JSON", { code: "schema_changed" }); }
  const code = dateCode(showDate);
  const queries = state?.venueShowtimesFunctionalApi?.queries || {};
  const query = queries[`getShowtimesByVenue-${venue.venueCode}-${code}`] || Object.entries(queries).find(([key]) => key.includes(venue.venueCode) && key.includes(code))?.[1];
  const details = query?.data?.showDetailsTransformed;
  if (!details) throw new BmsUpstreamError("BMS theatre page did not include the requested schedule", { code: "schedule_missing" });
  const discoveredAt = now.toISOString();
  const result = [];
  for (const event of details.Event || []) for (const child of event.ChildEvents || []) for (const show of child.ShowTimes || []) {
    const eventCode = String(child.EventCode || ""), sessionId = String(show.SessionId || "");
    if (!eventCode || !sessionId) continue;
    const startAt = codeToDate(show.ShowDateTime).toISOString();
    const cutoffAt = codeToDate(show.CutOffDateTime).toISOString();
    const captureWindow = serverCaptureWindow(venue.venueCode, cutoffAt);
    const releaseDate = providerReleaseDate(
      child.EventReleaseDate, child.ReleaseDate, child.releaseDate,
      event.EventReleaseDate, event.ReleaseDate, event.releaseDate
    );
    const movieUrl = absoluteProviderUrl(BMS_BASE,
      child.EventURL || child.EventUrl || child.eventUrl || event.EventURL || event.EventUrl || event.eventUrl);
    result.push({
      naturalKey: [venue.venueCode, code, show.ShowTimeCode, sessionId, eventCode].join(":"),
      venueCode: venue.venueCode, venueName: venue.name, showDate, showDateCode: code,
      showTimeCode: String(show.ShowTimeCode || ""), showTimeLabel: String(show.ShowTime || ""),
      startAt, cutoffAt, captureAt: addMs(startAt, venue.captureStartAfterShowMinutes * 60_000),
      finalCaptureAt: captureWindow.dueAt, sessionId, eventCode,
      movieTitle: String(event.EventTitle || child.EventName || "Untitled movie"),
      movieVariant: String(child.EventName || event.EventTitle || ""),
      releaseDate,
      movieMetadataProvider: "bookmyshow",
      movieMetadataEventCode: eventCode,
      movieMetadataUrl: movieUrl,
      language: String(child.EventLanguage || child.EventLang || ""), format: String(child.EventDimension || ""),
      screenName: String(show.ScreenName || ""), discoveredAt,
      categories: (show.Categories || []).map((category) => ({
        name: category.PriceDesc || "Category", priceCode: category.PriceCode || "",
        listPricePaise: Math.round(Number(category.CurPrice || 0) * 100), availabilityStatus: String(category.AvailStatus ?? "")
      }))
    });
  }
  return result;
}

function districtNextData(html) {
  const match = String(html || "").match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match?.[1]) {
    throw new BmsUpstreamError("District theatre page did not expose schedule data", {
      code: "verification_or_schema_changed",
      stage: "district_schedule"
    });
  }
  try { return JSON.parse(match[1]); }
  catch {
    throw new BmsUpstreamError("District theatre schedule was not valid JSON", {
      code: "schema_changed",
      stage: "district_schedule"
    });
  }
}

function districtCinemaSources(state) {
  return [
    state?.props?.pageProps?.initialState?.movies?.cinemaSessions,
    state?.props?.pageProps?.data?.serverState?.cinemaSessions,
    state?.props?.pageProps?.data?.serverState,
    state?.props?.pageProps?.initialState?.cinemaSessions
  ];
}

function districtCinemaPayload(state, venue, showDate) {
  const sources = districtCinemaSources(state);
  const key = `${venue.cinemaId}${showDate}`;
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    const exact = source[key];
    if (exact) return exact;
    const matching = Object.values(source).find((item) =>
      String(item?.meta?.cinema?.id || "") === String(venue.cinemaId) &&
      (item?.pageData?.sessions || item?.arrangedSessions?.flatMap((group) => group.sessions || []) || [])
        .some((session) => String(session.showDate || "") === showDate)
    );
    if (matching) return matching;
  }
  throw new BmsUpstreamError(`District did not include the ${venue.shortName} schedule for ${showDate}`, {
    code: "schedule_missing",
    stage: "district_schedule"
  });
}

export function parseDistrictAvailableDates(html, venue) {
  if (venue?.venueCode !== "SCM" || !venue.cinemaId) {
    throw new BmsUpstreamError("District available-date discovery is approved only for Sai Chitra", {
      code: "venue_not_approved",
      stage: "district_schedule"
    });
  }
  const state = districtNextData(html);
  const dates = new Set();
  for (const source of districtCinemaSources(state)) {
    if (!source || typeof source !== "object") continue;
    for (const payload of Object.values(source)) {
      if (String(payload?.meta?.cinema?.id || "") !== String(venue.cinemaId)) continue;
      for (const date of payload?.data?.sessionDates || []) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) dates.add(String(date));
      }
      for (const session of payload?.pageData?.sessions || []) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(session?.showDate || ""))) dates.add(String(session.showDate));
      }
      for (const group of payload?.arrangedSessions || payload?.pageData?.arrangedSessions || []) {
        for (const session of group?.sessions || []) {
          if (/^\d{4}-\d{2}-\d{2}$/.test(String(session?.showDate || ""))) dates.add(String(session.showDate));
        }
      }
    }
  }
  return [...dates].sort();
}

export function districtNewFutureDates(availableDates, knownDates, today, frontierDate, limit = 7) {
  const known = new Set(knownDates || []);
  return [...new Set(availableDates || [])]
    .filter((showDate) => showDate > today)
    .filter((showDate) => validRunnerDate(showDate, today))
    .filter((showDate) => showDate !== frontierDate && !known.has(showDate))
    .sort()
    .slice(0, Math.max(0, limit));
}

function districtUtcDate(value, field) {
  const text = String(value || "").trim();
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text}${text.length === 16 ? ":00" : ""}Z`;
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime())) {
    throw new BmsUpstreamError(`District returned an invalid ${field}`, {
      code: "schema_changed",
      stage: "district_schedule"
    });
  }
  return date;
}

function districtShowTimeCode(session, startAt) {
  const local = String(session.showTimeISO || session.showTimeLocal || "").match(/T(\d{2}):(\d{2})/);
  if (local) return `${local[1]}${local[2]}`;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(startAt);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.hour}${values.minute}`;
}

function districtSeatLayoutUrl(venue, session, metadata, showDate) {
  const sessionId = String(session.sid || "").trim();
  const formatId = String(session.fid || session.entityDataCode || metadata?.formatGroupIds?.[0] || "").trim().toLowerCase();
  const eventCode = String(session.mid || "").trim().toLowerCase();
  const encodedSession = String(session.encSessionId || [venue.cinemaId, sessionId, eventCode, formatId]
    .filter(Boolean).join("-"));
  if (!sessionId || !formatId || !encodedSession.startsWith(`${venue.cinemaId}-${sessionId}-`)) {
    throw new BmsUpstreamError("District did not expose an exact Sai Chitra seat-layout route", {
      code: "session_route_missing",
      stage: "district_schedule"
    });
  }
  const url = new URL(`/movies/seat-layout/${encodeURIComponent(formatId)}`, DISTRICT_BASE);
  url.searchParams.set("encsessionid", encodedSession);
  url.searchParams.set("fromdate", showDate);
  url.searchParams.set("freeseating", String(Boolean(session.freeSeating || session.freeseating)));
  url.searchParams.set("fromsessions", "true");
  url.searchParams.set("type", "CINEMAS");
  if (session.contentId || metadata?.contentId) url.searchParams.set("contentid", String(session.contentId || metadata.contentId));
  return url.toString();
}

// Artwork is optional. Keep only the public image filename; never store a
// provider-supplied host or query string, or fail discovery over a bad image.
function districtArtworkFile(value) {
  if (typeof value !== "string" || value.length > 1024) return null;
  return /^https:\/\/cdn\.district\.in\/movies-assets\/images\/cinema\/([^/?#\\,]+\.(?:jpe?g|png|webp|avif))(?:[?#].*)?$/i
    .exec(value)?.[1]?.replaceAll(" ", "%20") || null;
}

export function parseDistrictTheatreSchedule(html, venue, showDate, now = new Date()) {
  if (venue?.venueCode !== "SCM" || !venue.cinemaId) {
    throw new BmsUpstreamError("District server testing is approved only for Sai Chitra", {
      code: "venue_not_approved",
      stage: "district_schedule"
    });
  }
  const state = districtNextData(html);
  const payload = districtCinemaPayload(state, venue, showDate);
  const arranged = payload.pageData?.arrangedSessions?.length
    ? payload.pageData.arrangedSessions
    : payload.arrangedSessions || [];
  const pageSessions = payload.pageData?.sessions || [];
  const groups = arranged.length ? arranged : [{ data: payload.meta?.movies?.[0] || {}, sessions: pageSessions }];
  const discoveredAt = now.toISOString();
  const shows = [];
  for (const group of groups) {
    const metadata = group.data || {};
    const releaseDate = providerReleaseDate(metadata.releaseDate, metadata.release_date, group.releaseDate);
    const contentId = String(metadata.contentId || "").trim();
    const metadataEventCode = contentId ? `MV${contentId}` : null;
    const metadataMovieUrl = absoluteProviderUrl(DISTRICT_BASE,
      metadata.entityUrl || metadata.entityURL || metadata.url || group.entityUrl);
    for (const session of group.sessions || []) {
      if (String(session.showDate || "") !== showDate) continue;
      const sessionId = String(session.sid || "").trim();
      const eventCode = String(session.mid || metadata.id || "").trim();
      if (!sessionId || !eventCode) continue;
      const startAt = session.showTimeISO
        ? new Date(session.showTimeISO)
        : districtUtcDate(session.showTime, "show time");
      const cutoffAt = districtUtcDate(session.closeTime, "cutoff time");
      if (!Number.isFinite(startAt.getTime()) || cutoffAt <= startAt) {
        throw new BmsUpstreamError("District returned unsafe Sai Chitra capture timing", {
          code: "schema_changed",
          stage: "district_schedule"
        });
      }
      const showTimeCode = districtShowTimeCode(session, startAt);
      const finalCaptureAt = serverCaptureWindow(venue.venueCode, cutoffAt).dueAt;
      const categories = (session.areas || []).map((area) => ({
        name: String(area.label || "Category"),
        priceCode: String(area.code || ""),
        listPricePaise: Math.round(Number(area.price || 0) * 100),
        availabilityStatus: String(area.seatStatus || area.statusColor || "")
      }));
      if (!categories.length || categories.some((category) => !category.listPricePaise)) {
        throw new BmsUpstreamError("District did not expose every Sai Chitra class price", {
          code: "schema_changed",
          stage: "district_schedule"
        });
      }
      shows.push({
        naturalKey: [venue.venueCode, dateCode(showDate), showTimeCode, sessionId, eventCode].join(":"),
        venueCode: venue.venueCode,
        venueName: venue.name,
        showDate,
        showDateCode: dateCode(showDate),
        showTimeCode,
        showTimeLabel: String(session.showTimeText || ""),
        startAt: startAt.toISOString(),
        cutoffAt: cutoffAt.toISOString(),
        captureAt: finalCaptureAt,
        finalCaptureAt,
        sessionId,
        eventCode,
        movieTitle: String(group.entityName || metadata.name || metadata.label || "Untitled movie"),
        movieVariant: String(metadata.name || metadata.label || group.entityName || ""),
        releaseDate,
        movieMetadataProvider: "district",
        movieMetadataEventCode: metadataEventCode,
        movieMetadataUrl: metadataMovieUrl,
        districtPoster: districtArtworkFile(metadata.appImgPath),
        districtBanner: districtArtworkFile(metadata.bannerImageApp) || districtArtworkFile(metadata.appCvrPath),
        language: String(session.lang || metadata.lang || metadata.languages || ""),
        format: String(session.scrnFmt || metadata.scrnFmt || ""),
        screenName: String(session.audi || ""),
        provider: "district",
        providerUrl: districtSeatLayoutUrl(venue, session, metadata, showDate),
        discoveredAt,
        categories
      });
    }
  }
  if (!shows.length) {
    throw new BmsUpstreamError(`District found no Sai Chitra shows for ${showDate}`, {
      code: "schedule_missing",
      stage: "district_schedule"
    });
  }
  return shows;
}

export async function fetchBmsTheatreSchedule(venue, showDate, options = {}) {
  const url = `https://in.bookmyshow.com/cinemas/mdnp/${venue.slug}/buytickets/${venue.venueCode}/${dateCode(showDate)}`;
  const response = await (options.fetchImpl || fetch)(url, {
    headers: { accept: "text/html", "user-agent": "MPLTalkies-BMSTesting/1.0" },
    signal: options.signal || AbortSignal.timeout(10_000)
  });
  if (!response.ok) throw new BmsUpstreamError(`BMS theatre page returned HTTP ${response.status}`, {
    status: response.status,
    code: response.status === 429 ? "rate_limited" : response.status === 403 ? "forbidden" : "http_error",
    retryAfterMs: retryAfterMs(response)
  });
  return parseBmsTheatreSchedule(await response.text(), venue, showDate, options.now || new Date());
}

export function normalizeServiceShows(payload, venue, showDate, now) {
  if (String(payload?.venueCode || "").toUpperCase() !== venue.venueCode) {
    throw new BmsUpstreamError("Capture service returned a different theatre", { code: "service_schema_changed" });
  }
  if (String(payload?.showDate || "") !== showDate || !Array.isArray(payload?.shows)) {
    throw new BmsUpstreamError("Capture service returned an invalid schedule", { code: "service_schema_changed" });
  }
  return payload.shows.map((show) => {
    const sessionId = String(show.sessionId || "").trim();
    const eventCode = String(show.eventCode || "").trim();
    const showTimeCode = String(show.showTimeCode || "").trim();
    const startAt = new Date(show.startAt);
    const cutoffAt = new Date(show.cutoffAt);
    const categories = Array.isArray(show.categories) ? show.categories.map((category) => ({
      name: String(category.name || "Category"),
      priceCode: String(category.priceCode || ""),
      listPricePaise: Number(category.listPricePaise || 0),
      availabilityStatus: String(category.availabilityStatus ?? "")
    })) : [];
    if (!sessionId || !eventCode || !showTimeCode || !Number.isFinite(startAt.getTime()) || !Number.isFinite(cutoffAt.getTime())) {
      throw new BmsUpstreamError("Capture service returned an incomplete show", { code: "service_schema_changed" });
    }
    if (cutoffAt <= startAt || !categories.length || categories.some((category) => !Number.isSafeInteger(category.listPricePaise) || category.listPricePaise <= 0)) {
      throw new BmsUpstreamError("Capture service returned unsafe show metadata", { code: "service_schema_changed" });
    }
    const finalCaptureAt = serverCaptureWindow(venue.venueCode, cutoffAt).dueAt;
    return {
      naturalKey: [venue.venueCode, dateCode(showDate), showTimeCode, sessionId, eventCode].join(":"),
      venueCode: venue.venueCode,
      venueName: venue.name,
      showDate,
      showDateCode: dateCode(showDate),
      showTimeCode,
      showTimeLabel: String(show.showTimeLabel || ""),
      startAt: startAt.toISOString(),
      cutoffAt: cutoffAt.toISOString(),
      captureAt: finalCaptureAt,
      finalCaptureAt,
      sessionId,
      eventCode,
      movieTitle: String(show.movieTitle || "Untitled movie"),
      movieVariant: String(show.movieVariant || ""),
      releaseDate: providerReleaseDate(show.releaseDate),
      movieMetadataProvider: String(show.movieMetadataProvider || show.provider || "bookmyshow"),
      movieMetadataEventCode: String(show.movieMetadataEventCode || eventCode),
      movieMetadataUrl: show.movieMetadataUrl ? String(show.movieMetadataUrl) : null,
      language: String(show.language || ""),
      format: String(show.format || ""),
      screenName: String(show.screenName || ""),
      discoveredAt: now,
      categories
    };
  });
}

export function validateServiceCapture(payload, show) {
  if (String(payload?.venueCode || "").toUpperCase() !== show.venue_code || String(payload?.sessionId || "") !== show.session_id) {
    throw new BmsUpstreamError("Capture service response did not match the requested testing show", { code: "service_schema_changed" });
  }
  const venue = venueForCode(show.venue_code);
  const expected = new Map(venue.layoutCategories.map((item) => [normalizedName(item.name), item]));
  const prices = new Map(jsonValue(show.advertised_categories_json, []).map((item) => [normalizedName(item.name), Number(item.listPricePaise || 0)]));
  if (!Array.isArray(payload?.categories) || payload.categories.length !== expected.size) {
    throw new BmsUpstreamError(`Rejected ${venue.shortName} layout: expected ${expected.size} categories`, { code: "layout_mismatch" });
  }
  const categories = payload.categories.map((category) => {
    const name = normalizedName(category.name);
    const layout = expected.get(name);
    const capacity = Number(category.capacity);
    const available = Number(category.available);
    const unavailable = Number(category.unavailable);
    const unknown = Number(category.unknown || 0);
    const listPricePaise = Number(category.listPricePaise || 0);
    if (!layout || ![capacity, available, unavailable, unknown, listPricePaise].every(Number.isSafeInteger)) {
      throw new BmsUpstreamError(`Rejected ${venue.shortName} layout: invalid category data`, { code: "layout_mismatch" });
    }
    const allowedCapacities = new Set([Number(layout.capacity), Number(layout.physicalCapacity || layout.capacity)]);
    if (!allowedCapacities.has(capacity) || available + unavailable + unknown !== capacity || unknown !== 0) {
      throw new BmsUpstreamError(`Rejected ${venue.shortName} ${layout.name}: expected ${[...allowedCapacities].join(" or ")} known seats`, { code: "layout_mismatch" });
    }
    if (prices.get(name) !== listPricePaise) {
      throw new BmsUpstreamError(`Rejected ${venue.shortName} ${layout.name}: ticket price changed during capture`, { code: "price_mismatch" });
    }
    return { name: layout.name, capacity, available, sold: unavailable, unknown, listPricePaise };
  });
  return calculateCollection(categories);
}

async function discoverVenueFromService(env, venueCode, showDate, now, options = {}) {
  const venue = venueForCode(venueCode);
  if (internalCaptureService(env)) {
    if (venue.venueCode === "SCM") {
      if (!env.BROWSER) {
        throw new BmsUpstreamError("Sai Chitra District testing requires Browser Rendering", {
          code: "browser_not_configured",
          stage: "district_schedule"
        });
      }
      return fetchDistrictTheatreScheduleBrowser(env, venue, showDate, { ...options, now: new Date(now) });
    }
    if (env.BROWSER) return fetchBmsTheatreScheduleBrowser(env, venue, showDate, { ...options, now: new Date(now) });
    return fetchBmsTheatreSchedule(venue, showDate, { ...options, now: new Date(now) });
  }
  if (venue.venueCode !== "RTDM") {
    throw new BmsUpstreamError("The external legacy capture service supports Ravi only", { code: "service_venue_unsupported" });
  }
  const payload = await callCaptureService(env, "v1/ravi/discover", {
    venueCode: venue.venueCode,
    venueSlug: venue.slug,
    showDate
  }, options);
  return normalizeServiceShows(payload, venue, showDate, now);
}

async function captureVenueFromService(env, show, options = {}) {
  const venue = venueForCode(show.venue_code);
  if (internalCaptureService(env)) {
    if (venue.venueCode === "SCM") {
      if (!env.BROWSER) {
        throw new BmsUpstreamError("Sai Chitra District testing requires Browser Rendering", {
          code: "browser_not_configured",
          stage: "district_capture"
        });
      }
      return {
        result: await fetchDistrictTestingCaptureBrowser(env, show, options),
        capturedAt: new Date().toISOString()
      };
    }
    const captureOptions = { ...options, keyText: env.BMS_LAYOUT_KEY };
    const result = env.BROWSER
      ? await fetchBmsTestingCaptureBrowser(env, show, captureOptions)
      : await fetchBmsTestingCapture(show, captureOptions);
    return { result, capturedAt: new Date().toISOString() };
  }
  if (venue.venueCode !== "RTDM") {
    throw new BmsUpstreamError("The external legacy capture service supports Ravi only", { code: "service_venue_unsupported" });
  }
  const payload = await callCaptureService(env, "v1/ravi/capture", {
    venueCode: venue.venueCode,
    venueSlug: venue.slug,
    showDate: show.show_date,
    showDateCode: show.show_date_code,
    sessionId: show.session_id,
    eventCode: show.event_code,
    movieTitle: show.movie_title,
    categories: jsonValue(show.advertised_categories_json, [])
  }, options);
  return { result: validateServiceCapture(payload, show), capturedAt: payload.capturedAt };
}

async function ensureStates(db, showDate, now) {
  await db.batch(BMS_TESTING_VENUE_CODES.map((code) => db.prepare(
    "INSERT OR IGNORE INTO bms_testing_discovery_state (venue_code, show_date, next_attempt_at, updated_at) VALUES (?, ?, ?, ?)"
  ).bind(code, showDate, now, now)));
  const pending = await db.prepare(`SELECT shows.id, shows.venue_code, shows.cutoff_at,
    shows.final_capture_at, jobs.id AS job_id, jobs.due_at, jobs.deadline_at
    FROM bms_testing_shows shows
    JOIN bms_testing_capture_jobs jobs ON jobs.testing_show_id=shows.id AND jobs.phase='final'
    WHERE shows.show_date=? AND shows.is_current=1 AND jobs.status='pending'`).bind(showDate).all();
  const changes = [];
  for (const show of pending.results || []) {
    const captureWindow = serverCaptureWindow(show.venue_code, show.cutoff_at);
    if (show.final_capture_at === captureWindow.dueAt && show.due_at === captureWindow.dueAt &&
        show.deadline_at === captureWindow.deadlineAt) continue;
    changes.push(
      db.prepare("UPDATE bms_testing_shows SET final_capture_at=?, updated_at=? WHERE id=?")
        .bind(captureWindow.dueAt, now, show.id),
      db.prepare("UPDATE bms_testing_capture_jobs SET due_at=?, deadline_at=?, next_attempt_at=?, updated_at=? WHERE id=? AND status='pending'")
        .bind(captureWindow.dueAt, captureWindow.deadlineAt, captureWindow.dueAt, now, show.job_id)
    );
  }
  if (changes.length) await db.batch(changes);
}

async function claimDiscovery(db, showDate, now) {
  const row = await db.prepare(`SELECT * FROM bms_testing_discovery_state WHERE show_date=? AND next_attempt_at<=?
    AND (lease_expires_at IS NULL OR lease_expires_at<=?) ORDER BY next_attempt_at, venue_code LIMIT 1`).bind(showDate, now, now).first();
  if (!row) return null;
  const changed = await db.prepare(`UPDATE bms_testing_discovery_state SET lease_expires_at=?, last_started_at=?,
    last_status='running', updated_at=? WHERE venue_code=? AND show_date=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
    .bind(addMs(now, 120_000), now, now, row.venue_code, showDate, now).run();
  return Number(changed.meta?.changes || 0) ? row : null;
}

async function saveDiscovery(db, venue, showDate, shows, now) {
  if (!shows.length) return 0;
  // Publish the replacement schedule atomically. Readers (including the
  // scheduler) must never see the gap between retiring and relisting shows.
  const retire = db.prepare("UPDATE bms_testing_shows SET is_current=0, updated_at=? WHERE venue_code=? AND show_date=?")
    .bind(now, venue.venueCode, showDate);
  const listings = shows.map((show) => db.prepare(`INSERT INTO bms_testing_shows
    (natural_key, venue_code, venue_name, show_date, show_date_code, show_time_code, show_time_label,
     start_at, cutoff_at, capture_at, final_capture_at, session_id, event_code, movie_title, movie_variant,
     language, format, screen_name, advertised_categories_json, provider, provider_url,
     is_current, discovered_at, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(natural_key) DO UPDATE SET show_time_label=excluded.show_time_label, start_at=excluded.start_at,
    cutoff_at=excluded.cutoff_at, capture_at=excluded.capture_at, final_capture_at=excluded.final_capture_at,
    movie_title=excluded.movie_title, movie_variant=excluded.movie_variant, language=excluded.language,
    format=excluded.format, screen_name=excluded.screen_name, advertised_categories_json=excluded.advertised_categories_json,
    provider=excluded.provider, provider_url=excluded.provider_url,
    is_current=1, last_seen_at=excluded.last_seen_at, updated_at=excluded.updated_at`).bind(
      show.naturalKey, show.venueCode, show.venueName, show.showDate, show.showDateCode, show.showTimeCode,
      show.showTimeLabel, show.startAt, show.cutoffAt, show.captureAt, show.finalCaptureAt, show.sessionId,
      show.eventCode, show.movieTitle, show.movieVariant, show.language, show.format, show.screenName,
      JSON.stringify(show.categories), show.provider || "bookmyshow", show.providerUrl || null,
      show.discoveredAt, now, now, now
    ));
  await db.batch([retire, ...listings]);
  const releaseStatements = [];
  const seenMovieKeys = new Set();
  for (const show of shows) {
    const movieKey = movieTitleKey(show.movieTitle);
    if (!movieKey || seenMovieKeys.has(movieKey) || !movieRunIsAvailable(show.movieTitle)) continue;
    seenMovieKeys.add(movieKey);
    const eventCode = /^ET\d+$/i.test(String(show.eventCode || "")) ? String(show.eventCode).toUpperCase() : null;
    const releaseDate = providerReleaseDate(show.releaseDate);
    const provider = String(show.movieMetadataProvider || show.provider || (eventCode ? "bookmyshow" : "")).toLowerCase() || null;
    const metadataCode = String(show.movieMetadataEventCode || eventCode || show.eventCode || "").toUpperCase() || null;
    releaseStatements.push(db.prepare(`INSERT INTO movie_releases (
      movie_key, movie_title, bms_event_code,
      metadata_provider, metadata_event_code, metadata_movie_url,
      district_poster, district_banner,
      first_tracked_at, first_tracked_date, release_date, source, status,
      verified_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(movie_key) DO UPDATE SET
      movie_title=excluded.movie_title,
      district_poster=COALESCE(excluded.district_poster, movie_releases.district_poster),
      district_banner=COALESCE(excluded.district_banner, movie_releases.district_banner),
      bms_event_code=COALESCE(movie_releases.bms_event_code, excluded.bms_event_code),
      metadata_provider=CASE WHEN movie_releases.status='verified' THEN movie_releases.metadata_provider ELSE COALESCE(excluded.metadata_provider, movie_releases.metadata_provider) END,
      metadata_event_code=CASE WHEN movie_releases.status='verified' THEN movie_releases.metadata_event_code ELSE COALESCE(excluded.metadata_event_code, movie_releases.metadata_event_code) END,
      metadata_movie_url=CASE WHEN movie_releases.status='verified' THEN movie_releases.metadata_movie_url ELSE COALESCE(excluded.metadata_movie_url, movie_releases.metadata_movie_url) END,
      first_tracked_at=MIN(movie_releases.first_tracked_at, excluded.first_tracked_at),
      first_tracked_date=MIN(movie_releases.first_tracked_date, excluded.first_tracked_date),
      release_date=CASE WHEN movie_releases.status='verified' THEN movie_releases.release_date ELSE COALESCE(excluded.release_date, movie_releases.release_date) END,
      source=CASE WHEN movie_releases.status='verified' THEN movie_releases.source ELSE COALESCE(excluded.source, movie_releases.source) END,
      status=CASE WHEN movie_releases.status='verified' THEN 'verified' ELSE excluded.status END,
      verified_at=CASE WHEN movie_releases.status='verified' THEN movie_releases.verified_at ELSE excluded.verified_at END,
      updated_at=excluded.updated_at`).bind(
        movieKey, show.movieTitle, eventCode,
        provider, metadataCode, show.movieMetadataUrl || null,
        show.districtPoster || null, show.districtBanner || null,
        show.startAt, show.showDate, releaseDate, releaseDate ? provider : null,
        releaseDate ? "verified" : "pending", releaseDate ? now : null, now, now
      ));
  }
  if (releaseStatements.length) await db.batch(releaseStatements);
  // Retire obsolete future listings, but don't erase an already due final
  // before the scheduler can record its expiry (even with zero attempts).
  await db.prepare(`DELETE FROM bms_testing_capture_jobs
    WHERE status='pending' AND attempts=0 AND due_at>? AND testing_show_id IN (
      SELECT id FROM bms_testing_shows
      WHERE venue_code=? AND show_date=? AND is_current=0
    )`).bind(now, venue.venueCode, showDate).run();
  const rows = await db.prepare("SELECT id, venue_code, capture_at, final_capture_at, cutoff_at FROM bms_testing_shows WHERE venue_code=? AND show_date=? AND is_current=1")
    .bind(venue.venueCode, showDate).all();
  const jobs = [];
  for (const show of rows.results || []) {
    const captureWindow = serverCaptureWindow(show.venue_code, show.cutoff_at);
    jobs.push(db.prepare(`INSERT INTO bms_testing_capture_jobs
      (testing_show_id, phase, due_at, deadline_at, next_attempt_at, created_at, updated_at)
      VALUES (?, 'final', ?, ?, ?, ?, ?) ON CONFLICT(testing_show_id, phase) DO UPDATE SET
      due_at=excluded.due_at, deadline_at=excluded.deadline_at,
      next_attempt_at=CASE WHEN status='pending' THEN excluded.next_attempt_at ELSE next_attempt_at END,
      updated_at=excluded.updated_at`).bind(show.id, show.final_capture_at, captureWindow.deadlineAt, show.final_capture_at, now, now));
  }
  await db.prepare(`UPDATE bms_testing_capture_jobs SET status='failed', last_error='Server testing captures final state only', updated_at=?
    WHERE phase='initial' AND status IN ('pending', 'running') AND testing_show_id IN
    (SELECT id FROM bms_testing_shows WHERE venue_code=? AND show_date=?)`).bind(now, venue.venueCode, showDate).run();
  if (jobs.length) await db.batch(jobs);
  return rows.results?.length || 0;
}

async function logRun(db, run) {
  await db.prepare(`INSERT INTO bms_testing_runs
    (run_type, venue_code, show_date, testing_show_id, phase, status, attempt, started_at, finished_at,
     http_status, error_code, error, details_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(run.type, run.venue || null, run.date || null, run.showId || null, run.phase || null,
      run.status, run.attempt || 1, run.started, run.finished, run.httpStatus || null,
      run.errorCode || null, run.error || null, JSON.stringify(run.details || {})).run();
}

async function discoverOne(env, showDate, now, options) {
  const state = await claimDiscovery(env.DB, showDate, now);
  if (!state) return null;
  const venue = venueForCode(state.venue_code);
  const started = new Date().toISOString();
  try {
    const shows = await discoverVenueFromService(env, venue.venueCode, showDate, now, options);
    // Today's schedule comparison uses the collector's existing read, not a future scan.
    const watched = showDate === indiaDate(new Date(now)) && BMS_BOOKING_WATCH_VENUE_CODES.includes(venue.venueCode);
    const watchResult = watched
      ? await saveBookingWatchResult(env, { venueCode: venue.venueCode, showDate, silentBaseline: true }, shows, now)
      : null;
    const count = watched ? shows.length : await saveDiscovery(env.DB, venue, showDate, shows, now);
    const finished = new Date().toISOString();
    const nextAttemptAt = nextBmsDiscoveryAt(shows, finished);
    await env.DB.prepare(`UPDATE bms_testing_discovery_state SET lease_expires_at=NULL, last_status='succeeded',
      last_error=NULL, last_finished_at=?, next_attempt_at=?, updated_at=? WHERE venue_code=? AND show_date=?`)
      .bind(finished, nextAttemptAt, finished, venue.venueCode, showDate).run();
    await logRun(env.DB, {
      type: "discovery", venue: venue.venueCode, date: showDate, status: "succeeded",
      started, finished,
      details: {
        shows: count,
        bookingOpenings: Number(watchResult?.openings || 0),
        durationMs: elapsedMs(started, finished),
        nextAttemptAt,
        transport: env.BROWSER ? "cloudflare_browser" : "direct_http"
      }
    });
    return { venueCode: venue.venueCode, status: "succeeded", shows: count, nextAttemptAt };
  } catch (error) {
    const finished = new Date().toISOString();
    const wait = error.status === 429
      ? Math.max(error.retryAfterMs || 0, DISCOVERY_RETRY_MS)
      : error.status === 403 ? 21_600_000 : DISCOVERY_RETRY_MS;
    await env.DB.prepare(`UPDATE bms_testing_discovery_state SET lease_expires_at=NULL, last_status='failed',
      last_error=?, last_finished_at=?, next_attempt_at=?, updated_at=? WHERE venue_code=? AND show_date=?`)
      .bind(error.message, finished, addMs(finished, wait), finished, venue.venueCode, showDate).run();
    await logRun(env.DB, {
      type: "discovery", venue: venue.venueCode, date: showDate, status: "failed",
      started, finished, httpStatus: error.status, errorCode: error.code, error: error.message,
      details: {
        stage: error.stage || "schedule_discovery",
        durationMs: elapsedMs(started, finished),
        nextAttemptAt: addMs(finished, wait),
        transport: env.BROWSER ? "cloudflare_browser" : "direct_http"
      }
    });
    return { venueCode: venue.venueCode, status: "failed", error: error.message };
  }
}

async function claimBookingWatch(db, now) {
  await db.prepare(`INSERT OR IGNORE INTO bms_booking_watch_state
    (id, next_attempt_at, updated_at) VALUES (1, ?, ?)`)
    .bind(now, now).run();
  const row = await db.prepare(`SELECT * FROM bms_booking_watch_state
    WHERE id=1 AND next_attempt_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
    .bind(now, now).first();
  if (!row) return null;
  const changed = await db.prepare(`UPDATE bms_booking_watch_state SET
    lease_expires_at=?, last_status='running', last_started_at=?, updated_at=?
    WHERE id=1 AND next_attempt_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
    .bind(addMs(now, 5 * 60_000), now, now, now, now).run();
  return Number(changed.meta?.changes || 0) ? row : null;
}

async function bookingWatchBrowserUsageMs(db, now) {
  const current = new Date(now);
  const start = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate())).toISOString();
  const end = addMs(start, 24 * 60 * 60_000);
  const result = await db.prepare(`WITH
    discovery AS (
      SELECT COALESCE(SUM(CAST(COALESCE(json_extract(details_json, '$.durationMs'), 0) AS INTEGER)), 0) AS ms
      FROM bms_testing_runs WHERE run_type='discovery' AND started_at>=? AND started_at<?
    ),
    capture_clusters AS (
      SELECT started_at, MAX(CAST(COALESCE(json_extract(details_json, '$.durationMs'), 0) AS INTEGER)) AS ms
      FROM bms_testing_runs WHERE run_type='capture' AND started_at>=? AND started_at<? GROUP BY started_at
    ),
    captures AS (SELECT COALESCE(SUM(ms), 0) AS ms FROM capture_clusters),
    watches AS (
      SELECT COALESCE(SUM(duration_ms), 0) AS ms FROM bms_booking_watch_runs
      WHERE started_at>=? AND started_at<?
    )
    SELECT discovery.ms + captures.ms + watches.ms AS used_ms FROM discovery, captures, watches`)
    .bind(start, end, start, end, start, end).first();
  return Number(result?.used_ms || 0);
}

async function bookingWatchTargets(db, today) {
  const placeholders = BMS_BOOKING_WATCH_VENUE_CODES.map(() => "?").join(",");
  const knownResult = await db.prepare(`SELECT DISTINCT venue_code, show_date
    FROM bms_testing_shows WHERE venue_code IN (${placeholders}) AND show_date>? AND is_current=1
    ORDER BY venue_code, show_date`).bind(...BMS_BOOKING_WATCH_VENUE_CODES, today).all();
  const observationResult = await db.prepare(`SELECT venue_code, show_date, last_seen_at
    FROM bms_booking_watch_observations WHERE venue_code IN (${placeholders}) AND show_date>?
    ORDER BY venue_code, show_date`).bind(...BMS_BOOKING_WATCH_VENUE_CODES, today).all();
  const known = new Map();
  const observations = new Map();
  for (const venueCode of BMS_BOOKING_WATCH_VENUE_CODES) {
    known.set(venueCode, []);
    observations.set(venueCode, new Map());
  }
  for (const row of knownResult.results || []) known.get(row.venue_code)?.push(row.show_date);
  for (const row of observationResult.results || []) {
    observations.get(row.venue_code)?.set(row.show_date, row.last_seen_at);
  }
  return BMS_BOOKING_WATCH_VENUE_CODES.flatMap((venueCode) => {
    const observed = observations.get(venueCode);
    const plan = bookingWatchPlan(today, known.get(venueCode), Object.fromEntries(observed));
    return plan.map((showDate) => ({
      venueCode,
      showDate,
      silentBaseline: observed.size === 0
    }));
  });
}

function bookingRunnerTarget(venueCode, showDate, silentBaseline, lane) {
  const venue = venueForCode(venueCode);
  if (!venue) throw new TypeError(`Unknown booking-watch venue ${venueCode}`);
  const provider = venue.venueCode === "SCM" ? "district" : "bookmyshow";
  const url = provider === "district"
    ? (() => {
        const value = new URL(venue.districtUrl);
        value.searchParams.set("fromdate", showDate);
        return value.toString();
      })()
    : `${BMS_BASE}/cinemas/mdnp/${venue.slug}/buytickets/${venue.venueCode}/${dateCode(showDate)}`;
  return {
    venueCode,
    venueName: venue.shortName,
    showDate,
    provider,
    url,
    cinemaId: venue.cinemaId || null,
    silentBaseline: Boolean(silentBaseline),
    lane
  };
}

/**
 * Build the short-lived scan plan consumed by the independent Cloud Run
 * watcher. Current-day pages catch late show replacements; the existing
 * future-date planner covers the newest booking frontier plus one rotating
 * audit date. Cloudflare remains the canonical comparison and notification
 * authority, so two runners can safely observe the same target.
 */
export async function bookingWatchRunnerPlan(env, nowDate = new Date()) {
  const now = new Date(nowDate);
  if (!Number.isFinite(now.getTime())) throw new TypeError("Invalid booking runner time");
  const today = indiaDate(now);
  const future = await bookingWatchTargets(env.DB, today);
  const targets = new Map();
  for (const venueCode of BMS_BOOKING_WATCH_VENUE_CODES) {
    const target = bookingRunnerTarget(venueCode, today, true, "today");
    targets.set(`${venueCode}:${today}`, target);
  }
  for (const target of future) {
    const key = `${target.venueCode}:${target.showDate}`;
    targets.set(key, bookingRunnerTarget(
      target.venueCode,
      target.showDate,
      target.silentBaseline,
      target.showDate === addIndiaDays(today, 1) ? "frontier" : "future_audit"
    ));
  }
  return {
    generatedAt: now.toISOString(),
    expiresAt: addMs(now.toISOString(), 10 * 60_000),
    cadenceMinutes: 15,
    targets: [...targets.values()]
  };
}

function compactFingerprint(value) {
  let hash = 2166136261;
  for (const character of String(value || "")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function bookingOpeningKey(venueCode, showDate, opening) {
  const prefix = `booking-opened:${venueCode}:${showDate}`;
  if (opening.kind === "new_date") return `${prefix}:date`;
  if (opening.kind === "new_movie") return `${prefix}:movie:${opening.eventCode}`;
  if (opening.kind === "schedule_changed") {
    return `${prefix}:change:${compactFingerprint(JSON.stringify(opening.next))}`;
  }
  return `${prefix}:shows:${opening.eventCode}:${opening.showTimes.join("-")}`;
}

function bookingOpeningPayload(venue, showDate, opening) {
  if (opening.kind === "new_date") {
    return {
      kind: opening.kind,
      venueCode: venue.venueCode,
      venueName: venue.shortName,
      showDate,
      movies: opening.movies.map((movie) => ({
        eventCode: movie.eventCode,
        movieTitle: movie.movieTitle,
        showTimes: movie.showTimes
      }))
    };
  }
  if (opening.kind === "schedule_changed") {
    return {
      kind: opening.kind,
      venueCode: venue.venueCode,
      venueName: venue.shortName,
      showDate,
      removed: opening.removed,
      previous: opening.previous,
      next: opening.next
    };
  }
  return {
    kind: opening.kind,
    venueCode: venue.venueCode,
    venueName: venue.shortName,
    showDate,
    eventCode: opening.eventCode,
    movieTitle: opening.movieTitle,
    showTimes: opening.showTimes
  };
}

async function saveBookingWatchResult(env, target, shows, now, options = {}) {
  const venue = venueForCode(target.venueCode);
  const previous = await env.DB.prepare(`SELECT events_json, empty_streak, last_empty_at FROM bms_booking_watch_observations
    WHERE venue_code=? AND show_date=?`).bind(target.venueCode, target.showDate).first();
  const previousEvents = previous ? jsonValue(previous.events_json, []) : null;
  // One empty response can be transient, but retaining it forever leaves a
  // closed future date permanently stale and prevents a real reopening from
  // producing a clean new-date alert. Require two independent future-date
  // observations, while current-day pages remain protected as shows expire.
  if (!shows.length && Array.isArray(previousEvents) && previousEvents.length) {
    const emptyState = futureEmptyObservationState({
      showDate: target.showDate,
      now,
      emptyStreak: previous.empty_streak,
      lastEmptyAt: previous.last_empty_at
    });
    if (emptyState.retain) {
      await env.DB.prepare(`UPDATE bms_booking_watch_observations
        SET empty_streak=?, last_empty_at=?, last_seen_at=?, updated_at=?
        WHERE venue_code=? AND show_date=?`).bind(
        emptyState.emptyStreak, emptyState.lastEmptyAt, now, now, target.venueCode, target.showDate
      ).run();
      return {
        baseline: false,
        openings: 0,
        events: previousEvents.length,
        retained: true,
        emptyStreak: emptyState.emptyStreak
      };
    }
    await env.DB.batch([
      env.DB.prepare(`UPDATE bms_testing_shows SET is_current=0, updated_at=?
        WHERE venue_code=? AND show_date=? AND is_current=1`).bind(now, target.venueCode, target.showDate),
      env.DB.prepare(`DELETE FROM bms_testing_capture_jobs WHERE status='pending' AND testing_show_id IN (
        SELECT id FROM bms_testing_shows WHERE venue_code=? AND show_date=? AND is_current=0
      )`).bind(target.venueCode, target.showDate)
    ]);
  }
  const comparison = classifyBookingOpenings(
    previousEvents ?? (target.silentBaseline ? null : []),
    shows,
    { showDate: target.showDate, now }
  );
  if (shows.length && options.persistDiscovery !== false) {
    await saveDiscovery(env.DB, venue, target.showDate, shows, now);
  }
  const fingerprint = JSON.stringify(comparison.events);
  const statements = [
    env.DB.prepare(`INSERT INTO bms_booking_watch_observations
      (venue_code, show_date, events_json, fingerprint, show_count, first_seen_at, last_seen_at, updated_at,
       empty_streak, last_empty_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
      ON CONFLICT(venue_code, show_date) DO UPDATE SET
        events_json=excluded.events_json, fingerprint=excluded.fingerprint,
        show_count=excluded.show_count, last_seen_at=excluded.last_seen_at, updated_at=excluded.updated_at,
        empty_streak=0, last_empty_at=NULL`)
      .bind(target.venueCode, target.showDate, fingerprint, fingerprint, shows.length, now, now, now)
  ];
  for (const opening of comparison.openings) {
    const payload = bookingOpeningPayload(venue, target.showDate, opening);
    statements.push(env.DB.prepare(`INSERT OR IGNORE INTO notification_events
      (event_key, event_type, show_date, venue_code, payload_json, due_at, status, created_at)
      VALUES (?, 'booking_opened', ?, ?, ?, ?, 'pending', ?)`)
      .bind(bookingOpeningKey(target.venueCode, target.showDate, opening), target.showDate,
        target.venueCode, JSON.stringify(payload), now, now));
  }
  await env.DB.batch(statements);
  return { baseline: comparison.baseline, openings: comparison.openings.length, events: comparison.events.length };
}

function validRunnerDate(showDate, today) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(showDate || ""))) return false;
  return showDate >= today && showDate <= addIndiaDays(today, 45);
}

function normalizedRunnerShows(value) {
  if (!Array.isArray(value) || value.length > 40) {
    throw new TypeError("Runner shows must be an array containing at most 40 entries");
  }
  return value.map((show) => {
    const eventCode = String(show?.eventCode || "").trim().toUpperCase().slice(0, 60);
    const movieTitle = String(show?.movieTitle || "").trim().replace(/\s+/g, " ").slice(0, 240);
    const showTimeLabel = String(show?.showTimeLabel || "").trim().replace(/\s+/g, " ").slice(0, 40);
    if (!eventCode || !movieTitle || !showTimeLabel) {
      throw new TypeError("Runner show entries require eventCode, movieTitle and showTimeLabel");
    }
    return { eventCode, movieTitle, showTimeLabel };
  });
}

/** Accept signed, normalized observations from an independent watcher. */
export async function ingestBookingWatchRunnerResults(env, payload, nowDate = new Date()) {
  const now = new Date(nowDate);
  const timestamp = now.toISOString();
  const today = indiaDate(now);
  const runnerId = String(payload?.runnerId || "").trim().slice(0, 80);
  const runId = String(payload?.runId || "").trim().slice(0, 120);
  const results = payload?.results;
  if (!runnerId || !runId || !Array.isArray(results) || results.length > 24) {
    throw new TypeError("Runner payload requires runnerId, runId and at most 24 results");
  }
  const startedAt = new Date(payload?.startedAt || now);
  const finishedAt = new Date(payload?.finishedAt || now);
  if (!Number.isFinite(startedAt.getTime()) || !Number.isFinite(finishedAt.getTime())) {
    throw new TypeError("Runner timestamps are invalid");
  }
  const claimed = await env.DB.prepare(`INSERT OR IGNORE INTO bms_booking_runner_runs
    (runner_id, run_id, status, started_at, finished_at, duration_ms, target_count,
     successful_targets, failed_targets, openings, details_json, created_at)
    VALUES (?, ?, 'running', ?, ?, 0, ?, 0, 0, 0, '{}', ?)`)
    .bind(runnerId, runId, startedAt.toISOString(), finishedAt.toISOString(), results.length, timestamp).run();
  if (!Number(claimed.meta?.changes || 0)) return { duplicate: true, runId, openings: 0 };

  const accepted = [];
  let openings = 0;
  let succeeded = 0;
  let failed = 0;
  for (const result of results) {
    const venueCode = String(result?.venueCode || "").trim().toUpperCase();
    const showDate = String(result?.showDate || "").trim();
    if (!BMS_BOOKING_WATCH_VENUE_CODES.includes(venueCode) || !validRunnerDate(showDate, today)) {
      failed += 1;
      accepted.push({ venueCode, showDate, status: "rejected", errorCode: "invalid_target" });
      continue;
    }
    if (result?.status !== "succeeded") {
      failed += 1;
      accepted.push({
        venueCode,
        showDate,
        status: "failed",
        errorCode: String(result?.errorCode || "runner_scan_failed").slice(0, 80),
        error: String(result?.error || "Schedule scan failed").slice(0, 500),
        durationMs: Math.max(0, Math.round(Number(result?.durationMs || 0)))
      });
      continue;
    }
    try {
      const shows = normalizedRunnerShows(result.shows);
      const saved = await saveBookingWatchResult(env, {
        venueCode,
        showDate,
        silentBaseline: Boolean(result.silentBaseline)
      }, shows, timestamp, { persistDiscovery: false });
      succeeded += 1;
      openings += Number(saved.openings || 0);
      accepted.push({
        venueCode,
        showDate,
        status: "succeeded",
        shows: shows.length,
        openings: Number(saved.openings || 0),
        retained: Boolean(saved.retained),
        durationMs: Math.max(0, Math.round(Number(result?.durationMs || 0)))
      });
    } catch (error) {
      failed += 1;
      accepted.push({
        venueCode,
        showDate,
        status: "rejected",
        errorCode: "invalid_result",
        error: String(error?.message || error).slice(0, 500)
      });
    }
  }
  const status = failed ? (succeeded ? "partial" : "failed") : "succeeded";
  await env.DB.prepare(`UPDATE bms_booking_runner_runs SET status=?, finished_at=?, duration_ms=?,
    successful_targets=?, failed_targets=?, openings=?, details_json=? WHERE run_id=?`)
    .bind(status, finishedAt.toISOString(), elapsedMs(startedAt, finishedAt), succeeded, failed,
      openings, JSON.stringify({ results: accepted }), runId).run();
  return { duplicate: false, runId, status, targets: results.length, succeeded, failed, openings };
}

async function warmBookingWatchBrowser(browser) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1440, height: 1000, deviceScaleFactor: 1 });
    await page.setExtraHTTPHeaders({ "accept-language": "en-IN,en;q=0.9" });
    await gotoInBrowser(page, BMS_HOME, "booking-alert browser warm-up");
  } finally {
    await page.close().catch(() => {});
  }
}

async function scanBookingWatch(env, now, options = {}) {
  const today = indiaDate(new Date(now));
  // Sai Chitra has a dedicated one-page District frontier watcher below.
  // Keeping it out of this multi-page rotation reserves browser minutes for
  // the new-date alert that matters most.
  const targets = (await bookingWatchTargets(env.DB, today))
    .filter((target) => target.venueCode !== "SCM");
  const grouped = new Map();
  for (const target of targets) {
    if (!grouped.has(target.showDate)) grouped.set(target.showDate, []);
    grouped.get(target.showDate).push(target);
  }
  const browser = await launchBmsBrowser(env);
  const results = [];
  try {
    await warmBookingWatchBrowser(browser);
    for (const dateTargets of grouped.values()) {
      const round = await Promise.all(dateTargets.map(async (target) => {
        try {
          const shows = await discoverVenueFromService(env, target.venueCode, target.showDate, now, {
            ...options,
            browser,
            skipWarmup: true,
            skipReleaseMetadata: true,
            allowMissingSchedule: true
          });
          const saved = await saveBookingWatchResult(env, target, shows, now);
          return { ...target, status: "succeeded", shows: shows.length, ...saved };
        } catch (error) {
          return {
            ...target,
            status: "failed",
            error: String(error?.message || error),
            errorCode: error?.code || "booking_watch_failed"
          };
        }
      }));
      results.push(...round);
    }
  } finally {
    await browser.close();
  }
  return results;
}

async function claimDistrictBookingWatch(db, now) {
  await db.prepare(`INSERT OR IGNORE INTO district_booking_watch_state
    (id, next_attempt_at, updated_at) VALUES (1, ?, ?)`).bind(now, now).run();
  const row = await db.prepare(`SELECT * FROM district_booking_watch_state
    WHERE id=1 AND next_attempt_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
    .bind(now, now).first();
  if (!row) return null;
  const changed = await db.prepare(`UPDATE district_booking_watch_state SET
    lease_expires_at=?, last_status='running', last_started_at=?, updated_at=?
    WHERE id=1 AND next_attempt_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?)`)
    .bind(addMs(now, 2 * 60_000), now, now, now, now).run();
  return Number(changed.meta?.changes || 0) ? row : null;
}

async function runDistrictBookingWatch(env, nowDate, options = {}) {
  if (!bmsBookingAlertsEnabled(env) || !env.BROWSER) return null;
  const now = nowDate.toISOString();
  const state = await claimDistrictBookingWatch(env.DB, now);
  if (!state) return null;
  const today = indiaDate(nowDate);
  const targets = (await bookingWatchTargets(env.DB, today))
    .filter((target) => target.venueCode === "SCM")
    .sort((left, right) => right.showDate.localeCompare(left.showDate))
    .slice(0, 1);
  const usedMs = await bookingWatchBrowserUsageMs(env.DB, nowDate);
  if (usedMs >= DISTRICT_BOOKING_WATCH_BROWSER_BUDGET_MS) {
    const nextAttemptAt = addMs(now, DISTRICT_BOOKING_WATCH_INTERVAL_MS);
    await env.DB.prepare(`UPDATE district_booking_watch_state SET lease_expires_at=NULL,
      last_status='budget_skipped', last_error=?, last_finished_at=?, next_attempt_at=?, updated_at=? WHERE id=1`).bind(
      `Daily browser guard reached at ${usedMs} ms`, now, nextAttemptAt, now
    ).run();
    return { status: "budget_skipped", usedMs, nextAttemptAt };
  }
  const started = new Date().toISOString();
  const browser = await launchBmsBrowser(env);
  let results;
  try {
    const venue = venueForCode("SCM");
    const frontier = targets[0] || null;
    const probe = frontier
      ? await probeDistrictTheatreScheduleBrowser(env, venue, frontier.showDate, {
        ...options,
        now: nowDate,
        allowMissingSchedule: true,
        browser
      })
      : { availableDates: [], shows: [] };
    const knownResult = await env.DB.prepare(`SELECT DISTINCT show_date
      FROM bms_testing_shows WHERE venue_code='SCM' AND show_date>? AND is_current=1`)
      .bind(today).all();
    const knownDates = (knownResult.results || []).map((row) => row.show_date);
    const newlyAvailableDates = districtNewFutureDates(
      probe.availableDates,
      knownDates,
      today,
      frontier?.showDate
    );
    const expandedTargets = [
      ...(frontier ? [frontier] : []),
      ...newlyAvailableDates.map((showDate) => ({
        venueCode: "SCM",
        showDate,
        silentBaseline: false
      }))
    ];
    results = [];
    for (const target of expandedTargets) {
      try {
        const shows = target.showDate === frontier?.showDate
          ? probe.shows
          : await fetchDistrictTheatreScheduleBrowser(env, venue, target.showDate, {
            ...options,
            now: nowDate,
            allowMissingSchedule: true,
            browser
          });
        const saved = await saveBookingWatchResult(env, target, shows, now);
        results.push({
          ...target,
          status: "succeeded",
          shows: shows.length,
          ...(target.showDate === frontier?.showDate ? { availableDates: probe.availableDates } : {}),
          ...saved
        });
      } catch (error) {
        results.push({
          ...target,
          status: "failed",
          error: String(error?.message || error),
          errorCode: error?.code || "district_booking_watch_failed"
        });
      }
    }
  } catch (error) {
    results = [{
      ...(targets[0] || { venueCode: "SCM", showDate: addIndiaDays(today, 1) }),
      status: "failed",
      error: String(error?.message || error),
      errorCode: error?.code || "district_booking_watch_failed"
    }];
  } finally {
    await browser.close();
  }
  const failed = results.filter((result) => result.status === "failed");
  const status = failed.length ? "partial" : "succeeded";
  const finished = new Date().toISOString();
  const nextAttemptAt = addMs(finished, failed.length ? 30 * 60_000 : DISTRICT_BOOKING_WATCH_INTERVAL_MS);
  await env.DB.batch([
    env.DB.prepare(`UPDATE district_booking_watch_state SET lease_expires_at=NULL,
      last_status=?, last_error=?, last_finished_at=?, next_attempt_at=?, updated_at=? WHERE id=1`).bind(
      status,
      failed.length ? failed.map((result) => `${result.showDate}: ${result.error}`).join("; ").slice(0, 1000) : null,
      finished,
      nextAttemptAt,
      finished
    ),
    env.DB.prepare(`INSERT INTO bms_booking_watch_runs
      (status, started_at, finished_at, duration_ms, target_count, successful_targets, openings, error, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
      status,
      started,
      finished,
      elapsedMs(started, finished),
      results.length,
      results.length - failed.length,
      results.reduce((sum, result) => sum + Number(result.openings || 0), 0),
      failed.length ? failed.map((result) => result.error).join("; ").slice(0, 1000) : null,
      JSON.stringify({ lane: "district_frontier", results })
    )
  ]);
  return {
    status,
    targets: results.length,
    failed: failed.length,
    openings: results.reduce((sum, result) => sum + Number(result.openings || 0), 0),
    nextAttemptAt,
    results
  };
}

async function runBookingWatch(env, nowDate, options = {}) {
  if (!bmsBookingAlertsEnabled(env) || !env.BROWSER) return null;
  const now = nowDate.toISOString();
  const state = await claimBookingWatch(env.DB, now);
  if (!state) return null;
  const usedMs = await bookingWatchBrowserUsageMs(env.DB, nowDate);
  if (usedMs >= BOOKING_WATCH_BROWSER_BUDGET_MS) {
    const nextAttemptAt = addMs(now, BOOKING_WATCH_INTERVAL_MS);
    await env.DB.prepare(`UPDATE bms_booking_watch_state SET lease_expires_at=NULL,
      last_status='budget_skipped', last_error=?, last_finished_at=?, next_attempt_at=?, updated_at=? WHERE id=1`)
      .bind(`Daily browser guard reached at ${usedMs} ms`, now, nextAttemptAt, now).run();
    return { status: "budget_skipped", usedMs, nextAttemptAt };
  }
  const started = new Date().toISOString();
  let results = [];
  let error = null;
  try {
    results = await scanBookingWatch(env, now, options);
  } catch (caught) {
    error = caught;
  }
  const finished = new Date().toISOString();
  const failed = results.filter((result) => result.status === "failed").length;
  const status = error ? "failed" : failed ? "partial" : "succeeded";
  const openings = results.reduce((sum, result) => sum + Number(result.openings || 0), 0);
  // Advance through a newly opened run of future dates quickly, then return
  // to the low-cost normal cadence once the next unopened frontier is found.
  const nextAttemptAt = addMs(finished, status !== "succeeded"
    ? RATE_LIMIT_RETRY_MS
    : openings ? 15 * 60_000 : BOOKING_WATCH_INTERVAL_MS);
  await env.DB.batch([
    env.DB.prepare(`UPDATE bms_booking_watch_state SET lease_expires_at=NULL, last_status=?, last_error=?,
      last_finished_at=?, next_attempt_at=?, updated_at=? WHERE id=1`)
      .bind(status, error ? String(error.message || error) : failed ? `${failed} target scans failed` : null,
        finished, nextAttemptAt, finished),
    env.DB.prepare(`INSERT INTO bms_booking_watch_runs
      (status, started_at, finished_at, duration_ms, target_count, successful_targets, openings, error, details_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(status, started, finished, elapsedMs(started, finished), results.length,
        results.length - failed, openings, error ? String(error.message || error) : null, JSON.stringify({ usedMs, results }))
  ]);
  return { status, openings, failed, targets: results.length, nextAttemptAt };
}

async function enqueueServerFinalizedEvent(db, job, timestamp) {
  if (job.job_phase !== "final") return;
  await db.prepare(`INSERT OR IGNORE INTO notification_events (
    event_key, event_type, show_date, venue_code, payload_json, due_at, status, created_at
  ) VALUES (?, 'show_finalized', ?, ?, ?, ?, 'pending', ?)`).bind(
    `server-finalize:${job.show_id || job.id}`,
    job.show_date,
    job.venue_code,
    JSON.stringify({ serverShowId: String(job.show_id || job.id), showDate: job.show_date }),
    timestamp,
    timestamp
  ).run();
}

async function expireCaptureJobs(db, now) {
  // A terminated invocation must not strand a show in `running` forever.
  // Return an expired lease to pending first; the normal deadline check below
  // will either retry it safely or record that its capture window expired.
  await db.prepare(`UPDATE bms_testing_capture_jobs SET status='pending', lease_expires_at=NULL,
    last_error='Previous capture lease expired', updated_at=?
    WHERE status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at<=?`)
    .bind(now, now).run();
  const expired = await db.prepare(`SELECT jobs.id AS job_id, jobs.phase AS job_phase,
    jobs.attempts AS job_attempts, jobs.due_at AS job_due_at, jobs.deadline_at AS job_deadline_at,
    shows.id AS show_id, shows.venue_code, shows.show_date
    FROM bms_testing_capture_jobs jobs
    JOIN bms_testing_shows shows ON shows.id=jobs.testing_show_id
    WHERE jobs.status='pending' AND jobs.deadline_at<?`).bind(now).all();
  for (const job of expired.results || []) {
    const changed = await db.prepare(`UPDATE bms_testing_capture_jobs SET status='failed',
      lease_expires_at=NULL, last_error='Capture window expired', updated_at=?
      WHERE id=? AND status='pending'`).bind(now, job.job_id).run();
    if (!Number(changed.meta?.changes || 0)) continue;
    await logRun(db, {
      type: "capture", venue: job.venue_code, date: job.show_date, showId: job.show_id,
      phase: job.job_phase, status: "failed", attempt: Number(job.job_attempts || 0) + 1,
      started: now, finished: now, errorCode: "capture_window_expired", error: "Capture window expired",
      details: {
        stage: "scheduler_window",
        durationMs: 0,
        dueDelayMs: Math.max(0, elapsedMs(job.job_due_at, now)),
        dueAt: job.job_due_at,
        deadlineAt: job.job_deadline_at,
        retry: false,
        nextAttemptAt: null
      }
    });
    await enqueueServerFinalizedEvent(db, job, now);
  }
}

async function claimCaptureBatch(db, now, claimThrough = now, limit = MAX_CAPTURES_PER_RUN) {
  await expireCaptureJobs(db, now);
  const result = await db.prepare(`SELECT shows.*, jobs.id AS job_id, jobs.phase AS job_phase,
    jobs.attempts AS job_attempts, jobs.due_at AS job_due_at, jobs.deadline_at AS job_deadline_at,
    jobs.next_attempt_at AS job_next_attempt_at FROM bms_testing_capture_jobs jobs
    JOIN bms_testing_shows shows ON shows.id=jobs.testing_show_id
    WHERE jobs.status='pending' AND jobs.next_attempt_at<=? AND jobs.deadline_at>=? AND shows.is_current=1
    ORDER BY jobs.attempts, CASE jobs.phase WHEN 'final' THEN 0 ELSE 1 END, jobs.due_at,
      CASE shows.venue_code WHEN 'RTDM' THEN 1 WHEN 'ASRM' THEN 2 WHEN 'SKMD' THEN 3 WHEN 'MSDR' THEN 4 WHEN 'SUTD' THEN 5 WHEN 'SCM' THEN 6 ELSE 7 END
    LIMIT ?`).bind(claimThrough, now, limit).all();
  const claimed = [];
  for (const job of result.results || []) {
    const leaseExpiresAt = captureReservationLeaseExpiresAt(job, now);
    const changed = await db.prepare("UPDATE bms_testing_capture_jobs SET status='running', lease_expires_at=?, updated_at=? WHERE id=? AND status='pending'")
      .bind(leaseExpiresAt, now, job.job_id).run();
    if (Number(changed.meta?.changes || 0)) {
      claimed.push({ ...job, job_claim_lease_expires_at: leaseExpiresAt });
    }
  }
  return claimed;
}

async function renewCaptureBatch(db, jobs, now) {
  const owned = [];
  for (const job of jobs) {
    const leaseExpiresAt = addMs(now, CAPTURE_LEASE_MS);
    const changed = await db.prepare(`UPDATE bms_testing_capture_jobs SET
      lease_expires_at=?, attempts=attempts+1, updated_at=?
      WHERE id=? AND status='running' AND lease_expires_at=?`).bind(
      leaseExpiresAt, now, job.job_id, job.job_claim_lease_expires_at
    ).run();
    if (Number(changed.meta?.changes || 0)) {
      owned.push({ ...job, job_claim_lease_expires_at: leaseExpiresAt });
    }
  }
  return owned;
}

async function releaseCaptureBatch(db, jobs, now, error) {
  for (const job of jobs) {
    await db.prepare(`UPDATE bms_testing_capture_jobs SET status='pending', lease_expires_at=NULL,
      next_attempt_at=?, last_error=?, updated_at=?
      WHERE id=? AND status='running' AND lease_expires_at=?`).bind(
      now, String(error?.message || error).slice(0, 1000), now,
      job.job_id, job.job_claim_lease_expires_at
    ).run();
  }
}

// A new cron tick may be too late. Retry transient startup errors once per
// cluster (not per theatre), while at least one job still has time to run.
export async function launchCaptureBrowser(env, jobs, { launch = launchBmsBrowser, wait = sleep, clock = Date.now } = {}) {
  let lastError;
  const deadline = Math.max(...jobs.map((job) => new Date(job.job_deadline_at).getTime()));
  for (const delay of CAPTURE_BROWSER_BACKOFF_MS) {
    if (clock() + delay >= deadline) break;
    if (delay) await wait(delay);
    if (clock() >= deadline) break;
    try {
      return await launch(env);
    } catch (error) {
      if ([401, 403, 429].includes(Number(error.status)) || /quota|rate limit|daily limit/i.test(error.message)) throw error;
      lastError = error;
    }
  }
  throw lastError || new BmsUpstreamError("Capture window expired before browser launch", {
    code: "capture_window_expired", stage: "browser_launch"
  });
}

async function captureWorkIsProtected(db, now) {
  const protectedThrough = addMs(now, 3 * 60_000);
  const row = await db.prepare(`SELECT 1 AS protected FROM bms_testing_capture_jobs jobs
    JOIN bms_testing_shows shows ON shows.id=jobs.testing_show_id
    WHERE jobs.status IN ('pending','running') AND jobs.deadline_at>=? AND jobs.due_at<=?
      AND shows.is_current=1 LIMIT 1`).bind(now, protectedThrough).first();
  return Boolean(row?.protected);
}

async function runCaptureJob(env, job, options, browser, reservedAt) {
  const readyAt = bmsCaptureReadyAt(job);
  const scheduledWaitMs = bmsCaptureWaitMs(readyAt, new Date());
  if (scheduledWaitMs) await sleep(scheduledWaitMs);
  const started = new Date().toISOString();
  const attempt = Number(job.job_attempts || 0) + 1;
  const diagnostics = job.venue_code === "SCM" ? { districtPages: [] } : {};
  try {
    if (new Date(started).getTime() > new Date(job.job_deadline_at).getTime()) {
      throw new BmsUpstreamError("Capture window expired before the provider request started", {
        code: "capture_window_expired",
        stage: "scheduler_window"
      });
    }
    const serviceCapture = await captureVenueFromService(env, job, { ...options, browser, ...diagnostics });
    const result = serviceCapture.result;
    const serviceCapturedAt = new Date(serviceCapture.capturedAt);
    const captured = Number.isFinite(serviceCapturedAt.getTime()) ? serviceCapturedAt.toISOString() : new Date().toISOString();
    const snapshotSource = String(job.provider || "bookmyshow") === "district"
      ? (result.captureEvidence === "provider_sold_out"
          ? "district-server-testing-sold-out"
          : result.captureEvidence === "rendered_seat_map"
            ? "district-server-testing-seat-map"
            : "district-server-testing")
      : (result.captureEvidence === "provider_sold_out" ? "bookmyshow-server-testing-sold-out" : "bookmyshow-server-testing");
    const snapshot = await env.DB.prepare(`INSERT INTO bms_testing_snapshots
      (testing_show_id, phase, captured_at, source, capacity, available, sold, unknown, collection_paise,
       occupancy_percent, categories_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(testing_show_id, phase) DO UPDATE SET captured_at=excluded.captured_at,
      source=excluded.source, capacity=excluded.capacity, available=excluded.available, sold=excluded.sold, unknown=excluded.unknown,
      collection_paise=excluded.collection_paise, occupancy_percent=excluded.occupancy_percent,
      categories_json=excluded.categories_json RETURNING id`).bind(job.id, job.job_phase, captured,
        snapshotSource,
        result.capacity, result.available, result.sold, result.unknown, result.collectionPaise,
        result.occupancyPercent, JSON.stringify(result.categories), captured).first();
    await env.DB.prepare("UPDATE bms_testing_capture_jobs SET status='succeeded', lease_expires_at=NULL, snapshot_id=?, last_error=NULL, updated_at=? WHERE id=?")
      .bind(snapshot.id, captured, job.job_id).run();
    await enqueueServerFinalizedEvent(env.DB, job, captured);
    await logRun(env.DB, {
      type: "capture", venue: job.venue_code, date: job.show_date, showId: job.id,
      phase: job.job_phase, status: "succeeded", attempt, started, finished: captured,
      details: {
        ...diagnostics,
        stage: "completed",
        evidence: result.captureEvidence || "seat_layout",
        unavailable: result.sold,
        capacity: result.capacity,
        durationMs: elapsedMs(started, captured),
        dueDelayMs: Math.max(0, elapsedMs(job.job_due_at, started)),
        reservedAt,
        scheduledWaitMs,
        dueAt: job.job_due_at,
        deadlineAt: job.job_deadline_at,
        transport: env.BROWSER ? "cloudflare_browser" : "direct_http"
      }
    });
    return { showId: job.id, phase: job.job_phase, status: "succeeded" };
  } catch (error) {
    const finished = new Date().toISOString();
    const wait = error.status === 429 ? Math.max(error.retryAfterMs || 0, RATE_LIMIT_RETRY_MS) : CAPTURE_RETRY_MS;
    const next = addMs(finished, wait);
    // District already used its bounded fresh-page retry under this lease.
    const retry = !diagnostics.districtPages && attempt < 3 && next <= job.job_deadline_at && error.status !== 403;
    await env.DB.prepare("UPDATE bms_testing_capture_jobs SET status=?, lease_expires_at=NULL, next_attempt_at=?, last_error=?, updated_at=? WHERE id=?")
      .bind(retry ? "pending" : "failed", next, error.message, finished, job.job_id).run();
    if (!retry) await enqueueServerFinalizedEvent(env.DB, job, finished);
    await logRun(env.DB, {
      type: "capture", venue: job.venue_code, date: job.show_date, showId: job.id,
      phase: job.job_phase, status: retry ? "retrying" : "failed", attempt,
      started, finished, httpStatus: error.status, errorCode: error.code, error: error.message,
      details: {
        ...diagnostics,
        stage: error.stage || "capture_request",
        durationMs: elapsedMs(started, finished),
        dueDelayMs: Math.max(0, elapsedMs(job.job_due_at, started)),
        reservedAt,
        scheduledWaitMs,
        dueAt: job.job_due_at,
        deadlineAt: job.job_deadline_at,
        retry,
        nextAttemptAt: retry ? next : null,
        transport: env.BROWSER ? "cloudflare_browser" : "direct_http"
      }
    });
    return { showId: job.id, phase: job.job_phase, status: retry ? "retrying" : "failed" };
  }
}

async function runCaptures(env, nowDate, options) {
  const output = [];
  let browser = null;
  let attempts = 0;
  const reservedThrough = bmsCaptureClaimThrough(nowDate);
  try {
    while (attempts < MAX_CAPTURES_PER_RUN) {
      const claimNow = (attempts ? new Date() : nowDate).toISOString();
      // Reserve every show in the cutoff cluster before starting any provider
      // page. They then run concurrently as separate pages in one browser
      // session, so a slow District or BMS page cannot starve another theatre.
      const claimThrough = bmsCaptureClaimHorizon(reservedThrough, claimNow);
      const jobs = await claimCaptureBatch(env.DB, claimNow, claimThrough, MAX_CAPTURES_PER_RUN - attempts);
      if (!jobs.length) break;
      // Waiting does not consume Browser Rendering minutes. Launch only when
      // the earliest page in this reserved cluster is actually due.
      const clusterReadyAt = captureClusterReadyAt(jobs);
      const clusterWaitMs = bmsCaptureWaitMs(clusterReadyAt, new Date());
      if (clusterWaitMs) await sleep(clusterWaitMs);
      const renewedAt = new Date().toISOString();
      const ownedJobs = await renewCaptureBatch(env.DB, jobs, renewedAt);
      attempts += jobs.length;
      if (!ownedJobs.length) continue;
      try {
        if (!browser && internalCaptureService(env) && env.BROWSER) {
          browser = await launchCaptureBrowser(env, ownedJobs);
        }
      } catch (error) {
        const failedAt = new Date().toISOString();
        await releaseCaptureBatch(env.DB, ownedJobs, failedAt, error);
        for (const job of ownedJobs) {
          await logRun(env.DB, {
            type: "capture", venue: job.venue_code, date: job.show_date, showId: job.id,
            phase: job.job_phase, status: "retrying", attempt: Number(job.job_attempts || 0) + 1,
            started: renewedAt, finished: failedAt, errorCode: error.code, error: error.message,
            details: {
              stage: error.stage || "browser_launch",
              durationMs: elapsedMs(renewedAt, failedAt),
              dueDelayMs: Math.max(0, elapsedMs(job.job_due_at, renewedAt)),
              reservedAt: claimNow,
              dueAt: job.job_due_at,
              deadlineAt: job.job_deadline_at,
              retry: true,
              nextAttemptAt: failedAt,
              transport: "cloudflare_browser"
            }
          });
        }
        break;
      }
      const results = await executeCaptureCluster(ownedJobs, (job) =>
        runCaptureJob(env, job, options, browser, claimNow)
      );
      output.push(...results);
    }
  } finally {
    if (browser) await browser.close();
  }
  return output;
}

export async function runBmsTestingScheduler(env, options = {}) {
  if (!bmsTestingEnabled(env)) return { enabled: false, discovery: null, captures: [], bookingWatch: null };
  const now = options.now || new Date();
  const showDate = indiaDate(now);
  await ensureStates(env.DB, showDate, now.toISOString());
  const captures = await runCaptures(env, now, options);
  // A due final capture always owns the browser invocation. This prevents a
  // routine discovery launch from consuming the Free-plan launch slot or
  // browser minutes immediately before the one-minute capture window.
  const protectedCapture = captures.length || await captureWorkIsProtected(env.DB, now.toISOString());
  const discovery = protectedCapture ? null : await discoverOne(env, showDate, now.toISOString(), options);
  if (!bmsBookingAlertsEnabled(env)) {
    return { enabled: true, showDate, discovery, captures, districtBookingWatch: null, bookingWatch: null };
  }
  const districtBookingWatch = protectedCapture || discovery
    ? null
    : await runDistrictBookingWatch(env, now, options);
  const bookingWatch = protectedCapture || discovery || districtBookingWatch
    ? null
    : await runBookingWatch(env, now, options);
  return { enabled: true, showDate, discovery, captures, districtBookingWatch, bookingWatch };
}

function snapshot(row, prefix) {
  if (!row[`${prefix}_snapshot_id`]) return null;
  return {
    phase: row[`${prefix}_phase`] || null, sold: Number(row[`${prefix}_sold`] || 0),
    capacity: Number(row[`${prefix}_capacity`] || 0), collectionPaise: Number(row[`${prefix}_collection_paise`] || 0),
    occupancyPercent: Number(row[`${prefix}_occupancy_percent`] || 0), capturedAt: row[`${prefix}_captured_at`],
    source: row[`${prefix}_source`] || null, categories: jsonValue(row[`${prefix}_categories_json`], [])
  };
}

const jobStatus = (row, phase) => ({
  status: row[`${phase}_job_status`] || "not_scheduled", attempts: Number(row[`${phase}_job_attempts`] || 0),
  dueAt: row[`${phase}_due_at`] || null, deadlineAt: row[`${phase}_deadline_at`] || null,
  lastError: row[`${phase}_last_error`] || null
});

export async function bmsTestingDashboard(env, { date, venueCode = "ALL" }) {
  if (!bmsTestingEnabled(env)) return { enabled: false, date, venueCode, summary: null, shows: [], discovery: [] };
  const filter = venueCode === "ALL" ? "" : "AND test.venue_code=?";
  const result = await env.DB.prepare(`SELECT test.*,
    ini.id AS initial_snapshot_id, ini.phase AS initial_phase, ini.sold AS initial_sold,
    ini.capacity AS initial_capacity, ini.collection_paise AS initial_collection_paise,
    ini.occupancy_percent AS initial_occupancy_percent, ini.captured_at AS initial_captured_at,
    ini.source AS initial_source, ini.categories_json AS initial_categories_json,
    fin.id AS final_snapshot_id, fin.phase AS final_phase, fin.sold AS final_sold,
    fin.capacity AS final_capacity, fin.collection_paise AS final_collection_paise,
    fin.occupancy_percent AS final_occupancy_percent, fin.captured_at AS final_captured_at,
    fin.source AS final_source, fin.categories_json AS final_categories_json,
    ij.status AS initial_job_status, ij.attempts AS initial_job_attempts, ij.due_at AS initial_due_at,
    ij.deadline_at AS initial_deadline_at, ij.last_error AS initial_last_error,
    fj.status AS final_job_status, fj.attempts AS final_job_attempts, fj.due_at AS final_due_at,
    fj.deadline_at AS final_deadline_at, fj.last_error AS final_last_error,
    ps.id AS collector_snapshot_id, ps.sold AS collector_sold, ps.capacity AS collector_capacity,
    ps.collection_paise AS collector_collection_paise, ps.occupancy_percent AS collector_occupancy_percent,
    ps.captured_at AS collector_captured_at, ps.source AS collector_source,
    ps.categories_json AS collector_categories_json
    FROM bms_testing_shows test
    LEFT JOIN bms_testing_snapshots ini ON ini.testing_show_id=test.id AND ini.phase='initial'
    LEFT JOIN bms_testing_snapshots fin ON fin.testing_show_id=test.id AND fin.phase='final'
    LEFT JOIN bms_testing_capture_jobs ij ON ij.testing_show_id=test.id AND ij.phase='initial'
    LEFT JOIN bms_testing_capture_jobs fj ON fj.testing_show_id=test.id AND fj.phase='final'
    LEFT JOIN shows prod ON prod.id=(SELECT candidate.id FROM shows candidate WHERE candidate.venue_code=test.venue_code
      AND candidate.show_date=test.show_date AND candidate.session_id=test.session_id
      ORDER BY candidate.is_current DESC, candidate.updated_at DESC LIMIT 1)
    LEFT JOIN snapshots ps ON ps.id=(SELECT captured.id FROM snapshots captured WHERE captured.show_id=prod.id
      ORDER BY captured.is_final DESC, captured.captured_at DESC LIMIT 1)
    WHERE test.show_date=? ${filter}
      AND ${serverSlotSql("test")}
    ORDER BY test.start_at, CASE test.venue_code WHEN 'RTDM' THEN 1 WHEN 'ASRM' THEN 2 WHEN 'SKMD' THEN 3 WHEN 'MSDR' THEN 4 WHEN 'SUTD' THEN 5 WHEN 'SCM' THEN 6 ELSE 7 END`)
    .bind(...(venueCode === "ALL" ? [date] : [date, venueCode])).all();
  const shows = (result.results || []).map((row) => {
    const initial = snapshot(row, "initial"), final = snapshot(row, "final"), collector = snapshot(row, "collector");
    const preferred = final || initial;
    return {
      id: String(row.id), venueCode: row.venue_code, venueName: row.venue_name,
      movieTitle: row.movie_title, showTime: row.show_time_label, startAt: row.start_at,
      cutoffAt: row.cutoff_at, provider: row.provider || "bookmyshow", initial, final, preferred, collector,
      comparison: preferred && collector ? { tickets: preferred.sold - collector.sold, collectionPaise: preferred.collectionPaise - collector.collectionPaise, exactTickets: preferred.sold === collector.sold } : null,
      jobs: { initial: jobStatus(row, "initial"), final: jobStatus(row, "final") }
    };
  });
  const finals = shows.filter((show) => show.final);
  const tickets = finals.reduce((sum, show) => sum + show.final.sold, 0);
  const capacity = finals.reduce((sum, show) => sum + show.final.capacity, 0);
  const collectionPaise = finals.reduce((sum, show) => sum + show.final.collectionPaise, 0);
  const discovery = await env.DB.prepare("SELECT * FROM bms_testing_discovery_state WHERE show_date=? ORDER BY venue_code").bind(date).all();
  const refreshedAt = new Date();
  const discoveryActionable = bmsDiscoveryIsActionable(date, shows, refreshedAt);
  const discoveryRows = (discovery.results || []).map((item) => ({
    ...item,
    actionable: discoveryActionable && item.last_status === "failed"
  }));
  const failedCaptures = shows.filter((show) => show.jobs.final.status === "failed").length;
  const failedDiscoveries = discoveryRows.filter((item) => item.actionable &&
    (venueCode === "ALL" || item.venue_code === venueCode)).length;
  return {
    enabled: true, mode: "provider-final-server-testing", date, venueCode, refreshedAt: refreshedAt.toISOString(),
    summary: { shows: shows.length, initialCaptured: shows.filter((show) => show.initial).length,
      finalCaptured: finals.length, failed: failedCaptures + failedDiscoveries,
      unavailable: tickets, tickets, capacity, estimatedCollectionPaise: collectionPaise, collectionPaise,
      occupancyPercent: capacity ? Math.round((tickets / capacity) * 10_000) / 100 : 0,
      exactMatches: shows.filter((show) => show.comparison?.exactTickets).length },
    discovery: discoveryRows, shows
  };
}
