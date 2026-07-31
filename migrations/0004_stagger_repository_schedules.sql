UPDATE repositories
SET next_run_at = strftime(
  '%Y-%m-%dT%H:%M:%fZ',
  'now',
  '+' || (1 + (github_repository_id % 60)) || ' minutes'
)
WHERE enabled = 1 AND is_archived = 0 AND last_scheduled_at IS NULL;

CREATE UNIQUE INDEX runs_one_global_active
  ON runs ((1))
  WHERE status IN ('pending', 'running');
