// Telegram message text. Plain text with emoji, no Markdown, so movie names can't break formatting.
import { bmsSeatLayoutUrl, bmsVenueUrl, districtVenueUrl, venueByCode } from "./venues.js";
import { openingsByVenue } from "./watch.js";

export const ALERTS_PAGE = "https://sathvikm9.github.io/Madanapalle/Alerts";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function niceDate(iso) {
  const [y, m, d] = String(iso).split("-").map(Number);
  if (!y || !m || !d) return String(iso);
  const date = new Date(Date.UTC(y, m - 1, d));
  return `${DAYS[date.getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
}

const versionLabel = (version) => [version.language, version.format].filter(Boolean).join(" ");

export function bookingLink(venueCode, date, versions = []) {
  const venue = venueByCode(venueCode);
  if (!venue) return "";
  const dateCode = date.replaceAll("-", "");
  if (venue.provider === "district") return districtVenueUrl(venue, date);
  const first = versions.flatMap((version) => version.shows.map((show) => ({ code: version.code, show }))).find((x) => x.show.sessionId);
  return first ? bmsSeatLayoutUrl(first.code, venue.code, first.show.sessionId, dateCode) : bmsVenueUrl(venue, dateCode);
}

// "11:00 AM Telugu 2D: FIRST CL 107, RESERVED CL 298" for each new show that has seat counts.
export function seatsLeft(event) {
  const wanted = new Set(event.times);
  const lines = [];
  for (const version of event.versions) {
    const kind = versionLabel(version);
    for (const show of version.shows) {
      if (!wanted.has(show.time) || !show.seats?.length) continue;
      lines.push(`${show.time}${kind ? ` ${kind}` : ""}: ${show.seats.map((seat) => `${seat.label} ${seat.avail}`).join(", ")}`);
    }
  }
  return lines;
}

// "Book on District" buttons for the District openings in an alert, one per date.
export function bookingButtons(events) {
  const district = events.filter((event) => venueByCode(event.venueCode)?.provider === "district");
  const dates = [...new Set(district.map((event) => event.date))].sort();
  return dates.map((date) => ({
    text: `🎟️ Book on District${dates.length > 1 ? ` · ${niceDate(date)}` : ""}`,
    url: bookingLink(district[0].venueCode, date)
  }));
}

// One message per watched movie per check, listing every theatre/date that just opened.
export function openingAlert(watch, events) {
  const opened = events.filter((event) => event.kind === "opened");
  const more = events.filter((event) => event.kind === "more_shows");
  const title = events[0]?.title || watch.name;
  const lines = watch.anyMovie
    ? [opened.length ? `🎟️ New bookings for ${niceDate(watch.releaseDate)} in Madanapalle` : `➕ More shows for ${niceDate(watch.releaseDate)} in Madanapalle`]
    : [opened.length ? `🎟️ ${title}: bookings open in Madanapalle` : `➕ ${title}: more shows added`];
  for (const event of [...opened, ...more].sort((a, b) => a.date.localeCompare(b.date) || a.venueCode.localeCompare(b.venueCode))) {
    const venue = venueByCode(event.venueCode);
    const kinds = [...new Set(event.versions.map(versionLabel).filter(Boolean))].join(", ");
    lines.push("");
    if (watch.anyMovie) lines.push(`🎬 ${event.title}`);
    lines.push(`📍 ${venue?.name || event.venueCode} · ${niceDate(event.date)}${event.kind === "more_shows" ? " (new shows)" : ""}`);
    lines.push(`⏰ ${event.times.join(", ")}${kinds ? `  ·  ${kinds}` : ""}`);
    if (venue?.provider === "district") {
      // District gives seats left per class with each show; the Book button carries the link.
      const seatLines = seatsLeft(event);
      if (seatLines.length) lines.push("💺 Seats left", ...seatLines);
      continue;
    }
    const link = bookingLink(event.venueCode, event.date, event.versions);
    if (link) lines.push(`👉 ${link}`);
  }
  if (events.some((event) => event.needsConfirm)) {
    lines.push("", `❓ Matched by name only. Confirm it's the right movie on the Alerts page: ${ALERTS_PAGE}`);
  }
  return lines.join("\n");
}

export function watchSummary(watch) {
  const groups = openingsByVenue(watch);
  if (watch.anyMovie) {
    const head = `Any movie for ${niceDate(watch.releaseDate)}`;
    if (!groups.length) return `⏳ ${head}: nothing open yet at the 6 Madanapalle theatres.`;
    return [`🎟️ ${head}: already open`, ...groups.map(({ venue, openings }) => `📍 ${venue?.name || openings[0].venueCode}: ${[...new Set(openings.map((opening) => opening.title))].join(", ")}`)].join("\n");
  }
  const only = watch.releaseDate ? ` for ${niceDate(watch.releaseDate)}` : "";
  if (!groups.length) return `⏳ ${watch.name}: not open yet${only} in any Madanapalle theatre.`;
  const lines = [`🎟️ ${watch.matchedTitle || watch.name}: open now`];
  for (const { venue, openings } of groups) {
    lines.push(`📍 ${venue?.name || openings[0].venueCode}: ${openings.map((opening) => niceDate(opening.date)).join(", ")}`);
  }
  return lines.join("\n");
}

export function listMessage(watches) {
  if (!watches.length) return "You're not watching any movies. Send a movie name to start.";
  return watches.map((watch) => {
    const venues = new Set(Object.values(watch.openings).map((opening) => opening.venueCode));
    const status = venues.size ? `open at ${venues.size} theatre${venues.size === 1 ? "" : "s"}` : "waiting";
    return `#${watch.id} ${watch.anyMovie ? `Any movie · ${niceDate(watch.releaseDate)}` : watch.name} · ${status}`;
  }).join("\n") + "\n\nStop one with /stop <number>.";
}

export function healthLine(name, health = {}, now = new Date()) {
  const label = name === "bms" ? "BookMyShow" : "District (Sai Chitra)";
  if (!health.lastOkAt && !health.lastErrorAt) return `• ${label}: not checked yet`;
  const minutes = health.lastOkAt ? Math.round((now - new Date(health.lastOkAt)) / 60000) : null;
  if (health.blockedUntil && Date.parse(health.blockedUntil) > now.getTime()) return `• ${label}: ⚠️ blocked, retrying after ${new Date(health.blockedUntil).toISOString().slice(11, 16)} UTC`;
  if (health.failures) return `• ${label}: ⚠️ ${health.failures} failed checks in a row (${health.lastError || "error"})`;
  return `• ${label}: ✅ OK, last check ${minutes} min ago`;
}

export const HELP = [
  "🎬 Madanapalle booking alerts",
  "",
  "Send a movie name (for example: Peddi) to get an alert when its bookings open at any of the 6 Madanapalle theatres.",
  `You can also add, remove and confirm movies on the Alerts page: ${"https://sathvikm9.github.io/Madanapalle/Alerts"}`,
  "",
  "/list – movies you're watching",
  "/stop <number> – stop watching",
  "/status – checker health",
  "/check – check now",
  "/help – this message"
].join("\n");
