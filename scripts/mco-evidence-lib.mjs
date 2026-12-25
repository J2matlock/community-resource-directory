// Rules for scripts/mco-evidence.mjs: merge what steps 1 to 5 found about one
// office and one Medicaid plan into a single answer with an evidence strength.
// Pure functions only (no file or network access), so they are easy to test.
//
// Strength, strongest first (docs/MCO-VERIFICATION-PLAN.md, step 6):
//   1 confirmed by the owner (phone call or the "Confirmed with the program" stamp)
//   2 the office's own website
//   3 two or more looks of plan data agree (the quarterly file, plus the newer Look-Up tool)
//   4 this quarter's plan data only
//   5 nothing found
// Plan data (3 and 4) all comes from the plans' own reports to the state, so it
// is one source repeated: it never outranks the office's own word.

export const STRENGTH_LABEL = {
  1: 'Confirmed by the owner',
  2: "Office's own website",
  3: 'Two or more looks of plan data',
  4: "This quarter's plan data only",
  5: 'Nothing found',
};

// signals:
//   owner:    'yes' | 'no' | ''                  the owner's confirmation, if any
//   ownerHow: string                             optional note on how/when confirmed (e.g. "phone, 2026-12-01")
//   web:      'takes' | 'name_only' | 'no' | 'lean_no' | ''   what the office's website says (lean_no: its list leaves the plan out)
//   file:     { latest: 'L' | '.' | '-' | '?' | '', looks: number, total: number, cls: 'stable' | 'added' | ... }
//   tool:     'listed' | 'not listed' | 'office not found' | ''
//   ours:     'names it' | 'does not name it' | 'says it does not take it'
// Returns { direction, strength, basis[], action }. direction: takes (owner or website says so) | likely takes (plan data or a bare
// plan name) | mixed (plan data says yes, the website's list leaves it out) | conflict | does not take | lean no | unknown.
export function combine({ owner = '', ownerHow = '', web = '', file = {}, tool = '', ours = 'does not name it' }) {
  const plus = [];  // [strength, words]
  const minus = []; // [strength, words]
  const basis = [];
  if (owner === 'yes') { plus.push([1, 'owner confirmed']); basis.push(ownerHow ? `owner confirmed (${ownerHow})` : 'owner confirmed (stamp; how is not recorded)'); }
  if (owner === 'no') { minus.push([1, 'owner confirmed no']); basis.push(ownerHow ? `owner confirmed it is not taken (${ownerHow})` : 'owner confirmed it is not taken'); }
  if (web === 'takes') { plus.push([2, 'website names it as Medicaid']); basis.push('website names it as Medicaid'); }
  if (web === 'name_only') { plus.push([2, 'website names the plan']); basis.push('website names the plan (Medicaid product not stated)'); }
  if (web === 'no') { minus.push([2, 'website says not accepted']); basis.push('website says it is not accepted'); }
  if (web === 'lean_no') { minus.push([2, 'not on the website list']); basis.push('website insurance list does not include it'); }
  const fileListed = file.latest === 'L';
  const toolListed = tool === 'listed';
  if (fileListed) {
    if ((file.looks ?? 0) >= 2 || toolListed) { plus.push([3, 'plan data']); basis.push(file.looks >= 2 ? `state file lists it in ${file.looks}${file.total ? ' of ' + file.total : ''} looks${toolListed ? ' and the Look-Up tool lists it' : ''}` : 'state file and Look-Up tool both list it'); }
    else { plus.push([4, 'plan data']); basis.push("state file lists it (newest look only)"); }
  } else if (toolListed) { plus.push([4, 'tool only']); basis.push('Look-Up tool lists it (the file does not)'); }
  else if (file.cls === 'dropped' || file.cls === 'flapping') basis.push('left the state file list at some point; not listed now');
  if (tool === 'not listed' && !fileListed) basis.push('not in the Look-Up tool either');
  if (tool === 'not listed' && fileListed) basis.push('Look-Up tool does not list it');

  const best = (xs) => Math.min(...xs.map((x) => x[0]));
  let direction = 'unknown', strength = 5;
  const hardMinus = minus.filter((m) => m[1] !== 'not on the website list');   // owner no, or website says not accepted
  const strongPlus = plus.filter((p) => p[1] === 'owner confirmed' || p[1] === 'website names it as Medicaid');
  if (hardMinus.length && plus.length) { direction = 'conflict'; strength = Math.min(best(plus), best(hardMinus)); }
  else if (hardMinus.length) { direction = 'does not take'; strength = best(hardMinus); }
  else if (plus.length && minus.length) { direction = 'mixed'; strength = best(plus); }   // plan data or a bare plan name says yes; the website's list leaves it out
  else if (minus.length) { direction = 'lean no'; strength = best(minus); }
  else if (strongPlus.length) { direction = 'takes'; strength = best(strongPlus); }
  else if (plus.length) { direction = 'likely takes'; strength = best(plus); }
  if (direction === 'unknown') basis.push('nothing found either way');

  // The listing's own note can say "does not take it" (HHHN and UnitedHealthcare). That matters when something says yes.
  if (ours === 'says it does not take it' && plus.length && direction !== 'conflict') { direction = 'conflict'; basis.push('our listing says it does not take it'); }

  let action = 'No change';
  const named = ours === 'names it';
  if (direction === 'conflict' || direction === 'mixed') action = 'Call to settle';
  else if ((direction === 'takes' || direction === 'likely takes') && !named) action = web === 'takes' ? 'Could add (website names it as Medicaid); confirm by call' : 'Call before adding';
  else if (named && ['unknown', 'lean no', 'does not take'].includes(direction)) action = 'Call before keeping the tag';
  return { direction, strength, basis, action };
}

