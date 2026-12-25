// Read-only offline database snapshot loader, D1 adapter, owner protections,
// and uncapped sibling component graph for the /refresh-info workflow.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isRestrictedListing } from '../../src/lib/listing-rules.js';
import { findTown } from '../../src/lib/listing-rules.js';
import { ownerSetFields } from '../owner-edits-lib.mjs';
import { normalizeAddress, normalizeName } from '../monitor/dedup-and-score.mjs';

export const DEFAULT_LOCAL_D1_DIR = '.wrangler/state/v3/d1/miniflare-D1DatabaseObject';

const REQUIRED_0015_TABLES = [
  'categories', 'medicaid_plans', 'listings', 'listing_aliases', 'listing_history',
  'provider_requests', 'review_items', 'review_item_history', 'verification_events',
  'listing_reports', 'site_notice', 'operational_health', 'monitor_sources',
  'monitor_source_links', 'monitor_runs', 'monitor_observations', 'resource_proposals',
  'proposal_fields', 'discovery_candidates', 'external_resource_ids',
  'field_protections', 'resource_events',
];

const REQUIRED_0015_COLUMNS = {
  categories: ['name', 'slug', 'behavior_flags'],
  listings: [
    'id', 'name', 'organization', 'category', 'tags', 'phone', 'fax', 'email',
    'website', 'address', 'town', 'serves_counties', 'hours', 'eligibility',
    'age_groups', 'cost', 'medicaid_plans', 'medicaid_notes', 'description',
    'private_notes', 'status', 'review_by', 'visibility', 'last_verified',
    'last_checked_online', 'sources', 'retired', 'created_at', 'updated_at',
    'version', 'is_sensitive', 'public_id', 'last_monitored_at',
    'intake_method', 'accepting_status', 'accepting_as_of', 'service_modes',
    'transit_access', 'what_to_bring', 'languages', 'accessibility',
    'organization_key', 'location_type',
  ],
  listing_history: [
    'id', 'listing_id', 'field', 'old_value', 'new_value', 'old_json', 'new_json',
    'operation_id', 'proposal_id', 'redacted', 'changed_by', 'changed_at',
  ],
  review_items: [
    'id', 'key', 'kind', 'grp', 'title', 'detail', 'listing_id', 'source',
    'status', 'owner_note', 'sort', 'applied_at', 'version', 'workflow_state',
    'deferred_until', 'created_at', 'updated_at',
  ],
  listing_reports: [
    'id', 'listing_id', 'reason', 'disposition', 'resolved_at', 'resolved_event_id', 'created_at',
  ],
};

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function listTables(db) {
  return db.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((r) => r.name);
}

function listColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name);
}

function computeCanonicalSha256(db, tables) {
  const hash = createHash('sha256');
  for (const table of [...tables].sort()) {
    const cols = listColumns(db, table).sort();
    hash.update(`TABLE:${table}:${cols.join(',')}\n`);
    const rows = db.prepare(`SELECT ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`).all();
    const serialized = rows.map((row) => JSON.stringify(row, cols)).sort();
    for (const line of serialized) hash.update(line + '\n');
  }
  return hash.digest('hex');
}

export function findNewestLocalSqlite(dir = DEFAULT_LOCAL_D1_DIR) {
  const resolved = resolve(dir);
  if (!existsSync(resolved)) return '';
  const candidates = [];
  for (const name of readdirSync(resolved)) {
    if (!name.endsWith('.sqlite') || name === 'metadata.sqlite') continue;
    const full = join(resolved, name);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size === 0) continue;
    const wal = full + '-wal';
    const walMtime = existsSync(wal) ? lstatSync(wal).mtimeMs : 0;
    candidates.push({ full, mtimeMs: Math.max(stat.mtimeMs, walMtime) });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.full.localeCompare(b.full));
  for (const c of candidates) {
    let probe;
    try {
      probe = new DatabaseSync(c.full, { readOnly: true });
      probe.exec('PRAGMA query_only = ON;');
      const hasListings = probe.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'listings'",
      ).get();
      if (hasListings) return c.full;
    } catch { /* skip unreadable/unrelated sqlite file */ }
    finally { try { probe?.close(); } catch { /* ignore */ } }
  }
  return '';
}

