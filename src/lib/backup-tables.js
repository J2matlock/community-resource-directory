// Shared by the online backup job and offline recovery tools.
export const BACKUP_FORMAT = 'southern-adk-help-backup';
export const BACKUP_VERSION = 2;
export const SCHEMA_VERSION = '0015';
export const BACKUP_TABLES = [
  'categories', 'medicaid_plans', 'listings', 'listing_aliases', 'listing_history',
  'provider_requests', 'barrier_reports', 'help_suggestions', 'review_items',
  'review_item_history', 'verification_events', 'listing_reports',
  'barrier_daily_totals', 'barrier_daily_meta', 'site_notice', 'operational_health',
  'monitor_sources', 'monitor_source_links', 'monitor_runs', 'monitor_observations',
  'resource_proposals', 'proposal_fields', 'discovery_candidates', 'external_resource_ids',
  'field_protections', 'resource_events',
];
export const RESTORE_DELETE_ORDER = [...BACKUP_TABLES].reverse();
export const SINGLETON_TABLES = new Set(['site_notice']);
