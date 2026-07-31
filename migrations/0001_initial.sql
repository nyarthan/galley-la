PRAGMA foreign_keys = ON;

CREATE TABLE repositories (
  github_repository_id INTEGER PRIMARY KEY,
  github_installation_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  container_class TEXT NOT NULL DEFAULT 'normal'
    CHECK (container_class IN ('normal', 'heavy')),
  schedule_cron TEXT,
  cache_snapshot TEXT,
  last_successful_run_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX repositories_enabled_schedule
  ON repositories (enabled, schedule_cron);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  github_repository_id INTEGER NOT NULL
    REFERENCES repositories (github_repository_id) ON DELETE CASCADE,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
  dry_run INTEGER NOT NULL CHECK (dry_run IN (0, 1)),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  idempotency_key TEXT UNIQUE,
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX runs_repository_requested
  ON runs (github_repository_id, requested_at DESC);

CREATE UNIQUE INDEX runs_one_active_per_repository
  ON runs (github_repository_id)
  WHERE status IN ('pending', 'running');

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL CHECK (attempt_number > 0),
  previous_attempt_id TEXT REFERENCES attempts (id),
  container_class TEXT NOT NULL
    CHECK (container_class IN ('normal', 'heavy')),
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
  started_at TEXT,
  finished_at TEXT,
  exit_code INTEGER,
  failure_category TEXT,
  failure_detail TEXT,
  log_object_key TEXT,
  cache_restore_status TEXT NOT NULL DEFAULT 'not_attempted'
    CHECK (cache_restore_status IN ('not_attempted', 'succeeded', 'failed')),
  cache_backup_status TEXT NOT NULL DEFAULT 'not_attempted'
    CHECK (cache_backup_status IN ('not_attempted', 'succeeded', 'failed')),
  UNIQUE (run_id, attempt_number)
);

CREATE INDEX attempts_run
  ON attempts (run_id, attempt_number);

CREATE TABLE workflow_instances (
  workflow_instance_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE REFERENCES runs (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
