import {
  canonicalMovieTitle,
  classifyScheduleChanges,
  movieRunForDate,
  movieRunIsAvailable,
  movieTitleKey,
  reconcileHistoricalScheduleChanges
} from "@skct/core";
import { parseJson, RequestError, resolveInternalMovieCodes } from "./logic.js";
import { EFFECTIVE_SCHEDULES_CTE, lowCountAdjustment, retainedMissSql } from "./source-policy.js";
import { dashboardVenueForCode, publicVenues, venueForCode } from "./venues.js";

const UPSERT_SHOW = `
  INSERT INTO shows (
    natural_key, slot_key, venue_code, venue_name, show_date, show_date_code,
    show_time_code, show_time_label, start_at, cutoff_at, capture_at, session_id,
    event_code, movie_title, movie_variant, language, format, attributes, screen_name,
    seat_layout_url, advertised_categories_json, is_current, status,
    first_seen_at, last_seen_at, created_at, updated_at
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,'scheduled',?,?,?,?)
  ON CONFLICT(natural_key) DO UPDATE SET
    cutoff_at=excluded.cutoff_at,
    capture_at=excluded.capture_at,
    movie_title=excluded.movie_title,
    movie_variant=excluded.movie_variant,
    language=excluded.language,
    format=excluded.format,
    attributes=excluded.attributes,
    screen_name=excluded.screen_name,
    seat_layout_url=excluded.seat_layout_url,
    advertised_categories_json=excluded.advertised_categories_json,
    is_current=1,
    status=CASE WHEN shows.status IN ('removed','replaced') THEN 'scheduled' ELSE shows.status END,
    last_seen_at=excluded.last_seen_at,
    replaced_at=NULL,
    removed_at=NULL,
    updated_at=excluded.updated_at
`;

function showValues(show, now) {
  return [
    show.naturalKey,
    show.slotKey,
    show.venueCode,
    show.venueName,
    show.showDate,
    show.showDateCode,
    show.showTimeCode,
    show.showTimeLabel,
    show.startAt,
    show.cutoffAt,
    show.captureAt,
    show.sessionId,
    show.eventCode,
    show.movieTitle,
    show.movieVariant,
    show.language,
    show.format,
    show.attributes,
    show.screenName,
    show.seatLayoutUrl,
    JSON.stringify(show.advertisedCategories),
    now,
    now,
    now,
    now
  ];
}

function coreShow(row) {
  return {
    id: row.id,
    naturalKey: row.natural_key,
    slotKey: row.slot_key,
    startAt: row.start_at,
    showTimeLabel: row.show_time_label,
    movieTitle: row.movie_title,
    isCurrent: Boolean(row.is_current)
  };
}

function normalizedMovieTitle(value) {
  return movieTitleKey(value);
}

function bmsEventCode(value) {
  const code = String(value || "").trim().toUpperCase();
  return /^ET\d+$/.test(code) ? code : null;
}

function movieMetadataIsEligible(show) {
  const title = String(show.movieTitle || "").trim();
  return Boolean(
    title &&
    movieRunIsAvailable(title) &&
    normalizedMovieTitle(title) !== normalizedMovieTitle(show.eventCode)
  );
}

async function firstTrackedStartByMovie(db, shows) {
  const titles = Array.from(new Set(shows.map((show) => String(show.movieTitle || "").trim()).filter(Boolean)));
  if (!titles.length) return new Map();
  // Since 4 December the server collector is the reporting source. Querying
  // only the legacy Chrome table left every new server-only movie without a
  // first show, which JavaScript then interpreted as 1 January 1970.
  const result = await db.prepare(
    `WITH ${EFFECTIVE_SCHEDULES_CTE}
     SELECT movie_title, MIN(start_at) AS first_start_at
     FROM effective_schedules
     WHERE movie_title IS NOT NULL AND TRIM(movie_title)!=''
     GROUP BY movie_title`
  ).all();
  const earliest = new Map();
  for (const row of result.results || []) {
    const key = normalizedMovieTitle(row.movie_title);
    const candidate = row.first_start_at;
    const current = earliest.get(key);
    if (candidate && (!current || new Date(candidate) < new Date(current))) earliest.set(key, candidate);
  }
  return new Map(titles.map((title) => {
    const key = normalizedMovieTitle(title);
    return [key, earliest.get(key) || null];
  }));
}

async function releaseDateByMovie(db, shows) {
  const titles = Array.from(new Set(shows.map((show) => String(show.movieTitle || "").trim()).filter(Boolean)));
  if (!titles.length) return new Map();
  const results = await db.batch(titles.map((title) => db.prepare(
    `SELECT release_date, status, source
     FROM movie_releases
     WHERE movie_key=?
     LIMIT 1`
  ).bind(normalizedMovieTitle(title))));
  return new Map(titles.map((title, index) => {
    const row = results[index]?.results?.[0];
    return [normalizedMovieTitle(title), row?.status === "verified" ? {
      releaseDate: row.release_date,
      source: row.source || "verified"
    } : null];
  }));
}