/**
 * Open a read-only offline database snapshot from a SQL backup or local Wrangler SQLite.
 * @param {{ backup?: string, local?: boolean | string, localDir?: string, allowLegacySchema?: boolean }} opts
 */
export function openSnapshot(opts = {}, extra = {}) {
  const {
    backup,
    local,
    localDir = DEFAULT_LOCAL_D1_DIR,
    allowLegacySchema = false,
  } = { ...opts, ...extra };
  const hasBackup = Boolean(backup);
  const hasLocal = local === true || (typeof local === 'string' && local.trim() !== '');
  if (hasBackup === hasLocal) {
    throw new Error('Specify exactly one snapshot source: --backup <file.sql> or --local [file.sqlite].');
  }

  let db;
  let sourceType;
  let sourcePath;

  if (hasBackup) {
    sourceType = 'backup';
    sourcePath = resolve(String(backup));
    if (!existsSync(sourcePath)) throw new Error(`Backup file not found: ${backup}`);
    const info = lstatSync(sourcePath);
    if (!info.isFile() || info.size === 0) throw new Error(`Backup file is empty or invalid: ${backup}`);
    db = new DatabaseSync(':memory:');
    try {
      db.exec(readFileSync(sourcePath, 'utf8'));
    } catch (err) {
      db.close();
      throw new Error(`Failed to load SQL backup (${backup}): ${err.message}`);
    }
  } else {
    sourceType = 'local';
    if (typeof local === 'string') {
      sourcePath = resolve(local);
      if (!existsSync(sourcePath) || !lstatSync(sourcePath).isFile()) {
        throw new Error(`Local SQLite file not found: ${local}`);
      }
    } else {
      sourcePath = findNewestLocalSqlite(localDir);
      if (!sourcePath) {
        throw new Error(`No local Wrangler D1 .sqlite database found under ${localDir}. Run npm run sync:local first.`);
      }
    }
    db = new DatabaseSync(sourcePath, { readOnly: true });
    db.exec('PRAGMA query_only = ON;');
  }

  try {
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error(`Snapshot failed PRAGMA integrity_check: ${JSON.stringify(integrity)}`);
    }
    const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw new Error(`Snapshot failed PRAGMA foreign_key_check (${fkIssues.length} violation(s)).`);
    }

    const tables = listTables(db);
    const tableSet = new Set(tables);
    const columnMap = new Map(tables.map((t) => [t, new Set(listColumns(db, t))]));
    const schemaWarnings = [];

    for (const core of ['listings', 'listing_history']) {
      if (!tableSet.has(core)) throw new Error(`Snapshot missing core table "${core}".`);
    }
    for (const t of REQUIRED_0015_TABLES) {
      if (!tableSet.has(t)) {
        const msg = `Missing 0015 table: ${t}`;
        if (!allowLegacySchema) throw new Error(`Snapshot schema incomplete (${msg}). Run npm run sync:local or supply a migrated backup.`);
        schemaWarnings.push(msg);
      }
    }
    for (const [table, cols] of Object.entries(REQUIRED_0015_COLUMNS)) {
      if (!tableSet.has(table)) continue;
      const present = columnMap.get(table);
      for (const col of cols) {
        if (!present.has(col)) {
          const msg = `Missing 0015 column: ${table}.${col}`;
          if (!allowLegacySchema) throw new Error(`Snapshot schema incomplete (${msg}). Run npm run sync:local or supply a migrated backup.`);
          schemaWarnings.push(msg);
        }
      }
    }

    const snapshot_sha256 = computeCanonicalSha256(db, tables);
    return {
      db,
      sourceType,
      sourcePath,
      snapshot_sha256,
      schemaWarnings,
      tables,
      hasTable: (t) => tableSet.has(t),
      hasColumn: (t, c) => Boolean(columnMap.get(t)?.has(c)),
      close: () => { try { db.close(); } catch { /* already closed */ } },
    };
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Wrap node:sqlite DatabaseSync in a D1-compatible async interface so
 * Worker DB queries (e.g. getRecheckData, getPublicDirectory) run offline identically.
 */
