// Matching rules for scripts/npi-check.mjs: is a dental or eye care listing a
// real, current practice in the federal NPI Registry (NPPES)?
// Pure functions only (no file or network access), so they are easy to test.
// The registry only shows that a provider exists and where it says it works.
// It says nothing about which insurance an office takes.

import { addRow, distinctiveTokens, matchListing, newIndex, normStreet, parseListingAddress, phone10 } from './mco-match.mjs';

const KIND_WORDS = {
  dental: /dentist|dental|orthodont|periodont|endodont|prosthodont|oral and maxillofacial/i,
  eye: /optomet|ophthalm|optician|\beye\b|vision|retina/i,
  clinic: /clinic\/center|federally qualified|hospital|rural health|community health/i,
};

// Which kinds of care the registry lists for a provider ('dental', 'eye', 'clinic').
export function npiKinds(taxonomies) {
  const kinds = new Set();
  for (const t of taxonomies ?? []) {
    const text = `${t.desc ?? ''} ${t.taxonomy_group ?? ''}`;
    for (const [kind, re] of Object.entries(KIND_WORDS)) if (re.test(text)) kinds.add(kind);
  }
  return kinds;
}

// Does the registry's kind of care fit the listing's category?
// 'yes' | 'no' | 'unclear' (a clinic or hospital could provide either).
export function typeFits(category, kinds) {
  const want = category === 'Dental' ? 'dental' : 'eye';
  if (kinds.has(want)) return 'yes';
  if (kinds.has('clinic')) return 'unclear';
  return kinds.size ? 'no' : 'unclear';
}

// One registry result can give several rows (one per practice location).
// All rows use kind 'any' so one index serves dental and eye listings.
export function resultRows(result) {
  const basic = result.basic ?? {};
  const isOrg = result.enumeration_type === 'NPI-2';
  const orgNames = [basic.organization_name, ...(result.other_names ?? []).map((n) => n.organization_name)].filter(Boolean);
  const locations = (result.addresses ?? []).filter((a) => a.address_purpose === 'LOCATION' && a.address_1);
  const meta = {
    number: String(result.number ?? ''), type: isOrg ? 'organization' : 'person', lastUpdated: basic.last_updated ?? '',
    kinds: npiKinds(result.taxonomies), name: isOrg ? orgNames[0] ?? '' : '',
  };
  const rows = [];
  for (const a of locations) {
    const row = {
      kind: 'any', address: a.address_1, city: a.city, zip: String(a.postal_code ?? '').slice(0, 5), county: '', phone: phone10(a.telephone_number),
      siteName: '', last: isOrg ? '' : basic.last_name ?? '', first: isOrg ? '' : basic.first_name ?? '', specialty: '', planName: '', medicaid: false, source: 'npi',
    };
    if (isOrg) for (const n of orgNames) rows.push({ ...row, siteName: n });
    else rows.push(row);
  }
  return { rows, meta };
}

export function newNpiStore() {
  return { index: newIndex(), metas: new Map(), seen: new Set() };
}

// Add one result from the registry. The same number is only added once.
export function addResult(store, result) {
  const { rows, meta } = resultRows(result);
  if (!meta.number || store.seen.has(meta.number)) return;
  store.seen.add(meta.number);
  for (const row of rows) {
    addRow(store.index, row);
    const street = normStreet(row.address);
    const key = `any|${street.key}|${row.zip}`;
    if (!store.metas.has(key)) store.metas.set(key, new Map());
    store.metas.get(key).set(meta.number, meta);
  }
}

const yearsBetween = (iso, today) => (Date.parse(today) - Date.parse(iso)) / (365.25 * 24 * 3600 * 1000);

// Result for one listing:
//   status: 'Found' | 'Found, different kind of care' | 'Possible: check by hand' | 'Not found'
//   level:  the match level from scripts/mco-match.mjs ('exact' = address and phone)
export function classifyListing(listing, store, today = new Date().toLocaleDateString('en-CA')) {
  // Counties are not in the registry, so skip the county filter on name matches.
  let m = matchListing({ ...listing, counties: [] }, store.index, 'any');
  // Same phone, same street number and ZIP, but the street is written differently
  // ("1758 Route 9" and "1758 Route 9 Parkwood Plaza"): count it as an address match.
  if (m.level === 'phone') {
    const la = parseListingAddress(listing.address, listing.town);
    const same = m.candidates.filter((c) => c.reason.startsWith('same phone') && la.street.num && c.office.streetKey.split(' ')[0] === la.street.num && la.zip && c.office.zip === la.zip);
    if (same.length) m = { level: 'address', offices: same.map((c) => c.office), candidates: [], note: 'Phone matches; the registry writes the street differently.' };
  }
  const out = { level: m.level, note: m.note.replace(/state data/g, 'registry'), status: 'Not found', npis: [], orgNames: [], people: 0, fits: 'unclear', address: '', newest: '', stale: false, candidates: [] };
  const describe = (o) => {
    const metas = [...(store.metas.get(o.key)?.values() ?? [])];
    return { address: [...o.address.keys()][0] ?? '', zip: o.zip, metas };
  };
  if (m.level === 'exact' || m.level === 'address') {
    const details = m.offices.map(describe);
    const metas = details.flatMap((d) => d.metas);
    const kinds = new Set(metas.flatMap((x) => [...x.kinds]));
    out.fits = typeFits(listing.category, kinds);
    out.status = out.fits === 'no' ? 'Found, different kind of care' : 'Found';
    out.npis = metas.map((x) => x.number);
    out.orgNames = [...new Set(metas.filter((x) => x.type === 'organization').map((x) => x.name).filter(Boolean))];
    out.people = metas.filter((x) => x.type === 'person').length;
    out.address = details[0]?.address ?? '';
    out.newest = metas.map((x) => x.lastUpdated).filter(Boolean).sort().pop() ?? '';
    out.stale = Boolean(out.newest) && yearsBetween(out.newest, today) > 8;
  } else if (m.candidates.length) {
    out.status = 'Possible: check by hand';
    out.candidates = m.candidates.map((c) => ({ reason: c.reason, address: [...c.office.address.keys()][0] ?? '', city: c.office.city, zip: c.office.zip }));
  }
  return out;
}

// Search words for a name-based lookup when the address did not match:
// the listing's most distinctive words, longest first.
// When nothing is distinctive (a name that is only a town and generic words), use its first words.
export function nameSearchWords(listing, max = 2) {
  const la = String(listing.town ?? '');
  const words = [...distinctiveTokens(listing.name, [la])].sort((a, b) => b.length - a.length).slice(0, max);
  if (words.length) return words;
  return String(listing.name ?? '').replace(/\([^)]*\)/g, ' ').toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3).slice(0, 1);
}

// "Dr. Shawn M. Allen, DDS" and "Jay K. Wasserman, DDS (Queensbury)" name a person.
export function looksLikePerson(name) {
  return /\b(DDS|DMD|OD|MD|DO)\b|^Dr\.?\s/i.test(String(name ?? ''));
}
