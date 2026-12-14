import { minutesFromShowTime, showPeriod } from "@skct/core";

const indiaTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: true
});

// Share notification boundaries, combining second and late-night screenings.
const periods = ["EMS", "Morning", "Matinee", "Evening", "Night", "Other"];

export function showPeriodLabel(startAt, fallback = "") {
  const date = new Date(startAt || "");
  const period = showPeriod(Number.isFinite(date.getTime()) ? indiaTime.format(date) : fallback);
  switch (period.key) {
    case "early-morning": return "EMS";
    case "second":
    case "late-night": return "Night";
    case "other":
    case "special": return "Other";
    default: return period.label;
  }
}

export function defaultShowPeriod(groups, now = new Date()) {
  const time = indiaTime.format(now);
  const current = showPeriodLabel(null, time);
  // Midnight screenings belong to Night, but the new day's dashboard should
  // start with EMS or Morning, not the upcoming evening's shows.
  if (current === "EMS" || (current === "Night" && minutesFromShowTime(time) < 12 * 60)) {
    return groups.find(({ label }) => label === "EMS" || label === "Morning")?.label ?? null;
  }
  return current;
}

export function groupShowsByPeriod(shows) {
  const groups = new Map();
  for (const show of shows) {
    const label = showPeriodLabel(show.startAt, show.showTime);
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
