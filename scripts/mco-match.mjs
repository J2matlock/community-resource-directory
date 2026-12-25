// Matching and cleaning rules for scripts/mco-check.mjs.
// Pure functions only (no file or network access), so they are easy to test.
// "Office" means one practice at a street address that the state's Provider Network Data
// lists for dental or eye care. "Plan" means one of the four Medicaid managed
// care plans that serve our counties.

// Fail closed for file inputs as well as D1. Legacy cache entries expire immediately.
export const publicActive = (row) => row.visibility === 'Public' && [0, '0', false].includes(row.retired);
export function cacheFresh(entry, now = Date.now()) {
  const age = now - Date.parse(entry?.cached_at);
  return age >= 0 && age < 90 * 86400000;
}

export const PLANS = [
  { key: 'cdphp', label: 'CDPHP', listingName: 'CDPHP', counties: ['SARATOGA', 'WARREN', 'WASHINGTON', 'ALBANY', 'SCHENECTADY', 'RENSSELAER', 'FULTON'] },
  { key: 'fidelis', label: 'Fidelis Care', listingName: 'Fidelis Care', counties: ['SARATOGA', 'WARREN', 'WASHINGTON', 'ALBANY', 'SCHENECTADY', 'RENSSELAER', 'FULTON', 'ESSEX', 'CLINTON', 'HAMILTON'] },
  { key: 'mvp', label: 'MVP Health Care', listingName: 'MVP Health Care', counties: ['SARATOGA', 'WARREN', 'WASHINGTON', 'ALBANY', 'SCHENECTADY', 'RENSSELAER', 'FULTON', 'ESSEX', 'CLINTON', 'HAMILTON'] },
  { key: 'uhc', label: 'UnitedHealthcare Community Plan', listingName: 'UnitedHealthcare Community Plan', counties: ['WARREN', 'ALBANY', 'SCHENECTADY', 'RENSSELAER', 'FULTON', 'ESSEX', 'CLINTON'] },
];
// Counties where each plan sells Medicaid, from data/mco-plans-2026-10-18.md
// (state lists read 2026-10-18).

// --- Plans ---------------------------------------------------------------

// The state file names plans by their legal names. These are the labels it
// uses for the four plans (checked against the 2026 Quarter 2 file).
export function planKey(planName) {
  const p = String(planName ?? '').replace(/\s+/g, ' ').trim();
  if (/CDPHP|^Capital District Physicians/i.test(p)) return 'cdphp';
  if (/^New York Quality Healthcare Corporation$|Fidelis/i.test(p)) return 'fidelis';
  if (/^MVP Health Plan/i.test(p)) return 'mvp';
  // Only this exact name is the Medicaid plan; "UnitedHealthcare ...: QHP",
  // "...: Dental PPO" and "...Insurance Company of New York" are other products.
  if (/^UnitedHealthcare of New York, Inc\.?$/i.test(p)) return 'uhc';
  return null;
}

// Maps the names used in a listing's "Insurance accepted" to plan keys.
export function listingPlanKeys(medicaidPlans) {
  const out = new Set();
  for (const p of medicaidPlans ?? []) {
    const s = String(p).toLowerCase();
    if (s.includes('cdphp')) out.add('cdphp');
    else if (s.includes('fidelis')) out.add('fidelis');
    else if (s.includes('mvp')) out.add('mvp');
    else if (s.includes('unitedhealthcare')) out.add('uhc');
  }
  return out;
}

// --- What kind of office -------------------------------------------------

// Codes from the state's Provider Network Data System dictionary (V9, attached
// to health.data.ny.gov dataset 3pu3-fqfh). Provider types: 8 DDS, 18 DMD,
// 19 oral surgeon, 6 optometrist. Specialties 800-811 and 815 are dental;
// 100 and 101 are ophthalmology; 714-716 and 851 are vision care.
export const SPECIALTY_NAMES = {
  800: 'General dentist', 801: 'Orthodontist', 802: 'Endodontist', 803: 'Oral pathologist', 804: 'Pediatric dentist',
  805: 'Prosthodontist', 806: 'Periodontist', 807: 'Public health dentist', 808: 'Oral surgeon', 809: 'Dental anesthesiologist',
  810: 'Dental sedation', 811: 'Maxillofacial surgeon', 815: 'Family dentist',
  100: 'Ophthalmologist', 101: 'Pediatric ophthalmologist', 714: 'Low vision specialist', 715: 'Optician', 716: 'Optometrist',
  851: 'Other vision care',
  350: 'Dental clinic (oral surgery)', 351: 'Dental clinic (general)', 919: 'Eye/vision center', 958: 'Ophthalmology clinic',
};
const DENTAL_SPECIALTIES = new Set([800, 801, 802, 803, 804, 805, 806, 807, 808, 809, 810, 811, 815]);
const EYE_SPECIALTIES = new Set([100, 101, 714, 715, 716, 851]);