// Turn the website-check columns into a signal.
export function webSignal(strengthText, websiteSays) {
  const s = String(strengthText ?? '');
  const w = String(websiteSays ?? '');
  if (s === 'names it as Medicaid') return 'takes';
  if (s.startsWith('plan name only (hospital-system page')) return '';   // a health-system page, not the office's own word
  if (s.startsWith('plan name only')) return 'name_only';
  if (s === 'says it is not accepted') return 'no';
  if (/^insurance list read: Medicaid and this plan not on it/.test(w)) return 'lean_no';
  return '';
}

// Plain one-line summary of an office's four answers, for the overview table.
export function shortAnswer(direction, strength) {
  const d = { takes: 'Takes', 'likely takes': 'Likely', 'does not take': 'No', 'lean no': 'Likely no', conflict: 'Conflict', mixed: 'Mixed', unknown: 'Unknown' }[direction];
  return direction === 'unknown' ? d : `${d} (${strength})`;
}

// Parse answered Medicaid-plan `review_items` rows (status = 'done', never
// private_notes) for explicit plan confirmations written by the owner, e.g.:
//   "Phone 2026-12-01: CDPHP: yes, Fidelis: yes, no UHC"
//   "takes CDPHP and MVP; does not take UnitedHealthcare"
// Returns Map<listing_id, Map<planLabel, { answer: 'yes'|'no'|'unknown', how: string, new_patients?: string }>>.
const PLAN_ALIASES = [
  ['CDPHP', /\bcdphp\b/i],
  ['Fidelis Care', /\bfidelis(?:\s+care)?\b/i],
  ['MVP Health Care', /\bmvp(?:\s+health\s+care)?\b/i],
  ['UnitedHealthcare Community Plan', /\b(?:united\s*health\s*care|uhc)\b/i],
];

export function historyLooks(row) {
  const column = Object.keys(row).find((key) => /^Different looks listed \(of (\d+)\)$/.test(key));
  if (!column) throw new Error('Missing history observation count column.');
  const total = Number(row['Different looks for this plan'] ?? column.match(/\d+/)[0]);
  const looks = Number(row[column]);
  if (!Number.isInteger(total) || !Number.isInteger(looks) || looks < 0 || looks > total || !String(row[column]).trim()) {
    throw new Error('Invalid history observation count.');
  }
  return { looks, total };
}

