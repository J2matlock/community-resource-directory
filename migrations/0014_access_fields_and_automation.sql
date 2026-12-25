ALTER TABLE listings ADD COLUMN intake_method TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(intake_method) AND json_type(intake_method) = 'array');
ALTER TABLE listings ADD COLUMN accepting_status TEXT NOT NULL DEFAULT 'unknown' CHECK (accepting_status IN ('accepting','waitlist','not_accepting','unknown'));
ALTER TABLE listings ADD COLUMN accepting_as_of TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN service_modes TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(service_modes) AND json_type(service_modes) = 'array');
ALTER TABLE listings ADD COLUMN transit_access TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN what_to_bring TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN languages TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(languages) AND json_type(languages) = 'array');
ALTER TABLE listings ADD COLUMN accessibility TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN organization_key TEXT NOT NULL DEFAULT '';
ALTER TABLE listings ADD COLUMN location_type TEXT NOT NULL DEFAULT '';

CREATE TABLE monitor_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('website','nys_socrata','oasas','hrsa','npi','local_feed','manual')),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  cadence_hours INTEGER NOT NULL DEFAULT 168,
  last_checked_at TEXT NOT NULL DEFAULT '',
  last_success_at TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT 'unknown',
  last_http_status INTEGER NOT NULL DEFAULT 0,
  last_hash TEXT NOT NULL DEFAULT '',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  error_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_monitor_domain ON monitor_sources(domain, enabled);

CREATE TABLE monitor_source_links (
  source_id INTEGER NOT NULL REFERENCES monitor_sources(id) ON DELETE CASCADE,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  link_role TEXT NOT NULL DEFAULT 'primary',
  PRIMARY KEY (source_id, listing_id)
);

CREATE TABLE monitor_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','success','partial','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL DEFAULT '',
  checked_count INTEGER NOT NULL DEFAULT 0,
  auto_applied_count INTEGER NOT NULL DEFAULT 0,
  staged_count INTEGER NOT NULL DEFAULT 0,
  discovery_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  imported_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE monitor_observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES monitor_runs(id),
  source_id INTEGER REFERENCES monitor_sources(id),
  listing_id TEXT REFERENCES listings(id),
  kind TEXT NOT NULL,
  http_status INTEGER NOT NULL DEFAULT 0,
  final_url TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE resource_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES monitor_runs(id),
  listing_id TEXT NOT NULL REFERENCES listings(id),
  proposal_type TEXT NOT NULL CHECK (proposal_type IN ('https_upgrade','field_change','closure_signal','status_change','other')),
  tier TEXT NOT NULL CHECK (tier IN ('tier1_auto','tier2_review')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','auto_applied','reverted','superseded')),
  confidence REAL NOT NULL DEFAULT 0.5,
  summary TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  base_listing_version INTEGER NOT NULL DEFAULT 1,
  applied_by TEXT NOT NULL DEFAULT '',
  applied_at TEXT NOT NULL DEFAULT '',
  reverted_at TEXT NOT NULL DEFAULT '',
  reverted_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_proposal_queue ON resource_proposals(status, tier, created_at);
CREATE INDEX idx_proposal_run ON resource_proposals(run_id);

CREATE TABLE proposal_fields (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES resource_proposals(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  old_json TEXT NOT NULL DEFAULT '',
  new_json TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  owner_conflict INTEGER NOT NULL DEFAULT 0 CHECK (owner_conflict IN (0,1))
);
CREATE INDEX idx_fields_proposal ON proposal_fields(proposal_id);

CREATE TABLE discovery_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES monitor_runs(id),
  source_kind TEXT NOT NULL,
  external_id TEXT NOT NULL DEFAULT '',
  dedup_key TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  county TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  score REAL NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL DEFAULT '{}',
  matched_listing_id TEXT REFERENCES listings(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','dismissed','duplicate')),
  reviewed_by TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_discovery_queue ON discovery_candidates(status, dedup_key);

CREATE TABLE external_resource_ids (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  matched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (source_kind, external_id)
);

CREATE TABLE field_protections (
  listing_id TEXT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  field TEXT NOT NULL,
  protected_by TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'owner_edit',
  protected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  PRIMARY KEY (listing_id, field)
);

CREATE TABLE resource_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT REFERENCES listings(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  county TEXT NOT NULL DEFAULT '',
  location_text TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0,1)),
  event_status TEXT NOT NULL DEFAULT 'draft' CHECK (event_status IN ('draft','published','cancelled')),
  approved_by TEXT NOT NULL DEFAULT '',
  approved_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  CHECK (typeof(starts_at) = 'integer' AND typeof(ends_at) = 'integer' AND typeof(expires_at) = 'integer'
    AND starts_at <= ends_at AND ends_at <= expires_at)
);
CREATE INDEX idx_public_events ON resource_events(approved, event_status, expires_at);

-- Invalidate pre-migration directory payloads, including old monitoring fields.
UPDATE site_notice SET public_revision = public_revision + 1 WHERE id = 1;
