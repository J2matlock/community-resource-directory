// Public queries (rule 4). These select only public columns and exclude
// Internal and retired listings in SQL. Never add private_notes, visibility
// or retired to this file, and never filter private data in the browser.

import { COUNTIES, AGE_GROUPS, COSTS, PUBLIC_FIELDS, JSON_COLUMNS, classifySensitiveListing, isHttpUrl } from '../lib/listing-rules.js';
import { legacyNeutralId } from '../lib/neutral-id.js';
import { cleanSources, decodeURIComponentSafe, safeEventContent, unsafeStoredText } from '../validate.js';
import { REGION } from '../region.js';

const PUBLIC_COLUMNS = [...PUBLIC_FIELDS];

const PUBLIC_EVENTS_SQL = `
  SELECT e.id, e.listing_id, e.title, e.summary, e.county, e.location_text, e.url,
         e.starts_at, e.ends_at, e.expires_at
  FROM resource_events e LEFT JOIN listings l ON l.id = e.listing_id
  WHERE e.approved = 1 AND e.event_status = 'published' AND e.ends_at > unixepoch() AND e.expires_at > unixepoch()
    AND (e.listing_id IS NULL OR (l.visibility = 'Public' AND l.retired = 0 AND l.is_sensitive = 0))
  ORDER BY e.starts_at, e.id`;

// Only used to classify rows. The public projection omits this metadata.
const CATEGORY_FLAGS = '(SELECT behavior_flags FROM categories WHERE name = listings.category) AS behavior_flags';
const PUBLIC_LISTINGS_SQL = `
  SELECT ${PUBLIC_COLUMNS.join(', ')}, ${CATEGORY_FLAGS}
  FROM listings
  WHERE visibility = 'Public' AND retired = 0
  ORDER BY name COLLATE NOCASE`;

export async function getPublicDirectory(db) {
  // Only names used by at least one public listing, so a category or plan
  // that exists only for Internal or retired listings stays private too.
  const [listings, categories, plans, events] = await db.batch([
    db.prepare(PUBLIC_LISTINGS_SQL),
    db.prepare('SELECT name FROM categories ORDER BY name COLLATE NOCASE'),
    db.prepare('SELECT name FROM medicaid_plans ORDER BY name COLLATE NOCASE'),
    db.prepare(PUBLIC_EVENTS_SQL),
  ]);
  // Check the original records before replacing sensitive IDs with aliases.
  const eligible = new Set(listings.results.filter((l) => !classifySensitiveListing(l)).map((l) => l.id));
  const rows = listings.results.map(parsePublicRow);
  const usedCategories = new Set(rows.map((r) => r.category));
  const usedPlans = new Set(rows.flatMap((r) => r.medicaid_plans));
  return {
    listings: rows,
    events: events.results.filter((e) => (e.listing_id === null || eligible.has(e.listing_id)) && safeEventContent(e)),
    categories: categories.results.map((r) => r.name).filter((name) => usedCategories.has(name)),
    medicaid_plans: plans.results.map((r) => r.name).filter((name) => usedPlans.has(name)),
    counties: COUNTIES,
    age_groups: AGE_GROUPS,
    costs: COSTS,
    // Town → county, so a search for a town ("hudson falls") puts nearby help
    // first. Public place names only.
    towns: REGION.townCounty,
  };
}

// A list column that isn't a valid list (say, after a hand-made database fix)
// reads as empty, so one bad row can't take the whole directory down.
export function parseList(text) {
  try {
    const v = JSON.parse(text || '[]');
    if (Array.isArray(v)) return v;
  } catch { /* logged below */ }
  console.warn('ERR_DB');
  return [];
}

function publicIdentity(row) {
  const is_sensitive = classifySensitiveListing(row);
  const public_id = row.public_id || (is_sensitive ? legacyNeutralId(row.id) : '');
  return { id: is_sensitive ? public_id : row.id, is_sensitive, public_id };
}

const MAP_HOSTS = /(^|\.)(maps\.google\.[a-z.]+|google\.[a-z.]+|goo\.gl|g\.co|maps\.app\.goo\.gl|openstreetmap\.org|waze\.com|bing\.com|mapquest\.com|apple\.com|here\.com)$/i;
const STREET_WORDS = /\b\d{1,5}\s+([a-z]+\s+){1,3}(st|street|ave|avenue|rd|road|dr|drive|ln|lane|blvd|boulevard|way|pl|place|ct|court|hwy|route|rte)\b/i;

