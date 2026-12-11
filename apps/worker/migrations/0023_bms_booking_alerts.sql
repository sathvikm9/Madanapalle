CREATE TABLE IF NOT EXISTS bms_booking_watch_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_attempt_at TEXT NOT NULL,
  lease_expires_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_started_at TEXT,
  last_finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bms_booking_watch_observations (
  venue_code TEXT NOT NULL,
  show_date TEXT NOT NULL,
  events_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL DEFAULT '[]',
  show_count INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (venue_code, show_date)
);

CREATE INDEX IF NOT EXISTS bms_booking_watch_observations_date_idx
  ON bms_booking_watch_observations (show_date, venue_code);

CREATE TABLE IF NOT EXISTS bms_booking_watch_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  target_count INTEGER NOT NULL DEFAULT 0,
  successful_targets INTEGER NOT NULL DEFAULT 0,
  openings INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  details_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS bms_booking_watch_runs_started_idx
  ON bms_booking_watch_runs (started_at DESC);
