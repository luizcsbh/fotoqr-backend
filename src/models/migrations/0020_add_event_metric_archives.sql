CREATE TABLE IF NOT EXISTS event_metric_archives (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source_event_id INTEGER NOT NULL UNIQUE,
  event_title VARCHAR(255) NOT NULL,
  event_date TIMESTAMPTZ,
  category VARCHAR(100),
  metrics JSONB NOT NULL,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS event_metric_archives_org_archived_idx
  ON event_metric_archives(organization_id, archived_at);
