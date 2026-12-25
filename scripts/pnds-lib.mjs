// Rules for scripts/pnds-check.mjs: what the state's NYS Provider & Health Plan
// Look-Up tool shows for one office, and how it compares with the quarterly file.
// Pure functions only (no file, browser or network access), so they are easy to test.
// A "location" is one place the tool lists a provider or facility:
//   { name, street, city, zip, products: [{ name, submitted: 'YYYY-MM-DD' }] }

import { phone10, practiceName, normStreet, parseListingAddress } from './mco-match.mjs';

// The Look-Up writes each Medicaid managed care product as "<plan> - Medicaid".
// Child Health Plus, HARP and Essential Plan are different products and do not count.
export const PNDS_PLANS = [
  { key: 'cdphp', label: 'CDPHP', product: /^CDPHP - Medicaid$/i },
  { key: 'fidelis', label: 'Fidelis Care', product: /^Fidelis Care - Medicaid$/i },
  { key: 'mvp', label: 'MVP Health Care', product: /^MVP Health Care - Medicaid$/i },
  { key: 'uhc', label: 'UnitedHealthcare Community Plan', product: /^United ?Healthcare - Medicaid$/i },
];
const VENDORS = /healthplex|dentcare|dentaquest|davis vision|march vision|superior vision/i;

const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
// "Sep 15, 2026" or "September 15, 2026" -> "2026-09-15"; '' when it does not look like a date.
export function parseSubmitted(text) {
  const m = String(text ?? '').match(/\b([A-Z][a-z]{2})[a-z]*\.? (\d{1,2}), (\d{4})/);
  return m && MONTHS[m[1]] ? `${m[3]}-${MONTHS[m[1]]}-${m[2].padStart(2, '0')}` : '';
}

// "CDPHP - Medicaid data submitted on Sep 15, 2026" -> { name, submitted }
export function parseProductLine(line) {
  const s = String(line ?? '').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.*?)\s*data submitted on (.+)$/i);
  return m ? { name: m[1].trim(), submitted: parseSubmitted(m[2]) } : { name: s, submitted: '' };
}

// "3761 MAIN ST / WARRENSBURG, NY 12885" lines -> { street, city, zip }
export function parseAddressLines(lines) {
  const parts = lines.map((l) => String(l).trim()).filter(Boolean);
  const last = parts.find((p) => /,\s*[A-Z]{2}\s+\d{5}/.test(p)) ?? '';
  const m = last.match(/^(.*?),\s*[A-Z]{2}\s+(\d{5})/);
  const street = parts.find((p) => /^\d/.test(p)) ?? '';
  return { street, city: m ? m[1] : '', zip: m ? m[2] : '' };
}

// Does a location in the tool sit at the listing's address?
export function locationMatches(listing, loc) {
  const la = parseListingAddress(listing.address, listing.town);
  const key = normStreet(loc.street).key;
  const zip = String(loc.zip ?? '').slice(0, 5);
  return Boolean(key) && key === la.street.key && (!la.zip || !zip || la.zip === zip);
}

// A building can contain unrelated practices. Scope products and search
// candidates to the identified practice before counting any plan.
export function practiceLocations(listing, locations) {
  const names = [listing.name, listing.organization].map(practiceName).filter(Boolean);
  const phone = phone10(listing.phone);
  const byNpi = locations.filter((l) => listing.npi && String(listing.npi) === String(l.npi));
  if (listing.npi && !byNpi.length && locations.some((l) => l.npi)) return [];
  const identity = (l) => practiceName(l.organization || l.site || l.name || l.who);
  const byName = locations.filter((l) => names.includes(identity(l)));
  const candidates = byNpi.length ? byNpi : byName.length ? byName : locations;
  const byPhone = candidates.filter((l) => phone && phone10(l.phone) === phone);
  const matches = byPhone.length ? byPhone : byNpi.length || byName.length ? candidates : [];
  const identities = new Set(matches.map((l) => identity(l) || l.npi || l.last));
  return identities.size === 1 ? matches : [];
}

// What the tool shows at the listing's address.
// found: some provider or facility is listed there; plans: per plan key { listed, newest };
// otherMedicaid: other plans' Medicaid products there; vendors: dental/vision vendor networks there.
export function summarizeOffice(listing, locations) {
  const here = practiceLocations(listing, locations.filter((l) => locationMatches(listing, l)));
  const plans = Object.fromEntries(PNDS_PLANS.map((p) => [p.key, { listed: false, newest: '', sites: 0 }]));
  const other = new Set();
  const vendors = new Set();
  for (const loc of here) {
    const seenHere = new Set();
    for (const pr of loc.products ?? []) {
      const name = String(pr.name ?? '').trim();
      const plan = PNDS_PLANS.find((p) => p.product.test(name));
      if (plan) {
        const e = plans[plan.key];
        if (!seenHere.has(plan.key)) { e.sites++; seenHere.add(plan.key); }
        e.listed = true;
        if (pr.submitted && pr.submitted > e.newest) e.newest = pr.submitted;
      } else if (/medicaid/i.test(name) && !/advantage|child health|harp/i.test(name)) other.add(name);
      if (VENDORS.test(name)) vendors.add(name);
    }
  }
  return { found: here.length > 0, sites: here.length, plans, otherMedicaid: [...other].sort(), vendors: [...vendors].sort() };
}

// letter: the quarterly file's result for the newest quarter ('L' listed, '.' not listed, '-' no office, '?' unclear).
// listed: what the Look-Up shows now. Returns a short plain label.
export function compareWithFile(listed, letter, found) {
  if (!found) return 'office not found in the tool';
  if (letter === 'L') return listed ? 'same: listed in both' : 'file listed it, tool does not now';
  if (letter === '.') return listed ? 'tool lists it, file did not' : 'same: not listed in either';
  return listed ? 'tool lists it (file had no clear answer)' : 'not listed in the tool (file had no clear answer)';
}

// Last names to search for at an office, from the state file's rows at its address.
// rows: [{ last, first }]; most frequent first, at most `max`.
export function surnamesAt(rows, max = 3) {
  const count = new Map();
  for (const r of rows) {
    const last = String(r.last ?? '').trim().toUpperCase();
    if (last.length >= 2) count.set(last, (count.get(last) ?? 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, max).map(([n]) => n);
}

// Practice or facility names to search for at an office, from the state file's SiteName values.
// rows: [{ site }]; most frequent first, at most `max`; skips blanks and street addresses.
export function siteNamesAt(rows, max = 2) {
  const count = new Map();
  for (const r of rows) {
    const site = String(r.site ?? '').replace(/\s+/g, ' ').trim();
    if (site.length < 4 || /^\d/.test(site)) continue;
    const key = site.toUpperCase();
    const e = count.get(key) ?? { site, n: 0 };
    e.n++;
    count.set(key, e);
  }
  return [...count.values()].sort((a, b) => b.n - a.n || a.site.localeCompare(b.site)).slice(0, max).map((e) => e.site);
}

// Does the page text look like a bot check or block instead of results?
export function looksBlocked(text, status = 200) {
  return status === 403 || status === 429 || /captcha|unusual traffic|verify (that )?you are|access denied|request blocked|too many requests/i.test(String(text ?? '').slice(0, 4000));
}
