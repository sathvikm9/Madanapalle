export const SERVER_COLLECTION_FROM = "2026-12-04";
export const LOW_COUNT_POLICY_FROM = "2026-08-21";
export const SAI_CHITRA_MINIMUM_REPORTABLE_SEATS = 25;
export const BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS = 6;
export const BOOKMYSHOW_VENUE_CODES = ["SKMD", "RTDM", "ASRM", "MSDR", "SUTD"];

export function usesServerCollection(showDate) {
  return String(showDate || "") >= SERVER_COLLECTION_FROM;
}

export function lowCountAdjustment(venueCode, sold, showDate = LOW_COUNT_POLICY_FROM) {
  if (String(showDate || "") < LOW_COUNT_POLICY_FROM) return null;
  const code = String(venueCode || "").toUpperCase();
  const rawSold = Number(sold || 0);
  if (rawSold <= 0) return null;
  if (code === "SCM" && rawSold < SAI_CHITRA_MINIMUM_REPORTABLE_SEATS) {
    return "sai-chitra-under-25";
  }
  if (BOOKMYSHOW_VENUE_CODES.includes(code) && rawSold < BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS) {
    return "bookmyshow-under-6";
  }
  return null;
}

const COLLECTOR_LOW_COUNT_SQL = `(
  shows.show_date>='${LOW_COUNT_POLICY_FROM}'
  AND (
    (shows.venue_code='SCM' AND snapshots.sold>0
      AND snapshots.sold<${SAI_CHITRA_MINIMUM_REPORTABLE_SEATS})
    OR
    (shows.venue_code IN ('SKMD','RTDM','ASRM','MSDR','SUTD')
      AND snapshots.sold>0
      AND snapshots.sold<${BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS})
  )
)`;

const SERVER_LOW_COUNT_SQL = `(
  (server_shows.venue_code='SCM' AND server_snapshots.sold>0
    AND server_snapshots.sold<${SAI_CHITRA_MINIMUM_REPORTABLE_SEATS})
  OR
  (server_shows.venue_code IN ('SKMD','RTDM','ASRM','MSDR','SUTD')
    AND server_snapshots.sold>0
    AND server_snapshots.sold<${BOOKMYSHOW_MINIMUM_REPORTABLE_SEATS})
)`;

// A provider's current listings are not a historical schedule. Select one
// session per theatre/time: a saved final first, then the live listing, then
// a failed final. A window can expire before the first attempt. A removed
// listing without a failed job or saved final still stays out.
export function serverSlotSql(alias) {
  return `${alias}.id=(
    SELECT slot.id FROM bms_testing_shows slot
    LEFT JOIN bms_testing_snapshots captured
      ON captured.testing_show_id=slot.id AND captured.phase='final'
    LEFT JOIN bms_testing_capture_jobs job
      ON job.testing_show_id=slot.id AND job.phase='final'
    WHERE slot.venue_code=${alias}.venue_code
      AND slot.show_date=${alias}.show_date
      AND slot.start_at=${alias}.start_at
      AND (captured.id IS NOT NULL OR slot.is_current=1
        OR job.status='failed')
    ORDER BY (captured.id IS NOT NULL) DESC, slot.is_current DESC, slot.id DESC
    LIMIT 1
  )`;
}

// Movie-run labels use the same session selection as the daily dashboard.
export const EFFECTIVE_SCHEDULES_CTE = `effective_schedules AS (
  SELECT movie_title, start_at
  FROM shows
  WHERE shows.is_current=1 AND shows.show_date<'${SERVER_COLLECTION_FROM}'

  UNION ALL

  SELECT server_shows.movie_title, server_shows.start_at
  FROM bms_testing_shows server_shows
  WHERE server_shows.show_date>='${SERVER_COLLECTION_FROM}'
    AND ${serverSlotSql("server_shows")}
)`;

