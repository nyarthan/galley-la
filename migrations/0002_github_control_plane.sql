PRAGMA foreign_keys = ON;

CREATE TABLE github_installations (
  github_installation_id INTEGER PRIMARY KEY,
  github_account_id INTEGER NOT NULL,
  account_login TEXT NOT NULL,
  account_type TEXT NOT NULL CHECK (account_type IN ('Organization', 'User')),
  repository_selection TEXT NOT NULL CHECK (repository_selection IN ('all', 'selected')),
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'deleted')),
  permissions_json TEXT NOT NULL,
  events_json TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  suspended_at TEXT,
  deleted_at TEXT,
  last_reconciled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX github_installations_status
  ON github_installations (status);

ALTER TABLE repositories ADD COLUMN full_name TEXT;
ALTER TABLE repositories ADD COLUMN default_branch TEXT;
ALTER TABLE repositories ADD COLUMN is_private INTEGER NOT NULL DEFAULT 1
  CHECK (is_private IN (0, 1));
ALTER TABLE repositories ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0
  CHECK (is_archived IN (0, 1));
ALTER TABLE repositories ADD COLUMN removed_at TEXT;

CREATE UNIQUE INDEX repositories_full_name
  ON repositories (full_name)
  WHERE full_name IS NOT NULL;

CREATE INDEX repositories_installation
  ON repositories (github_installation_id, enabled, is_archived);

CREATE TABLE github_webhook_deliveries (
  delivery_id TEXT PRIMARY KEY,
  event_name TEXT NOT NULL,
  action TEXT,
  github_installation_id INTEGER,
  payload_object_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL
    CHECK (status IN ('queued', 'processing', 'processed', 'ignored', 'failed')),
  processing_attempts INTEGER NOT NULL DEFAULT 0 CHECK (processing_attempts >= 0),
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  processed_at TEXT,
  last_error TEXT
);

CREATE INDEX github_webhook_deliveries_status_received
  ON github_webhook_deliveries (status, received_at);