function movieMetadataUpsert(db, show, observedAt) {
  const eventCode = bmsEventCode(show.eventCode);
  const metadataProvider = eventCode ? "bookmyshow" : show.movieMetadataProvider;
  const metadataEventCode = eventCode || show.movieMetadataEventCode;
  const metadataMovieUrl = eventCode ? null : show.movieMetadataUrl;
  return db.prepare(
    `INSERT INTO movie_releases (
       movie_key, movie_title, bms_event_code,
       metadata_provider, metadata_event_code, metadata_movie_url,
       first_tracked_at, first_tracked_date, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT(movie_key) DO UPDATE SET
       movie_title=CASE WHEN excluded.metadata_event_code IS NOT NULL THEN excluded.movie_title ELSE movie_releases.movie_title END,
       bms_event_code=COALESCE(movie_releases.bms_event_code, excluded.bms_event_code),
       metadata_provider=CASE
         WHEN movie_releases.status='verified' THEN movie_releases.metadata_provider
         WHEN movie_releases.bms_event_code IS NOT NULL OR excluded.bms_event_code IS NOT NULL THEN 'bookmyshow'
         ELSE COALESCE(movie_releases.metadata_provider, excluded.metadata_provider)
       END,
       metadata_event_code=CASE
         WHEN movie_releases.status='verified' THEN movie_releases.metadata_event_code
         WHEN movie_releases.bms_event_code IS NOT NULL THEN movie_releases.bms_event_code
         WHEN excluded.bms_event_code IS NOT NULL THEN excluded.bms_event_code
         ELSE COALESCE(movie_releases.metadata_event_code, excluded.metadata_event_code)
       END,
       metadata_movie_url=CASE
         WHEN movie_releases.status='verified' THEN movie_releases.metadata_movie_url
         WHEN movie_releases.bms_event_code IS NOT NULL OR excluded.bms_event_code IS NOT NULL THEN movie_releases.metadata_movie_url
         ELSE COALESCE(movie_releases.metadata_movie_url, excluded.metadata_movie_url)
       END,
       first_tracked_at=MIN(movie_releases.first_tracked_at, excluded.first_tracked_at),
       first_tracked_date=MIN(movie_releases.first_tracked_date, excluded.first_tracked_date),
       updated_at=excluded.updated_at`
  ).bind(
    normalizedMovieTitle(show.movieTitle),
    show.movieTitle,
    eventCode,
    metadataProvider || null,
    metadataEventCode || null,
    metadataMovieUrl || null,
    show.startAt,
    show.showDate,
    observedAt,
    observedAt
  );
}

async function nextMovieMetadataRequest(db, observedAt) {
  const row = await db.prepare(
    `SELECT movie_key, movie_title,
            COALESCE(metadata_provider, CASE WHEN bms_event_code IS NOT NULL THEN 'bookmyshow' END) AS metadata_provider,
            COALESCE(metadata_event_code, bms_event_code) AS metadata_event_code,
            metadata_movie_url, attempts
     FROM movie_releases
     WHERE status IN ('pending','failed')
       AND COALESCE(metadata_event_code, bms_event_code) IS NOT NULL
       AND (next_retry_at IS NULL OR next_retry_at<=?)
     ORDER BY first_tracked_at DESC
     LIMIT 1`
  ).bind(observedAt).first();
  return row ? {
    movieKey: row.movie_key,
    movieTitle: row.movie_title,
    provider: row.metadata_provider,
    eventCode: row.metadata_event_code,
    movieUrl: row.metadata_movie_url,
    attempts: Number(row.attempts || 0)
  } : null;
}

function replacementDetails(change) {
  const previousStart = new Date(change.previous.startAt).getTime();
  const nextStart = new Date(change.next.startAt).getTime();
  return {
    previousNaturalKey: change.previous.naturalKey,
    nextNaturalKey: change.next.naturalKey,
    previousShowTime: change.previous.showTimeLabel,
    nextShowTime: change.next.showTimeLabel,
    timeShiftMinutes: Number.isFinite(previousStart) && Number.isFinite(nextStart)
      ? Math.round((nextStart - previousStart) / 60_000)
      : null,
    replacementWindowMinutes: 60
  };
}

