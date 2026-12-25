import { REGION } from '../../../src/region.js';
import { isRestrictedListing } from '../../../src/lib/listing-rules.js';
import { publicText, sha256 } from '../safe-fetch.mjs';
import { candidate, safeRecord } from '../dedup-and-score.mjs';

const endpoint = 'https://npiregistry.cms.hhs.gov/api/';
// Seed searches even when a county has no listings yet. Supplement from the snapshot.
const hubs = { '12801': 'Warren', '12804': 'Warren', '12839': 'Washington', '12828': 'Washington',
  '12866': 'Saratoga', '12020': 'Saratoga', '12065': 'Saratoga' };

export function normalizeNpi(r, region = REGION, zips = hubs) {
  if (!safeRecord(r) || r.enumeration_type !== 'NPI-2' || (r.basic?.status && r.basic.status !== 'A')) return;
  if (!Array.isArray(r.addresses) || !Array.isArray(r.taxonomies)) return;
  const location = r.addresses.find(a => a?.address_purpose === 'LOCATION');
  const name = r.basic?.organization_name;
  if (!name || !location || /cosmetic|med ?spa|aesthetics|boutique|orthodontics|plastic surgery/i.test(name)) return;
  const zip = String(location.postal_code ?? '').slice(0, 5);
  const town = Object.entries(region.townCounty || {}).find(([t]) => t.toUpperCase() === String(location.city).toUpperCase());
  const county = location.county || town?.[1] || zips[zip];
  const types = r.taxonomies.map(t => t?.code + ' ' + t?.desc).join(' ');
  const community = /community|public health|rural health|federally qualified|fqhc|261QF0400X|261QR1300X|251S00000X/i;
  if (!community.test(types + ' ' + name) && !/nonprofit|free clinic|family health|health center|county|health network/i.test(name)) return;
  let category;
  if (/dent(al|ist)|1223|261QD/i.test(types)) category = 'Dental';
  else if (/behavioral|mental health|psychiatr|251S00000X|261QM0801X/i.test(types)) category = 'Mental Health';
  else if (/clinic|health center|261Q|fqhc/i.test(types)) category = 'Medical';
  else return;
  return candidate({ source_kind: 'npi', external_id: r.number, name, category, county, state: location.state,
    phone: location.telephone_number, website: r.basic.website, town: location.city,
    address: [location.address_1, location.address_2, location.city, zip].filter(Boolean).join(', '),
    payload: { taxonomies: r.taxonomies.map(t => t?.code).filter(Boolean) } }, region);
}

export async function npiExpanded({ region = REGION, listings = [], zips, onError, onSuccess, maxPages = 6, ...options } = {}) {
  const state = (region.stateCode || region.state || 'NY').toUpperCase();
  const areas = { ...(zips || region.zips || (state === 'NY' ? hubs : {})) };
  if (!zips) for (const l of listings) {
    if (isRestrictedListing(l)) continue;
    const zip = String(l.address || '').match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1];
    const county = region.townCounty?.[l.town];
    if (county && zip) areas[zip] = county;
  }
  const records = new Map();
  let checked = false, failure, completed = false;
  for (const [postal_code, county] of Object.entries(areas)) {
    if (!/^\d{5}$/.test(postal_code) || !region.counties.includes(county)) continue;
    checked = true;
    try {
      const seen = new Set();
      const cap = Math.min(6, maxPages);
      for (let n = 0; n < cap; n++) {
        const skip = n * 200;
        const query = new URLSearchParams({ version: '2.1', state, postal_code,
          enumeration_type: 'NPI-2', address_purpose: 'LOCATION', limit: '200', skip });
        const page = JSON.parse(await publicText(endpoint + '?' + query, { intervalMs: 1200, ...options }));
        if (page.Errors || !Array.isArray(page.results)) throw new Error('Invalid NPPES response');
        const key = sha256(JSON.stringify(page.results.map(r => r?.number || r)));
        if (seen.has(key)) throw new Error('Repeated NPPES page');
        seen.add(key);
        for (const r of page.results) {
          const item = normalizeNpi(r, region, areas);
          if (item) records.set(item.external_id, item);
        }
        if (page.results.length < 200) { completed = true; break; }
        if (n + 1 >= cap) throw new Error('NPPES page limit reached');
      }
    } catch (err) {
      failure = err; // Other ZIPs remain independently checkable.
    }
  }
  if (failure) {
    if (!onError && !completed) throw failure;
    onError?.(endpoint);
  } else if (checked) onSuccess?.(endpoint);
  return [...records.values()];
}
