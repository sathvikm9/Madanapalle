// The Alerts page's API: view the watchlist, add or remove movies, extra names, and answer
// "Is this your movie?". Reading is public; every change needs the owner key.
import { addAlias, addWatch, confirmMatch, publicState, removeAlias, setKeepWatching, setReleaseDate, stopWatch, watchById } from "./watch.js";

const MAX_BODY = 2_000;

// Constant-time comparison, so the key can't be guessed letter by letter from response times.
export function sameKey(given, expected) {
  const a = new TextEncoder().encode(String(given || ""));
  const b = new TextEncoder().encode(String(expected || ""));
  if (!b.length) return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function bearer(header) {
  const match = String(header || "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

const ok = (body, status = 200) => ({ status, body });
const fail = (status, error, message) => ({ status, body: { error, message } });

// `checker` is the running Checker. Returns { status, body }.
export async function handleApi(checker, { method, path, body, key, ownerKey, now = new Date() }) {
  if (method === "GET" && path === "/status") return ok(publicState(checker.state, now));
  if (!path.startsWith("/api/")) return fail(404, "not_found", "Unknown address.");
  if (!ownerKey) return fail(503, "editing_off", "Editing isn't set up: add the ALERTS_OWNER_KEY secret and redeploy.");
  if (!sameKey(key, ownerKey)) return fail(401, "wrong_key", "That owner key isn't right.");

  let data = {};
  if (method === "POST") {
    const text = typeof body === "string" ? body : "";
    if (text.length > MAX_BODY) return fail(413, "too_large", "Request too large.");
    try { data = text ? JSON.parse(text) : {}; } catch { return fail(400, "bad_json", "Request isn't valid JSON."); }
  }

  if (method === "GET" && path === "/api/check-key") return ok({ ok: true });

  if (method === "POST" && path === "/api/watches") {
    const result = addWatch(checker.state, data.name, { by: "web", now, releaseDate: data.releaseDate, keepWatching: data.keepWatching === true, anyMovie: data.anyMovie === true });
    if (result.error) return fail(400, "bad_name", result.error);
    if (data.anyMovie === true && result.existed) return ok({ watch: result.watch.id, existed: true, state: publicState(checker.state, now) });
    // Adding a movie that's already watched with a date sets that date.
    const dated = result.existed && data.releaseDate !== undefined ? setReleaseDate(checker.state, result.watch.id, data.releaseDate, now) : null;
    if (dated?.error) return fail(400, "bad_date", dated.error);
    if (!result.existed || dated?.changed) await checker.requestFullCheck();
    else await checker.save();
    return ok({ watch: result.watch.id, existed: Boolean(result.existed), state: publicState(checker.state, now) }, result.existed ? 200 : 201);
  }

  const match = path.match(/^\/api\/watches\/(\d+)(?:\/(aliases|confirm|date|keep))?$/);
  if (!match) return fail(404, "not_found", "Unknown address.");
  const [, id, action] = match;
  if (!watchById(checker.state, id)) return fail(404, "no_watch", "That movie isn't on the watchlist.");

  if (method === "DELETE" && !action) {
    stopWatch(checker.state, id, now);
    await checker.save();
    return ok({ state: publicState(checker.state, now) });
  }
  if (method === "POST" && action === "aliases") {
    const result = data.remove ? removeAlias(checker.state, id, data.name) : addAlias(checker.state, id, data.name);
    if (result.error) return fail(400, "bad_name", result.error);
    if (result.added) await checker.requestFullCheck();
    else await checker.save();
    return ok({ state: publicState(checker.state, now) });
  }
  if (method === "POST" && action === "date") {
    const result = setReleaseDate(checker.state, id, data.date, now);
    if (result.error) return fail(400, "bad_date", result.error);
    if (result.changed) await checker.requestFullCheck();
    else await checker.save();
    return ok({ state: publicState(checker.state, now) });
  }
  if (method === "POST" && action === "keep") {
    if (typeof data.keep !== "boolean") return fail(400, "bad_answer", "Send keep: true or false.");
    setKeepWatching(checker.state, id, data.keep);
    await checker.closeFinished();
    return ok({ state: publicState(checker.state, now) });
  }
  if (method === "POST" && action === "confirm") {
    if (typeof data.code !== "string" || typeof data.yes !== "boolean") return fail(400, "bad_answer", "Send the code and yes: true or false.");
    const result = confirmMatch(checker.state, id, data.code, data.yes);
    if (result.error) return fail(409, "answered", result.error);
    await checker.closeFinished();
    return ok({ state: publicState(checker.state, now) });
  }
  return fail(405, "not_allowed", "That action isn't supported.");
}
