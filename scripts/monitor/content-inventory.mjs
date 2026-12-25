import { isHttpUrl, isRestrictedListing } from '../../src/lib/listing-rules.js';
import { legacyNeutralId } from '../../src/lib/neutral-id.js';
import { normalizeDomain, safeRecord } from './dedup-and-score.mjs';
import { sha256 } from './safe-fetch.mjs';

export function activeListing(row) {
  return row && typeof row.id === 'string' && row.id && (!row.visibility || row.visibility === 'Public')
    && [undefined, null, false, 0, '0', 'false', ''].includes(row.retired);
}

// The public API replaces a sensitive listing's original ID. Older help cards
// may still have that ID. Resolve it in memory only, never print either ID.
export function helpResolver(listings) {
  const ids = new Map();
  for (const listing of listings.filter(activeListing)) {
    ids.set(listing.id, listing);
    if (listing.public_id) ids.set(listing.public_id, listing);
    if (isRestrictedListing(listing)) ids.set(legacyNeutralId(listing.id), listing);
  }
  return org => {
    const ref = org.public_id || org.listing_id;
    const listing = ids.get(ref) || (typeof ref === 'string' && ref && ids.get(legacyNeutralId(ref)));
    const sensitiveId = isRestrictedListing({ description: String(ref || '').replace(/[-_]/g, ' ') });
    return { ref, listing, restricted: isRestrictedListing(org) || sensitiveId || Boolean(listing && isRestrictedListing(listing)) };
  };
}

export const helpOrganizations = help => [...(help?.orgs || []), ...(help?.no_online_page || [])];

export function contentInventory({ help, facts, listings = [] } = {}) {
  const resolve = helpResolver(listings);
  const inventory = new Map();
  function add(content_kind, item, field, listing) {
    const raw = item[field];
    if (typeof raw !== 'string' || !raw.trim()) return;
    const url = raw.trim().split('#')[0];
    const content_id = typeof item.id === 'string' && /^[a-z0-9_-]{1,100}$/i.test(item.id)
      && safeRecord({ id: item.id }) ? item.id : '';
    const source_key = content_kind + ':' + sha256([item.id || '', field, url].join('|'));
    const row = { content_kind, content_id, field, url, source_key };
    if (listing?.website) row.expected_domain = normalizeDomain(listing.website);
    if (isHttpUrl(url) && url.length <= 500 && safeRecord(row)) inventory.set(source_key, row);
  }
  for (const org of helpOrganizations(help)) {
    const { listing, restricted } = resolve(org);
    if (restricted) continue;
    for (const key of ['donate_url', 'volunteer_url', 'wishlist_url']) add('help', org, key, listing);
  }
  for (const fact of facts?.facts || []) {
    if (!isRestrictedListing(fact)) add('facts', fact, 'source_url');
  }
  return [...inventory.values()];
}
