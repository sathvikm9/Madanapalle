import { minutesFromShowTime, showPeriod } from "@skct/core";

const indiaTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true
});

// Share notification boundaries, combining second and late-night screenings.
const periods = ["Benefit Show", "EMS", "Morning", "Matinee", "Evening", "Night", "Other"];
const benefitTime = minutesFromShowTime("05:00 AM");
const emsSlots = ["08:00 AM", "08:30 AM"].map(minutesFromShowTime);
const daytimeSlots = ["12:00 PM", "03:30 PM", "07:00 PM"].map(minutesFromShowTime);

function indiaShowTime(startAt, fallback) {
  const date = new Date(startAt || "");
  return Number.isFinite(date.getTime()) ? indiaTime.format(date) : fallback;
}

export function showPeriodLabel(startAt, fallback = "") {
  const period = showPeriod(indiaShowTime(startAt, fallback));
  switch (period.key) {
    case "early-morning": return "EMS";
    case "second":
    case "late-night": return "Night";
    case "other":
    case "special": return "Other";
    default: return period.label;
  }
}

// The dashboard supplies one day's current shows. Match each theatre independently,
// including pending and missed shows, so captures don't change the schedule pattern.
function benefitScheduleOverrides(shows) {
  const schedules = new Map();
  for (const show of shows) {
    if (!show.venueCode) continue;
    const key = `${show.venueCode}:${show.showDate ?? ""}`;
    if (!schedules.has(key)) schedules.set(key, []);
    schedules.get(key).push(show);
  }

  const overrides = new Map();
  for (const schedule of schedules.values()) {
    if (schedule.length !== 5 && schedule.length !== 6) continue;
    const slots = new Map(schedule.map(show => [
      minutesFromShowTime(indiaShowTime(show.startAt, show.showTime)), show
    ]));
    // The first five slots identify the pattern even if the late show isn't listed yet.
    if (!slots.has(benefitTime) || !emsSlots.some(time => slots.has(time))) continue;
    if (!daytimeSlots.every(time => slots.has(time))) continue;
    overrides.set(slots.get(benefitTime), "Benefit Show");

    // A sixth screening can start at 10:30 or 10:40, depending on the theatre.
    for (const [time, show] of slots) {
      if (time >= 22 * 60 && time < 23 * 60) overrides.set(show, "Evening");
    }
  }
  return overrides;
}

export function latestCapturedPeriod(orderedShows, groups = groupShowsByPeriod(orderedShows)) {
  // Use show order, not capture timestamps: a late recovery must not rewind the dashboard.
  for (let i = orderedShows.length - 1; i >= 0; i--) {
    const show = orderedShows[i];
    if (show.snapshot) return groups.find(group => group.shows.includes(show))?.label ?? null;
  }
  return null;
}

export function groupShowsByPeriod(shows) {
  const overrides = benefitScheduleOverrides(shows);
  const groups = new Map();
  for (const show of shows) {
    const label = overrides.get(show) ?? showPeriodLabel(show.startAt, show.showTime);
    const group = groups.get(label) ?? { label, shows: [], collectionPaise: 0, finalized: 0, missed: 0 };
    group.shows.push(show);
    if (show.status === "completed" && show.snapshot) {
      group.finalized++;
      group.collectionPaise += show.snapshot.collectionPaise;
    } else if (show.status === "missed") {
      group.missed++;
    }
    groups.set(label, group);
  }
  return periods.map(label => groups.get(label)).filter(Boolean);
}
