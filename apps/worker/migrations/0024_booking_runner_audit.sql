CREATE TABLE IF NOT EXISTS bms_booking_runner_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runner_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  target_count INTEGER NOT NULL DEFAULT 0,
  successful_targets INTEGER NOT NULL DEFAULT 0,
  failed_targets INTEGER NOT NULL DEFAULT 0,
  openings INTEGER NOT NULL DEFAULT 0,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS bms_booking_runner_runs_started_idx
  ON bms_booking_runner_runs (started_at DESC);

CREATE INDEX IF NOT EXISTS bms_booking_runner_runs_runner_idx
  ON bms_booking_runner_runs (runner_id, started_at DESC);
