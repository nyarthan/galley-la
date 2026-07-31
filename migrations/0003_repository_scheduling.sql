ALTER TABLE repositories ADD COLUMN schedule_interval_minutes INTEGER NOT NULL DEFAULT 60
  CHECK (schedule_interval_minutes >= 15);
ALTER TABLE repositories ADD COLUMN next_run_at TEXT;
ALTER TABLE repositories ADD COLUMN last_scheduled_at TEXT;

UPDATE repositories
SET next_run_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+60 minutes')
WHERE enabled = 1 AND is_archived = 0 AND next_run_at IS NULL;

CREATE INDEX repositories_due_schedule
  ON repositories (enabled, is_archived, next_run_at);
