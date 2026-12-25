// Offline deterministic triage engine for /refresh-info.
// Aggregates D1 snapshot signals, link/monitor/MCO/question inputs, facts.json,
// NY/Southern ADK seasonal windows, and content rotation into prioritized sibling packets.
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { getRecheckData, recheckDueDate, todayLocal } from '../../src/db/admin.js';
import { parseList } from '../../src/db/public.js';
import { isRestrictedListing, PUBLIC_FIELDS, JSON_COLUMNS, privateTextHits, RESEARCH_FIELDS } from '../../src/lib/listing-rules.js';
import { legacyNeutralId } from '../../src/lib/neutral-id.js';
import { isDvListing, isRealDate, REPORT_REASONS, unsafeStoredText } from '../../src/validate.js';
import { normalizeName } from '../monitor/dedup-and-score.mjs';
import { buildSiblingGraph, loadOwnerProtections, openSnapshot, sqliteAsD1 } from './refresh-snapshot.mjs';
import { activeCalendarTriggers } from '../content-check.mjs';

export const TRIAGE_MODES = ['due', 'urgent', 'answers', 'category', 'page', 'full'];
export const TRIAGE_PAGES = ['learn', 'needs', 'help', 'words', 'facts'];

export const PRIORITY_SCORES = {
  visitor_report: 1000,
  safety_conflict: 950,
  callback_due: 925,
  answered_review: 900,
  broken_link: 850,
  monitor_repeated_failure: 825,
  overdue_review_by: 800,
  never_checked: 775,
  recheck_due: 750,
  expired_availability: 725,
  closed_or_seasonal: 700,
  overdue_fact: 675,
  missing_sources: 650,
  open_question: 625,
  mco_conflict: 600,
  monitor_failure: 575,
  moved_link: 550,
  due_soon: 450,
  seasonal_fact: 425,
  mandatory_sweep: 300,
};

const SEASONAL_WINDOWS = [
  {
    id: 'jan_1_cliff',
    start: '12-15',
    end: '01-31',
    label: 'Jan 1 cliff (SSI/SSDI COLA & SGA, Medicare Part B/Extra Help, Emergency HEAP, NY min wage)',
    triggers: ['jan-1', 'jan-4-2027', 'nov-heap'],
    categories: ['Rent, Utility and Emergency Help', 'Senior Centers and Social', 'Social Services', 'Disability Services'],
    pages: ['facts', 'learn', 'words'],
  },
  {
    id: 'fpl_gis_waiver',
    start: '01-15',
    end: '03-31',
    label: 'FPL / NY DOH Medicaid GIS updates, VITA free tax prep, and Mar 31 2027 NYS 1115 Waiver check',
    triggers: ['feb-gis', 'nov-heap'],
    categories: ['Social Services', 'Navigation and Advocacy', 'Senior Centers and Social'],
    pages: ['facts', 'learn', 'needs'],
  },
  {
    id: 'spring_transitions',
    start: '04-01',
    end: '06-30',
    label: 'Spring transitions (HEFPA Apr 15 end, VITA/Code Blue close, CCAP, FMNP/SNAP markets, SUN Meals)',
    triggers: ['nov-heap'],
    categories: ['Food', 'Housing and Shelter', 'Rent, Utility and Emergency Help', 'Child Care'],
    pages: ['facts', 'learn'],
  },
  {
    id: 'summer_transit',
    start: '07-01',
    end: '09-30',
    label: 'Summer & transit (Jul 1 Essential Plan, Aug CDTA/FLEX routes, ALICE NY & HRSA HPSA data)',
    triggers: [],
    categories: ['Transportation', 'Food', 'Medical'],
    pages: ['facts', 'needs', 'learn'],
  },
  {
    id: 'fall_cliff',
    start: '09-15',
    end: '11-15',
    label: 'Fall cliff & winter prep (Oct 1 SNAP/VA COLA, Medicare Open Enrollment/HIICAP, Nov 1 HEFPA/Code Blue, Regular HEAP, Clean Slate)',
    triggers: ['oct-1', 'nov-heap'],
    categories: ['Food', 'Veterans', 'Housing and Shelter', 'Rent, Utility and Emergency Help', 'Legal Help'],
    pages: ['facts', 'learn', 'words'],
  },
];

