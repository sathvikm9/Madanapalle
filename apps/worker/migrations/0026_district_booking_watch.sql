CREATE TABLE IF NOT EXISTS district_booking_watch_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  next_attempt_at TEXT NOT NULL,
  lease_expires_at TEXT,
  last_status TEXT,
  last_error TEXT,
  last_started_at TEXT,
  last_finished_at TEXT,
  updated_at TEXT NOT NULL
);

