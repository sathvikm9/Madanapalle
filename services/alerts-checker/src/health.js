// Per-site health, so silence always means "not open yet", never "the checker quietly died".
import { Blocked } from "./parse.js";

export const BROKEN_AFTER = 6;
const BLOCK_BACKOFF_MS = [2, 4, 8, 16, 30].map((minutes) => minutes * 60_000);

const LABEL = { bms: "BookMyShow", district: "District (Sai Chitra)" };

export function isPaused(state, site, now = new Date()) {
  const until = state.health[site]?.blockedUntil;
  return Boolean(until && Date.parse(until) > now.getTime());
}

// Returns a message to send, or null.
export function recordSuccess(state, site, now = new Date()) {
  const health = state.health[site] ||= {};
  const wasBroken = health.broken;
  const wasBlocked = health.blocks > 0;
  Object.assign(health, { lastOkAt: now.toISOString(), failures: 0, broken: false, blocks: 0, blockedUntil: null, lastError: null });
  if (wasBroken || wasBlocked) return `✅ ${LABEL[site]} checks are working again.`;
  return null;
}

export function recordFailure(state, site, error, now = new Date()) {
  const health = state.health[site] ||= {};
  health.lastErrorAt = now.toISOString();
  health.lastError = String(error?.message || error).slice(0, 200);
  if (error instanceof Blocked) {
    health.blocks = (health.blocks || 0) + 1;
    const wait = BLOCK_BACKOFF_MS[Math.min(health.blocks - 1, BLOCK_BACKOFF_MS.length - 1)];
    health.blockedUntil = new Date(now.getTime() + wait).toISOString();
    if (health.blocks === 1) {
      return `⚠️ ${LABEL[site]} is asking for verification (${health.lastError}). Pausing checks for ${wait / 60_000} min and trying again, without getting around it. Check the app yourself meanwhile.`;
    }
    return null;
  }
  health.failures = (health.failures || 0) + 1;
  if (health.failures === BROKEN_AFTER && !health.broken) {
    health.broken = true;
    return `⚠️ ${LABEL[site]} checks are BROKEN: ${BROKEN_AFTER} failures in a row (${health.lastError}). Don't trust the silence; check manually.`;
  }
  return null;
}