export async function reconcileDiscovery(db, discovery, now = new Date()) {
  const observedAt = now.toISOString();
  const existingResult = await db.prepare(
    `SELECT * FROM shows WHERE venue_code=? AND show_date=? AND is_current=1 ORDER BY start_at`
  ).bind(discovery.venueCode, discovery.showDate).all();
  const existing = existingResult.results || [];
  const previouslyRemovedResult = await db.prepare(
    `SELECT previous.* FROM shows previous
     WHERE previous.venue_code=? AND previous.show_date=?
       AND previous.is_current=0 AND previous.status='removed'
       AND NOT EXISTS (
         SELECT 1 FROM schedule_events replacement
         WHERE replacement.event_type='replaced' AND replacement.previous_show_id=previous.id
       )
     ORDER BY previous.removed_at DESC, previous.start_at ASC`
  ).bind(discovery.venueCode, discovery.showDate).all();
  const previouslyRemoved = previouslyRemovedResult.results || [];
  const futureExisting = existing.filter((show) => new Date(show.start_at).getTime() > now.getTime());
  if (!discovery.shows.length && futureExisting.length) {
    throw new RequestError(
      "The booking platform returned an empty schedule while known shows still exist; refusing to remove them from one observation",
      409,
      "suspicious_empty_schedule"
    );
  }

  const classified = classifyScheduleChanges(existing.map(coreShow), discovery.shows);
  const delayed = classifyScheduleChanges(
    previouslyRemoved.map((show) => ({ ...coreShow(show), isCurrent: true })),
    classified.added
  );
  const changes = {
    ...classified,
    added: delayed.added,
    replaced: [...classified.replaced, ...delayed.replaced],
    reappeared: delayed.unchanged,
    removed: classified.removed.filter((show) => {
      const row = existing.find((candidate) => candidate.id === show.id);
      return row && new Date(row.start_at).getTime() > now.getTime();
    })
  };
  const statements = discovery.shows.map((show) => db.prepare(UPSERT_SHOW).bind(...showValues(show, observedAt)));
  for (const show of discovery.shows) {
    if (movieMetadataIsEligible(show)) statements.push(movieMetadataUpsert(db, show, observedAt));
  }

  for (const change of changes.replaced) {
    const notificationPayload = {
      venueCode: discovery.venueCode,
      showDate: discovery.showDate,
      previousShowId: String(change.previous.id),
      previousTime: change.previous.showTimeLabel,
      previousMovie: change.previous.movieTitle,
      nextNaturalKey: change.next.naturalKey,
      nextTime: change.next.showTimeLabel,
      nextMovie: change.next.movieTitle
    };
    statements.push(
      db.prepare(
        `DELETE FROM schedule_events
         WHERE event_type='removed' AND previous_show_id=? AND next_show_id IS NULL`
      ).bind(change.previous.id),
      db.prepare(
        `UPDATE shows SET is_current=0, status='replaced', replaced_at=?, updated_at=? WHERE id=?`
      ).bind(observedAt, observedAt, change.previous.id),
      db.prepare(
        `INSERT INTO schedule_events (
          venue_code, show_date, slot_key, event_type, previous_show_id, next_show_id, details_json, observed_at
        ) VALUES (?, ?, ?, 'replaced', ?, (SELECT id FROM shows WHERE natural_key=?), ?, ?)`
      ).bind(
        discovery.venueCode,
        discovery.showDate,
        change.next.slotKey,
        change.previous.id,
        change.next.naturalKey,
        JSON.stringify(replacementDetails(change)),
        observedAt
      ),
      db.prepare(
        `INSERT OR IGNORE INTO notification_events (
          event_key, event_type, show_date, venue_code, payload_json, due_at, status, created_at
        ) VALUES (?, 'schedule_change', ?, ?, ?, ?, 'pending', ?)`
      ).bind(
        `schedule:${change.previous.id}:${change.next.naturalKey}`,
        discovery.showDate,
        discovery.venueCode,
        JSON.stringify(notificationPayload),
        observedAt,
        observedAt
      )
    );
  }

  for (const change of changes.reappeared) {
    statements.push(
      db.prepare(
        `DELETE FROM schedule_events
         WHERE event_type='removed' AND previous_show_id=? AND next_show_id IS NULL`
      ).bind(change.existing.id)
    );
  }

  for (const removed of changes.removed) {
    statements.push(
      db.prepare(
        `UPDATE shows SET is_current=0,
          status=CASE WHEN status IN ('completed','missed') THEN status ELSE 'removed' END,
          removed_at=?, updated_at=? WHERE id=?`
      ).bind(observedAt, observedAt, removed.id),
      db.prepare(
        `INSERT INTO schedule_events (
          venue_code, show_date, slot_key, event_type, previous_show_id, details_json, observed_at
        ) VALUES (?, ?, ?, 'removed', ?, '{}', ?)`
      ).bind(discovery.venueCode, discovery.showDate, removed.slotKey, removed.id, observedAt)
    );
  }

  for (const added of changes.added) {
    statements.push(
      db.prepare(
        `INSERT INTO schedule_events (
          venue_code, show_date, slot_key, event_type, next_show_id, details_json, observed_at
        ) VALUES (?, ?, ?, 'added', (SELECT id FROM shows WHERE natural_key=?), '{}', ?)`
      ).bind(discovery.venueCode, discovery.showDate, added.slotKey, added.naturalKey, observedAt)
    );
  }

  statements.push(
    db.prepare(
      `INSERT INTO collector_runs (
        run_type, venue_code, target_date, status, started_at, finished_at, details_json
      ) VALUES ('discovery', ?, ?, 'success', ?, ?, ?)`
    ).bind(
      discovery.venueCode,
      discovery.showDate,
      observedAt,
      observedAt,
      JSON.stringify({
        shows: discovery.shows.length,
        added: changes.added.length,
        replaced: changes.replaced.length,
        removed: changes.removed.length
      })
    )
  );

  await db.batch(statements);
  const movieMetadataRequest = await nextMovieMetadataRequest(db, observedAt);
  return {
    shows: discovery.shows.length,
    added: changes.added.length,
    replaced: changes.replaced.length,
    removed: changes.removed.length,
    movieMetadataRequests: movieMetadataRequest ? [movieMetadataRequest] : []
  };
}

