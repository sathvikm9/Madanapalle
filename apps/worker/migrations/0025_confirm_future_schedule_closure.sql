ALTER TABLE bms_booking_watch_observations
  ADD COLUMN empty_streak INTEGER NOT NULL DEFAULT 0;

ALTER TABLE bms_booking_watch_observations
  ADD COLUMN last_empty_at TEXT;

