import { showPeriod } from "@skct/core";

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

export function latestCapturedPeriod(orderedShows) {
  // Use show order, not capture timestamps: a late recovery must not rewind the dashboard.
  for (let i = orderedShows.length - 1; i >= 0; i--) {
    const show = orderedShows[i];
    if (show.snapshot) return showPeriodLabel(show.startAt, show.showTime);
  }
  return null;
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