export function sqliteAsD1(db) {
  function isReadOnly() {
    try { return db.prepare('PRAGMA query_only').get()?.query_only === 1; } catch { return false; }
  }
  return {
    prepare(sql) {
      const stmt = db.prepare(sql);
      let args = [];
      return {
        bind(...params) {
          args = params;
          return this;
        },
        async first(col) {
          const row = stmt.get(...args);
          if (row === undefined) return null;
          return col ? (row[col] ?? null) : { ...row };
        },
        async all() {
          return { results: stmt.all(...args).map((r) => ({ ...r })), meta: { changes: 0 } };
        },
        async run() {
          const info = stmt.run(...args);
          return { success: true, meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) } };
        },
        async raw() {
          return stmt.all(...args).map((r) => Object.values(r));
        },
      };
    },
    async batch(stmts) {
      const ro = isReadOnly();
      if (!ro) db.exec('BEGIN');
      try {
        const results = [];
        for (const s of stmts) results.push(await s.all());
        if (!ro) db.exec('COMMIT');
        return results;
      } catch (err) {
        if (!ro) try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
    },
  };
}

/**
 * Authoritative owner protection map combining listing_history (incl. new_json),
 * listings snapshot rows, and explicit field_protections overrides.
 */
export function loadOwnerProtections(db) {
  const histCols = new Set(listColumns(db, 'listing_history'));
  const hasNewJson = histCols.has('new_json');
  const history = db.prepare(
    `SELECT id, listing_id, field, new_value, ${hasNewJson ? 'new_json,' : ''} changed_by, changed_at FROM listing_history`,
  ).all().map((r) => ({ ...r }));

  const listings = new Map(
    db.prepare('SELECT * FROM listings').all().map((r) => [r.id, { ...r }]),
  );

  const fieldProtections = new Map();
  const hasProtectionsTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'field_protections'").get(),
  );
  if (hasProtectionsTable) {
    const fpCols = new Set(listColumns(db, 'field_protections'));
    const rows = db.prepare(
      `SELECT listing_id, field${fpCols.has('protected_at') ? ', protected_at' : ''} FROM field_protections`,
    ).all();
    for (const row of rows) {
      if (!fieldProtections.has(row.listing_id)) fieldProtections.set(row.listing_id, new Map());
      const value = listings.get(row.listing_id)?.[row.field];
      fieldProtections.get(row.listing_id).set(
        row.field,
        row.protected_at ? { value, at: row.protected_at } : true,
      );
    }
  }

  return ownerSetFields(history, { listings, fieldProtections });
}

const GENERIC_ORG_NAMES = new Set(['na', 'n a', 'none', 'unknown', 'independent', 'self', 'private']);
const PO_BOX_RE = /\b(?:p\.?\s*o\.?\s*box|post\s+office\s+box)\b|^box\s+\d+\b/i;
const GENERIC_ADDR_RE = /\b(?:various|multiple\s+locations|call\s+for|confidential|statewide|regional|countywide|online|virtual|telehealth|mobile|varies|home\s+visit|by\s+appointment|no\s+physical\s+address|phone\s+only)\b/i;

