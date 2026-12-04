export const SERVER_COLLECTION_FROM = "2026-12-04";

export function usesServerCollection(showDate) {
  return String(showDate || "") >= SERVER_COLLECTION_FROM;
}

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
    snapshots.available,
    snapshots.sold,
    snapshots.unknown,
    snapshots.collection_paise,
    snapshots.occupancy_percent,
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
    server_snapshots.available,
    server_snapshots.sold,
    server_snapshots.unknown,
    server_snapshots.collection_paise,
    server_snapshots.occupancy_percent,
    server_snapshots.categories_json,
    server_snapshots.source
  FROM bms_testing_shows server_shows
  LEFT JOIN bms_testing_snapshots server_snapshots
    ON server_snapshots.testing_show_id=server_shows.id AND server_snapshots.phase='final'
  LEFT JOIN bms_testing_capture_jobs server_jobs
    ON server_jobs.testing_show_id=server_shows.id AND server_jobs.phase='final'
  WHERE server_shows.show_date>='${SERVER_COLLECTION_FROM}'
    AND server_shows.id=(
      SELECT latest.id FROM bms_testing_shows latest
      WHERE latest.venue_code=server_shows.venue_code
        AND latest.show_date=server_shows.show_date
        AND latest.start_at=server_shows.start_at
      ORDER BY latest.id DESC LIMIT 1
    )
)`;
