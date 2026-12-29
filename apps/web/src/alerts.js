// Data and actions for the Alerts page. It talks to the booking alerts Worker (its own Cloudflare
// account, services/alerts-worker) and never to the collection tracker's API. If the Worker can't be
// reached, it falls back to the copy the Worker saves on the repo's alerts-data branch.

const REPO = import.meta.env?.VITE_ALERTS_REPO || "sathvikm9/Madanapalle";
export const ALERTS_API = (import.meta.env?.VITE_ALERTS_API || "https://mpl-alerts.mpl-alerts.workers.dev").replace(/\/$/, "");
const BRANCH = "alerts-data";
const FILE = "alerts/state.json";
const KEY_STORAGE = "mpl-alerts-owner-key";

const THEATRES = { SKMD: "Sri Krishna", RTDM: "Ravi", ASRM: "ASR", MSDR: "Mini Siddartha", SUTD: "Sunil", SCM: "Sai Chitra" };
export const theatreName = (code) => THEATRES[code] || code;
export const siteName = (site) => (site === "district" ? "District" : "BookMyShow");

export const alertsStatusUrl = (ref = BRANCH) => `https://raw.githubusercontent.com/${REPO}/${ref}/${FILE}`;

function validStatus(status) {
  if (!status || !Array.isArray(status.watches)) throw new Error("alerts status is not valid");
  return status;
}

async function loadFromBranch(fetchImpl) {
  let ref = BRANCH;
  try {
    const head = await fetchImpl(`https://api.github.com/repos/${REPO}/commits/${BRANCH}`, { headers: { accept: "application/vnd.github.sha" }, cache: "no-store" });
    if (head.status === 404 || head.status === 422) return null;
    if (head.ok) {
      const sha = (await head.text()).trim();
      if (/^[0-9a-f]{40}$/.test(sha)) ref = sha;
    }
  } catch {}
  const response = await fetchImpl(alertsStatusUrl(ref), { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`alerts status: HTTP ${response.status}`);
  return validStatus(await response.json());
}

// Live status from the Worker; the saved copy on GitHub if the Worker is unreachable.
export async function loadAlertsStatus(fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${ALERTS_API}/status`, { cache: "no-store" });
    if (response.ok) return { ...validStatus(await response.json()), live: true };
  } catch {}
  const saved = await loadFromBranch(fetchImpl);
  return saved ? { ...saved, live: false } : null;
}

export function readOwnerKey() {
  try { return localStorage.getItem(KEY_STORAGE) || ""; } catch { return ""; }
}
export function saveOwnerKey(key) {
  try { key ? localStorage.setItem(KEY_STORAGE, key) : localStorage.removeItem(KEY_STORAGE); } catch {}
}

export class AlertsApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// One call to the Worker's API with the owner key. Returns the parsed JSON.
export async function alertsApi(path, { method = "GET", body, key, fetchImpl = fetch } = {}) {
  let response;
  try {
    response = await fetchImpl(`${ALERTS_API}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store"
    });
  } catch {
    throw new AlertsApiError("Couldn't reach the alerts service. Check your connection and try again.", 0);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new AlertsApiError(data.message || `The alerts service answered ${response.status}.`, response.status);
  return data;
}

export const checkOwnerKey = (key, fetchImpl) => alertsApi("/api/check-key", { key, fetchImpl });
export const addMovie = (key, name, { releaseDate = "", keepWatching = false, anyMovie = false } = {}, fetchImpl) =>
  alertsApi("/api/watches", { method: "POST", body: { name, keepWatching: Boolean(keepWatching), ...(releaseDate ? { releaseDate } : {}), ...(anyMovie ? { anyMovie: true } : {}) }, key, fetchImpl });
// keep: true keeps watching after the first theatre opens; false stops after it.
export const setKeepWatching = (key, id, keep, fetchImpl) => alertsApi(`/api/watches/${id}/keep`, { method: "POST", body: { keep }, key, fetchImpl });
// A release date (YYYY-MM-DD) makes the checker read and alert only that date; "" clears it.
export const setMovieDate = (key, id, date, fetchImpl) => alertsApi(`/api/watches/${id}/date`, { method: "POST", body: { date }, key, fetchImpl });
export const removeMovie = (key, id, fetchImpl) => alertsApi(`/api/watches/${id}`, { method: "DELETE", key, fetchImpl });
export const addExtraName = (key, id, name, fetchImpl) => alertsApi(`/api/watches/${id}/aliases`, { method: "POST", body: { name }, key, fetchImpl });
export const removeExtraName = (key, id, name, fetchImpl) => alertsApi(`/api/watches/${id}/aliases`, { method: "POST", body: { name, remove: true }, key, fetchImpl });
export const answerMatch = (key, id, code, yes, fetchImpl) => alertsApi(`/api/watches/${id}/confirm`, { method: "POST", body: { code, yes }, key, fetchImpl });

export function describeHealth(health, now = Date.now(), live = true) {
  if (!health || (!health.lastOkAt && !health.lastErrorAt)) return { tone: "idle", text: "Not checked yet" };
  if (health.blockedUntil && Date.parse(health.blockedUntil) > now) return { tone: "warn", text: "Asked for verification; paused and retrying" };
  if (health.broken) return { tone: "bad", text: `Broken: ${health.failures} failed checks in a row` };
  if (health.failures) return { tone: "warn", text: `${health.failures} failed check${health.failures === 1 ? "" : "s"} in a row` };
  // The saved GitHub copy only updates every ~30 minutes when nothing changes, so allow for that.
  const minutes = health.lastOkAt ? (now - Date.parse(health.lastOkAt)) / 60_000 : Infinity;
  if (minutes > (live ? 200 : 240)) return { tone: "warn", text: "No recent checks; the checker may be stopped" };
  return { tone: "ok", text: "Working" };
}

// How often the alerts service is checking, from its browser-time plan (Cloudflare's free plan
// allows 10 browser minutes a day; nothing runs 12:00–6:30 AM India time).
export function describeSchedule(schedule, now = Date.now()) {
  if (!schedule || typeof schedule !== "object") return null;
  const ist = new Date(now + 5.5 * 3_600_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const used = Math.round(((schedule.usedMs || 0) / 60_000) * 10) / 10;
  const usedText = `Free browser time used today: ${used} of 10 min.`;
  if (minutes < 6 * 60 + 30) return { resting: true, text: "Resting until 6:30 AM. Checks run from 6:30 AM to midnight, India time." };
  if (schedule.outOfTime || ["out_of_browser_time", "daily_browser_time_used", "daily_plan_used"].includes(schedule.reason)) {
    return { resting: true, text: `Today's free browser time is used up, so checks start again at 6:30 AM. ${usedText}` };
  }
  const gap = Number(schedule.gapMinutes);
  const every = Number.isFinite(gap) && gap > 0 ? `Checking every ${gap < 10 ? Math.round(gap * 2) / 2 : Math.round(gap)} min or so` : "Checking through the day";
  return { resting: false, text: `${every}, until midnight India time. ${usedText}` };
}

export function isAlertsPath(pathname, base = "/") {
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\//, "");
  return /^alerts\/?$/i.test(rest);
}
