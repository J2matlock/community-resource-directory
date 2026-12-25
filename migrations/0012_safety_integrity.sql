ALTER TABLE listings ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE listings ADD COLUMN is_sensitive INTEGER NOT NULL DEFAULT 0 CHECK (is_sensitive IN (0, 1));
ALTER TABLE listings ADD COLUMN public_id TEXT;
ALTER TABLE listings ADD COLUMN last_monitored_at TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_public_id ON listings(public_id) WHERE public_id IS NOT NULL AND public_id != '';

ALTER TABLE provider_requests ADD COLUMN resolved_history_at TEXT NOT NULL DEFAULT '';
ALTER TABLE site_notice ADD COLUMN public_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE site_notice ADD COLUMN cache_generation TEXT NOT NULL DEFAULT 'gen1';

ALTER TABLE listing_history ADD COLUMN old_json TEXT NOT NULL DEFAULT '';
ALTER TABLE listing_history ADD COLUMN new_json TEXT NOT NULL DEFAULT '';
ALTER TABLE listing_history ADD COLUMN operation_id TEXT NOT NULL DEFAULT '';
ALTER TABLE listing_history ADD COLUMN proposal_id INTEGER;
ALTER TABLE listing_history ADD COLUMN redacted INTEGER NOT NULL DEFAULT 0 CHECK (redacted IN (0, 1));

CREATE TABLE IF NOT EXISTS listing_aliases (
  alias_id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL REFERENCES listings(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_listing_aliases_listing ON listing_aliases(listing_id);

CREATE TABLE IF NOT EXISTS operational_health (
  job_name TEXT PRIMARY KEY,
  last_started_at TEXT NOT NULL DEFAULT '',
  last_success_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown',
  error_code TEXT NOT NULL DEFAULT '',
  processed_count INTEGER NOT NULL DEFAULT 0,
  output_bytes INTEGER NOT NULL DEFAULT 0,
  schema_version TEXT NOT NULL DEFAULT '',
  details_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT ''
);

UPDATE listings SET is_sensitive = 1 WHERE category = 'Domestic Violence';