// One row of the providers file -> 'dental', 'eye' or null.
export function kindOfProvider(providerType, primarySpecialty) {
  const t = parseInt(providerType, 10);
  const s = parseInt(primarySpecialty, 10);
  if (DENTAL_SPECIALTIES.has(s) || t === 8 || t === 18 || t === 19) return 'dental';
  if (EYE_SPECIALTIES.has(s) || t === 6) return 'eye';
  return null;
}

// One row of the facilities ("ancillary") file, by its main designated service.
export function kindOfFacility(designatedService) {
  const s = parseInt(designatedService, 10);
  if (s === 350 || s === 351) return 'dental';
  if (s === 919 || s === 958 || s === 716 || s === 714 || s === 715 || s === 851) return 'eye';
  return null;
}

// --- Addresses and phones ------------------------------------------------

const STREET_WORDS = {
  STREET: 'ST', AVENUE: 'AVE', AV: 'AVE', ROAD: 'RD', DRIVE: 'DR', BOULEVARD: 'BLVD', LANE: 'LN', COURT: 'CT', CIRCLE: 'CIR',
  PLACE: 'PL', HIGHWAY: 'HWY', TURNPIKE: 'TPKE', PARKWAY: 'PKWY', TERRACE: 'TER', SQUARE: 'SQ', EXTENSION: 'EXT',
  NORTH: 'N', SOUTH: 'S', EAST: 'E', WEST: 'W', MOUNT: 'MT', CENTER: 'CTR', PLAZA: 'PLZ',
};

const TYPE_WORDS = new Set(['ST', 'AVE', 'RD', 'DR', 'BLVD', 'LN', 'CT', 'CIR', 'PL', 'HWY', 'TPKE', 'PKWY', 'TER', 'SQ', 'PLZ', 'EXT', 'CTR']);