// This CTE is the single reporting contract for MPLTalkies. Historical rows
// come from the Chrome collector through 3 December; server rows are the only
// reporting source from 4 December onward.
export const EFFECTIVE_SHOWS_CTE = `effective_shows AS (
  SELECT
    CAST(shows.id AS TEXT) AS id,
    shows.venue_code,
    shows.venue_name,
    shows.show_date,
    shows.show_time_label,
    shows.start_at,
    shows.cutoff_at,
    shows.session_id,
    shows.event_code,
    shows.movie_title,
    shows.movie_variant,
    shows.language,
    shows.format,
    shows.advertised_categories_json,
    shows.updated_at,
    shows.status,
    snapshots.id AS snapshot_id,
    snapshots.captured_at,
    snapshots.capacity,
    CASE
      WHEN ${COLLECTOR_LOW_COUNT_SQL} THEN snapshots.capacity
      ELSE snapshots.available
    END AS available,
    CASE
      WHEN ${COLLECTOR_LOW_COUNT_SQL} THEN 0
      ELSE snapshots.sold
    END AS sold,
    snapshots.unknown,
    CASE
      WHEN ${COLLECTOR_LOW_COUNT_SQL} THEN 0
      ELSE snapshots.collection_paise
    END AS collection_paise,
    CASE
      WHEN ${COLLECTOR_LOW_COUNT_SQL} THEN 0
      ELSE snapshots.occupancy_percent
    END AS occupancy_percent,
    snapshots.categories_json,
    snapshots.source
  FROM shows
  LEFT JOIN snapshots ON snapshots.id=(
    SELECT latest.id FROM snapshots latest
    JOIN shows latest_show ON latest_show.id=latest.show_id
    WHERE latest.show_id=shows.id
    ORDER BY
      (CASE WHEN julianday(latest.captured_at) >= julianday(latest_show.cutoff_at, '-1 minute') THEN 2 ELSE 0 END) +
      (CASE WHEN latest.source LIKE '%summary-estimate%' THEN 0 ELSE 1 END) DESC,
      latest.captured_at DESC
    LIMIT 1
  )
  WHERE shows.is_current=1 AND shows.show_date<'${SERVER_COLLECTION_FROM}'

  UNION ALL

  SELECT
    'server:' || server_shows.id AS id,
    server_shows.venue_code,
    server_shows.venue_name,
    server_shows.show_date,
    server_shows.show_time_label,
    server_shows.start_at,
    server_shows.cutoff_at,
    server_shows.session_id,
    server_shows.event_code,
    server_shows.movie_title,
    server_shows.movie_variant,
    server_shows.language,
    server_shows.format,
    server_shows.advertised_categories_json,
    server_shows.updated_at,
    CASE
      WHEN server_snapshots.id IS NOT NULL THEN 'completed'
      WHEN server_jobs.status='failed' THEN 'missed'
      ELSE 'scheduled'
    END AS status,
    server_snapshots.id AS snapshot_id,
    server_snapshots.captured_at,
    server_snapshots.capacity,
    CASE
      WHEN ${SERVER_LOW_COUNT_SQL}
      THEN server_snapshots.capacity
      ELSE server_snapshots.available
    END AS available,
    CASE
      WHEN ${SERVER_LOW_COUNT_SQL}
      THEN 0
      ELSE server_snapshots.sold
    END AS sold,
    server_snapshots.unknown,
    CASE
      WHEN ${SERVER_LOW_COUNT_SQL}
      THEN 0
      ELSE server_snapshots.collection_paise
    END AS collection_paise,
    CASE
      WHEN ${SERVER_LOW_COUNT_SQL}
      THEN 0
      ELSE server_snapshots.occupancy_percent
    END AS occupancy_percent,
    server_snapshots.categories_json,
    server_snapshots.source
  FROM bms_testing_shows server_shows
  LEFT JOIN bms_testing_snapshots server_snapshots
    ON server_snapshots.testing_show_id=server_shows.id AND server_snapshots.phase='final'
  LEFT JOIN bms_testing_capture_jobs server_jobs
    ON server_jobs.testing_show_id=server_shows.id AND server_jobs.phase='final'
  WHERE server_shows.show_date>='${SERVER_COLLECTION_FROM}'
    AND ${serverSlotSql("server_shows")}
)`;
