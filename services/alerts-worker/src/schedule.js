// When the Cloudflare alerts run, so that they stay inside the free plan's 10 browser minutes a day.
//
// - No runs from 12:00 AM to 6:30 AM India time (rest hours).
// - Cloudflare's daily browser time resets at the start of the UTC day (5:30 AM India time), so the
//   whole active part of a day (6:30 AM to midnight India time) falls in one Cloudflare day.
// - Each run's real browser time is measured. What's left of the plan is spread evenly over what's
//   left of the active day: cheap runs mean more frequent checks, slow ones less frequent.
// - Adding a movie (or /check) runs straight away, from a small reserve kept outside the plan.

export const LIMITS = Object.freeze({
  dailyMs: 600_000,      // Cloudflare free plan: 10 minutes a day
  planMs: 500_000,       // spread over the day's scheduled runs
  stopMs: 570_000,       // nothing at all past this (keeps a margin for Cloudflare's own count)
  minGapMs: 2 * 60_000,  // never more often than this
  maxGapMs: 30 * 60_000, // and at least this often while there's time left
  guessRunMs: 2_000,     // a run's browser time before any has been measured (6 small requests)
  quietStart: 0,         // 12:00 AM India time, in minutes after midnight
  quietEnd: 6 * 60 + 30  // 6:30 AM India time
});

const IST_MS = 5.5 * 3_600_000;
const utcDay = (now) => now.toISOString().slice(0, 10);
const istMinutes = (now) => {
  const t = new Date(now.getTime() + IST_MS);
  return t.getUTCHours() * 60 + t.getUTCMinutes();
};
export const isQuiet = (now, limits = LIMITS) => {
  const m = istMinutes(now);
  return m >= limits.quietStart && m < limits.quietEnd;
};
// Milliseconds from now to the next India midnight, where the active day ends.
const untilIstMidnight = (now) => {
  const t = now.getTime() + IST_MS;
  return 86_400_000 - (t % 86_400_000);
};
const nextQuietEnd = (now, limits) => {
  const t = new Date(now.getTime() + IST_MS);
  t.setUTCHours(0, limits.quietEnd, 0, 0);
  if (t.getTime() <= now.getTime() + IST_MS) t.setUTCDate(t.getUTCDate() + 1);
  return new Date(t.getTime() - IST_MS);
};

function fresh(schedule, now) {
  const day = utcDay(now);
  const previous = schedule && typeof schedule === "object" ? schedule : {};
  if (previous.day === day) return { ...previous };
  return { day, usedMs: 0, runs: 0, outOfTime: false, avgRunMs: previous.avgRunMs || LIMITS.guessRunMs, lastRunAt: previous.lastRunAt || null };
}

// The gap between scheduled runs that uses up the rest of the plan by midnight India time.
export function gapMs(schedule, now, limits = LIMITS) {
  const left = Math.max(0, limits.planMs - schedule.usedMs);
  const runsLeft = left / Math.max(500, schedule.avgRunMs || limits.guessRunMs);
  if (runsLeft < 1) return Infinity;
  return Math.min(limits.maxGapMs, Math.max(limits.minGapMs, untilIstMidnight(now) / runsLeft));
}

// Decides whether to run now. `wanted` is a check someone asked for (a new movie, /check).
export function planRun(schedule, now = new Date(), { wanted = false, limits = LIMITS } = {}) {
  const s = fresh(schedule, now);
  const finish = (run, reason, nextAt = null) => {
    s.quiet = isQuiet(now, limits);
    s.gapMinutes = Number.isFinite(gapMs(s, now, limits)) ? Math.round(gapMs(s, now, limits) / 6_000) / 10 : null;
    s.nextAt = run ? now.toISOString() : nextAt;
    s.reason = run ? null : reason;
    return { run, reason, schedule: s };
  };
  if (s.outOfTime) return finish(false, "out_of_browser_time", nextQuietEnd(now, limits).toISOString());
  if (isQuiet(now, limits)) return finish(false, "quiet_hours", nextQuietEnd(now, limits).toISOString());
  if (s.usedMs + s.avgRunMs > limits.stopMs) return finish(false, "daily_browser_time_used", nextQuietEnd(now, limits).toISOString());
  if (wanted) return finish(true, null);
  if (s.usedMs + s.avgRunMs > limits.planMs) return finish(false, "daily_plan_used", nextQuietEnd(now, limits).toISOString());
  const gap = gapMs(s, now, limits);
  const last = s.lastRunAt ? Date.parse(s.lastRunAt) : 0;
  // A minute of slack, since the cron fires once a minute.
  if (now.getTime() - last >= gap - 30_000) return finish(true, null);
  return finish(false, "waiting", new Date(last + gap).toISOString());
}

// Records a finished run's browser time.
export function recordRun(schedule, now = new Date(), usedMs = 0, { outOfTime = false } = {}) {
  const s = fresh(schedule, now);
  s.lastRunAt = now.toISOString();
  if (usedMs > 0) {
    s.lastRunMs = usedMs;
    s.usedMs += usedMs;
    s.runs += 1;
    // Recent runs count most, so the pace follows the watchlist within a few runs (release dates
    // only: ~1.5–2 s; a movie without a date: more). One slow run (a new movie's first full check)
    // is capped so it doesn't swing the pace.
    s.avgRunMs = Math.round((s.avgRunMs || usedMs) * 0.6 + Math.min(usedMs, 10_000) * 0.4);
  }
  if (outOfTime) s.outOfTime = true;
  s.usedSeconds = Math.round(s.usedMs / 1000);
  return s;
}
