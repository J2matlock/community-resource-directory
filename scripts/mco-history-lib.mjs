// Quarter-history rules for scripts/mco-history.mjs (npm run mco:history).
// Pure functions only (no file or network access), so they are easy to test.
// A "status" is what one quarter's state file says about one listing and one plan:
//   'listed'           the matched office is listed under the plan's Medicaid
//   'not listed'       the office is in the file but not under that plan's Medicaid
//   'office not found' no office at the listing's address in that quarter's file
//   'unclear'          only a possible match (phone or name), never counted as listed

export const STATUS_OF_RESULT = { Found: 'listed', 'Not found': 'not listed', 'Not in data': 'office not found', Unclear: 'unclear' };

// results: the output of planResults() for one quarter. Returns one status for the plan.
export function statusOf(results, planKey) {
  return STATUS_OF_RESULT[results[planKey].result];
}

export const CLASSES = ['stable', 'added', 'new', 'dropped', 'flapping', 'never listed', 'office never found', 'not enough data'];

// statuses: oldest quarter first. Returns one of CLASSES.
//   stable        listed in every quarter
//   new           listed in the latest quarter, or the latest two, and not before
//   added         listed in the latest 3 or more quarters in a row, but not in all of them
//   dropped       listed in one run of quarters that does not reach the latest quarter
//   flapping      listed in two or more separate runs (comes and goes)
//   never listed  the office is in the file in at least one quarter but is never listed under the plan
//   office never found  no office at the listing's address in any quarter, so nothing can be said
//   not enough data  fewer than 3 quarters gave a clear answer
// 'unclear' quarters are skipped (they are neither listed nor not listed).
// 'office not found' counts as not listed (an office that is not in the file cannot be listed).
export function classifyHistory(statuses) {
  const known = statuses.filter((s) => s !== 'unclear');
  if (known.length < 3) return 'not enough data';
  const listed = known.map((s) => s === 'listed');
  if (known.every((s) => s === 'office not found')) return 'office never found';
  if (!listed.some(Boolean)) return 'never listed';
  if (listed.every(Boolean)) return 'stable';
  let runs = 0;
  for (let i = 0; i < listed.length; i++) if (listed[i] && (i === 0 || !listed[i - 1])) runs++;
  if (runs > 1) return 'flapping';
  if (!listed[listed.length - 1]) return 'dropped';
  const runLength = listed.length - listed.lastIndexOf(false) - 1;
  return runLength <= 2 ? 'new' : 'added';
}

// Order a class from "most reliable" to "least", for sorting.
export const CLASS_ORDER = Object.fromEntries(['stable', 'added', 'new', 'flapping', 'dropped', 'never listed', 'office never found', 'not enough data'].map((c, i) => [c, i]));

// rows: [{ <field>: value, cls }]. Returns [{ key, total, counts: {class: n}, pct: {class: whole %} }] for each group.
export function summarize(rows, groupOf, order = null) {
  const groups = new Map();
  for (const r of rows) {
    const k = groupOf(r);
    if (!groups.has(k)) groups.set(k, { key: k, total: 0, counts: Object.fromEntries(CLASSES.map((c) => [c, 0])) });
    const g = groups.get(k);
    g.total++;
    g.counts[r.cls]++;
  }
  const out = [...groups.values()].map((g) => ({ ...g, pct: Object.fromEntries(CLASSES.map((c) => [c, g.total ? Math.round((100 * g.counts[c]) / g.total) : 0])) }));
  return order ? out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)) : out.sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

// How a listing changes between the latest quarter and the one before it.
export function lastStep(statuses) {
  if (statuses.length < 2 || statuses.slice(-2).includes('unclear')) return 'no change';
  const a = statuses[statuses.length - 2];
  const b = statuses[statuses.length - 1];
  if (a === 'listed' && b !== 'listed') return 'left in the latest quarter';
  if (a !== 'listed' && b === 'listed') return 'joined in the latest quarter';
  return 'no change';
}

// The quarter name in the state's file names: "NYSDOH_PNDS_OpenData_Q3-2025.zip" -> { year: 2025, quarter: 3, slug: '2025-q3', label: '2025 Q3' }.
export function quarterFromName(name) {
  const m = String(name).match(/(?:Q(\d)[-_ ](\d{4}))|(?:(\d{4}) Quarter (\d))/i);
  if (!m) return null;
  const year = Number(m[2] ?? m[3]);
  const quarter = Number(m[1] ?? m[4]);
  return { year, quarter, slug: `${year}-q${quarter}`, label: `${year} Q${quarter}` };
}

// Columns the history script reads. If a quarter's file lacks one, say so instead of guessing.
export const REQUIRED_PROVIDER_COLUMNS = ['StreetAddress', 'City', 'ZipCode', 'County', 'AreaCode', 'PhoneNumber', 'SiteName', 'LastName', 'FirstName', 'PrimarySpecialty', 'ProviderType', 'PlanName', 'MedicaidProviderIndicator', 'ChildHealthPlusProviderIndicator', 'HARPIndicator', 'QuarterYear'];
export const REQUIRED_FACILITY_COLUMNS = ['StreetAddres', 'City', 'Zip', 'CountyName', 'AreaCode', 'PhoneNumber', 'SiteName', 'DesignatedService', 'PlanName', 'MedicaidProviderIndicator', 'CHPIndicator', 'HARPIndicator', 'QuarterYear'];

export function missingColumns(header, required) {
  const have = new Set(header.map((h) => h.trim()));
  return required.filter((c) => !have.has(c));
}

// Identical successive files from one plan are a single observation, even
// when the other plans have refreshed. A later return after a change counts.
export function distinctLooks(fingerprints) {
  return fingerprints.flatMap((fp, i) => {
    const prev = fingerprints[i - 1];
    return !fp || (prev && fp.rows === prev.rows && fp.a === prev.a && fp.b === prev.b) ? [] : [i];
  });
}

export function requireColumns(header, required) {
  const missing = missingColumns(header, required);
  if (missing.length) throw new Error('Missing required CSV columns: ' + missing.join(', '));
}
