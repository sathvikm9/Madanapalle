import {
  captureAttemptHistory,
  captureHistory,
  currentShow,
  dashboardData,
  finalizeExpiredShows,
  recordCaptureEvent,
  recordMovieReleaseMetadata,
  reconcileDiscovery,
  saveCapture,
  showForCapture
} from "./database.js";
import { analyticsCatalog, analyticsReportStatus, analyticsSummary } from "./analytics.js";
import { interpretChatQuestion } from "./ai-chat.js";
import {
  normalizeCapture,
  normalizeDiscovery,
  RequestError,
  requiredString,
  validDate
} from "./logic.js";
import { dashboardVenueForCode, publicVenues } from "./venues.js";
import {
  collectorHealthStatus,
  recordCollectorHeartbeat,
  runEndOfDayCompletenessCheck
} from "./collector-health.js";
import {
  authenticateCollector,
  claimCapture,
  completeCaptureClaim,
  enrollCollector,
  makeCollectorPrimary,
  recordAgentHeartbeat,
  registerLegacyCollector
} from "./collector-agents.js";
import {
  acknowledgePushDelivery,
  adoptionStats,
  deletePushSubscription,
  dispatchNotifications,
  notificationConfig,
  recordPwaInstallation,
  savePushSubscription
} from "./notifications.js";
import {
  bmsBookingAlertsEnabled,
  bmsTestingDashboard,
  bookingWatchRunnerPlan,
  ingestBookingWatchRunnerResults,
  isBmsTestingVenue,
  runBmsTestingScheduler
} from "./bms-testing.js";
import { authenticateBookingRunner } from "./booking-runner-auth.js";
import { usesServerCollection } from "./source-policy.js";
import {
  scheduleApiChanges,
  scheduleApiForDate,
  scheduleApiFutureBookings,
  scheduleApiVenues
} from "./schedule-api.js";

const DASHBOARD_CACHE_TTL_SECONDS = 45;

function allowedOrigin(request, env) {
  const origin = request.headers.get("origin");
  if (!origin) return null;
  if (origin.startsWith("chrome-extension://")) return origin;
  const configured = String(env.CORS_ORIGINS || "")
    .split(",")
    .map((value) => value.trim().replace(/\/$/, ""))
    .filter(Boolean);
  if (configured.includes("*")) return "*";
  return configured.includes(origin.replace(/\/$/, "")) ? origin : false;
}

function corsHeaders(origin) {
  const headers = {
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-max-age": "86400",
    "vary": "Origin"
  };
  if (origin) headers["access-control-allow-origin"] = origin;
  return headers;
}

function json(data, status = 200, origin = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...corsHeaders(origin)
    }
  });
}

function scheduleJson(data, origin) {
  const response = json(data, 200, origin);
  response.headers.set("cache-control", "public, max-age=60, stale-while-revalidate=300");
  return response;
}

async function bodyJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 65_536) throw new RequestError("Request body is too large", 413, "body_too_large");
  const text = await request.text();
  if (text.length > 65_536) throw new RequestError("Request body is too large", 413, "body_too_large");
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError("Request body must be valid JSON");
  }
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function dashboardServerFirst(env, date) {
  return usesServerCollection(date);
}

function dashboardCacheRequest(date, venueCode, preferServer = false) {
  const url = new URL("https://mpltalkies-dashboard-cache.invalid/api/dashboard");
  url.searchParams.set("date", date);
  url.searchParams.set("venueCode", venueCode);
  url.searchParams.set("source", preferServer ? "server-first" : "collector-first");
  return new Request(url.toString(), { method: "GET" });
}

async function cachedDashboard(env, date, venueCode) {
  const preferServer = dashboardServerFirst(env, date);
  const cache = globalThis.caches?.default;
  const cacheKey = dashboardCacheRequest(date, venueCode, preferServer);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  const data = await dashboardData(env.DB, date, venueCode, new Date(), { preferServer });
  if (cache) {
    await cache.put(cacheKey, new Response(JSON.stringify(data), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": `public, max-age=${DASHBOARD_CACHE_TTL_SECONDS}`
      }
    }));
  }
  return data;
}

async function invalidateDashboardCache(date, venueCode) {
  const cache = globalThis.caches?.default;
  if (!cache || !validDate(date)) return;
  await Promise.all([
    cache.delete(dashboardCacheRequest(date, venueCode, false)),
    cache.delete(dashboardCacheRequest(date, venueCode, true)),
    cache.delete(dashboardCacheRequest(date, "ALL", false)),
    cache.delete(dashboardCacheRequest(date, "ALL", true))
  ]);
}

