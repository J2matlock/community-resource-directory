CREATE INDEX IF NOT EXISTS idx_listings_public_nocase ON listings(visibility, retired, name COLLATE NOCASE, id);
CREATE INDEX IF NOT EXISTS idx_history_listing_field_time ON listing_history(listing_id, field, changed_at);

CREATE TABLE listing_reports_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id),
  reason TEXT NOT NULL CHECK (reason IN ('phone','closed','full','hours_wrong','appointment_required','insurance_wrong','cost_wrong','website_broken')),
  disposition TEXT NOT NULL DEFAULT 'open' CHECK (disposition IN ('open','confirmed_fixed','confirmed_accurate','unconfirmed','callback','duplicate','not_applicable')),
  resolved_at TEXT NOT NULL DEFAULT '',
  resolved_event_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

-- Only the first subsequent verification closed a legacy report. Compare
-- instants even when one source omitted fractional seconds.
INSERT INTO listing_reports_new (id, listing_id, reason, created_at, disposition, resolved_at)
SELECT r.id, r.listing_id, r.reason, r.created_at,
       CASE WHEN h.id IS NULL THEN 'open' ELSE 'confirmed_accurate' END,
       COALESCE(h.changed_at, '')
FROM listing_reports r
LEFT JOIN listing_history h ON h.id = (
  SELECT v.id FROM listing_history v
  WHERE v.listing_id = r.listing_id AND v.field = 'last_verified'
    AND julianday(v.changed_at) > julianday(r.created_at)
  ORDER BY julianday(v.changed_at), v.id LIMIT 1
)
WHERE EXISTS (SELECT 1 FROM listings l WHERE l.id = r.listing_id);
DROP TABLE listing_reports;
ALTER TABLE listing_reports_new RENAME TO listing_reports;
CREATE INDEX idx_listing_reports_listing ON listing_reports(listing_id, created_at);
CREATE INDEX idx_reports_created_listing ON listing_reports(created_at, listing_id, disposition);

CREATE TABLE verification_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  listing_id TEXT NOT NULL REFERENCES listings(id),
  operation_id TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL CHECK (method IN ('phone','email','in_person','online','call_session')),
  outcome TEXT NOT NULL CHECK (outcome IN ('confirmed','changed','no_answer','left_message','callback','closed','online_checked')),
  callback_on TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  resolved_reports INTEGER NOT NULL DEFAULT 0,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_op_id ON verification_events(operation_id) WHERE operation_id != '';
CREATE INDEX IF NOT EXISTS idx_verification_listing_time ON verification_events(listing_id, created_at);

ALTER TABLE review_items ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);
ALTER TABLE review_items ADD COLUMN workflow_state TEXT NOT NULL DEFAULT 'open' CHECK (workflow_state IN ('open','answered','deferred','completed'));
ALTER TABLE review_items ADD COLUMN deferred_until TEXT NOT NULL DEFAULT '';
UPDATE review_items SET workflow_state = CASE WHEN applied_at != '' THEN 'completed'
  WHEN status = 'later' THEN 'deferred' WHEN status != 'open' THEN 'answered' ELSE 'open' END;

CREATE TABLE review_item_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  review_item_id INTEGER NOT NULL REFERENCES review_items(id),
  old_status TEXT NOT NULL,
  new_status TEXT NOT NULL,
  old_workflow_state TEXT NOT NULL,
  new_workflow_state TEXT NOT NULL,
  old_note TEXT NOT NULL,
  new_note TEXT NOT NULL,
  actor TEXT NOT NULL,
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
CREATE INDEX idx_review_listing_status_sort ON review_items(listing_id, workflow_state, status, sort, id);
CREATE INDEX idx_review_history_item ON review_item_history(review_item_id, changed_at);

CREATE TABLE barrier_daily_totals (
  day TEXT NOT NULL,
  county TEXT NOT NULL,
  barrier TEXT NOT NULL,
  report_count INTEGER NOT NULL CHECK (report_count >= 0),
  PRIMARY KEY (day, county, barrier)
);
CREATE TABLE barrier_daily_meta (
  day TEXT PRIMARY KEY,
  submission_count INTEGER NOT NULL CHECK (submission_count >= 0),
  aggregated_at TEXT NOT NULL
);