function addDays(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function diffDays(later, earlier) {
  return Math.round((Date.parse(`${later}T12:00:00Z`) - Date.parse(`${earlier}T12:00:00Z`)) / 86400000);
}

function inMonthDayWindow(mmdd, start, end) {
  return start <= end ? (mmdd >= start && mmdd <= end) : (mmdd >= start || mmdd <= end);
}

function normalizeUrl(url) {
  return String(url || '').trim().split('#')[0];
}

export function activeSeasonalWindows(asOf) {
  const mmdd = asOf.slice(5);
  const liveTriggers = new Set(activeCalendarTriggers(asOf));
  return SEASONAL_WINDOWS.filter((w) => inMonthDayWindow(mmdd, w.start, w.end)).map((w) => {
    const milestones = [];
    if (w.id === 'fpl_gis_waiver' && asOf.slice(0, 4) === '2027') {
      milestones.push('2027-03-31 NYS 1115 Medicaid Waiver / Social Care Network milestone');
    }
    if (w.id === 'spring_transitions' && asOf.slice(0, 4) === '2027') {
      milestones.push('2027-04 Exempt Income Protection Act protected bank-balance threshold check');
    }
    if (w.id === 'fall_cliff' && asOf.slice(0, 4) === '2027') {
      milestones.push('2027-11-16 NY Clean Slate Act record-sealing deadline milestone');
    }
    return { ...w, triggers: w.triggers.filter((t) => liveTriggers.has(t)), milestones };
  });
}

function parseLinkReport(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const entries = [];
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const data = JSON.parse(trimmed);
    const pushEntry = (url, group, reason = '', finalUrl = '', used = []) => {
      const cleanUrl = String(url || '').trim();
      if (!cleanUrl) return;
      entries.push({ url: cleanUrl, group: String(group || 'hand').toLowerCase(), reason: String(reason || ''), finalUrl: String(finalUrl || ''), used: Array.isArray(used) ? used : [] });
    };
    if (Array.isArray(data)) {
      for (const r of data) pushEntry(r.url || r.link, r.group || r.status, r.reason || r.problem, r.finalUrl || r.final_url, r.used);
    } else if (data && typeof data === 'object') {
      for (const group of ['broken', 'moved', 'blocked', 'timeout', 'hand']) {
        const list = data[group] ?? data.by?.[group];
        if (Array.isArray(list)) {
          for (const r of list) pushEntry(r.url || r.link, group, r.reason || r.problem, r.finalUrl || r.final_url, r.used);
        }
      }
      const rows = data.results ?? data.links ?? data.items;
      if (Array.isArray(rows)) {
        for (const r of rows) {
          const g = String(r.group || r.status || '').toLowerCase();
          if (g && g !== 'ok') pushEntry(r.url || r.link, g, r.reason || r.problem, r.finalUrl || r.final_url, r.used);
        }
      }
    }
    return entries;
  }

  // Legacy Markdown report from scripts/link-check.mjs
  let section = '';
  for (const line of raw.split('\n')) {
    if (/^## Broken\b/i.test(line)) { section = 'broken'; continue; }
    if (/^## Moved\b/i.test(line)) { section = 'moved'; continue; }
    if (/^## Check by hand\b/i.test(line)) { section = 'hand'; continue; }
    if (/^## /.test(line)) { section = ''; continue; }
    if (!section || !line.startsWith('| http')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (!cells[0] || !/^https?:\/\//i.test(cells[0])) continue;
    if (section === 'broken') {
      entries.push({ url: cells[0], group: 'broken', reason: cells[1] || '', finalUrl: '', used: [] });
    } else if (section === 'moved') {
      entries.push({ url: cells[0], group: 'moved', reason: cells[2] || '', finalUrl: cells[1] || '', used: [] });
    } else if (section === 'hand') {
      entries.push({ url: cells[0], group: 'hand', reason: `${cells[1] || 'Check by hand'}: ${cells[2] || ''}`.trim(), finalUrl: '', used: [] });
    }
  }
  return entries;
}

function sanitizeMonitorText(raw, maxLen = 120, { dv = false } = {}) {
  if (raw === null || raw === undefined) return '';
  const rawStr = String(raw);
  if (!rawStr.trim()) return '';
  if (unsafeStoredText(rawStr, { dv, anyShelter: true }) || privateTextHits(rawStr).length > 0) {
    return '[redacted]';
  }
  const cleaned = rawStr
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[`*~#[\]()<>|\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  if (!cleaned) return '';
  if (unsafeStoredText(cleaned, { dv, anyShelter: true }) || privateTextHits(cleaned).length > 0) {
    return '[redacted]';
  }
  return cleaned;
}

function sanitizeMonitorItem(item) {
  if (!item || typeof item !== 'object') return item;
  const out = { ...item };
  if (Object.hasOwn(out, 'summary')) out.summary = sanitizeMonitorText(out.summary, 240);
  if (Object.hasOwn(out, 'signal')) out.signal = sanitizeMonitorText(out.signal, 120);
  if (Object.hasOwn(out, 'proposal_type')) out.proposal_type = sanitizeMonitorText(out.proposal_type, 80);
  if (Object.hasOwn(out, 'url')) out.url = sanitizeMonitorText(out.url, 300);
  return out;
}

function parseMonitorBundles(paths) {
  const seenKeys = new Set();
  const observations = [];
  const proposals = [];
  const discoveries = [];
  const events = [];
  for (const filePath of paths) {
    const bundle = JSON.parse(readFileSync(filePath, 'utf8'));
    if (bundle.idempotency_key) {
      if (seenKeys.has(bundle.idempotency_key)) continue;
      seenKeys.add(bundle.idempotency_key);
    }
    for (const o of bundle.observations || []) observations.push(sanitizeMonitorItem(o));
    for (const p of bundle.proposals || []) proposals.push(sanitizeMonitorItem(p));
    for (const d of bundle.discoveries || []) discoveries.push(sanitizeMonitorItem(d));
    for (const e of bundle.events || []) events.push(sanitizeMonitorItem(e));
  }
  return { bundleCount: seenKeys.size || paths.length, observations, proposals, discoveries, events };
}

function parseQuestionsMarkdown(filePath, byName, existingIds) {
  const lines = readFileSync(filePath, 'utf8').split('\n');
  let section = '';
  const questions = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^#{2,3}\s+(.*)/);
    if (h) { section = h[1].replace(/\s*\(\d+\)\s*$/, '').trim(); continue; }
    const m = lines[i].match(/^(\d+)\.\s+(.*)/);
    if (!m) continue;
    let answered = false;
    for (let j = i + 1; j < lines.length && !/^\d+\.\s|^#/.test(lines[j]); j++) {
      if (/^\s*--/.test(lines[j])) answered = true;
    }
    if (answered) continue;
    const text = m[2];
    if (/^Note on items #/i.test(text)) continue;
    const t = text.match(/^\*\*(.+?)\*\*[:\s]*(.*)$/);
    const title = (t ? t[1] : text.slice(0, 80)).replace(/\*\*/g, '').trim();
    const detail = (t ? t[2] : text).replace(/\*\*/g, '').trim();
    if (/^Everything else the reviewers flagged/i.test(detail)) continue;
    const idGuess = /^[a-z0-9-]+$/.test(title) ? title : '';
    const cleaned = title.replace(/^new:\s*/i, '').replace(/\s*\[new\]$/i, '').trim();
    const listingId = (idGuess && existingIds.has(idGuess) ? idGuess : '')
      || byName.get(normalizeName(cleaned))
      || byName.get(normalizeName(cleaned.split(/\s*\/\s*/)[0]))
      || '';
    const key = createHash('sha1').update(['call', section, m[1], title].join('|')).digest('hex').slice(0, 16);
    questions.push({ key, section, number: Number(m[1]), title, detail, listing_id: listingId });
  }
  return questions;
}

function safePublicCopy(row) {
  const out = {};
  for (const field of PUBLIC_FIELDS) {
    if (field === 'is_sensitive') out.is_sensitive = Number(Boolean(row.is_sensitive));
    else out[field] = row[field];
  }
  return out;
}

function safeRestrictedSummary(row, maskedId, priority, signals, protectedFields) {
  return {
    lane: 'restricted',
    masked_id: maskedId,
    restricted_reason: row.retired ? 'retired' : row.visibility !== 'Public' ? 'internal' : 'sensitive',
    category: row.category,
    status: row.status,
    _base_updated_at: row.updated_at,
    _base_version: row.version,
    protected: protectedFields,
    priority,
    signals,
  };
}

function checkContentFiles(publicRoot, asOf, days, activeWindows, activePublicIds, categoryNames, linkMatchesByUrl) {
  const contentDir = join(publicRoot, 'content');
  const readJson = (name) => {
    const p = join(contentDir, name);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  };
  const soonCutoff = addDays(asOf, days);
  const activeTriggers = new Set(activeCalendarTriggers(asOf));
  const referencedUrls = new Set();

  // facts.json
  const factsData = readJson('facts.json');
  const overdueFacts = [];
  const dueSoonFacts = [];
  const seasonalFacts = [];
  for (const f of factsData?.facts || []) {
    if (f.source_url) referencedUrls.add(normalizeUrl(f.source_url));
    const due = addDays(f.as_of, Number(f.review_cycle_days || 0));
    const triggers = Array.isArray(f.calendar_trigger) ? f.calendar_trigger : (f.calendar_trigger ? [f.calendar_trigger] : []);
    const linkIssues = linkMatchesByUrl.get(normalizeUrl(f.source_url)) || [];
    const base = { id: f.id, label: f.label, as_of: f.as_of, due, triggers, source_url: f.source_url, link_issues: linkIssues };
    if (due <= asOf) overdueFacts.push({ ...base, priority: PRIORITY_SCORES.overdue_fact });
    else if (due <= soonCutoff) dueSoonFacts.push({ ...base, priority: PRIORITY_SCORES.due_soon });
    if (triggers.some((t) => activeTriggers.has(t))) {
      seasonalFacts.push({ ...base, priority: PRIORITY_SCORES.seasonal_fact });
    }
  }

  // learn.json
  const learnData = readJson('learn.json');
  const learnSections = [];
  for (const sec of learnData?.sections || []) {
    const ages = [];
    let archiveCount = 0;
    const linkIssues = [];
    for (const e of sec.entries || []) {
      if (e.review?.as_of) ages.push({ id: e.id, as_of: e.review.as_of, age: diffDays(asOf, e.review.as_of) });
      for (const s of e.sources || []) {
        if (!s?.url) continue;
        const nu = normalizeUrl(s.url);
        referencedUrls.add(nu);
        if (/^https?:\/\/(?:www\.)?web\.archive\.org\//i.test(s.url)) archiveCount++;
        const issues = linkMatchesByUrl.get(nu);
        if (issues?.length) linkIssues.push(...issues.map((i) => ({ entry_id: e.id, ...i })));
      }
    }
    ages.sort((a, b) => b.age - a.age || a.id.localeCompare(b.id));
    const oldest = ages[0] ?? null;
    learnSections.push({
      id: sec.id,
      title: sec.title,
      entry_count: (sec.entries || []).length,
      oldest_as_of: oldest?.as_of ?? '',
      oldest_age_days: oldest?.age ?? 0,
      archive_sources: archiveCount,
      link_issues: linkIssues,
    });
  }
  learnSections.sort((a, b) => b.oldest_age_days - a.oldest_age_days || a.id.localeCompare(b.id));

  // needs.json
  const needsData = readJson('needs.json');
  const needsSections = [];
  if (needsData) {
    for (const s of needsData.intro_sources || []) {
      if (s?.url) referencedUrls.add(normalizeUrl(s.url));
    }
    const needsAge = needsData.as_of ? diffDays(asOf, needsData.as_of) : 0;
    for (const g of needsData.gaps || []) {
      const linkIssues = [];
      for (const s of g.sources || []) {
        if (!s?.url) continue;
        const nu = normalizeUrl(s.url);
        referencedUrls.add(nu);
        const issues = linkMatchesByUrl.get(nu);
        if (issues?.length) linkIssues.push(...issues);
      }
      needsSections.push({ id: g.id, title: g.title, as_of: needsData.as_of || '', age_days: needsAge, link_issues: linkIssues });
    }
  }

  // help.json (mandatory sweep)
  const helpData = readJson('help.json');
  const currentYear = Number(asOf.slice(0, 4));
  const helpIssues = [];
  for (const org of [...(helpData?.orgs || []), ...(helpData?.no_online_page || [])]) {
    const issues = [];
    if (org.listing_id && !activePublicIds.has(org.listing_id)) {
      issues.push(`listing_id "${org.listing_id}" is missing, retired, or not active public`);
    }
    for (const field of ['donate_url', 'volunteer_url', 'wishlist_url']) {
      const url = org[field];
      if (!url) continue;
      const nu = normalizeUrl(url);
      referencedUrls.add(nu);
      const years = [...url.matchAll(/(?:^|[^0-9])(20\d{2})(?:[^0-9]|$)/g)].map((m) => Number(m[1])).filter((y) => y < currentYear);
      if (years.length) issues.push(`${field} contains past year (${years.join(', ')})`);
      for (const li of linkMatchesByUrl.get(nu) || []) issues.push(`${field} ${li.group}: ${li.reason || li.url}`);
    }
    if (issues.length) helpIssues.push({ id: org.id, name: org.name, issues });
  }

  // words.json (mandatory sweep)
  const wordsData = readJson('words.json');
  const wordsIssues = [];
  for (const entry of wordsData?.entries || []) {
    const badCats = (entry.categories || []).filter((c) => c !== 'Eye Care' && categoryNames.size > 0 && !categoryNames.has(c));
    if (badCats.length) wordsIssues.push({ match: entry.match?.[0] || '', issue: `unknown category: ${badCats.join(', ')}` });
  }

  return {
    referencedUrls,
    facts: { overdue: overdueFacts, due_soon: dueSoonFacts, seasonal: seasonalFacts, total: (factsData?.facts || []).length },
    learn: {
      total_sections: learnSections.length,
      rotating_section: learnSections[0] ?? null,
      sections: learnSections,
    },
    needs: {
      as_of: needsData?.as_of || '',
      rotating_gap: needsSections[0] ?? null,
      gaps: needsSections,
    },
    help: {
      total_orgs: (helpData?.orgs?.length || 0) + (helpData?.no_online_page?.length || 0),
      issues: helpIssues,
      mandatory_sweep: true,
      priority: PRIORITY_SCORES.mandatory_sweep,
    },
    words: {
      total_entries: wordsData?.entries?.length || 0,
      issues: wordsIssues,
      mandatory_sweep: true,
      priority: PRIORITY_SCORES.mandatory_sweep,
    },
  };
}

function formatTriageMarkdown(report) {
  const lines = [
    `# Refresh Triage Queue (${report.as_of})`,
    '',
    `- **Mode:** ${report.mode}${report.category ? ` (${report.category})` : ''}${report.page ? ` (${report.page})` : ''}`,
    `- **Snapshot:** ${report.snapshot.source_type} (${report.snapshot.snapshot_sha256.slice(0, 12)}…)`,
    `- **Standard packets:** ${report.summary.standard_groups} sibling group(s) covering ${report.summary.standard_listings} listing(s)`,
    `- **Restricted lane:** ${report.summary.restricted_listings} listing(s) isolated`,
    `- **Open visitor reports:** ${report.summary.open_reports} across ${report.summary.reported_listings} listing(s)`,
    `- **Callbacks due:** ${report.summary.callbacks_due}`,
    `- **Answered/expired review items:** ${report.summary.answered_review_items} answered, ${report.summary.expired_deferred_items} expired deferred`,
    `- **Open provider requests:** ${report.summary.open_provider_requests} (counts + listing ID only)`,
    `- **Overdue/soon facts:** ${report.summary.overdue_facts} overdue, ${report.summary.due_soon_facts} due soon`,
    '',
  ];

  if (report.seasonal_windows.length) {
    lines.push('## Active NY & Southern ADK Seasonal Windows', '');
    for (const w of report.seasonal_windows) {
      lines.push(`- **${w.label}**`);
      for (const m of w.milestones) lines.push(`  - Milestone: ${m}`);
    }
    lines.push('');
  }

  lines.push('## Prioritized Standard Groups', '');
  if (!report.groups.length) {
    lines.push('None in queue.');
  } else {
    for (const g of report.groups.slice(0, 50)) {
      const names = g.members.map((m) => `${m.name} (${m.id})`).join(', ');
      const topReasons = [...new Set(g.members.flatMap((m) => m.signals.map((s) => s.label)))].slice(0, 4).join('; ');
      lines.push(`- **[P${g.priority}] Group \`${g.group_id}\` (${g.members.length} listing${g.members.length === 1 ? '' : 's'}):** ${names} — ${topReasons}`);
    }
    if (report.groups.length > 50) lines.push(`- …and ${report.groups.length - 50} more group(s) in \`queue.json\`.`);
  }
  lines.push('');

  if (report.restricted.length) {
    lines.push('## Restricted Lane (Isolated — No Private Notes or DV Addresses)', '');
    for (const r of report.restricted) {
      lines.push(`- **[P${r.priority}] \`${r.masked_id}\`** (${r.restricted_reason}, ${r.category}): ${r.signals.map((s) => s.label).join('; ')}`);
    }
    lines.push('');
  }

  lines.push('## Facts & Content Queue', '');
  for (const f of report.content.facts.overdue) lines.push(`- **[P675] Overdue fact \`${f.id}\`:** due ${f.due} (as_of ${f.as_of})`);
  for (const f of report.content.facts.due_soon) lines.push(`- **[P450] Fact due soon \`${f.id}\`:** due ${f.due} (as_of ${f.as_of})`);
  for (const f of report.content.facts.seasonal) lines.push(`- **[P425] Seasonal fact \`${f.id}\`:** ${f.label}`);
  if (report.content.learn.rotating_section) {
    const s = report.content.learn.rotating_section;
    lines.push(`- **[P300] Rotating Learn section:** ${s.title} (${s.id}, oldest as_of ${s.oldest_as_of || 'unknown'})`);
  }
  if (report.content.needs.rotating_gap) {
    const g = report.content.needs.rotating_gap;
    lines.push(`- **[P300] Rotating Needs gap:** ${g.title} (${g.id})`);
  }
  lines.push(`- **[P300] Mandatory Help sweep:** ${report.content.help.total_orgs} org(s), ${report.content.help.issues.length} flagged issue(s)`);
  lines.push(`- **[P300] Mandatory Words sweep:** ${report.content.words.total_entries} entry/entries, ${report.content.words.issues.length} issue(s)`);
  lines.push('');

  return lines.join('\n');
}

function writePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writePrivateFile(path, content) {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/**
 * Run deterministic offline refresh triage against a snapshot.
 */
export async function runTriage(options = {}) {
  const {
    backup,
    local,
    localDir,
    mode: rawMode,
    category = '',
    page = '',
    asOf = todayLocal(),
    days = 30,
    linksFile = '',
    monitorFiles = [],
    mcoFile = '',
    questionsFile = '',
    publicRoot = 'public',
    outDir = '',
  } = options;

  if (!isRealDate(asOf)) throw new Error(`Invalid --as-of date: ${asOf}. Expected YYYY-MM-DD.`);
  if (!Number.isInteger(days) || days < 0) throw new Error(`Invalid --days value: ${days}.`);

  const mode = rawMode || (category ? 'category' : page ? 'page' : 'due');
  if (!TRIAGE_MODES.includes(mode)) throw new Error(`Unknown --mode "${mode}". Use: ${TRIAGE_MODES.join(', ')}.`);
  if (mode === 'category' && !category) throw new Error('--mode category requires --category NAME.');
  if (mode === 'page' && (!page || !TRIAGE_PAGES.includes(page))) {
    throw new Error(`--mode page requires --page (${TRIAGE_PAGES.join('|')}).`);
  }

  const snap = openSnapshot({ backup, local, localDir });
  try {
    const db = snap.db;
    const d1 = sqliteAsD1(db);

    const catRows = db.prepare('SELECT name, slug, behavior_flags FROM categories').all();
    const categoryFlags = new Map(catRows.map((r) => [r.name, r.behavior_flags]));
    const categoryNames = new Set(catRows.map((r) => r.name));

    const rawListings = db.prepare(
      'SELECT *, (SELECT behavior_flags FROM categories WHERE name = listings.category) AS behavior_flags FROM listings ORDER BY id',
    ).all().map((r) => ({ ...r }));

    const parsedListings = rawListings.map((r) => {
      const copy = { ...r, retired: Boolean(r.retired) };
      for (const col of JSON_COLUMNS) copy[col] = parseList(r[col]);
      copy.recheck_due = recheckDueDate(copy);
      return copy;
    });
    const byId = new Map(parsedListings.map((l) => [l.id, l]));
    const byName = new Map();
    for (const l of parsedListings) {
      if (!l.retired) byName.set(normalizeName(l.name), l.id);
    }
    const aliasRows = db.prepare('SELECT alias_id, listing_id FROM listing_aliases').all();
    const aliasesByListing = new Map();
    for (const a of aliasRows) {
      if (!aliasesByListing.has(a.listing_id)) aliasesByListing.set(a.listing_id, []);
      aliasesByListing.get(a.listing_id).push(a.alias_id);
    }
    const activePublicIds = new Set();
    for (const l of parsedListings) {
      if (l.retired || l.visibility !== 'Public') continue;
      if (!isRestrictedListing(l)) {
        activePublicIds.add(l.id);
      } else {
        if (l.public_id) activePublicIds.add(l.public_id);
        activePublicIds.add(legacyNeutralId(l.id));
        for (const alias of aliasesByListing.get(l.id) || []) activePublicIds.add(alias);
      }
    }

    const ownerProtected = loadOwnerProtections(db);
    const siblingGraph = buildSiblingGraph(parsedListings);
    const recheck = await getRecheckData(d1, asOf, days);

    // 1. Open listing_reports (all 8 reasons)
    const openReportRows = db.prepare(
      "SELECT id, listing_id, reason, created_at FROM listing_reports WHERE disposition = 'open' ORDER BY created_at DESC, id DESC",
    ).all();
    const reportsByListing = new Map();
    for (const r of openReportRows) {
      if (!reportsByListing.has(r.listing_id)) {
        const counts = Object.fromEntries(REPORT_REASONS.map(([reason]) => [reason, 0]));
        reportsByListing.set(r.listing_id, { total: 0, latest: r.created_at, counts });
      }
      const entry = reportsByListing.get(r.listing_id);
      entry.total++;
      if (Object.hasOwn(entry.counts, r.reason)) entry.counts[r.reason]++;
      if (r.created_at > entry.latest) entry.latest = r.created_at;
    }

    // 2. Open provider_requests (counts + listing_id ONLY — NO PII)
    const openRequestRows = db.prepare(
      "SELECT id, listing_id, created_at FROM provider_requests WHERE status = 'New' ORDER BY id",
    ).all().map((r) => ({ id: r.id, listing_id: r.listing_id, created_at: r.created_at }));
    const requestsByListing = new Map();
    for (const req of openRequestRows) {
      if (!req.listing_id) continue;
      requestsByListing.set(req.listing_id, (requestsByListing.get(req.listing_id) || 0) + 1);
    }

    // 3. review_items (answered unapplied + expired deferred + open questions)
    const reviewRows = db.prepare(
      "SELECT id, key, kind, grp, title, detail, listing_id, source, status, owner_note, sort, applied_at, workflow_state, deferred_until, updated_at FROM review_items WHERE kind != 'info' ORDER BY sort, id",
    ).all().map((r) => ({ ...r }));
    const answeredUnapplied = [];
    const expiredDeferred = [];
    const openReviewItems = [];
    const completedOrAnsweredKeys = new Set();
    const openReviewKeys = new Set();
    for (const r of reviewRows) {
      if (r.workflow_state === 'answered' && r.applied_at === '') answeredUnapplied.push(r);
      else if (r.workflow_state === 'deferred' && r.deferred_until !== '' && r.deferred_until <= asOf) expiredDeferred.push(r);
      else if (r.workflow_state === 'open') { openReviewItems.push(r); openReviewKeys.add(r.key); }
      if (r.workflow_state === 'answered' || r.workflow_state === 'completed') completedOrAnsweredKeys.add(r.key);
    }

    // 4. monitor_sources failing in DB + optional --monitor bundles
    const dbFailingSources = db.prepare(
      `SELECT ms.id, ms.source_key, ms.kind, ms.url, ms.domain, ms.consecutive_failures, ms.last_http_status, ms.last_checked_at, msl.listing_id
       FROM monitor_sources ms LEFT JOIN monitor_source_links msl ON msl.source_id = ms.id
       WHERE ms.enabled = 1 AND ms.consecutive_failures > 0`,
    ).all().map((r) => ({ ...r }));
    const monitorData = monitorFiles.length
      ? parseMonitorBundles(monitorFiles)
      : { bundleCount: 0, observations: [], proposals: [], discoveries: [], events: [] };

    // 5. Optional --mco evidence
    const mcoConflictsByListing = new Map();
    let mcoSummary = { loaded: false, date: '', calls: 0, conflicts: 0 };
    if (mcoFile) {
      const mco = JSON.parse(readFileSync(mcoFile, 'utf8'));
      const calls = Array.isArray(mco.calls) ? mco.calls : [];
      let conflictCount = 0;
      for (const c of calls) {
        const flaggedPlans = (c.plans || []).filter((p) => ['conflict', 'mixed'].includes(p.answer) || (p.action && p.action !== 'No change'));
        if (flaggedPlans.length) {
          conflictCount++;
          mcoConflictsByListing.set(c.id, { why: c.why || [], plans: flaggedPlans });
        }
      }
      mcoSummary = { loaded: true, date: mco.date || '', calls: calls.length, conflicts: conflictCount };
    }

    // 6. Optional --questions reconciled against D1 review_items
    const unreconciledQuestions = [];
    let reconciledSkipped = 0;
    if (questionsFile) {
      const parsedQuestions = parseQuestionsMarkdown(questionsFile, byName, new Set(byId.keys()));
      for (const q of parsedQuestions) {
        if (completedOrAnsweredKeys.has(q.key)) {
          reconciledSkipped++;
          continue;
        }
        if (openReviewKeys.has(q.key)) continue; // already open in D1 review_items
        unreconciledQuestions.push(q);
      }
    }

    // 7. Parse --links (filtered to currently referenced URLs ONLY)
    const activeReferencedUrls = new Set();
    for (const l of parsedListings) {
      if (l.retired) continue;
      if (l.website) activeReferencedUrls.add(normalizeUrl(l.website));
      for (const s of l.sources) if (s?.url) activeReferencedUrls.add(normalizeUrl(s.url));
    }
    const rawLinks = linksFile ? parseLinkReport(linksFile) : [];
    const seasonalWindows = activeSeasonalWindows(asOf);
    // First compute content referenced URLs before filtering links
    const preContent = checkContentFiles(publicRoot, asOf, days, seasonalWindows, activePublicIds, categoryNames, new Map());
    for (const u of preContent.referencedUrls) activeReferencedUrls.add(u);

    const filteredLinks = rawLinks.filter((entry) => activeReferencedUrls.has(normalizeUrl(entry.url)));
    const linkMatchesByUrl = new Map();
    for (const entry of filteredLinks) {
      const nu = normalizeUrl(entry.url);
      if (!linkMatchesByUrl.has(nu)) linkMatchesByUrl.set(nu, []);
      linkMatchesByUrl.get(nu).push(entry);
    }
    const content = checkContentFiles(publicRoot, asOf, days, seasonalWindows, activePublicIds, categoryNames, linkMatchesByUrl);

    // 8. Build per-listing signals
    const dueIds = new Set(recheck.due.map((l) => l.id));
    const soonIds = new Set(recheck.soon.map((l) => l.id));
    const callbackDueMap = new Map(recheck.callbacks_due.map((l) => [l.id, l]));
    const callbackUpcomingMap = new Map(recheck.callbacks_upcoming.map((l) => [l.id, l]));
    const soonCutoff = addDays(asOf, days);

    const signalsByListing = new Map();
    const addSignal = (listingId, type, score, label, detail = {}) => {
      if (!signalsByListing.has(listingId)) signalsByListing.set(listingId, []);
      signalsByListing.get(listingId).push({ type, score, label, ...detail });
    };

    for (const [id, rep] of reportsByListing) {
      const reasons = Object.entries(rep.counts).filter(([, n]) => n > 0).map(([r, n]) => `${r}:${n}`).join(', ');
      addSignal(id, 'visitor_report', PRIORITY_SCORES.visitor_report + Math.min(rep.total, 49),
        `${rep.total} open visitor report(s) (${reasons})`, { count: rep.total, counts: rep.counts });
    }
    for (const [id, cb] of callbackDueMap) {
      addSignal(id, 'callback_due', PRIORITY_SCORES.callback_due, `Callback due ${cb.callback_on}`, { callback_on: cb.callback_on });
    }
    for (const [id, cb] of callbackUpcomingMap) {
      if (cb.callback_on <= soonCutoff) {
        addSignal(id, 'callback_upcoming', PRIORITY_SCORES.due_soon, `Callback upcoming ${cb.callback_on}`, { callback_on: cb.callback_on });
      }
    }
    for (const item of answeredUnapplied) {
      if (item.listing_id) addSignal(item.listing_id, 'answered_review', PRIORITY_SCORES.answered_review, `Answered review item #${item.id}`, { review_item_id: item.id });
    }
    for (const item of expiredDeferred) {
      if (item.listing_id) addSignal(item.listing_id, 'expired_deferred', PRIORITY_SCORES.answered_review, `Deferred review item #${item.id} due ${item.deferred_until}`, { review_item_id: item.id });
    }
    for (const item of openReviewItems) {
      if (item.listing_id) addSignal(item.listing_id, 'open_question', PRIORITY_SCORES.open_question, `Open review question #${item.id}`, { review_item_id: item.id });
    }
    for (const q of unreconciledQuestions) {
      if (q.listing_id) addSignal(q.listing_id, 'open_question', PRIORITY_SCORES.open_question, `Unanswered question: ${q.section}`, { question_key: q.key });
    }
    for (const src of dbFailingSources) {
      if (!src.listing_id) continue;
      const repeated = src.consecutive_failures >= 2;
      addSignal(src.listing_id, repeated ? 'monitor_repeated_failure' : 'monitor_failure',
        repeated ? PRIORITY_SCORES.monitor_repeated_failure : PRIORITY_SCORES.monitor_failure,
        `Monitor source failing (${src.consecutive_failures}x, HTTP ${src.last_http_status})`,
        { consecutive_failures: src.consecutive_failures });
    }
    for (const obs of monitorData.observations) {
      if (!obs.listing_id || obs.verified_live) continue;
      const restricted = isRestrictedListing(byId.get(obs.listing_id) || { id: obs.listing_id });
      const safeUrl = obs.url ? sanitizeMonitorText(obs.url, 240, { dv: restricted }) : '';
      const safeSig = obs.signal ? sanitizeMonitorText(obs.signal, 120, { dv: restricted }) : '';
      const safeSum = obs.summary ? sanitizeMonitorText(obs.summary, 200, { dv: restricted }) : '';
      const extraNote = [safeSig, safeSum].filter((x) => x && x !== '[redacted]').join(' — ');
      const label = sanitizeMonitorText(
        `Monitor bundle check failed (HTTP ${obs.http_status || 0})${extraNote ? `: ${extraNote}` : ''}`,
        180,
        { dv: restricted },
      );
      addSignal(obs.listing_id, 'monitor_failure', PRIORITY_SCORES.monitor_failure, label, {
        ...(safeSig ? { signal: safeSig } : {}),
        ...(!restricted && safeSum ? { summary: safeSum } : {}),
        ...(!restricted && safeUrl ? { url: safeUrl } : {}),
      });
    }
    for (const prop of monitorData.proposals) {
      if (!prop.listing_id) continue;
      const restricted = isRestrictedListing(byId.get(prop.listing_id) || { id: prop.listing_id });
      const safeType = sanitizeMonitorText(prop.proposal_type || 'update', 80, { dv: restricted }) || 'update';
      const safeSig = prop.signal ? sanitizeMonitorText(prop.signal, 120, { dv: restricted }) : '';
      const safeSum = prop.summary ? sanitizeMonitorText(prop.summary, 200, { dv: restricted }) : '';
      const safeUrl = prop.url ? sanitizeMonitorText(prop.url, 240, { dv: restricted }) : '';
      const detailNote = [safeSig, safeSum].filter((x) => x && x !== '[redacted]').join(' — ');
      const label = sanitizeMonitorText(
        `Monitor proposal: ${safeType}${detailNote ? ` (${detailNote})` : ''}`,
        180,
        { dv: restricted },
      );
      addSignal(prop.listing_id, 'monitor_proposal', PRIORITY_SCORES.due_soon, label, {
        proposal_type: safeType,
        ...(safeSig ? { signal: safeSig } : {}),
        ...(!restricted && safeSum ? { summary: safeSum } : {}),
        ...(!restricted && safeUrl ? { url: safeUrl } : {}),
      });
    }
    for (const [id, mco] of mcoConflictsByListing) {
      addSignal(id, 'mco_conflict', PRIORITY_SCORES.mco_conflict, `MCO evidence conflict (${mco.plans.length} plan(s))`);
    }

    for (const l of parsedListings) {
      if (l.retired) continue;
      const restricted = isRestrictedListing(l);

      // Safety checks on existing listings (screen per-field like validateListing)
      const dv = isDvListing(l);
      if (dv && (!l.is_sensitive || !l.public_id)) {
        addSignal(l.id, 'safety_conflict', PRIORITY_SCORES.safety_conflict, 'Sensitive listing missing persisted sensitivity/public_id');
      }
      if (!restricted) {
        for (const f of ['name', 'organization', 'description', 'eligibility', 'address', 'hours']) {
          if (l[f] && unsafeStoredText(l[f], { dv, anyShelter: false })) {
            addSignal(l.id, 'safety_conflict', PRIORITY_SCORES.safety_conflict, `Listing ${f} triggers safety screening`);
            break;
          }
        }
      }

      // Link issues matching this listing's website or sources
      const listingUrls = [l.website, ...l.sources.map((s) => s?.url)].filter(Boolean).map(normalizeUrl);
      for (const u of new Set(listingUrls)) {
        for (const match of linkMatchesByUrl.get(u) || []) {
          if (match.group === 'broken') addSignal(l.id, 'broken_link', PRIORITY_SCORES.broken_link, `Broken link: ${match.reason || match.url}`);
          else if (match.group === 'moved') addSignal(l.id, 'moved_link', PRIORITY_SCORES.moved_link, `Moved link -> ${match.finalUrl || 'new URL'}`);
          else addSignal(l.id, 'check_link_hand', PRIORITY_SCORES.mandatory_sweep, `Link check by hand (${match.reason || match.group})`);
        }
      }

      if (l.review_by && l.review_by <= asOf) {
        addSignal(l.id, 'overdue_review_by', PRIORITY_SCORES.overdue_review_by, `review_by passed (${l.review_by})`);
      }
      if (!l.last_verified && !l.last_checked_online) {
        addSignal(l.id, 'never_checked', PRIORITY_SCORES.never_checked, 'Never verified or checked online');
      } else if (dueIds.has(l.id) && !(l.review_by && l.review_by <= asOf)) {
        addSignal(l.id, 'recheck_due', PRIORITY_SCORES.recheck_due, `Recheck due (${l.recheck_due || 'expired availability'})`);
      }

      if (['accepting', 'waitlist', 'not_accepting'].includes(l.accepting_status)) {
        if (!isRealDate(l.accepting_as_of) || diffDays(asOf, l.accepting_as_of) >= 90) {
          addSignal(l.id, 'expired_availability', PRIORITY_SCORES.expired_availability, `accepting_status (${l.accepting_status}) expired (>=90d or undated)`);
        } else if (diffDays(asOf, l.accepting_as_of) >= 60) {
          addSignal(l.id, 'soon_availability', PRIORITY_SCORES.due_soon, `accepting_status (${l.accepting_status}) nears 90d expiry`);
        }
      }

      if (l.status === 'Temporarily closed' || l.status === 'Seasonal') {
        addSignal(l.id, 'closed_or_seasonal', PRIORITY_SCORES.closed_or_seasonal, `Status is ${l.status}${l.review_by ? ` (review_by ${l.review_by})` : ''}`);
      }
      if (!l.sources.length) {
        addSignal(l.id, 'missing_sources', PRIORITY_SCORES.missing_sources, 'Active listing missing public sources');
      }
      if (soonIds.has(l.id) && !dueIds.has(l.id)) {
        const nextSoon = l.review_by && (!l.recheck_due || l.review_by < l.recheck_due) ? l.review_by : (l.recheck_due || 'within window');
        addSignal(l.id, 'due_soon', PRIORITY_SCORES.due_soon, `Recheck due soon (${nextSoon})`);
      }
      if (requestsByListing.has(l.id)) {
        addSignal(l.id, 'open_provider_request', PRIORITY_SCORES.mandatory_sweep, `${requestsByListing.get(l.id)} open provider request(s)`);
      }
    }

    // 9. Mode filtering
    const catLower = category.trim().toLowerCase();
    const isTriggeredForMode = (l, sigs) => {
      if (mode === 'full') return true;
      if (mode === 'category') return l.category.toLowerCase() === catLower;
      if (mode === 'page') return false;
      if (mode === 'answers') return sigs.some((s) => ['answered_review', 'expired_deferred', 'open_question', 'open_provider_request'].includes(s.type));
      if (mode === 'urgent') {
        return sigs.some((s) => s.score >= PRIORITY_SCORES.overdue_fact || s.type === 'broken_link' || s.type === 'monitor_repeated_failure');
      }
      // due (default): any signal on an active listing
      return sigs.length > 0;
    };

    const triggeredStandardGroupIds = new Set();
    const restrictedItems = [];

    for (const l of parsedListings) {
      if (l.retired) continue;
      const sigs = (signalsByListing.get(l.id) || []).sort((a, b) => b.score - a.score || a.type.localeCompare(b.type));
      if (!isTriggeredForMode(l, sigs)) continue;
      if (isRestrictedListing(l)) {
        const maskedId = l.public_id || legacyNeutralId(l.id);
        const prot = [...(ownerProtected.get(l.id)?.keys() ?? [])].sort();
        const prio = sigs.length ? sigs[0].score : PRIORITY_SCORES.mandatory_sweep;
        restrictedItems.push(safeRestrictedSummary(l, maskedId, prio, sigs, prot));
      } else {
        const group = siblingGraph.groupOf(l.id);
        if (group) triggeredStandardGroupIds.add(group.groupId);
      }
    }

    // Build complete sibling packets (pulling in ALL members of any triggered sibling group!)
    const groups = [];
    for (const groupId of [...triggeredStandardGroupIds].sort()) {
      const comp = siblingGraph.groupByListingId.get(groupId);
      if (!comp) continue;
      const members = comp.members.map((m) => {
        const sigs = (signalsByListing.get(m.id) || []).sort((a, b) => b.score - a.score || a.type.localeCompare(b.type));
        const prio = sigs.length ? sigs[0].score : 0;
        const prot = [...(ownerProtected.get(m.id)?.keys() ?? [])].filter((f) => RESEARCH_FIELDS.includes(f)).sort();
        return {
          ...safePublicCopy(m),
          lane: 'standard',
          _base_updated_at: m.updated_at,
          _base_version: m.version,
          protected: prot,
          priority: prio,
          signals: sigs,
        };
      });
      const groupPriority = Math.max(...members.map((m) => m.priority), PRIORITY_SCORES.mandatory_sweep);
      groups.push({
        group_id: comp.groupId,
        lane: 'standard',
        priority: groupPriority,
        match_keys: comp.matchKeys,
        member_ids: comp.memberIds,
        members,
      });
    }
    groups.sort((a, b) => b.priority - a.priority || a.group_id.localeCompare(b.group_id));
    restrictedItems.sort((a, b) => b.priority - a.priority || a.masked_id.localeCompare(b.masked_id));

    const recommendedMode = (reportsByListing.size || callbackDueMap.size || content.facts.overdue.length || dbFailingSources.some((s) => s.consecutive_failures >= 2))
      ? 'urgent' : (answeredUnapplied.length || expiredDeferred.length) ? 'answers' : 'due';

    const report = {
      generated_at: new Date().toISOString(),
      as_of: asOf,
      days,
      mode,
      recommended_mode: recommendedMode,
      ...(category ? { category } : {}),
      ...(page ? { page } : {}),
      snapshot: {
        source_type: snap.sourceType,
        source_path: snap.sourcePath,
        snapshot_sha256: snap.snapshot_sha256,
      },
      summary: {
        standard_groups: groups.length,
        standard_listings: groups.reduce((n, g) => n + g.members.length, 0),
        restricted_listings: restrictedItems.length,
        open_reports: openReportRows.length,
        reported_listings: reportsByListing.size,
        callbacks_due: callbackDueMap.size,
        answered_review_items: answeredUnapplied.length,
        expired_deferred_items: expiredDeferred.length,
        open_review_questions: openReviewItems.length,
        unreconciled_questions: unreconciledQuestions.length,
        reconciled_questions_skipped: reconciledSkipped,
        open_provider_requests: openRequestRows.length,
        failing_monitor_sources: dbFailingSources.length,
        overdue_facts: content.facts.overdue.length,
        due_soon_facts: content.facts.due_soon.length,
        seasonal_facts: content.facts.seasonal.length,
        filtered_links_matched: filteredLinks.length,
        mco_conflicts: mcoSummary.conflicts,
      },
      seasonal_windows: seasonalWindows,
      groups,
      restricted: restrictedItems,
      review_items: {
        answered_unapplied: answeredUnapplied.map((r) => ({
          ...r,
          listing_id: isRestrictedListing(byId.get(r.listing_id) || { id: r.listing_id })
            ? (byId.get(r.listing_id)?.public_id || legacyNeutralId(r.listing_id))
            : r.listing_id,
        })),
        expired_deferred: expiredDeferred.map((r) => ({
          ...r,
          listing_id: isRestrictedListing(byId.get(r.listing_id) || { id: r.listing_id })
            ? (byId.get(r.listing_id)?.public_id || legacyNeutralId(r.listing_id))
            : r.listing_id,
        })),
        open_count: openReviewItems.length,
      },
      provider_requests: {
        open_count: openRequestRows.length,
        items: openRequestRows.map((req) => {
          const target = req.listing_id ? byId.get(req.listing_id) : null;
          return {
            id: req.id,
            listing_id: target && isRestrictedListing(target) ? (target.public_id || legacyNeutralId(target.id)) : req.listing_id,
            created_at: req.created_at,
          };
        }),
      },
      links: {
        total_loaded: rawLinks.length,
        referenced_matched: filteredLinks.length,
        items: filteredLinks,
      },
      monitor: {
        db_failing_sources: dbFailingSources.map((s) => ({
          ...s,
          listing_id: s.listing_id && isRestrictedListing(byId.get(s.listing_id) || { id: s.listing_id })
            ? (byId.get(s.listing_id)?.public_id || legacyNeutralId(s.listing_id))
            : s.listing_id,
        })),
        bundle_count: monitorData.bundleCount,
        observations_failed: monitorData.observations.filter((o) => !o.verified_live).length,
        proposals_count: monitorData.proposals.length,
        discoveries_count: monitorData.discoveries.length,
        events_count: monitorData.events.length,
      },
      mco: mcoSummary,
      questions: {
        unreconciled: unreconciledQuestions,
        reconciled_skipped: reconciledSkipped,
      },
      content: {
        facts: content.facts,
        learn: content.learn,
        needs: content.needs,
        help: content.help,
        words: content.words,
      },
    };

    const markdown = formatTriageMarkdown(report);
    if (outDir) {
      writePrivateDir(outDir);
      const packetsDir = join(outDir, 'packets');
      writePrivateDir(packetsDir);
      for (const old of readdirSync(packetsDir)) {
        if (/^group-\d+\.json$/.test(old)) unlinkSync(join(packetsDir, old));
      }
      writePrivateFile(join(outDir, 'queue.json'), JSON.stringify(report, null, 2) + '\n');
      writePrivateFile(join(outDir, 'queue.md'), markdown);
      groups.forEach((group, idx) => {
        const num = String(idx + 1).padStart(4, '0');
        writePrivateFile(join(packetsDir, `group-${num}.json`), JSON.stringify({
          generated_at: report.generated_at,
          as_of: report.as_of,
          snapshot_sha256: report.snapshot.snapshot_sha256,
          ...group,
        }, null, 2) + '\n');
      });
    }

    return { report, markdown };
  } finally {
    snap.close();
  }
}
