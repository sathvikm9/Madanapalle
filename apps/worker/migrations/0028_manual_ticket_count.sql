-- A user may know the seat count before the price mix. Do not manufacture
-- a zero-gross snapshot: a saved final always supersedes this partial count.
ALTER TABLE bms_testing_shows ADD COLUMN manual_ticket_count INTEGER
  CHECK (manual_ticket_count IS NULL OR manual_ticket_count >= 0);