export async function recordMovieReleaseMetadata(db, metadata, now = new Date()) {
  const observedAt = now.toISOString();
  const movieKey = normalizedMovieTitle(metadata.movieKey);
  const row = await db.prepare(
    `SELECT movie_key, bms_event_code, metadata_provider, metadata_event_code, status
     FROM movie_releases WHERE movie_key=?`
  ).bind(movieKey).first();
  if (!row) throw new RequestError("The movie metadata request is no longer current", 409, "stale_movie_metadata");
  const expectedProvider = String(row.metadata_provider || (row.bms_event_code ? "bookmyshow" : "")).toLowerCase();
  const expectedEventCode = String(row.metadata_event_code || row.bms_event_code || "").toUpperCase();
  if (expectedProvider !== String(metadata.provider || "").toLowerCase() ||
      expectedEventCode !== String(metadata.eventCode || "").toUpperCase()) {
    throw new RequestError("The metadata provider event does not match this movie", 409, "movie_event_mismatch");
  }

  if (metadata.releaseDate) {
    await db.prepare(
      `UPDATE movie_releases SET
         movie_title=COALESCE(?, movie_title),
         bms_movie_url=CASE WHEN ?='bookmyshow' THEN ? ELSE bms_movie_url END,
         metadata_movie_url=?, release_date=?, source=?, status='verified', attempts=attempts+1,
         last_attempt_at=?, next_retry_at=NULL, last_error=NULL, verified_at=?, updated_at=?
       WHERE movie_key=?`
    ).bind(
      metadata.canonicalTitle || null,
      expectedProvider,
      metadata.movieUrl,
      metadata.movieUrl,
      metadata.releaseDate,
      expectedProvider,
      observedAt,
      observedAt,
      observedAt,
      movieKey
    ).run();
    return { movieKey, status: "verified", releaseDate: metadata.releaseDate };
  }

  const nextRetryAt = new Date(now.getTime() + 6 * 60 * 60_000).toISOString();
  await db.prepare(
    `UPDATE movie_releases SET
       status='failed', attempts=attempts+1, last_attempt_at=?, next_retry_at=?,
       last_error=?, updated_at=?
     WHERE movie_key=? AND status!='verified'`
  ).bind(observedAt, nextRetryAt, String(metadata.error || "Movie release date was unavailable").slice(0, 500), observedAt, movieKey).run();
  return { movieKey, status: "failed", nextRetryAt };
}

export async function currentShow(db, naturalKey) {
  return db.prepare(`SELECT * FROM shows WHERE natural_key=? AND is_current=1`).bind(naturalKey).first();
}

export async function showForCapture(db, naturalKey) {
  return db.prepare(`SELECT * FROM shows WHERE natural_key=?`).bind(naturalKey).first();
}

function captureSaveResult(row, duplicate = false) {
  return {
    snapshotId: String(row.id),
    sold: Number(row.sold),
    collectionPaise: Number(row.collection_paise),
    duplicate
  };
}

async function existingClientCapture(db, show, capture) {
  if (!capture.clientCaptureId) return null;
  const existing = await db.prepare(
    `SELECT id, show_id, sold, collection_paise, raw_hash
     FROM snapshots WHERE client_capture_id=?`
  ).bind(capture.clientCaptureId).first();
  if (!existing) return null;
  if (Number(existing.show_id) !== Number(show.id) || existing.raw_hash !== capture.rawHash) {
    throw new RequestError("The capture upload ID was already used for different seat data", 409, "idempotency_conflict");
  }
  return captureSaveResult(existing, true);
}

export async function saveCapture(db, show, capture) {
  const duplicate = await existingClientCapture(db, show, capture);
  if (duplicate) return duplicate;
  const createdAt = new Date().toISOString();
  let results;
  try {
    results = await db.batch([
      db.prepare(
        `INSERT INTO snapshots (
          show_id, captured_at, received_at, capture_minute, source, capacity, available,
          sold, unknown, collection_paise, occupancy_percent, categories_json,
          is_final, raw_hash, client_capture_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`
      ).bind(
        show.id,
        capture.capturedAt,
        capture.receivedAt,
        capture.captureMinute,
        capture.source,
        capture.capacity,
        capture.available,
        capture.sold,
        capture.unknown,
        capture.collectionPaise,
        capture.occupancyPercent,
        JSON.stringify(capture.categories),
        capture.rawHash,
        capture.clientCaptureId,
        createdAt
      ),
      db.prepare(
        `UPDATE shows SET status='capturing',
          last_capture_at=?, last_error=NULL, updated_at=? WHERE id=?`
      ).bind(capture.capturedAt, createdAt, show.id),
      db.prepare(
        `INSERT INTO collector_runs (
          run_type, venue_code, target_date, show_id, status, started_at, finished_at, details_json
        ) VALUES ('capture', ?, ?, ?, 'success', ?, ?, ?)`
      ).bind(
        show.venue_code,
        show.show_date,
        show.id,
        createdAt,
        createdAt,
        JSON.stringify({
          source: capture.source,
          sold: capture.sold,
          collectionPaise: capture.collectionPaise,
          capturedAt: capture.capturedAt,
          queuedAt: capture.queuedAt,
          deferredUpload: capture.deferredUpload,
          attemptId: capture.attemptId,
          clientCaptureId: capture.clientCaptureId
        })
      )
    ]);
  } catch (error) {
    if (capture.clientCaptureId && /UNIQUE constraint failed/i.test(String(error?.message || error))) {
      const racedDuplicate = await existingClientCapture(db, show, capture);
      if (racedDuplicate) return racedDuplicate;
    }
    throw error;
  }
  return {
    snapshotId: String(results[0]?.meta?.last_row_id ?? ""),
    sold: capture.sold,
    collectionPaise: capture.collectionPaise,
    duplicate: false
  };
}

