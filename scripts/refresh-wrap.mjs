// Post-apply bookkeeping CLI for /refresh-info:
// builds screened listing-sources-<date>.json, masked private change-log-<date>.md,
// and an optional 1-line docs/PROGRESS.md Decisions Log row.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { classifySensitiveListing, isRestrictedListing, privateTextHits } from '../src/lib/listing-rules.js';
import { legacyNeutralId } from '../src/lib/neutral-id.js';
import { isDvListing, isRealDate, unsafeStoredText, decodeURIComponentSafe } from '../src/validate.js';

const USAGE = `Usage: node scripts/refresh-wrap.mjs --date YYYY-MM-DD --scope "..."
  [--updates <file.json>] [--owner-updates <file.json>] [--additions <file.json>]
  [--apply-report <file.json>] [--questions <file.json>]
  [--sources-out <file.json>] [--changelog-out <file.md>] [--progress-line]`;

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read ${label} (${path}): ${err.message}`);
  }
}

function writePrivateFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function checkSafeText(text, { dv = false, anyShelter = true, checkPrivate = false, context = 'output' } = {}) {
  const s = String(text ?? '');
  if (!s) return '';
  const unsafe = unsafeStoredText(s, { dv, anyShelter });
  if (unsafe) throw new Error(`Refusing unsafe text in ${context}: ${unsafe}`);
  if (checkPrivate) {
    const hits = privateTextHits(s);
    if (hits.length) throw new Error(`Refusing private wording in ${context}: ${hits.join(', ')}`);
  }
  return s;
}

function urlAsWords(s) {
  return decodeURIComponentSafe(String(s ?? '')).replace(/[-_+/?&=.#]+/g, ' ');
}

function isRestrictedIdOrText(id) {
  const s = String(id ?? '').trim();
  if (!s) return true;
  if (/^\[restricted\b/i.test(s) || /^h-/i.test(s) || /domestic[\s_-]*violence/i.test(s)) return true;
  if (isRestrictedListing({ id: s })) return true;
  return classifySensitiveListing({ name: s.replace(/[-_]+/g, ' ') });
}

function maskRestrictedId(id, entry = {}) {
  const pub = typeof entry?.public_id === 'string' ? entry.public_id.trim() : '';
  if (/^h-[a-z0-9]+$/i.test(pub)) return pub;
  const s = String(id ?? '').trim();
  if (/^h-/i.test(s)) return s;
  if (/^\[restricted\b/i.test(s)) return '[restricted listing]';
  return legacyNeutralId(s || 'restricted');
}

function isEntryRestricted(id, entry = {}, applyRestrictedIds = new Set(), note = '', sources = []) {
  const sId = String(id ?? '').trim();
  if (!sId || isRestrictedIdOrText(sId)) return true;
  if (applyRestrictedIds.has(sId) || applyRestrictedIds.has(legacyNeutralId(sId))) return true;
  if (entry?.public_id && applyRestrictedIds.has(String(entry.public_id))) return true;
  if (isRestrictedListing({ id: sId, ...entry }) || isDvListing(entry) || classifySensitiveListing({ id: sId, ...entry })) return true;
  const allSources = Array.isArray(sources) ? sources : [];
  const sourceText = allSources
    .filter((s) => s && typeof s === 'object')
    .map((s) => `${s.label || ''} ${urlAsWords(s.url || '')}`)
    .join(' ');
  const entryText = [
    sId.replace(/[-_]+/g, ' '),
    entry?.name,
    entry?.organization,
    entry?.category,
    entry?.description,
    entry?.eligibility,
    entry?.transit_access,
    entry?.what_to_bring,
    entry?.accessibility,
    entry?.private_notes,
    Array.isArray(entry?.tags) ? entry.tags.join(' ') : entry?.tags,
    note,
    sourceText,
  ].filter(Boolean).join(' ');
  const combinedWords = urlAsWords(entryText);
  if (classifySensitiveListing({ description: combinedWords }) || /\babuse|survivor/i.test(combinedWords)) {
    return true;
  }
  return false;
}

function isPublicNonDvShelter(entry, restricted) {
  if (restricted || !entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (entry.is_sensitive === 1 || entry.is_sensitive === true || entry.is_sensitive === '1' || entry.is_sensitive === 'true') {
    return false;
  }
  if (entry.visibility !== undefined && entry.visibility !== 'Public') return false;
  const hasHousingCategory =
    (typeof entry.category === 'string' && /^(?:Housing\s*(?:and|&)\s*Shelter|Homeless\s+Services|Emergency\s+Shelter)$/i.test(entry.category.trim()))
    || entry.category_slug === 'housing-and-shelter';
  return Boolean(hasHousingCategory);
}

function mergeSources(existing = [], incoming = []) {
  const seen = new Set();
  const out = [];
  for (const s of [...incoming, ...existing]) {
    if (!s || typeof s !== 'object' || !s.url) continue;
    const key = String(s.url).trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ url: key, label: String(s.label || ''), seen: String(s.seen || '') });
    if (out.length >= 3) break;
  }
  return out;
}

function collectBatchEntries(payload, defaultAction, entries, applyRestrictedIds) {
  if (!payload || typeof payload !== 'object') return;
  for (const [id, entry] of Object.entries(payload.updates || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const fields = Object.keys(entry).filter((k) => !k.startsWith('_'));
    const sources = Array.isArray(entry.sources) ? entry.sources : [];
    const note = entry._src || '';
    entries.push({
      id,
      action: defaultAction,
      entry,
      fields,
      note,
      sources,
      restricted: isEntryRestricted(id, entry, applyRestrictedIds, note, sources),
    });
  }
  for (const item of payload.no_change || []) {
    const entry = typeof item === 'string' ? { id: item } : item;
    if (!entry || typeof entry !== 'object') continue;
    const sources = Array.isArray(entry.sources) ? entry.sources : [];
    const note = entry._src || '';
    entries.push({
      id: entry.id,
      action: 'no_change',
      entry,
      fields: [],
      note,
      sources,
      restricted: isEntryRestricted(entry.id, entry, applyRestrictedIds, note, sources),
    });
  }
  for (const item of payload.retire || []) {
    const entry = typeof item === 'string' ? { id: item } : item;
    if (!entry || typeof entry !== 'object') continue;
    const retireUrl = entry._source_url || entry.source_url;
    const retireNote = entry._src || entry._reason || entry.reason || '';
    const sources = Array.isArray(entry.sources)
      ? entry.sources
      : (retireUrl ? [{ url: retireUrl, label: 'Closure notice', seen: '' }] : []);
    entries.push({
      id: entry.id,
      action: 'retire',
      entry,
      fields: ['retired'],
      note: retireNote,
      sources,
      restricted: isEntryRestricted(entry.id, entry, applyRestrictedIds, retireNote, sources),
    });
  }
}

export function runWrap(options = {}) {
  const {
    date,
    scope,
    updatesPath = '',
    ownerUpdatesPath = '',
    additionsPath = '',
    applyReportPath = '',
    questionsPath = '',
    sourcesOut: rawSourcesOut = '',
    changelogOut: rawChangelogOut = '',
  } = options;

  if (!date || !isRealDate(date)) throw new Error(`Invalid or missing --date (expected YYYY-MM-DD).\n${USAGE}`);
  if (!scope || !String(scope).trim()) throw new Error(`Missing --scope description.\n${USAGE}`);
  if (!updatesPath && !ownerUpdatesPath && !additionsPath && !applyReportPath) {
    throw new Error(`Provide at least one of --updates, --owner-updates, --additions, or --apply-report.\n${USAGE}`);
  }

  const sourcesOut = rawSourcesOut || `data/listing-sources-${date}.json`;
  const changelogOut = rawChangelogOut || `data/change-log-${date}.md`;

  const applyReport = applyReportPath ? readJson(applyReportPath, '--apply-report') : null;
  const applyRestrictedIds = new Set(
    [...(applyReport?.restricted_ids || []), ...(applyReport?.masked_ids || [])],
  );
  if (applyReport) {
    for (const candidate of [
      ...(applyReport.updated_ids || []),
      ...(applyReport.checked_ids || []),
      ...(applyReport.stale_ids || []),
      ...(applyReport.missing_ids || []),
      ...(applyReport.held || []).map((h) => String(h).split('.')[0]),
    ]) {
      if (isRestrictedIdOrText(candidate)) applyRestrictedIds.add(String(candidate));
    }
  }

  const entries = [];
  if (updatesPath) collectBatchEntries(readJson(updatesPath, '--updates'), 'update', entries, applyRestrictedIds);
  if (ownerUpdatesPath) collectBatchEntries(readJson(ownerUpdatesPath, '--owner-updates'), 'owner_update', entries, applyRestrictedIds);
  if (additionsPath) {
    const addPayload = readJson(additionsPath, '--additions');
    for (const item of addPayload.listings || addPayload.additions || []) {
      if (!item || typeof item !== 'object') continue;
      const id = item.id || item.name || 'new-listing';
      const note = item._src || item.src || '';
      const sources = Array.isArray(item.sources) ? item.sources : [];
      entries.push({
        id,
        action: 'add',
        entry: item,
        fields: Object.keys(item).filter((k) => !k.startsWith('_')),
        note,
        sources,
        restricted: isEntryRestricted(id, item, applyRestrictedIds, note, sources),
      });
    }
  }

  if (applyReport) {
    const matchedBatchIds = new Set();
    for (const item of entries) {
      const outId = item.restricted ? maskRestrictedId(item.id, item.entry) : item.id;
      matchedBatchIds.add(outId);
      if (item.id) {
        matchedBatchIds.add(item.id);
        matchedBatchIds.add(legacyNeutralId(item.id));
      }
      if (item.entry?.public_id) matchedBatchIds.add(String(item.entry.public_id));
    }
    for (const [action, arr] of [
      ['update', applyReport.updated_ids || []],
      ['no_change', applyReport.checked_ids || []],
    ]) {
      for (const rawId of arr) {
        const sId = String(rawId ?? '').trim();
        if (!sId) continue;
        if (matchedBatchIds.has(sId) || matchedBatchIds.has(legacyNeutralId(sId))) continue;
        const restricted = isEntryRestricted(sId, {}, applyRestrictedIds, '');
        const masked = restricted ? maskRestrictedId(sId) : sId;
        if (matchedBatchIds.has(masked)) continue;
        matchedBatchIds.add(sId);
        matchedBatchIds.add(masked);
        entries.push({
          id: masked,
          action,
          entry: restricted && /^h-/i.test(masked) ? { public_id: masked } : {},
          fields: [],
          note: '',
          sources: [],
          restricted,
        });
      }
    }
  }

  let questionsCount = 0;
  if (questionsPath) {
    const qPayload = readJson(questionsPath, '--questions');
    const list = Array.isArray(qPayload) ? qPayload : (qPayload.items || qPayload.calls || []);
    questionsCount = list.length;
  }

  // Screen & build listing-sources-<date>.json and change-log-<date>.md before writing either file
  const safeScope = checkSafeText(scope, { dv: true, anyShelter: true, context: 'scope' });
  const sourcesListings = {};
  for (const item of entries) {
    const outId = item.restricted ? maskRestrictedId(item.id, item.entry) : item.id;
    const displayName = item.restricted ? '[Restricted listing]' : String(item.entry.name || outId);
    const publicHomelessShelter = isPublicNonDvShelter(item.entry, item.restricted);
    const anyShelter = !publicHomelessShelter;
    const note = checkSafeText(item.note, { dv: item.restricted, anyShelter, context: `note for ${outId}` });
    if (!item.restricted) {
      checkSafeText(displayName, { dv: false, anyShelter, checkPrivate: true, context: `name for ${outId}` });
    }

    const screenedSources = [];
    for (const s of item.sources) {
      if (!s || typeof s !== 'object') continue;
      if (s.label) checkSafeText(s.label, { dv: item.restricted, anyShelter, checkPrivate: true, context: `source label for ${outId}` });
      if (!s.url) continue;
      checkSafeText(s.url, { dv: item.restricted, anyShelter, checkPrivate: true, context: `source url for ${outId}` });
      screenedSources.push({ url: String(s.url).trim(), label: String(s.label || ''), seen: String(s.seen || date) });
    }

    const combinedContext = [
      displayName,
      item.note,
      ...item.sources.map((s) => `${s?.label || ''} ${s?.url || ''}`),
    ].join(' ');
    checkSafeText(combinedContext, { dv: item.restricted, anyShelter, context: `combined context for ${outId}` });

    const prev = sourcesListings[outId];
    sourcesListings[outId] = {
      name: prev?.name || displayName,
      action: item.action,
      note: note || prev?.note || '',
      sources: mergeSources(prev?.sources || [], screenedSources),
    };
  }

  const sourcesDoc = { checked: date, scope: String(scope).trim(), listings: sourcesListings };

  // Screen & build change-log-<date>.md
  const counts = {
    updates: entries.filter((e) => e.action === 'update').length,
    no_change: entries.filter((e) => e.action === 'no_change').length,
    retire: entries.filter((e) => e.action === 'retire').length,
    owner_updates: entries.filter((e) => e.action === 'owner_update').length,
    additions: entries.filter((e) => e.action === 'add').length,
    questions: questionsCount,
  };

  const mdLines = [
    `# Private Change Log — ${date} (${safeScope})`,
    '',
    `- **Date:** ${date}`,
    `- **Scope:** ${safeScope}`,
    `- **Batch summary:** ${counts.updates} researched update(s), ${counts.no_change} unchanged check(s), ${counts.retire} retirement(s), ${counts.owner_updates} owner update(s), ${counts.additions} addition(s), ${counts.questions} call-list question(s).`,
  ];
  if (applyReport) {
    mdLines.push(
      `- **Apply report:** ${applyReport.updated ?? 0} updated, ${applyReport.checked ?? 0} online checks stamped, ${applyReport.unchanged ?? 0} unchanged, ${applyReport.stale ?? 0} stale, ${applyReport.missing ?? 0} missing, ${applyReport.held?.length ?? 0} held.`,
    );
  }
  mdLines.push('', '## Listings Processed', '');
  if (!entries.length) {
    mdLines.push('- None in batch files.');
  } else {
    for (const item of entries) {
      const outId = item.restricted ? maskRestrictedId(item.id, item.entry) : item.id;
      const publicHomelessShelter = isPublicNonDvShelter(item.entry, item.restricted);
      const anyShelter = !publicHomelessShelter;
      const labelId = item.restricted
        ? (outId === '[restricted listing]' ? '[restricted listing]' : `[restricted ${outId}]`)
        : `\`${outId}\``;
      const safeFields = item.fields.filter((f) => f !== 'private_notes' && !(item.restricted && ['address', 'town', 'organization_key'].includes(f)));
      const fieldText = safeFields.length ? ` (${safeFields.join(', ')})` : '';
      const rawNote = item.note ? ` — ${item.note}` : '';
      const line = `- ${labelId} [${item.action}]${fieldText}${rawNote}`;
      checkSafeText(line, { dv: item.restricted, anyShelter, context: `changelog line for ${labelId}` });
      const combinedChangelogContext = [
        line,
        ...item.sources.map((s) => `${s?.label || ''} ${s?.url || ''}`),
      ].join(' ');
      checkSafeText(combinedChangelogContext, { dv: item.restricted, anyShelter, context: `combined changelog context for ${labelId}` });
      mdLines.push(line);
    }
  }
  mdLines.push('');
  const changelogText = mdLines.join('\n');

  const appliedSummary = applyReport
    ? `${applyReport.updated ?? 0} updated, ${applyReport.checked ?? 0} checked online, ${applyReport.held?.length ?? 0} held`
    : `${counts.updates + counts.owner_updates} update(s), ${counts.no_change} checked online, ${counts.retire} retired, ${counts.additions} added`;
  const cleanScope = String(scope).replace(/[\r\n|]+/g, ' ').trim();
  const progressLine = `| ${date} | /refresh-info (${cleanScope}): ${appliedSummary}${questionsCount ? `, ${questionsCount} call-list question(s) queued` : ''}. Sources in ${sourcesOut}; log in ${changelogOut}. |`;
  checkSafeText(progressLine, { dv: true, anyShelter: true, checkPrivate: true, context: 'progress line' });

  writePrivateFile(sourcesOut, JSON.stringify(sourcesDoc, null, 2) + '\n');
  writePrivateFile(changelogOut, changelogText);

  return {
    sourcesOut,
    changelogOut,
    sourcesCount: Object.keys(sourcesListings).length,
    counts,
    progressLine,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({
      options: {
        date: { type: 'string' },
        scope: { type: 'string' },
        updates: { type: 'string' },
        'owner-updates': { type: 'string' },
        additions: { type: 'string' },
        'apply-report': { type: 'string' },
        questions: { type: 'string' },
        'sources-out': { type: 'string' },
        'changelog-out': { type: 'string' },
        'progress-line': { type: 'boolean' },
      },
    });
    const res = runWrap({
      date: values.date,
      scope: values.scope,
      updatesPath: values.updates,
      ownerUpdatesPath: values['owner-updates'],
      additionsPath: values.additions,
      applyReportPath: values['apply-report'],
      questionsPath: values.questions,
      sourcesOut: values['sources-out'],
      changelogOut: values['changelog-out'],
    });
    console.log(`Wrote ${res.sourcesOut} (${res.sourcesCount} listings) and ${res.changelogOut} (mode 0o600).`);
    if (values['progress-line']) console.log(res.progressLine);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