export function parseOwnerMcoNotes(reviewRows) {
  const out = new Map();
  const structured = new Map();
  for (const r of [...(reviewRows ?? [])].sort((a, b) => String(a?.updated_at).localeCompare(String(b?.updated_at)))) {
    if (!r || r.status !== 'done' || !r.listing_id || !r.owner_note) continue;
    const isMco = /^Medicaid plans:/i.test(String(r.grp ?? '')) || /^mco-/i.test(String(r.key ?? '')) || /medicaid plans?/i.test(String(r.title ?? ''));
    const note = String(r.owner_note).trim();
    const when = String(r.updated_at ?? '').slice(0, 10);
    const save = (plan, info) => {
      if (!out.has(r.listing_id)) out.set(r.listing_id, new Map());
      out.get(r.listing_id).set(plan, info);
    };
    // Never feed malformed structured input through the free-text parser.
    if (typeof r.owner_note === 'object' || /^[{\[]/.test(note)) {
      let parsed;
      try { parsed = typeof r.owner_note === 'object' ? r.owner_note : JSON.parse(note); } catch { continue; }
      for (const item of [parsed].flat()) {
        const label = String(item?.plan ?? '').trim();
        const plan = PLAN_ALIASES.find(([name, re]) => name.toLowerCase() === label.toLowerCase() || label.match(re)?.[0] === label)?.[0];
        if (!plan || !['yes', 'no', 'unknown'].includes(item.accepts) ||
            !['yes', 'no', 'waitlist', 'unknown'].includes(item.new_patients ?? 'unknown')) continue;
        const date = /^\d{4}-\d\d-\d\d$/.test(item.date) ? item.date : when;
        const key = JSON.stringify([r.listing_id, plan]);
        if (structured.get(key) > date) continue;
        structured.set(key, date);
        save(plan, { answer: item.accepts, new_patients: item.new_patients ?? 'unknown', how: date ? `owner confirmation, ${date}` : 'owner confirmation' });
      }
      continue;
    }
    if (!isMco) continue;
    const channel = /\b(phone|called|spoke)\b/i.test(note) ? 'phone' : /\bemail/i.test(note) ? 'email' : 'owner note';
    const how = when ? `${channel}, ${when}` : channel;
    for (const clause of note.split(/[;\n.]+/)) {
      for (const [plan, re] of PLAN_ALIASES) {
        const m = clause.match(re);
        if (!m || structured.has(JSON.stringify([r.listing_id, plan]))) continue;
        const after = clause.slice(m.index + m[0].length).replace(/^\s*[:=-]?\s*/, '');
        const before = clause.slice(0, m.index);
        if (/^(?:no|not (?:taking|accepting)|closed to) new patients?\b/i.test(after)) {
          save(plan, { answer: 'unknown', new_patients: 'no', how });
        } else if (/^(?:not sure|unknown|unsure|uncertain|maybe|unclear|waitlist)\b/i.test(after)) {
          save(plan, { answer: 'unknown', how });
        } else if (/^(?:no|not (?:accepted|taken)|doesn'?t|does not|n\/a)\b/i.test(after)) {
          save(plan, { answer: 'no', how });
        } else if (/^(?:now\s+)?(?:yes|takes?|accept(?:ed|s)?|ok)\b/i.test(after)) {
          save(plan, { answer: 'yes', how });
        } else if (/\b(?:no|not|doesn'?t take|does not take|stopped taking|dropped)\b[^,;]*$/i.test(before)) {
          save(plan, { answer: 'no', how });
        } else if (/\b(?:takes?|accepts?|confirmed)\b[^;]*$/i.test(before)) {
          save(plan, { answer: 'yes', how });
        }
      }
    }
  }
  return out;
}
