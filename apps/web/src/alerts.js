// Data for the Alerts tab. The alerts checker (services/alerts-checker) saves its public status to
// the repo's alerts-data branch; this reads it. Nothing here talks to the collection tracker's API.

const REPO = import.meta.env?.VITE_ALERTS_REPO || "sathvikm9/Madanapalle";
const BRANCH = "alerts-data";
const FILE = "alerts/state.json";

const THEATRES = { SKMD: "Sri Krishna", RTDM: "Ravi", ASRM: "ASR", MSDR: "Mini Siddartha", SUTD: "Sunil", SCM: "Sai Chitra" };
export const theatreName = (code) => THEATRES[code] || code;

export const alertsStatusUrl = (ref = BRANCH) => `https://raw.githubusercontent.com/${REPO}/${ref}/${FILE}`;

// raw.githubusercontent.com caches a branch name for a few minutes, so read the file at the
// branch's latest commit instead; fall back to the branch name if the GitHub API is unavailable.
export async function loadAlertsStatus(fetchImpl = fetch) {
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
  const status = await response.json();
  if (!status || !Array.isArray(status.watches)) throw new Error("alerts status is not valid");
  return status;
}

export function describeHealth(health, now = Date.now()) {
  if (!health || (!health.lastOkAt && !health.lastErrorAt)) return { tone: "idle", text: "Not checked yet" };
  if (health.blockedUntil && Date.parse(health.blockedUntil) > now) return { tone: "warn", text: "Asked for verification; paused and retrying" };
  if (health.broken) return { tone: "bad", text: `Broken: ${health.failures} failed checks in a row` };
  if (health.failures) return { tone: "warn", text: `${health.failures} failed check${health.failures === 1 ? "" : "s"} in a row` };
  const minutes = health.lastOkAt ? (now - Date.parse(health.lastOkAt)) / 60_000 : Infinity;
  // The checker publishes every ~30 minutes when nothing changes, so allow for that.
  if (minutes > 75) return { tone: "warn", text: "No recent checks; the checker may be stopped" };
  return { tone: "ok", text: "Working" };
}

export function isAlertsPath(pathname, base = "/") {
  const rest = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.replace(/^\//, "");
  return /^alerts\/?$/i.test(rest);
}