function runInBackground(context, promise, label) {
  const guarded = promise.catch((error) => console.error(label, error));
  if (context?.waitUntil) context.waitUntil(guarded);
  else void guarded;
}

async function route(request, env, origin, context) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/api/internal/booking-runner/plan") {
    await authenticateBookingRunner(request, env);
    if (!bmsBookingAlertsEnabled(env)) {
      throw new RequestError("Booking alerts are disabled", 503, "booking_alerts_disabled");
    }
    return json(await bookingWatchRunnerPlan(env), 200, null);
  }

  if (request.method === "POST" && url.pathname === "/api/internal/booking-runner/results") {
    const raw = await authenticateBookingRunner(request, env);
    if (!bmsBookingAlertsEnabled(env)) {
      throw new RequestError("Booking alerts are disabled", 503, "booking_alerts_disabled");
    }
    let payload;
    try { payload = JSON.parse(raw); }
    catch { throw new RequestError("Runner body must be valid JSON", 400, "invalid_runner_body"); }
    let result;
    try { result = await ingestBookingWatchRunnerResults(env, payload); }
    catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(String(error?.message || error), 400, "invalid_runner_result");
    }
    if (!result.duplicate && result.openings) {
      runInBackground(context, dispatchNotifications(env.DB, env), "Booking runner notification dispatch failed");
    }
    return json(result, result.duplicate ? 200 : 202, null);
  }

  if (request.method === "GET" && url.pathname === "/health") {
    await env.DB.prepare("SELECT 1 AS ok").first();
    const collector = await collectorHealthStatus(env.DB);
    return json({
      ok: true,
      database: "connected",
      collector,
      venues: publicVenues().filter((venue) => venue.code !== "ALL"),
      now: new Date().toISOString()
    }, 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/collector-status") {
    return json(await collectorHealthStatus(env.DB), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/venues") {
    return scheduleJson(scheduleApiVenues(), origin);
  }

  if (request.method === "GET" && url.pathname === "/api/schedules") {
    const date = String(url.searchParams.get("date") || "");
    const venueCode = String(url.searchParams.get("venue") || url.searchParams.get("venueCode") || "ALL");
    if (!validDate(date)) throw new RequestError("date must be a real YYYY-MM-DD date");
    if (!dashboardVenueForCode(venueCode.toUpperCase())) throw new RequestError(`Venue ${venueCode} is not configured`);
    return scheduleJson(await scheduleApiForDate(env.DB, { date, venue: venueCode }), origin);
  }

  if (request.method === "GET" && url.pathname === "/api/future-bookings") {
    const fromDate = String(url.searchParams.get("fromDate") || "");
    const venueCode = String(url.searchParams.get("venue") || url.searchParams.get("venueCode") || "ALL");
    const days = Number(url.searchParams.get("days") || 45);
    if (fromDate && !validDate(fromDate)) throw new RequestError("fromDate must be a real YYYY-MM-DD date");
    if (!dashboardVenueForCode(venueCode.toUpperCase())) throw new RequestError(`Venue ${venueCode} is not configured`);
    if (!Number.isInteger(days) || days < 1 || days > 45) throw new RequestError("days must be an integer from 1 to 45");
    return scheduleJson(await scheduleApiFutureBookings(env.DB, {
      fromDate: fromDate || null,
      days,
      venue: venueCode
    }), origin);
  }

  if (request.method === "GET" && url.pathname === "/api/schedule-changes") {
    const fromDate = String(url.searchParams.get("fromDate") || "");
    const throughDate = String(url.searchParams.get("throughDate") || "");
    const venueCode = String(url.searchParams.get("venue") || url.searchParams.get("venueCode") || "ALL");
    const limit = Number(url.searchParams.get("limit") || 50);
    if (fromDate && !validDate(fromDate)) throw new RequestError("fromDate must be a real YYYY-MM-DD date");
    if (throughDate && !validDate(throughDate)) throw new RequestError("throughDate must be a real YYYY-MM-DD date");
    if (fromDate && throughDate && fromDate > throughDate) throw new RequestError("fromDate must be on or before throughDate");
    if (!dashboardVenueForCode(venueCode.toUpperCase())) throw new RequestError(`Venue ${venueCode} is not configured`);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RequestError("limit must be an integer from 1 to 100");
    return scheduleJson(await scheduleApiChanges(env.DB, {
      fromDate: fromDate || null,
      throughDate: throughDate || null,
      venue: venueCode,
      limit
    }), origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/enroll") {
    return json(await enrollCollector(env.DB, env, await bodyJson(request)), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/register") {
    const agent = await authenticateCollector(request, env, env.DB);
    return json(await registerLegacyCollector(env.DB, agent, await bodyJson(request)), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/primary") {
    const agent = await authenticateCollector(request, env, env.DB);
    if (agent.legacy) throw new RequestError("Reload the extension once before changing its role", 409, "registration_required");
    return json(await makeCollectorPrimary(env.DB, agent.agentId), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/notifications/config") {
    return json(notificationConfig(env), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/installations") {
    if (!origin) throw new RequestError("An approved dashboard origin is required", 403, "origin_required");
    return json(await recordPwaInstallation(env.DB, await bodyJson(request)), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/adoption") {
    return json(await adoptionStats(env.DB), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/notifications/subscriptions") {
    if (!origin) throw new RequestError("An approved dashboard origin is required", 403, "origin_required");
    if (!notificationConfig(env).available) {
      throw new RequestError("Push notifications are not configured", 503, "notifications_unavailable");
    }
    return json(await savePushSubscription(env.DB, await bodyJson(request)), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/notifications/receipts") {
    if (!origin) throw new RequestError("An approved dashboard origin is required", 403, "origin_required");
    return json(await acknowledgePushDelivery(env.DB, await bodyJson(request)), 200, origin);
  }

  if (request.method === "DELETE" && url.pathname === "/api/notifications/subscriptions") {
    if (!origin) throw new RequestError("An approved dashboard origin is required", 403, "origin_required");
    return json(await deletePushSubscription(env.DB, await bodyJson(request)), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/dashboard") {
    const date = String(url.searchParams.get("date") || "");
    const venueCode = String(url.searchParams.get("venueCode") || "SKMD");
    if (!validDate(date)) throw new RequestError("date must be a real YYYY-MM-DD date");
    if (!dashboardVenueForCode(venueCode)) throw new RequestError(`Venue ${venueCode} is not configured`);
    return json(await cachedDashboard(env, date, venueCode), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/testing/bms-dashboard") {
    const date = String(url.searchParams.get("date") || "");
    const venueCode = String(url.searchParams.get("venueCode") || "ALL").toUpperCase();
    if (!validDate(date)) throw new RequestError("date must be a real YYYY-MM-DD date");
    if (venueCode !== "ALL" && !isBmsTestingVenue(venueCode)) {
      throw new RequestError(`Venue ${venueCode || "missing"} is not available for BMS testing`);
    }
    return json(await bmsTestingDashboard(env, { date, venueCode }), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/analytics/catalog") {
    return json(await analyticsCatalog(env.DB), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/analytics/report-status") {
    return json(await analyticsReportStatus(env.DB), 200, origin);
  }

  if (request.method === "GET" && url.pathname === "/api/analytics/summary") {
    const movieTitle = requiredString(url.searchParams.get("movie"), "movie", 300);
    const venueCode = String(url.searchParams.get("venueCode") || "ALL");
    const startDate = String(url.searchParams.get("startDate") || "");
    const endDate = String(url.searchParams.get("endDate") || "");
    const completeDaysOnly = url.searchParams.get("completeDaysOnly") === "1";
    if (!dashboardVenueForCode(venueCode)) throw new RequestError(`Venue ${venueCode} is not configured`);
    if (!validDate(startDate) || !validDate(endDate)) {
      throw new RequestError("startDate and endDate must be real YYYY-MM-DD dates");
    }
    if (startDate > endDate) throw new RequestError("startDate must be on or before endDate");
    return json(await analyticsSummary(env.DB, { movieTitle, venueCode, startDate, endDate, completeDaysOnly }), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/analytics/interpret") {
    if (!origin) throw new RequestError("An approved dashboard origin is required", 403, "origin_required");
    const body = await bodyJson(request);
    const question = requiredString(body?.question, "question", 240);
    const catalog = await analyticsCatalog(env.DB);
    const interpretation = await interpretChatQuestion(env.AI, {
      question,
      context: body?.context,
      catalog,
      model: String(env.AI_MODEL || "").trim() || undefined
    });
    return json(interpretation, 200, origin);
  }

  const captureHistoryMatch = url.pathname.match(/^\/api\/shows\/(\d+)\/captures$/);
  if (request.method === "GET" && captureHistoryMatch) {
    return json(await captureHistory(env.DB, captureHistoryMatch[1]), 200, origin);
  }

  const captureAttemptHistoryMatch = url.pathname.match(/^\/api\/shows\/(\d+)\/attempts$/);
  if (request.method === "GET" && captureAttemptHistoryMatch) {
    return json(await captureAttemptHistory(env.DB, captureAttemptHistoryMatch[1]), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/discovery") {
    await authenticateCollector(request, env, env.DB);
    const discovery = normalizeDiscovery(await bodyJson(request));
    const result = await reconcileDiscovery(env.DB, discovery);
    await invalidateDashboardCache(discovery.showDate, discovery.venueCode);
    runInBackground(
      context,
      dispatchNotifications(env.DB, env),
      "Schedule notification dispatch failed"
    );
    return json(result, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/heartbeat") {
    const agent = await authenticateCollector(request, env, env.DB);
    const body = await bodyJson(request);
    const agentVersion = requiredString(body?.agentVersion, "agentVersion", 30);
    if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(agentVersion)) {
      throw new RequestError("agentVersion is invalid");
    }
    const clientAt = new Date(requiredString(body?.clientAt, "clientAt", 50));
    if (!Number.isFinite(clientAt.getTime())) throw new RequestError("clientAt is invalid");
    const pendingUploads = Number(body?.pendingUploads || 0);
    if (!Number.isInteger(pendingUploads) || pendingUploads < 0 || pendingUploads > 10_000) {
      throw new RequestError("pendingUploads is invalid");
    }
    const heartbeat = {
      agentVersion,
      agentName: body?.agentName ? requiredString(body.agentName, "agentName", 60) : agent.name,
      clientAt: clientAt.toISOString(),
      automaticCapture: body?.automaticCapture === true,
      pendingUploads,
      indiaDateCode: body?.indiaDateCode ? String(body.indiaDateCode).slice(0, 8) : null
    };
    await recordAgentHeartbeat(env.DB, agent, heartbeat);
    const result = heartbeat.automaticCapture
      ? await recordCollectorHeartbeat(env.DB, heartbeat)
      : { ...(await collectorHealthStatus(env.DB)), recovered: false };
    if (result.recovered) {
      runInBackground(
        context,
        dispatchNotifications(env.DB, env),
        "Collector recovery notification dispatch failed"
      );
    }
    return json(result, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/movie-release") {
    await authenticateCollector(request, env, env.DB);
    const body = await bodyJson(request);
    const movieKey = requiredString(body?.movieKey, "movieKey", 300);
    const provider = String(body?.provider || "bookmyshow").trim().toLowerCase();
    if (!new Set(["bookmyshow", "district"]).has(provider)) {
      throw new RequestError("provider must be bookmyshow or district");
    }
    const eventCode = requiredString(body?.eventCode, "eventCode", 50).toUpperCase();
    if (provider === "bookmyshow" && !/^ET\d+$/.test(eventCode)) {
      throw new RequestError("eventCode must be a BookMyShow movie code");
    }
    if (provider === "district" && !/^MV\d+$/.test(eventCode)) {
      throw new RequestError("eventCode must be a District movie code");
    }

    if (body?.releaseDate != null) {
      if (!validDate(body.releaseDate)) throw new RequestError("releaseDate must be a real YYYY-MM-DD date");
      const movieUrl = requiredString(body?.movieUrl, "movieUrl", 1_000);
      let parsedUrl;
      try {
        parsedUrl = new URL(movieUrl);
      } catch {
        throw new RequestError("movieUrl is invalid");
      }
      const isBookMyShow = parsedUrl.hostname === "in.bookmyshow.com" && parsedUrl.pathname.includes(`/${eventCode}`);
      const districtHost = parsedUrl.hostname === "district.in" || parsedUrl.hostname === "www.district.in" ||
        parsedUrl.hostname.endsWith(".district.in");
      const isDistrict = districtHost && parsedUrl.pathname.startsWith("/movies/") &&
        parsedUrl.pathname.toUpperCase().includes(`-${eventCode}`);
      if (parsedUrl.protocol !== "https:" || (provider === "bookmyshow" ? !isBookMyShow : !isDistrict)) {
        throw new RequestError(`movieUrl must be the matching ${provider === "bookmyshow" ? "BookMyShow" : "District"} movie page`);
      }
      return json(await recordMovieReleaseMetadata(env.DB, {
        movieKey,
        provider,
        eventCode,
        releaseDate: body.releaseDate,
        movieUrl: parsedUrl.toString(),
        canonicalTitle: body?.canonicalTitle ? requiredString(body.canonicalTitle, "canonicalTitle", 300) : null
      }), 200, origin);
    }

    return json(await recordMovieReleaseMetadata(env.DB, {
      movieKey,
      provider,
      eventCode,
      error: requiredString(body?.error, "error", 500)
    }), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/claim") {
    const agent = await authenticateCollector(request, env, env.DB);
    const body = await bodyJson(request);
    const naturalKey = requiredString(body?.naturalKey, "naturalKey", 300);
    const show = await showForCapture(env.DB, naturalKey);
    return json(await claimCapture(env.DB, agent, show, String(body?.phase || "")), 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/capture") {
    const agent = await authenticateCollector(request, env, env.DB);
    const body = await bodyJson(request);
    const naturalKey = requiredString(body?.naturalKey, "naturalKey", 300);
    const show = await showForCapture(env.DB, naturalKey);
    const capture = normalizeCapture(body, show, new Date());
    if (!capture.rawHash) {
      capture.rawHash = await sha256(JSON.stringify({
        naturalKey: capture.naturalKey,
        capturedAt: capture.capturedAt,
        categories: capture.categories
      }));
    }
    const result = await saveCapture(env.DB, show, capture);
    await completeCaptureClaim(env.DB, agent.agentId, show, capture.capturedAt);
    await invalidateDashboardCache(show.show_date, show.venue_code);
    return json(result, 200, origin);
  }

  if (request.method === "POST" && url.pathname === "/api/agent/event") {
    await authenticateCollector(request, env, env.DB);
    const body = await bodyJson(request);
    const eventType = requiredString(body?.eventType, "eventType", 50);
    if (!new Set(["capture_started", "capture_failed"]).has(eventType)) {
      throw new RequestError("eventType is not supported");
    }
    const naturalKey = requiredString(body?.naturalKey, "naturalKey", 300);
    const show = await currentShow(env.DB, naturalKey);
    if (!show) throw new RequestError("The show is no longer current", 409, "stale_show");
    const clientAt = new Date(requiredString(body?.clientAt, "clientAt", 50));
    if (!Number.isFinite(clientAt.getTime())) throw new RequestError("clientAt is invalid");
    const alertPhase = body?.alertPhase == null ? null : requiredString(body.alertPhase, "alertPhase", 20);
    if (alertPhase && (eventType !== "capture_failed" || !new Set(["initial", "final"]).has(alertPhase))) {
      throw new RequestError("alertPhase must be initial or final for a failed capture");
    }
    let diagnostics = null;
    if (body?.diagnostics != null) {
      if (typeof body.diagnostics !== "object" || Array.isArray(body.diagnostics)) {
        throw new RequestError("diagnostics must be an object");
      }
      const encodedDiagnostics = JSON.stringify(body.diagnostics);
      if (encodedDiagnostics.length > 4000) throw new RequestError("diagnostics is too large");
      diagnostics = JSON.parse(encodedDiagnostics);
    }
    const event = {
      eventType,
      clientAt: clientAt.toISOString(),
      attemptId: body?.attemptId ? String(body.attemptId).slice(0, 100) : null,
      stage: body?.stage ? String(body.stage).slice(0, 100) : null,
      error: body?.error ? String(body.error).slice(0, 500) : null,
      alertPhase,
      diagnostics
    };
    const result = await recordCaptureEvent(env.DB, show, event);
    if (alertPhase) {
      runInBackground(
        context,
        dispatchNotifications(env.DB, env),
        "Capture failure notification dispatch failed"
      );
    }
    return json(result, 200, origin);
  }

  throw new RequestError("Not found", 404, "not_found");
}

async function handleFetch(request, env, context) {
  const origin = allowedOrigin(request, env);
  if (origin === false) return json({ error: "origin_not_allowed" }, 403, null);
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  try {
    return await route(request, env, origin, context);
  } catch (error) {
    if (error instanceof RequestError) {
      return json({ error: error.code, message: error.message }, error.status, origin);
    }
    console.error("Unhandled Worker error", error);
    return json({ error: "internal_server_error", message: "The tracker API could not complete the request" }, 500, origin);
  }
}

export default {
  fetch: handleFetch,
  async scheduled(_controller, env, context) {
    context.waitUntil(
      runBmsTestingScheduler(env)
        .catch((error) => console.error("BMS testing scheduler failed", error))
    );
    context.waitUntil((async () => {
      await finalizeExpiredShows(env.DB);
      await runEndOfDayCompletenessCheck(env.DB);
      await dispatchNotifications(env.DB, env);
    })().catch((error) => console.error("Finalization/notification cron failed", error)));
  }
};