export function normalizeStreetWithTown(address, town = '') {
  const raw = String(address || '').trim();
  if (!raw || PO_BOX_RE.test(raw) || GENERIC_ADDR_RE.test(raw)) return '';
  if (!/\d/.test(raw)) return '';

  const resolvedTown = String(town || findTown(raw) || '').trim();
  let trimmed = raw
    .replace(/,?\s*(?:new\s+york|ny)\s+\d{5}(?:-\d{4})?\s*$/i, '')
    .replace(/,?\s*\b\d{5}(?:-\d{4})?\s*$/i, '')
    .replace(/,?\s*\b(?:new\s+york|ny)\s*$/i, '')
    .trim();

  if (resolvedTown) {
    const escapedTown = resolvedTown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    trimmed = trimmed.replace(new RegExp(`,?\\s*\\b${escapedTown}\\b\\s*$`, 'i'), '').trim();
  }

  const streetNorm = normalizeAddress(trimmed);
  const townNorm = normalizeName(resolvedTown);
  if (!streetNorm || !/\d/.test(streetNorm) || streetNorm === townNorm) return '';
  return `${streetNorm}|${townNorm}`;
}

function buildListingKeys(listing) {
  const bucketKeys = [];
  const publicKeys = [];
  const orgKey = String(listing.organization_key ?? '').trim().toLowerCase();
  if (orgKey) {
    bucketKeys.push(`orgkey:${orgKey}`);
    const digest = createHash('sha256').update(orgKey).digest('hex').slice(0, 8);
    publicKeys.push(`orgkey:${digest}`);
  }
  const orgNorm = normalizeName(listing.organization);
  if (orgNorm && orgNorm.length >= 2 && !GENERIC_ORG_NAMES.has(orgNorm)) {
    bucketKeys.push(`org:${orgNorm}`);
    publicKeys.push(`org:${orgNorm}`);
  }
  const addrKey = normalizeStreetWithTown(listing.address, listing.town);
  if (addrKey) {
    bucketKeys.push(`addr:${addrKey}`);
    publicKeys.push(`addr:${addrKey}`);
  }
  return { bucketKeys, publicKeys };
}

export function siblingKeysForListing(listing) {
  return buildListingKeys(listing).publicKeys;
}

/**
 * Build an uncapped connected-components graph of active non-restricted listings
 * sharing organization_key, normalized organization, or normalized street address + town.
 */
export function buildSiblingGraph(listings) {
  const eligible = listings.filter((l) => l && !l.retired && !isRestrictedListing(l));
  const byId = new Map(eligible.map((l) => [l.id, l]));
  const parent = new Map(eligible.map((l) => [l.id, l.id]));
  const keysById = new Map();

  function find(x) {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  function union(a, b) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  }

  const buckets = new Map();
  for (const l of eligible) {
    const { bucketKeys, publicKeys } = buildListingKeys(l);
    keysById.set(l.id, publicKeys);
    for (const k of bucketKeys) {
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(l.id);
    }
  }

  for (const ids of buckets.values()) {
    for (let i = 1; i < ids.length; i++) union(ids[0], ids[i]);
  }

  const components = new Map();
  for (const l of eligible) {
    const root = find(l.id);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(l);
  }

  const groups = [];
  const groupByListingId = new Map();

  for (const members of components.values()) {
    members.sort((a, b) => a.id.localeCompare(b.id));
    const memberIds = members.map((m) => m.id);
    const matchKeys = [...new Set(members.flatMap((m) => keysById.get(m.id) || []))].sort();
    const groupId = memberIds[0];
    const group = { groupId, memberIds, members, matchKeys };
    groups.push(group);
    for (const id of memberIds) groupByListingId.set(id, group);
  }

  groups.sort((a, b) => a.groupId.localeCompare(b.groupId));
  const multiGroups = groups.filter((g) => g.memberIds.length > 1);

  return {
    groups,
    multiGroups,
    groupByListingId,
    groupOf: (id) => groupByListingId.get(id) ?? null,
    siblingsOf: (id) => (groupByListingId.get(id)?.members ?? []).filter((m) => m.id !== id),
    keysOf: (id) => keysById.get(id) ?? [],
  };
}