export async function recordCaptureEvent(db, show, event, now = new Date()) {
  const observedAt = now.toISOString();
  const venue = venueForCode(show.venue_code);
  const cutoffAt = new Date(show.cutoff_at).getTime();
  const finalAlertDueAt = event.alertPhase === "final" && venue?.platform === "bookmyshow" && Number.isFinite(cutoffAt)
    ? new Date(cutoffAt + 65_000).toISOString()
    : observedAt;
  const started = event.eventType === "capture_started";
  const status = started ? "started" : "error";
  const statements = [
    db.prepare(
      `INSERT INTO collector_runs (
        run_type, venue_code, target_date, show_id, status, started_at, finished_at, error, details_json
      ) VALUES ('capture_attempt', ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      show.venue_code,
      show.show_date,
      show.id,
      status,
      observedAt,
      observedAt,
      event.error,
      JSON.stringify({
        eventType: event.eventType,
        attemptId: event.attemptId,
        clientAt: event.clientAt,
        stage: event.stage,
        alertPhase: event.alertPhase || null,
        diagnostics: event.diagnostics || null
      })
    )
  ];
  if (started) {
    statements.push(
      db.prepare(
        `UPDATE shows SET status='capturing', capture_attempts=capture_attempts+1,
          last_error=NULL, updated_at=? WHERE id=? AND status IN ('scheduled','capturing')`
      ).bind(observedAt, show.id)
    );
  } else {
    statements.push(
      db.prepare(`UPDATE shows SET last_error=?, updated_at=? WHERE id=?`)
        .bind(event.error || "Capture attempt failed", observedAt, show.id)
    );
    if (event.alertPhase) {
      statements.push(
        db.prepare(
          `INSERT OR IGNORE INTO notification_events (
            event_key, event_type, show_date, venue_code, payload_json, due_at, status, created_at
          ) VALUES (?, 'capture_alert', ?, ?, ?, ?, 'pending', ?)`
        ).bind(
          `capture-alert:${show.id}:${event.alertPhase}`,
          show.show_date,
          show.venue_code,
          JSON.stringify({
            showId: String(show.id),
            venueCode: show.venue_code,
            showTime: show.show_time_label,
            movieTitle: show.movie_title,
            alertPhase: event.alertPhase
          }),
          finalAlertDueAt,
          observedAt
        )
      );
    }
  }
  await db.batch(statements);
  return { ok: true, showId: String(show.id), status, alertQueued: Boolean(event.alertPhase) };
}

export async function finalizeExpiredShows(db, now = new Date()) {
  const timestamp = now.toISOString();
  const expired = await db.prepare(
    `SELECT id, show_date FROM shows
     WHERE is_current=1 AND status IN ('scheduled','capturing') AND cutoff_at <= ?`
  ).bind(timestamp).all();
  if (!expired.results?.length) return 0;

  const statements = [
    db.prepare(
      `UPDATE snapshots SET is_final=1
       WHERE id IN (
         SELECT (SELECT ranked.id FROM snapshots ranked
                 JOIN shows ranked_show ON ranked_show.id=ranked.show_id
                 WHERE ranked.show_id=shows.id
                 ORDER BY
                   (CASE WHEN ranked.source LIKE '%summary-estimate%' THEN 0 ELSE 4 END) +
                   (CASE WHEN julianday(ranked.captured_at) >= julianday(ranked_show.cutoff_at, '-1 minute') THEN 2 ELSE 0 END) DESC,
                   ranked.captured_at DESC
                 LIMIT 1)
         FROM shows
         WHERE is_current=1 AND status IN ('scheduled','capturing') AND cutoff_at <= ?
       )`
    ).bind(timestamp),
    db.prepare(
      `UPDATE shows SET
         status=CASE WHEN EXISTS (SELECT 1 FROM snapshots WHERE snapshots.show_id=shows.id)
                     THEN 'completed' ELSE 'missed' END,
         last_error=CASE WHEN EXISTS (SELECT 1 FROM snapshots WHERE snapshots.show_id=shows.id)
                         THEN last_error ELSE COALESCE(last_error, 'No successful capture before cutoff') END,
         updated_at=?
       WHERE is_current=1 AND status IN ('scheduled','capturing') AND cutoff_at <= ?`
    ).bind(timestamp, timestamp)
  ];
  for (const show of expired.results) {
    statements.push(
      db.prepare(
        `INSERT OR IGNORE INTO notification_events (
          event_key, event_type, show_date, payload_json, due_at, status, created_at
        ) VALUES (?, 'show_finalized', ?, ?, ?, 'pending', ?)`
      ).bind(
        `finalize:${show.id}`,
        show.show_date,
        JSON.stringify({ showId: String(show.id), showDate: show.show_date }),
        timestamp,
        timestamp
      )
    );
  }
  await db.batch(statements);
  return expired.results.length;
}

export function dashboardSnapshotFromRow(row, preferServer = false) {
  const server = preferServer;
  const prefix = server ? "server_" : "";
  const id = row[`${prefix}snapshot_id`];
  if (!id) return null;
  const source = row[`${prefix}source`];
  const capacity = Number(row[`${prefix}capacity`] || 0);
  const rawAvailable = Number(row[`${prefix}available`] || 0);
  const rawSold = Number(row[`${prefix}sold`] || 0);
  const rawCollectionPaise = Number(row[`${prefix}collection_paise`] || 0);
  const rawOccupancyPercent = Number(row[`${prefix}occupancy_percent`] || 0);
  const rawCategories = parseJson(row[`${prefix}categories_json`], []);
  const adjustmentReason = lowCountAdjustment(row.venue_code, rawSold, row.show_date);
  const hasLowCountAdjustment = Boolean(adjustmentReason);
  const categories = hasLowCountAdjustment
    ? rawCategories.map((category) => ({
      ...category,
      available: Number(category.capacity || 0),
      sold: 0,
      unknown: 0,
      collectionPaise: 0
    }))
    : rawCategories;
  return {
    id: String(id),
    capturedAt: row[`${prefix}captured_at`],
    capacity,
    available: hasLowCountAdjustment ? capacity : rawAvailable,
    sold: hasLowCountAdjustment ? 0 : rawSold,
    unknown: Number(row[`${prefix}unknown`] || 0),
    collectionPaise: hasLowCountAdjustment ? 0 : rawCollectionPaise,
    occupancyPercent: hasLowCountAdjustment ? 0 : rawOccupancyPercent,
    isFinal: server || Boolean(row.is_final),
    source,
    dataOrigin: server ? "server" : "collector",
    isEstimated: String(source || "").includes("ticketnew-summary-estimate"),
    categories,
    ...(hasLowCountAdjustment ? {
      rawSold,
      rawCollectionPaise,
      adjustmentReason
    } : {})
  };
}

export function dashboardServerShowRow(row) {
  const serverSnapshot = Boolean(row.server_snapshot_id);
  const jobStatus = String(row.server_job_status || "pending");
  return {
    ...row,
    dashboard_id: `server:${row.id}`,
    capture_at: row.server_due_at || row.final_capture_at,
    is_current: 1,
    status: serverSnapshot ? "completed" : (jobStatus === "failed" ? "missed" : "scheduled"),
    capture_attempts: Number(row.server_job_attempts || 0),
    last_error: serverSnapshot ? null : row.server_last_error,
    snapshot_id: null
  };
}

export async function dashboardData(db, date, venueCode, now = new Date(), options = {}) {
  await finalizeExpiredShows(db, now);
  const preferServer = Boolean(options.preferServer);
  const allTheatres = venueCode === "ALL";
  const showWhere = allTheatres ? "shows.show_date=?" : "shows.venue_code=? AND shows.show_date=?";
  const serverColumns = preferServer ? `,
      server_snapshots.id AS server_snapshot_id,
      server_snapshots.captured_at AS server_captured_at,
      server_snapshots.capacity AS server_capacity,
      server_snapshots.available AS server_available,
      server_snapshots.sold AS server_sold,
      server_snapshots.unknown AS server_unknown,
      server_snapshots.collection_paise AS server_collection_paise,
      server_snapshots.occupancy_percent AS server_occupancy_percent,
      server_snapshots.categories_json AS server_categories_json,
      server_snapshots.source AS server_source,
      server_jobs.due_at AS server_due_at,
      server_jobs.status AS server_job_status,
      server_jobs.attempts AS server_job_attempts,
      server_jobs.last_error AS server_last_error` : "";
  const serverJoins = preferServer ? `
     LEFT JOIN bms_testing_shows server_shows ON server_shows.id=(
       SELECT candidate.id FROM bms_testing_shows candidate
       WHERE candidate.venue_code=shows.venue_code
         AND candidate.show_date=shows.show_date
         AND candidate.session_id=shows.session_id
         AND (
           candidate.is_current=1
           OR EXISTS (
             SELECT 1 FROM bms_testing_snapshots candidate_snapshot
             WHERE candidate_snapshot.testing_show_id=candidate.id
               AND candidate_snapshot.phase='final'
           )
           OR ${retainedMissSql("candidate")}
         )
       ORDER BY candidate.id DESC LIMIT 1
     )
     LEFT JOIN bms_testing_snapshots server_snapshots
       ON server_snapshots.testing_show_id=server_shows.id AND server_snapshots.phase='final'
     LEFT JOIN bms_testing_capture_jobs server_jobs
       ON server_jobs.testing_show_id=server_shows.id AND server_jobs.phase='final'` : "";
  const showStatement = db.prepare(
    `SELECT
      shows.*,
      snapshots.id AS snapshot_id,
      snapshots.captured_at,
      snapshots.capacity,
      snapshots.available,
      snapshots.sold,
      snapshots.unknown,
      snapshots.collection_paise,
      snapshots.occupancy_percent,
      snapshots.categories_json,
      snapshots.is_final,
      snapshots.source
      ${serverColumns}
     FROM shows
     LEFT JOIN snapshots ON snapshots.id=(
       SELECT latest.id FROM snapshots latest
       JOIN shows latest_show ON latest_show.id=latest.show_id
       WHERE latest.show_id=shows.id
       ORDER BY
         (CASE WHEN latest.source LIKE '%summary-estimate%' THEN 0 ELSE 4 END) +
         (CASE WHEN julianday(latest.captured_at) >= julianday(latest_show.cutoff_at, '-1 minute') THEN 2 ELSE 0 END) DESC,
         latest.captured_at DESC
       LIMIT 1
     )
     ${serverJoins}
     WHERE ${showWhere}
     ORDER BY shows.start_at ASC, shows.venue_code ASC, shows.is_current DESC, shows.first_seen_at ASC`
  );
  const showResult = allTheatres
    ? await showStatement.bind(date).all()
    : await showStatement.bind(venueCode, date).all();
  let dashboardRows = showResult.results || [];
  if (preferServer) {
    const serverWhere = allTheatres
      ? "server_shows.show_date=?"
      : "server_shows.venue_code=? AND server_shows.show_date=?";
    const serverOnly = await db.prepare(`SELECT server_shows.*,
      server_snapshots.id AS server_snapshot_id,
      server_snapshots.captured_at AS server_captured_at,
      server_snapshots.capacity AS server_capacity,
      server_snapshots.available AS server_available,
      server_snapshots.sold AS server_sold,
      server_snapshots.unknown AS server_unknown,
      server_snapshots.collection_paise AS server_collection_paise,
      server_snapshots.occupancy_percent AS server_occupancy_percent,
      server_snapshots.categories_json AS server_categories_json,
      server_snapshots.source AS server_source,
      server_jobs.status AS server_job_status,
      server_jobs.attempts AS server_job_attempts,
      server_jobs.due_at AS server_due_at,
      server_jobs.last_error AS server_last_error
      FROM bms_testing_shows server_shows
      LEFT JOIN bms_testing_snapshots server_snapshots
        ON server_snapshots.testing_show_id=server_shows.id AND server_snapshots.phase='final'
      LEFT JOIN bms_testing_capture_jobs server_jobs
        ON server_jobs.testing_show_id=server_shows.id AND server_jobs.phase='final'
      WHERE ${serverWhere}
        AND (server_shows.is_current=1 OR server_snapshots.id IS NOT NULL OR ${retainedMissSql("server_shows")})
        AND server_shows.id=(SELECT latest.id FROM bms_testing_shows latest
          WHERE latest.venue_code=server_shows.venue_code
            AND latest.show_date=server_shows.show_date
            AND latest.start_at=server_shows.start_at
            AND (
              latest.is_current=1
              OR EXISTS (
                SELECT 1 FROM bms_testing_snapshots latest_snapshot
                WHERE latest_snapshot.testing_show_id=latest.id
                  AND latest_snapshot.phase='final'
              )
              OR ${retainedMissSql("latest")}
            )
          ORDER BY latest.id DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM shows production
          WHERE production.venue_code=server_shows.venue_code
            AND production.show_date=server_shows.show_date
            AND production.session_id=server_shows.session_id
            AND production.is_current=1)
      ORDER BY server_shows.start_at, server_shows.venue_code`)
      .bind(...(allTheatres ? [date] : [venueCode, date])).all();
    // From the server cutover onward, production rows are retained only when
    // they have an exact server job. Any schedule known only to the server is
    // appended below. This prevents a stale Chrome row and its server
    // replacement from appearing as two dashboard shows.
    dashboardRows = dashboardRows
      .filter((row) => row.server_due_at || row.server_snapshot_id)
      .concat((serverOnly.results || []).map(dashboardServerShowRow));
  }

  const changesWhere = allTheatres ? "events.show_date=?" : "events.venue_code=? AND events.show_date=?";
  const changesStatement = db.prepare(
    `SELECT events.*, previous.movie_title AS previous_movie,
      next_show.movie_title AS next_movie,
      previous.show_time_label AS previous_show_time,
      next_show.show_time_label AS next_show_time,
      previous.start_at AS previous_start_at,
      next_show.start_at AS next_start_at
     FROM schedule_events events
     LEFT JOIN shows previous ON previous.id=events.previous_show_id
     LEFT JOIN shows next_show ON next_show.id=events.next_show_id
     WHERE ${changesWhere} AND events.event_type IN ('replaced','removed','added')
     ORDER BY events.observed_at DESC`
  );
  const changesResult = allTheatres
    ? await changesStatement.bind(date).all()
    : await changesStatement.bind(venueCode, date).all();

  const resolvedShows = resolveInternalMovieCodes(dashboardRows.map((row) => {
    const snapshot = dashboardSnapshotFromRow(row, preferServer);
    const serverSelected = snapshot?.dataOrigin === "server";
    const finalCaptureDueAt = preferServer && row.server_due_at
      ? row.server_due_at
      : new Date(new Date(row.cutoff_at).getTime() - 60_000).toISOString();
    return {
      id: String(row.dashboard_id || row.id),
      venueCode: row.venue_code,
      venueName: row.venue_name,
      venueShortName: venueForCode(row.venue_code)?.shortName || row.venue_code,
      sessionId: row.session_id,
      eventCode: row.event_code,
      movieTitle: row.movie_title,
      movieVariant: row.movie_variant,
      language: row.language,
      format: row.format,
      showTime: row.show_time_label,
      startAt: row.start_at,
      captureDueAt: preferServer && row.server_due_at ? row.server_due_at : row.capture_at,
      finalCaptureDueAt,
      cutoffAt: row.cutoff_at,
      isCurrent: Boolean(row.is_current),
      status: preferServer
        ? (serverSelected ? "completed" : row.server_job_status === "failed" || new Date(row.cutoff_at) <= now ? "missed" : "scheduled")
        : row.status,
      captureAttempts: preferServer ? Number(row.server_job_attempts || 0) : row.capture_attempts,
      lastError: serverSelected ? null : preferServer ? row.server_last_error : row.last_error,
      advertisedCategories: parseJson(row.advertised_categories_json, []),
      snapshot
    };
  })).map((show) => ({
    ...show,
    movieTitle: canonicalMovieTitle(show.movieTitle)
  }));
  const firstStartByMovie = await firstTrackedStartByMovie(db, resolvedShows);
  const releaseDateByTitle = await releaseDateByMovie(db, resolvedShows);
  const shows = resolvedShows.map((show) => {
    const release = releaseDateByTitle.get(normalizedMovieTitle(show.movieTitle));
    return {
      ...show,
      movieRun: movieRunIsAvailable(show.movieTitle)
        ? movieRunForDate(firstStartByMovie.get(normalizedMovieTitle(show.movieTitle)), date, {
          releaseDate: release?.releaseDate || null,
          releaseDateSource: release?.source || "first-show-fallback"
        })
        : null
    };
  });

  const currentShows = shows.filter((show) => show.isCurrent);
  const finalized = currentShows.filter((show) => show.status === "completed" && show.snapshot);
  const totals = finalized.reduce((sum, show) => ({
    ticketsSold: sum.ticketsSold + show.snapshot.sold,
    collectionPaise: sum.collectionPaise + show.snapshot.collectionPaise,
    capacity: sum.capacity + show.snapshot.capacity
  }), { ticketsSold: 0, collectionPaise: 0, capacity: 0 });

  return {
    date,
    timezone: "Asia/Kolkata",
    venue: {
      code: venueCode,
      name: dashboardVenueForCode(venueCode)?.name || venueCode,
      shortName: dashboardVenueForCode(venueCode)?.shortName || venueCode
    },
    venues: publicVenues(),
    generatedAt: now.toISOString(),
    dataSourceMode: preferServer ? "server-first" : "collector-first",
    summary: {
      totalShows: currentShows.length,
      finalizedShows: finalized.length,
      pendingShows: currentShows.filter((show) => ["scheduled", "capturing"].includes(show.status)).length,
      missedShows: currentShows.filter((show) => show.status === "missed").length,
      ...totals,
      occupancyPercent: totals.capacity ? Number(((totals.ticketsSold / totals.capacity) * 100).toFixed(2)) : 0
    },
    shows,
    scheduleChanges: reconcileHistoricalScheduleChanges((changesResult.results || []).map((event) => ({
      id: String(event.id),
      venueCode: event.venue_code,
      venueName: venueForCode(event.venue_code)?.shortName || event.venue_code,
      showDate: event.show_date,
      type: event.event_type,
      previousShowId: event.previous_show_id == null ? null : String(event.previous_show_id),
      nextShowId: event.next_show_id == null ? null : String(event.next_show_id),
      showTime: event.previous_show_time,
      previousShowTime: event.previous_show_time,
      nextShowTime: event.next_show_time,
      previousStartAt: event.previous_start_at,
      nextStartAt: event.next_start_at,
      previousMovie: event.previous_movie,
      nextMovie: event.next_movie,
      observedAt: event.observed_at
    })))
  };
}

export async function captureHistory(db, showId) {
  const show = await db.prepare(`SELECT id FROM shows WHERE id=?`).bind(showId).first();
  if (!show) throw new RequestError("Show was not found", 404, "not_found");
  const result = await db.prepare(
    `SELECT * FROM snapshots WHERE show_id=? ORDER BY captured_at ASC`
  ).bind(showId).all();
  return {
    showId: String(showId),
    snapshots: (result.results || []).map((row) => ({
      id: String(row.id),
      capturedAt: row.captured_at,
      receivedAt: row.received_at,
      source: row.source,
      isEstimated: String(row.source || "").includes("ticketnew-summary-estimate"),
      capacity: row.capacity,
      available: row.available,
      sold: row.sold,
      unknown: row.unknown,
      collectionPaise: Number(row.collection_paise),
      occupancyPercent: Number(row.occupancy_percent),
      isFinal: Boolean(row.is_final),
      categories: parseJson(row.categories_json, [])
    }))
  };
}

function sanitizedCaptureDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const progress = value.captureProgress && typeof value.captureProgress === "object"
    ? value.captureProgress
    : null;
  return {
    tabStatus: value.tabStatus || null,
    pageKind: value.pageKind || null,
    provider: value.provider || null,
    missingControl: value.missingControl || null,
    pageTitle: value.pageTitle || null,
    readyState: value.readyState || null,
    bodyTextLength: Number(value.bodyTextLength || 0),
    buttonLabels: Array.isArray(value.buttonLabels) ? value.buttonLabels.slice(0, 8) : [],
    roleButtonLabels: Array.isArray(value.roleButtonLabels) ? value.roleButtonLabels.slice(0, 10) : [],
    selectLabels: Array.isArray(value.selectLabels) ? value.selectLabels.slice(0, 8) : [],
    captureMode: value.captureMode || null,
    recoveryActivated: Boolean(value.recoveryActivated),
    captureProgress: progress ? {
      stage: progress.stage || null,
      startedAt: progress.startedAt || null,
      updatedAt: progress.updatedAt || null,
      context: progress.context && typeof progress.context === "object" ? progress.context : null
    } : null
  };
}

export async function captureAttemptHistory(db, showId) {
  const show = await db.prepare(`SELECT id FROM shows WHERE id=?`).bind(showId).first();
  if (!show) throw new RequestError("Show was not found", 404, "not_found");
  const result = await db.prepare(
    `SELECT id, run_type, status, started_at, finished_at, error, details_json
     FROM collector_runs
     WHERE show_id=? AND run_type IN ('capture_attempt','capture')
     ORDER BY id ASC`
  ).bind(showId).all();
  return {
    showId: String(showId),
    attempts: (result.results || []).map((row) => {
      const details = parseJson(row.details_json, {});
      return {
        id: String(row.id),
        type: row.run_type,
        status: row.status,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        error: row.error || null,
        eventType: details.eventType || null,
        attemptId: details.attemptId || null,
        clientAt: details.clientAt || null,
        stage: details.stage || null,
        alertPhase: details.alertPhase || null,
        capturedAt: details.capturedAt || null,
        sold: details.sold == null ? null : Number(details.sold),
        diagnostics: sanitizedCaptureDiagnostics(details.diagnostics)
      };
    })
  };
}