function hostOf(url) {
  try {
    return isHttpUrl(url) ? new URL(url).hostname.replace(/^www\./, '').toLowerCase() : '';
  } catch {
    return '';
  }
}

function isAllowedSensitiveSource(source, website) {
  const h = hostOf(source.url);
  const own = hostOf(website);
  const ownSite = Boolean(own && (h === own || h.endsWith(`.${own}`)));
  const gov = /(\.gov|\.ny\.us)$/.test(h);
  if (!ownSite && !gov) return false;
  if (MAP_HOSTS.test(h) || /[?&]q=/i.test(decodeURIComponentSafe(source.url))) return false;
  const text = `${source.label} ${decodeURIComponentSafe(source.url).replace(/[-_+/?&=.#]+/g, ' ')}`;
  return !unsafeStoredText(`${source.label} ${source.url}`, { dv: true }) && !STREET_WORDS.test(text);
}

function parsePublicRow(row) {
  const identity = publicIdentity(row);
  const out = {};
  for (const col of PUBLIC_COLUMNS) {
    if (col === 'website' && !isHttpUrl(row.website)) {
      out.website = '';
    } else if (col === 'sources') {
      // Clean separately so a malformed element cannot hide valid sources.
      out.sources = parseList(row.sources)
        .flatMap((source) => cleanSources([source], { dv: identity.is_sensitive, website: row.website }))
        .filter((source) => !identity.is_sensitive || isAllowedSensitiveSource(source, row.website))
        .slice(0, 3);
    } else if (JSON_COLUMNS.includes(col)) {
      out[col] = parseList(row[col]).filter((item) => typeof item === 'string');
    } else {
      out[col] = row[col] ?? '';
    }
  }
  return Object.assign(out, identity);
}

export { PUBLIC_COLUMNS };

const IDENTITY_COLUMNS = 'id, public_id, is_sensitive, category, name, organization, tags, description, eligibility, transit_access, what_to_bring, accessibility';
const PUBLIC_FILTER = "visibility = 'Public' AND retired = 0";

// Only the form handlers need the database key. Never serialize this row.
async function resolveRow(db, id, columns) {
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id)) return null;
  const row = await db.prepare(`SELECT ${columns}, ${CATEGORY_FLAGS} FROM listings WHERE ${PUBLIC_FILTER}
    AND (id = ? OR public_id = ? OR id = (SELECT listing_id FROM listing_aliases WHERE alias_id = ?))`)
    .bind(id, id, id).first();
  if (row) return row.id === id && classifySensitiveListing(row) ? null : row;
  // Before the first owner save there may be no persisted alias yet.
  if (!/^h-[a-z0-9]{1,7}$/.test(id)) return null;
  const { results } = await db.prepare(`SELECT ${IDENTITY_COLUMNS}, ${CATEGORY_FLAGS} FROM listings WHERE ${PUBLIC_FILTER}`).all();
  const match = results.find((r) => legacyNeutralId(r.id) === id && classifySensitiveListing(r));
  if (!match) return null;
  return db.prepare(`SELECT ${columns}, ${CATEGORY_FLAGS} FROM listings WHERE id = ? AND ${PUBLIC_FILTER}`).bind(match.id).first();
}

export async function getPublicListingByAnyId(db, id) {
  const row = await resolveRow(db, id, PUBLIC_COLUMNS.join(', '));
  return row ? parsePublicRow(row) : null;
}

export { getPublicListingByAnyId as getPublicListing };

export async function getPublicListingIds(db) {
  const { results } = await db.prepare(`SELECT ${IDENTITY_COLUMNS}, ${CATEGORY_FLAGS} FROM listings WHERE ${PUBLIC_FILTER} ORDER BY id`).all();
  return results.map(publicIdentity);
}

export async function resolvePublicTarget(db, id) {
  const row = await resolveRow(db, id, IDENTITY_COLUMNS);
  return row ? { id: row.id, is_sensitive: classifySensitiveListing(row) } : null;
}