// "1092 State Route 9, Suite 5" and "1092 ROUTE 9" both become "1092 RT 9".
export function normStreet(address) {
  let s = String(address ?? '').toUpperCase().replace(/\([^)]*\)/g, ' ').replace(/&/g, ' AND ');
  s = s.replace(/[^A-Z0-9# ]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/\s*#.*$/, '').replace(/\b(SUITE|STE|UNIT|APT|BLDG|BUILDING|FLOOR|FL|ROOM|RM|LOWER LEVEL|LL)\b.*$/, '').trim();
  s = s.replace(/\b(?:NEW YORK STATE|NY STATE|STATE|NYS|NY|US|COUNTY|CO)\s+(?:ROUTE|RTE|RT|HIGHWAY|HWY|ROAD|RD)\s+(\d+[A-Z]?)\b/g, 'RT $1')
    .replace(/\b(?:ROUTE|RTE|RT|HWY|HIGHWAY)\s+(\d+[A-Z]?)\b/g, 'RT $1')
    .replace(/\b(?:NY|NYS|US)\s+(\d+[A-Z]?)\b/g, 'RT $1');
  const words = s.split(' ').filter(Boolean).map((w) => STREET_WORDS[w] ?? w);
  const m = words.join(' ').match(/^(\d+)[A-Z]?\s+(.*)$/);
  if (!m) return { num: '', rest: words.join(' '), key: words.join(' ') };
  // The key leaves off a trailing "ST", "RD", "DR", "PLZ" and a letter after a
  // route number, because the state data and our listings often differ there
  // ("12 Mountain Ledge" and "12 Mountain Ledge Drive"; "Route 146" and "146A").
  const core = m[2].replace(/\s+/g, ' ').trim().split(' ');
  while (core.length > 1 && TYPE_WORDS.has(core[core.length - 1])) core.pop();
  const rest = core.join(' ').replace(/^(RT \d+)[A-Z]$/, '$1');
  return { num: m[1], rest, key: `${m[1]} ${rest}` };
}

// Listing addresses look like "Plank Road Medical Arts Center, 648 Plank Road,
// Suite 201, Clifton Park, NY 12065": find the part that starts with a number.
export function parseListingAddress(address, town) {
  const raw = String(address ?? '');
  const zipMatch = raw.match(/\b(\d{5})(?:-\d{4})?\s*$/) ?? raw.match(/\bNY\s+(\d{5})\b/i);
  const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
  const streetPart = parts.find((p) => /^\d/.test(p)) ?? '';
  return { street: normStreet(streetPart), zip: zipMatch ? zipMatch[1] : '', city: normCity(town) };
}

export function normCity(c) {
  return String(c ?? '').toUpperCase().replace(/[^A-Z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Ten digits, or '' when the number is missing, short, or a placeholder.
export function phone10(...parts) {
  let s = parts.map((p) => String(p ?? '')).join('');
  s = s.replace(/\s*(?:x|ext\.?|extension)\s*\d+.*$/i, '');
  let d = s.replace(/\D/g, '');
  if (d.length === 11 && d[0] === '1') d = d.slice(1);
  if (d.length !== 10) return '';
  if (/^(\d)\1{9}$/.test(d) || d.slice(3) === '9999999' || d.slice(3) === '0000000') return '';
  return d;
}

export function formatPhone(d) {
  return d && d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : '';
}

// --- Names ---------------------------------------------------------------

const TITLE_WORDS = new Set(['dr', 'mr', 'ms', 'mrs', 'dds', 'dmd', 'md', 'od', 'do', 'pc', 'pllc', 'llc', 'inc', 'corp', 'co', 'ltd', 'llp', 'the', 'of', 'and', 'at', 'in', 'a', 'for', 'on', 'ny', 'new', 'york']);
const GENERIC_WORDS = new Set([
  'dental', 'dentistry', 'dentist', 'dentists', 'orthodontics', 'orthodontist', 'orthodontic', 'oral', 'maxillofacial', 'surgery',
  'surgeons', 'surgeon', 'surgical', 'specialists', 'specialist', 'pediatric', 'pediatrics', 'periodontics', 'periodontal', 'endodontics',
  'associates', 'assoc', 'group', 'practice', 'center', 'centre', 'care', 'health', 'family', 'eye', 'eyes', 'vision', 'optical', 'optometry',
  'optometrist', 'optometrists', 'ophthalmology', 'ophthalmic', 'clinic', 'services', 'smile', 'smiles', 'general', 'cosmetic', 'advanced',
  'community', 'county', 'medical', 'arts', 'hospital', 'wellness', 'professional', 'consultants', 'institute', 'doctors', 'doctor',
]);

// The words in a name that tell two practices apart (not "dental", "family",
// titles, or towns).
export function distinctiveTokens(name, townWords = []) {
  const skipTown = new Set(townWords.flatMap((t) => String(t ?? '').toLowerCase().split(/[^a-z]+/)).filter(Boolean));
  const base = String(name ?? '').replace(/\([^)]*\)/g, ' ').toLowerCase().replace(/[^a-z0-9 ]/g, ' ');
  return new Set(base.split(/\s+/).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !TITLE_WORDS.has(w) && !GENERIC_WORDS.has(w) && !skipTown.has(w)));
}

// How much of the listing's distinctive name appears in the office's names.
// 0 to 1. Looks at practice names and clinicians' last names.
export function nameOverlap(listingTokens, officeTokens) {
  if (!listingTokens.size) return 0;
  let hit = 0;
  for (const t of listingTokens) if (officeTokens.has(t)) hit++;
  return hit / listingTokens.size;
}

export function practiceName(name) {
  return String(name ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ')
    .replace(/\b(?:pllc|llc|pc|inc|corp)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

// --- Offices built from the state's rows ---------------------------------

export function newIndex() {
  return { offices: new Map(), byStreet: new Map(), byPhone: new Map() };
}

const bump = (m, k, by = 1) => m.set(k, (m.get(k) ?? 0) + by);

function looksLikeAddress(name, street) {
  const n = normStreet(name);
  return /^\d/.test(String(name).trim()) && (n.key === street.key || n.num === street.num);
}

// row: { kind, address, city, zip, county, phone (10 digits or ''), siteName, last, first, specialty, planName, medicaid, chp, harp, source }
export function addRow(index, row) {
  const street = normStreet(row.address);
  if (!street.key) return;
  const zip = String(row.zip ?? '').slice(0, 5);
  const site = String(row.siteName || row.organization || '').trim();
  const practice = site && !looksLikeAddress(site, street) ? practiceName(site) : '';
  const identity = [practice, practiceName(row.organization), row.phone || '', row.npi || '', practice ? '' : practiceName([row.first, row.last].join(' '))];
  // npi-lib stores registry metadata by building and never contributes plan evidence.
  const key = row.source === 'npi' ? `any|${street.key}|${zip}` : JSON.stringify([row.kind, street.key, zip, ...identity]);
  let o = index.offices.get(key);
  if (!o) {
    o = {
      key, practice, organization: practiceName(row.organization), npi: row.npi, kind: row.kind, streetKey: street.key, address: new Map(), city: normCity(row.city), zip, county: String(row.county ?? '').toUpperCase(),
      phones: new Map(), names: new Map(), people: new Map(), specs: new Map(), plans: new Map(), otherMedicaid: new Set(), sources: new Set(), rows: 0,
    };
    index.offices.set(key, o);
    const sk = `${row.kind}|${street.key}`;
    if (!index.byStreet.has(sk)) index.byStreet.set(sk, []);
    index.byStreet.get(sk).push(o);
  }
  o.rows++;
  o.sources.add(row.source);
  bump(o.address, String(row.address).trim());
  if (row.phone) {
    if (!o.phones.has(row.phone)) {
      const pk = `${row.kind}|${row.phone}`;
      if (!index.byPhone.has(pk)) index.byPhone.set(pk, []);
      index.byPhone.get(pk).push(o);
    }
    bump(o.phones, row.phone);
  }
  if (site && !looksLikeAddress(site, street)) bump(o.names, site.replace(/\s+/g, ' '));
  if (row.last) {
    const who = `${String(row.first ?? '').trim()} ${String(row.last).trim()}`.trim().replace(/\s+/g, ' ');
    o.people.set(who, Number(row.specialty) || 0);
  }
  if (row.specialty) bump(o.specs, Number(row.specialty));
  const pk = planKey(row.planName);
  if (pk) {
    const p = o.plans.get(pk) ?? { rows: 0, medicaid: false, chp: false, harp: false };
    p.rows++;
    if (row.medicaid) p.medicaid = true;
    if (row.chp) p.chp = true;
    if (row.harp) p.harp = true;
    o.plans.set(pk, p);
  } else if (row.medicaid) {
    o.otherMedicaid.add(String(row.planName ?? '').replace(/\s+/g, ' ').trim());
  }
}

const topKey = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
export const officeAddress = (o) => topKey(o.address);
export function officeTokens(o) {
  const t = new Set();
  const town = [o.city];
  for (const n of o.names.keys()) for (const w of distinctiveTokens(n, town)) t.add(w);
  for (const p of o.people.keys()) for (const w of distinctiveTokens(p.split(' ').slice(-1).join(' '), town)) t.add(w);
  return t;
}

// --- Matching a listing --------------------------------------------------

function sameTown(o, la) {
  return (la.zip && o.zip === la.zip) || (la.city && o.city === la.city);
}

// Returns { level, offices, candidates, note }.
// level: 'exact' (address and phone), 'address' (address only), 'ambiguous'
// (address matches but several practices share it), 'phone' (phone only),
// 'name' (name only), or 'none'. Only 'exact' and 'address' count as a
// confirmed match; the rest are only listed for the owner to check.
export function matchListing(listing, index, kind) {
  const la = parseListingAddress(listing.address, listing.town);
  const lp = phone10(listing.phone);
  const toks = distinctiveTokens(listing.name, [listing.town, la.city]);
  const addrOffices = (la.street.key ? index.byStreet.get(`${kind}|${la.street.key}`) ?? [] : []).filter((o) => sameTown(o, la));

  if (addrOffices.length) {
    const ambiguous = () => ({ level: 'ambiguous', offices: [], candidates: addrOffices.map((office) => ({ office, reason: 'same address' })), note: 'No unique practice match at this address.' });
    const names = [listing.name, listing.organization].map(practiceName).filter(Boolean);
    const org = practiceName(listing.organization);
    const byOrg = addrOffices.filter((o) => org && o.organization === org);
    const named = byOrg.length ? byOrg : addrOffices.filter((o) => names.includes(o.practice));
    const byName = named.length ? named : addrOffices.filter((o) => nameOverlap(toks, officeTokens(o)) === 1);
    const byPhone = addrOffices.filter((o) => lp && o.phones.has(lp));
    const byNpi = addrOffices.filter((o) => listing.npi && String(o.npi) === String(listing.npi));
    if (listing.npi && !byNpi.length && addrOffices.some((o) => o.npi)) return ambiguous();
    let matches = byNpi.length ? byNpi : byPhone.length ? byPhone : byName;
    if (byName.length) matches = matches.filter((o) => byName.includes(o));
    if (!matches.length || (matches.length > 1 && (!named.length || new Set(matches.map((o) => o.organization || o.practice)).size !== 1))) return ambiguous();
    if (byPhone.length && matches.every((o) => byPhone.includes(o))) return { level: 'exact', offices: matches, candidates: [], note: '' };
    return { level: 'address', offices: matches, candidates: [], note: lp ? 'Phone differs. Check by hand.' : 'No phone to compare.' };
  }

  const candidates = [];
  const seen = new Set();
  for (const o of lp ? index.byPhone.get(`${kind}|${lp}`) ?? [] : []) {
    seen.add(o.key);
    candidates.push({ office: o, reason: 'same phone, different address' });
  }
  const regional = (listing.counties ?? []).some((c) => /regional/i.test(c));
  const countyOk = (o) => regional || !(listing.counties ?? []).length || (listing.counties ?? []).some((c) => String(c).toUpperCase() === o.county);
  const nameHits = [];
  if (toks.size) {
    for (const [key, o] of index.offices) {
      if (o.kind !== kind || seen.has(key)) continue;
      const near = sameTown(o, la);
      if (!near && !countyOk(o)) continue;
      const score = nameOverlap(toks, officeTokens(o));
      if (score >= 0.5) nameHits.push({ o, score: score + (near ? 1 : 0) });
    }
  }
  nameHits.sort((a, b) => b.score - a.score);
  for (const { o } of nameHits.slice(0, 3)) candidates.push({ office: o, reason: 'similar name, different address' });
  if (!candidates.length) return { level: 'none', offices: [], candidates: [], note: '' };
  const level = candidates.some((c) => c.reason.startsWith('same phone')) ? 'phone' : 'name';
  return { level, offices: [], candidates, note: 'Not confirmed: check by hand.' };
}

export const isConfirmed = (m) => m.level === 'exact' || m.level === 'address';

// What the data says, per plan, for a matched listing.
// 'Found' | 'Not found' | 'Unclear' | 'Not in data'
export function planResults(match) {
  const out = {};
  for (const p of PLANS) {
    if (isConfirmed(match)) {
      const found = match.offices.some((o) => o.plans.get(p.key)?.medicaid);
      out[p.key] = { result: found ? 'Found' : 'Not found', note: '' };
      if (!found) {
        const other = match.offices.map((o) => o.plans.get(p.key)).find(Boolean);
        if (other?.chp && !other.medicaid) out[p.key].note = 'Listed for Child Health Plus only.';
        else if (other) out[p.key].note = 'Listed for this plan, but not for Medicaid.';
        if (!out[p.key].note && match.offices.some((o) => !p.counties.includes(o.county))) out[p.key].note = `Plan is not sold in ${titleCase(match.offices[0].county)} County.`;
      }
    } else if (match.candidates.length) {
      out[p.key] = { result: 'Unclear', note: 'No confirmed office match.' };
    } else {
      out[p.key] = { result: 'Not in data', note: '' };
    }
  }
  return out;
}

export const titleCase = (s) => String(s ?? '').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

// Proposals only. Nothing here changes a listing.
export function compareWithDirectory(listing, match, results) {
  const listed = listingPlanKeys(listing.medicaid_plans);
  const out = [];
  for (const p of PLANS) {
    const r = results[p.key].result;
    if (r === 'Not found' && listed.has(p.key)) {
      out.push(`Listing names ${p.label}, but the state data does not show this office in ${p.label} Medicaid. Call to check before changing.`);
    } else if (r === 'Found' && !listed.has(p.key)) {
      out.push(`State data shows this office in ${p.label} Medicaid; the listing does not name it. Consider adding after a call.`);
    } else if ((r === 'Unclear' || r === 'Not in data') && listed.has(p.key)) {
      out.push(`Listing names ${p.label}, but ${r === 'Unclear' ? 'the office could not be matched for sure' : 'the office is not in the state data'}. Cannot compare.`);
    }
  }
  return out;
}

// --- Offices not in the directory ----------------------------------------

// listings: all listings (public, retired, internal). counties: uppercase names.
// Returns offices in those counties with Medicaid in at least one of the four
// plans that no listing sits at. Adds notes when a listing shares the phone
// or has a similar name nearby.
export function findPossiblyNew(index, listings, counties) {
  const byStreet = new Map();
  const byPhone = new Map();
  for (const l of listings) {
    const la = parseListingAddress(l.address, l.town);
    if (la.street.key) {
      if (!byStreet.has(la.street.key)) byStreet.set(la.street.key, []);
      byStreet.get(la.street.key).push({ l, la });
    }
    const p = phone10(l.phone);
    if (p) {
      if (!byPhone.has(p)) byPhone.set(p, []);
      byPhone.get(p).push(l);
    }
  }
  const out = [];
  for (const o of index.offices.values()) {
    if (!counties.includes(o.county)) continue;
    const plans = [...o.plans.entries()].filter(([, v]) => v.medicaid).map(([k]) => k);
    if (!plans.length) continue;
    const here = (byStreet.get(o.streetKey) ?? []).filter(({ la }) => (la.zip && la.zip === o.zip) || (la.city && la.city === o.city));
    if (here.length) continue;
    const notes = [];
    for (const ph of o.phones.keys()) for (const l of byPhone.get(ph) ?? []) notes.push(`phone matches listing "${l.name}"`);
    const toks = officeTokens(o);
    if (toks.size) {
      for (const l of listings) {
        const lt = distinctiveTokens(l.name, [l.town]);
        if (lt.size && nameOverlap(lt, toks) >= 0.5 && normCity(l.town) === o.city) notes.push(`name resembles listing "${l.name}"`);
      }
    }
    if ([...o.names.keys()].some((n) => /\b(SCHOOL|ELEMENTARY|MIDDLE|HIGH SCH)/i.test(n))) notes.unshift('name suggests a school-based site');
    out.push({ office: o, plans, notes: [...new Set(notes)].slice(0, 3) });
  }
  return out;
}

// --- Rows of the state's two files ---------------------------------------

// H maps column names to positions. Both quarterly files (providers and
// facilities) are turned into the same row shape that addRow() reads.
export const providerRow = (f, H) => ({
  npi: f[H.NPI ?? H.ProviderNPI ?? H.NationalProviderIdentifier], organization: f[H.OrganizationName ?? H.PracticeName],
  address: f[H.StreetAddress], city: f[H.City], zip: f[H.ZipCode], county: f[H.County],
  phone: phone10(f[H.AreaCode], f[H.PhoneNumber]), siteName: f[H.SiteName], last: f[H.LastName], first: f[H.FirstName],
  specialty: f[H.PrimarySpecialty], providerType: f[H.ProviderType], planName: f[H.PlanName],
  medicaid: f[H.MedicaidProviderIndicator] === '1', chp: f[H.ChildHealthPlusProviderIndicator] === '1', harp: f[H.HARPIndicator] === '1', source: 'individual',
});
export const facilityRow = (f, H) => ({
  npi: f[H.NPI ?? H.ProviderNPI ?? H.NationalProviderIdentifier], organization: f[H.OrganizationName ?? H.PracticeName],
  address: f[H.StreetAddres], city: f[H.City], zip: f[H.Zip], county: f[H.CountyName],
  phone: phone10(f[H.AreaCode], f[H.PhoneNumber]), siteName: f[H.SiteName], last: '', first: '',
  specialty: f[H.DesignatedService], providerType: '', planName: f[H.PlanName],
  medicaid: f[H.MedicaidProviderIndicator] === '1', chp: f[H.CHPIndicator] === '1', harp: f[H.HARPIndicator] === '1', source: 'facility',
});

// --- CSV -----------------------------------------------------------------

// Splits one CSV line (quoted fields, doubled quotes). No embedded newlines.
export function parseCsvLine(line) {
  const out = [];
  let i = 0;
  const n = line.length;
  while (i <= n) {
    if (line[i] === '"') {
      let v = '';
      i++;
      while (i < n) {
        if (line[i] === '"') {
          if (line[i + 1] === '"') { v += '"'; i += 2; continue; }
          i++;
          break;
        }
        v += line[i++];
      }
      out.push(v);
      if (line[i] === ',') i++; else break;
    } else {
      const j = line.indexOf(',', i);
      if (j === -1) { out.push(line.slice(i)); break; }
      out.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return out;
}

export const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
