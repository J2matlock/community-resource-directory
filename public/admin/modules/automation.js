import {
  AGE_GROUPS, COSTS, FIELD_LABELS, api, el, emptyState, formatDateTime, isRealDate,
  pageHead, setNav, show, toast, todayLocal, viewGen,
} from './ui.js';

const views = {
  proposals: ['Staged diffs', '/proposals?status=pending'],
  discoveries: ['Discovery inbox', '/discoveries?status=pending'],
  audit: ['Auto-applied audit log', '/proposals?status=auto_applied'],
  overview: ['Domain health & monitor runs', '/overview'],
  events: ['Pop-up events', '/events'],
};

const get = (path) => api('/automation' + path);
const post = (path, body) => api('/automation' + path, { method: 'POST', body });
const button = (label, onClick, style = 'secondary') => el('button', { type: 'button', class: style, onclick: onClick }, label);
const field = (label, control) => el('div', { class: 'field' }, el('label', {}, label, control));
const input = (name, type = 'text', value = '', required = false) => el('input', { name, type, value, required });
const listingLink = (id, label) => el('a', { href: '#/edit/' + encodeURIComponent(id) }, label);
const meta = (...values) => el('p', { class: 'meta-line' }, values.filter(Boolean).join(' · '));

export function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

// Lock only this card. Decisions elsewhere must leave edits in progress intact.
async function submit(card, action, done, onConflict) {
  const gen = viewGen;
  const current = () => gen === viewGen && card.isConnected;
  if (card.inert) return;
  card.inert = true;
  card.setAttribute('aria-busy', 'true');
  card.querySelector('.action-error')?.remove();
  try {
    const result = await action(current);
    if (!current()) return;
    card.removeAttribute('data-unsaved');
    await done(result, current);
  } catch (err) {
    if (!current()) return;
    if (err.status === 409 && onConflict) {
      const handled = await onConflict(err);
      if (handled !== false) return;
    }
    const errors = Object.values(err.data?.errors || {});
    const message = el('div', { class: 'action-error', role: 'alert', tabindex: '-1' },
      [err.message, ...errors, ...(err.data?.warnings || [])].join(' '));
    if (err.status === 409) {
      message.append(' No changes were made. ', button('Reload latest', () => location.reload()));
    }
    card.append(message);
    card.inert = false;
    message.focus();
  } finally {
    if (current()) {
      card.inert = false;
      card.removeAttribute('aria-busy');
    }
  }
}

function receipt(card, message, listing) {
  const note = el('p', { class: 'callout', role: 'status', tabindex: '-1' }, message,
    listing ? [' · ', listingLink(listing.id, 'Open listing')] : null);
  card.replaceWith(note);
  note.focus({ preventScroll: true });
}

const PROPOSAL_TYPES = {
  field_change: 'Change to review',
  closure_signal: 'Closure alert',
  https_upgrade: 'HTTPS upgrade',
  status_change: 'Status change',
  other: 'Other change',
};

const SOURCE_KINDS = {
  website: 'Website',
  nys_socrata: 'NYS Open Data',
  oasas: 'OASAS',
  hrsa: 'HRSA',
  npi: 'NPI Registry',
  cms: 'CMS Provider Data',
  hud: 'HUD & USDA Housing',
  local_feed: 'Local feed',
  manual: 'Manual',
};

const INTAKE_LABELS = {
  walk_in: 'Walk-in',
  drop_in: 'Drop-in',
  phone: 'Phone',
  online: 'Online',
  referral_required: 'Referral needed',
  appointment_only: 'Appointment needed',
};

const SERVICE_MODE_LABELS = {
  in_person: 'In person',
  telehealth: 'Telehealth',
  mobile: 'Mobile',
  home_visit: 'Home visit',
  phone_only: 'Phone only',
};

const ACCEPTING_LABELS = {
  accepting: 'Taking new people',
  waitlist: 'Waitlist',
  not_accepting: 'Not taking new people',
};

const DISCOVERY_STRING_FIELDS = [
  ['organization', 'Parent organization', 200],
  ['town', 'Town', 80],
  ['hours', 'Hours', 500],
  ['eligibility', 'Who can get help', 1000],
  ['description', 'Description', 4000],
  ['medicaid_notes', 'Insurance notes', 1000],
  ['location_type', 'Location type', 100],
  ['transit_access', 'Transit access', 500],
  ['accessibility', 'Accessibility', 1000],
  ['what_to_bring', 'What to bring', 1000],
];

function parsePayload(raw) {
  const parsed = safeJsonParse(raw, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function cleanStr(value, max = Infinity) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return text.length > max ? '' : text;
}

function pickPrefillList(raw, allowed, { max = 30, itemMax = 60 } = {}) {
  if (!Array.isArray(raw)) return [];
  const allowedSet = allowed ? new Set(allowed) : null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const text = cleanStr(item, itemMax);
    if (!text) continue;
    if (allowedSet && !allowedSet.has(text)) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function safeHttpsSources(raw, today = todayLocal()) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const url = cleanStr(item.url, 500);
    if (!url || !/^https:\/\//i.test(url)) continue;
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.href.length > 500) continue;
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    const label = cleanStr(item.label, 120);
    const rawSeen = cleanStr(item.seen, 10);
    const dateSeen = rawSeen && isRealDate(rawSeen) && rawSeen <= today ? rawSeen : '';
    out.push({ url: parsed.href, label, seen: dateSeen });
    if (out.length >= 3) break;
  }
  return out;
}

// Mirrors src/db/automation.js:discoveryPrefill() so the Discovery inbox card
// previews the exact fields, values, dates, and sources the server will copy.
export function extractDiscoveryPreview(d, { counties = [], plans = [], today = todayLocal() } = {}) {
  const payload = parsePayload(d?.payload_json);
  const why = Object.hasOwn(payload, 'why_valuable') ? cleanStr(payload.why_valuable) : '';
  const directCounties = Object.hasOwn(payload, 'serves_counties')
    ? pickPrefillList(payload.serves_counties, counties, { max: 30, itemMax: 60 })
    : [];
  const serves_counties = directCounties.length
    ? directCounties
    : (Object.hasOwn(payload, 'service_counties')
      ? pickPrefillList(payload.service_counties, counties, { max: 30, itemMax: 60 })
      : []);

  const strings = {};
  for (const [key, , max] of DISCOVERY_STRING_FIELDS) {
    if (!Object.hasOwn(payload, key)) continue;
    const val = cleanStr(payload[key], max);
    if (val) strings[key] = val;
  }

  const age_groups = Object.hasOwn(payload, 'age_groups')
    ? pickPrefillList(payload.age_groups, AGE_GROUPS, { max: 30, itemMax: 60 }) : [];
  const cost = Object.hasOwn(payload, 'cost')
    ? pickPrefillList(payload.cost, COSTS, { max: 30, itemMax: 60 }) : [];
  const medicaid_plans = Object.hasOwn(payload, 'medicaid_plans')
    ? pickPrefillList(payload.medicaid_plans, plans, { max: 30, itemMax: 80 }) : [];
  const intake_method = Object.hasOwn(payload, 'intake_method')
    ? pickPrefillList(payload.intake_method, Object.keys(INTAKE_LABELS), { max: 30, itemMax: 60 }) : [];
  const service_modes = Object.hasOwn(payload, 'service_modes')
    ? pickPrefillList(payload.service_modes, Object.keys(SERVICE_MODE_LABELS), { max: 30, itemMax: 60 }) : [];
  const languages = Object.hasOwn(payload, 'languages')
    ? pickPrefillList(payload.languages, null, { max: 30, itemMax: 60 }) : [];
  const tags = Object.hasOwn(payload, 'tags')
    ? pickPrefillList(payload.tags, null, { max: 30, itemMax: 40 }) : [];

  const acceptingRaw = Object.hasOwn(payload, 'accepting_status') && typeof payload.accepting_status === 'string'
    ? payload.accepting_status : '';
  const accepting_status = Object.hasOwn(ACCEPTING_LABELS, acceptingRaw) ? acceptingRaw : '';
  const rawAsOf = accepting_status && Object.hasOwn(payload, 'accepting_as_of')
    ? cleanStr(payload.accepting_as_of, 10) : '';
  const accepting_as_of = rawAsOf && isRealDate(rawAsOf) && rawAsOf <= today ? rawAsOf : '';

  const sources = Object.hasOwn(payload, 'sources') ? safeHttpsSources(payload.sources, today) : [];

  return {
    why,
    serves_counties,
    strings,
    age_groups,
    cost,
    medicaid_plans,
    intake_method,
    service_modes,
    languages,
    tags,
    accepting_status,
    accepting_as_of,
    sources,
  };
}

const PREFILL_COUNTIES_SENTINEL = '__prefill__';

export function resolveDiscoveryCounties(selectedCounty, prefillCounties = []) {
  if (selectedCounty === PREFILL_COUNTIES_SENTINEL) return [...prefillCounties];
  return selectedCounty ? [selectedCounty] : [];
}

function formatObject(item) {
  return [item.label || item.name, item.url, item.seen].filter(Boolean).join(' · ')
    || Object.entries(item).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${v}`).join(', ');
}

function display(value) {
  if (typeof value === 'string') return value || '(empty)';
  if (value == null) return '(empty)';
  if (Array.isArray(value)) {
    if (!value.length) return '(empty)';
    if (value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      return value.map(formatObject).join('\n');
    }
    return value.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? formatObject(item) : String(item))).join(', ');
  }
  return JSON.stringify(value, null, 2);
}

// Omit field_ids when all fields are selected so multi-field proposals that
// update accepting_status can also override an owner-protected accepting_as_of.
export function buildProposalApproveBody({ expectedListingVersion, allFields, chosenFields, overrideChecked }) {
  const body = { expected_listing_version: expectedListingVersion };
  const allSelected = chosenFields.length === allFields.length;
  if (allFields.length > 1 && !allSelected) {
    body.field_ids = chosenFields.map((f) => f.id);
  }
  if (overrideChecked) {
    body.override_owner_conflict = true;
  }
  return body;
}

function diff(f, audit, selectControl) {
  const old = safeJsonParse(f.old_json, f.old_json ?? '');
  const next = safeJsonParse(f.new_json, f.new_json ?? '');
  const fieldName = String(f.field || '');
  const label = Object.hasOwn(FIELD_LABELS, fieldName)
    ? FIELD_LABELS[fieldName]
    : (fieldName ? fieldName[0].toUpperCase() + fieldName.slice(1).replaceAll('_', ' ') : 'Field');
  const side = (sideLabel, value, style) => el('div', { class: 'change-col ' + style },
    el('p', { class: 'change-label' }, sideLabel), el('p', { class: 'change-text' }, display(value)));
  const changed = JSON.stringify(f.current_value) !== JSON.stringify(audit ? next : old);
  return el('section', { class: 'automation-diff' },
    el('h3', { class: 'change-field' }, label,
      f.owner_conflict === 1 ? el('span', { class: 'badge internal' }, 'Edited by owner — protected') : null),
    selectControl ? el('div', { class: 'checks' }, el('label', {}, selectControl, `Apply ${label}`)) : null,
    el('div', { class: 'change-cols' }, side('Old', old, 'before'), side('New', next, 'after')),
    changed ? el('p', { class: 'inline-warn' }, 'Current value · ', display(f.current_value)) : null,
    f.reason ? meta(f.reason) : null);
}

function proposalCard(p, audit) {
  const path = `/proposals/${encodeURIComponent(p.id)}/`;
  const evidence = safeJsonParse(p.evidence_json, {});
  const multi = !audit && p.fields.length > 1;
  const selections = p.fields.map((f) => ({
    field: f,
    checkbox: multi ? el('input', { type: 'checkbox', autocomplete: 'off', checked: f.owner_conflict !== 1 }) : null,
  }));
  const typeLabel = Object.hasOwn(PROPOSAL_TYPES, p.proposal_type)
    ? PROPOSAL_TYPES[p.proposal_type]
    : String(p.proposal_type || 'other').replaceAll('_', ' ');
  const card = el('article', { class: 'automation-card' },
    el('h2', {}, listingLink(p.listing_id, p.listing_name)),
    el('div', { class: 'row' },
      audit
        ? `Tier 1 · ${Object.hasOwn(PROPOSAL_TYPES, p.proposal_type) ? PROPOSAL_TYPES[p.proposal_type] : PROPOSAL_TYPES.https_upgrade} · ${formatDateTime(p.applied_at)}`
        : `Tier 2 · ${typeLabel}`,
      el('span', { class: 'badge' }, `Confidence ${Math.round(p.confidence * 100)}%`)),
    p.summary ? el('p', {}, p.summary) : null,
    selections.map(({ field: f, checkbox }) => diff(f, audit, checkbox)),
    el('details', {}, el('summary', {}, 'Evidence'), el('pre', {}, display(evidence))));
  if (audit) {
    card.append(button('Undo', () => submit(card, async () => {
      try { return await post(path + 'undo', { expected_listing_version: p.listing_version }); }
      catch (err) {
        if (err.status === 409) err.message = 'Undo blocked. The current website was kept. ' + err.message;
        throw err;
      }
    }, (r) => receipt(card, 'Restored the previous website.', r.listing)), ''));
    return card;
  }

  if (p.fields.length === 0) {
    card.append(el('div', { class: 'row' },
      el('a', { class: 'button secondary', href: '#/edit/' + encodeURIComponent(p.listing_id) }, 'Open listing'),
      button('Dismiss', () => submit(card, () => post(path + 'reject', {}), () => receipt(card, 'Proposal dismissed.')), 'danger')));
    return card;
  }

  const accepting = p.fields.find((f) => f.field === 'accepting_status');
  const nextStatus = accepting ? safeJsonParse(accepting.new_json, null) : null;
  if (accepting && nextStatus !== accepting.current_value && !p.fields.some((f) => f.field === 'accepting_as_of')) {
    const today = todayLocal();
    const rawObserved = typeof evidence?.observed_at === 'string' && (/^\d{4}-\d{2}-\d{2}$/.test(evidence.observed_at) || Number.isFinite(Date.parse(evidence.observed_at)))
      ? evidence.observed_at.slice(0, 10) : '';
    const observedDay = isRealDate(rawObserved) && rawObserved <= today ? rawObserved : '';
    card.append(el('p', { class: 'callout' }, nextStatus === 'unknown'
      ? 'Approving will clear the availability confirmation date.'
      : `Approving will update the availability confirmation date to ${observedDay || 'today'}.`));
  }

  const hasConflict = p.fields.some((f) => f.owner_conflict === 1);
  let asOfConflict = false;
  const override = el('input', { type: 'checkbox', autocomplete: 'off' });
  const overrideNote = el('p', { class: 'inline-warn', role: 'alert', tabindex: '-1', hidden: true });
  const overrideWrap = el('div', { class: 'checks', hidden: !hasConflict },
    el('label', {}, override, 'Override my earlier edit'));

  const selectedFields = () => (multi ? selections.filter((s) => s.checkbox.checked).map((s) => s.field) : p.fields);
  const syncApprove = () => {
    const chosen = selectedFields();
    const needsAsOfAll = asOfConflict && chosen.some((f) => f.field === 'accepting_status');
    const needsOverride = chosen.some((f) => f.owner_conflict === 1) || needsAsOfAll;
    const subsetBlocked = needsAsOfAll && multi && chosen.length < p.fields.length;
    approve.disabled = !chosen.length || subsetBlocked || (needsOverride && !override.checked);
  };

  const approve = button('Approve', () => {
    const chosen = selectedFields();
    if (!chosen.length) return;
    const needsAsOfAll = asOfConflict && chosen.some((f) => f.field === 'accepting_status');
    const needsOverride = chosen.some((f) => f.owner_conflict === 1) || needsAsOfAll;
    if (needsOverride && !override.checked) return;
    if (needsAsOfAll && multi && chosen.length < p.fields.length) return;
    const body = buildProposalApproveBody({
      expectedListingVersion: p.listing_version,
      allFields: p.fields,
      chosenFields: chosen,
      overrideChecked: override.checked,
    });
    submit(
      card,
      () => post(path + 'approve', body),
      (r) => receipt(card, 'Proposal approved.', r.listing),
      (err) => {
        if (!/accepting_as_of/i.test(err.message || '')) return false;
        asOfConflict = true;
        overrideWrap.hidden = false;
        overrideNote.hidden = false;
        overrideNote.textContent = multi
          ? 'Your earlier availability confirmation date (accepting_as_of) is owner-protected. Select all proposed fields and tick "Override my earlier edit" below to approve, or untick Availability.'
          : 'Your earlier availability confirmation date (accepting_as_of) is owner-protected. Tick "Override my earlier edit" below if you want to replace it, then press Approve again.';
        syncApprove();
        overrideNote.focus({ preventScroll: true });
        return true;
      },
    );
  }, '');

  override.addEventListener('change', syncApprove);
  for (const { checkbox } of selections) {
    checkbox?.addEventListener('change', () => {
      card.setAttribute('data-unsaved', '');
      syncApprove();
    });
  }
  card.append(overrideNote, overrideWrap);
  syncApprove();
  card.append(el('div', { class: 'row' }, approve, button('Reject', () =>
    submit(card, () => post(path + 'reject', {}), () => receipt(card, 'Proposal rejected.')), 'danger')));
  return card;
}

function select(name, values, current, placeholder) {
  const control = el('select', { name, required: name === 'category' },
    placeholder ? el('option', { value: '' }, placeholder) : null,
    values.map((value) => el('option', { value }, value)));
  control.value = values.includes(current) ? current : '';
  return control;
}

function discoveryCard(d, categories, counties, plans = []) {
  const path = `/discoveries/${encodeURIComponent(d.id)}/decision`;
  const preview = extractDiscoveryPreview(d, { counties, plans });
  const initialCounty = counties.includes(d.county) ? d.county : '';
  const defaultCounties = preview.serves_counties.length
    ? preview.serves_counties
    : (initialCounty ? [initialCounty] : []);

  const prefillRows = [];
  const addDetail = (label, value) => {
    prefillRows.push(el('dt', {}, label), el('dd', {}, value));
  };
  if (preview.serves_counties.length > 1 || (preview.serves_counties.length === 1 && preview.serves_counties[0] !== initialCounty)) {
    addDetail('Counties served', preview.serves_counties.join(', '));
  }
  for (const [key, label] of DISCOVERY_STRING_FIELDS) {
    if (Object.hasOwn(preview.strings, key)) addDetail(label, preview.strings[key]);
  }
  if (preview.age_groups.length) addDetail('Age groups', preview.age_groups.join(', '));
  if (preview.cost.length) addDetail('Cost', preview.cost.join(', '));
  if (preview.medicaid_plans.length) addDetail('Insurance', preview.medicaid_plans.join(', '));
  const howToGetHelp = [...new Set([
    ...preview.intake_method.map((v) => INTAKE_LABELS[v]),
    ...preview.service_modes.map((v) => SERVICE_MODE_LABELS[v]),
  ])];
  if (howToGetHelp.length) addDetail('How to get help', howToGetHelp.join(', '));
  if (preview.accepting_status) {
    const dateNote = preview.accepting_as_of ? ` (as of ${preview.accepting_as_of})` : '';
    addDetail('Availability', ACCEPTING_LABELS[preview.accepting_status] + dateNote);
  }
  if (preview.languages.length) addDetail('Languages', preview.languages.join(', '));
  if (preview.tags.length) addDetail('Search words', preview.tags.join(', '));
  if (preview.sources.length) {
    addDetail('Sources', el('ul', { class: 'discovery-sources' }, preview.sources.map((s) => el('li', {},
      el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer' },
        s.label || s.url, el('span', { class: 'visually-hidden' }, ' (opens in a new tab)')),
      s.seen ? ` · seen ${s.seen}` : null))));
  }
  const prefillBox = prefillRows.length ? el('div', { class: 'discovery-prefill-box' },
    el('dl', { class: 'discovery-prefill' }, prefillRows),
    el('p', { class: 'hint discovery-prefill-note' }, 'These details will be copied into the listing automatically when you click Approve.')) : null;

  const countySelect = el('select', { name: 'county' },
    el('option', { value: '' }, 'Unspecified'),
    defaultCounties.length > 1
      ? el('option', { value: PREFILL_COUNTIES_SENTINEL }, `All suggested (${defaultCounties.join(', ')})`)
      : null,
    counties.map((c) => el('option', { value: c }, c)));
  countySelect.value = defaultCounties.length > 1
    ? PREFILL_COUNTIES_SENTINEL
    : (defaultCounties[0] || '');

  const sourceLabel = Object.hasOwn(SOURCE_KINDS, d.source_kind) ? SOURCE_KINDS[d.source_kind] : d.source_kind;
  const visibility = select('visibility', ['Internal', 'Public'], 'Internal');
  const approve = el('button', { type: 'submit' }, 'Approve as Internal listing');
  visibility.addEventListener('change', () => { approve.textContent = `Approve as ${visibility.value} listing`; });
  const decide = (action, message) => submit(form, () => post(path, { action }), () => receipt(form, message));
  const form = el('form', { class: 'automation-card', autocomplete: 'off' },
    el('h2', {}, d.name),
    meta(sourceLabel, d.county, d.category, `Relevance score ${d.score}`),
    preview.why ? el('p', { class: 'discovery-summary' }, preview.why) : null,
    prefillBox,
    el('div', { class: 'grid2' },
      field('Name', input('name', 'text', d.name, true)),
      field('Category', select('category', categories, d.category, 'Choose a category…')),
      field('County served', countySelect),
      field('Phone', input('phone', 'tel', d.phone)),
      field('Website', input('website', 'text', d.website)),
      field('Office address', input('address', 'text', d.address))),
    el('div', { class: 'checks' }, el('label', {}, input('confirm_office_address', 'checkbox', 'yes'),
      'I confirm this is an office address. Never enter a shelter location.')),
    field('Visibility', visibility),
    el('div', { class: 'row' }, approve,
      button('Mark Duplicate', () => decide('duplicate', 'Marked as duplicate.')),
      button('Dismiss', () => decide('dismiss', 'Discovery dismissed.'))));
  form.addEventListener('input', () => form.setAttribute('data-unsaved', ''));
  form.addEventListener('change', () => form.setAttribute('data-unsaved', ''));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const { county, confirm_office_address, ...values } = Object.fromEntries(new FormData(form));
    const serves_counties = resolveDiscoveryCounties(county, defaultCounties);
    const listing_patch = { ...values, serves_counties, confirm_office_address: !!confirm_office_address };
    submit(form, async (current) => {
      try { return await post(path, { action: 'approve', listing_patch }); }
      catch (err) {
        if (!current() || !err.data?.warnings?.length || Object.keys(err.data.errors || {}).length) throw err;
        if (!confirm(err.data.warnings.join('\n') + '\nSave anyway?')) throw err;
        return post(path, { action: 'approve', listing_patch: { ...listing_patch, confirm_warnings: true } });
      }
    }, (r) => receipt(form, `Created ${r.listing.visibility} listing.`, r.listing));
  });
  return form;
}

function table(title, headings, rows) {
  return el('section', {}, el('h2', {}, title), rows.length
    ? el('div', { class: 'monitor-table', tabindex: '0', role: 'region', 'aria-label': title },
      el('table', {},
        el('thead', {}, el('tr', {}, headings.map((h) => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, rows.map((row) => el('tr', {}, row.map((value) => el('td', {}, value === '' || value == null ? '—' : value)))))))
    : el('p', { class: 'hint' }, 'No records yet.'));
}

function monitorTables({ domains, sources, runs }) {
  const date = (value) => value && formatDateTime(value);
  const sourceKind = (k) => (Object.hasOwn(SOURCE_KINDS, k) ? SOURCE_KINDS[k] : k);
  return [
    table('Domains', ['Domain', 'Enabled sources', 'Failing sources', 'Last check', 'Last success'],
      domains.map((d) => [d.domain || 'No domain', d.enabled_sources, d.failing_sources, date(d.last_checked_at), date(d.last_success_at)])),
    table('Monitored sources', ['Source', 'Last status', 'HTTP', 'Failures in a row', 'Last success', 'Error'],
      sources.map((s) => [el('div', {}, el('strong', {}, s.name), meta(s.domain, sourceKind(s.kind), s.enabled ? '' : 'Disabled'), s.url),
        s.last_status, s.last_http_status, s.consecutive_failures, date(s.last_success_at), s.error_note])),
    table('Recent monitor runs', ['Run', 'Finished', 'Status', 'Checked', 'Errors', 'Staged', 'Auto-applied', 'Discovered'],
      runs.map((r) => [`#${r.id} · ${sourceKind(r.source_kind)}`, date(r.finished_at), r.status, r.checked_count,
        r.error_count, r.staged_count, r.auto_applied_count, r.discovery_count])),
  ];
}

// Locate the ZIP End of Central Directory (EOCD) record, scanning backward up
// to the 65,535-byte max ZIP comment length and verifying the comment length
// reaches the exact end of the buffer.
export function findZipEocd(bytes) {
  if (!bytes || bytes.length < 22) return -1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minPos = Math.max(0, bytes.length - 22 - 65535);
  for (let pos = bytes.length - 22; pos >= minPos; pos--) {
    if (view.getUint32(pos, true) !== 0x06054b50) continue;
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen === bytes.length) return pos;
  }
  return -1;
}

// Read only the monitor artifact's bundle*.json entries, in memory. The ZIP
// central directory gives the sizes even for streamed uploads. Never use
// archive paths on disk or send the digest to the server.
export async function artifactParts(file) {
  const invalid = new Error('Cannot read this monitor ZIP. Extract it and select the bundle JSON files.');
  if (file.size > 32000000 || file.size < 22) throw invalid;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (pos) => view.getUint16(pos, true);
  const u32 = (pos) => view.getUint32(pos, true);
  const end = findZipEocd(bytes);
  if (end < 0 || u16(end + 10) > 1000) throw invalid;
  const cdStart = u32(end + 16);
  if (cdStart > end) throw invalid;
  let pos = cdStart;
  const parts = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 32000000;
  for (let i = 0; i < u16(end + 10); i++) {
    if (pos + 46 > end || u32(pos) !== 0x02014b50) throw invalid;
    const nameLen = u16(pos + 28);
    const extraLen = u16(pos + 30);
    const commentLen = u16(pos + 32);
    if (pos + 46 + nameLen + extraLen + commentLen > end) throw invalid;
    let name;
    try { name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen)); }
    catch { throw invalid; }
    const entry = pos;
    pos += 46 + nameLen + extraLen + commentLen;
    if (!/(^|\/)bundle[^/]*\.json$/i.test(name)) continue;
    const header = u32(entry + 42);
    const method = u16(entry + 10);
    const size = u32(entry + 24);
    const compSize = u32(entry + 20);
    remaining -= size;
    if (remaining < 0 || size > 1000000 || header + 30 > cdStart || u32(header) !== 0x04034b50 ||
        (u16(entry + 8) & 1) || ![0, 8].includes(method)) throw invalid;
    const start = header + 30 + u16(header + 26) + u16(header + 28);
    const stop = start + compSize;
    if (start > cdStart || stop > cdStart) throw invalid;
    let stream = file.slice(start, stop).stream();
    if (method === 8) {
      try { stream = stream.pipeThrough(new DecompressionStream('deflate-raw')); }
      catch { throw invalid; }
    }
    const reader = stream.getReader();
    const data = new Uint8Array(size);
    let offset = 0;
    let crc = -1;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (offset + value.length > size) { await reader.cancel().catch(() => {}); throw invalid; }
        data.set(value, offset);
        offset += value.length;
        for (const byte of value) {
          crc ^= byte;
          for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
      }
      if (offset !== size || (~crc >>> 0) !== u32(entry + 16)) throw invalid;
      parts.push({ name, text: decoder.decode(data) });
    } catch {
      await reader.cancel().catch(() => {});
      throw invalid;
    }
  }
  if (!parts.length) throw invalid;
  return parts;
}

function parseBundle({ name, text }) {
  let bundle;
  try { bundle = JSON.parse(text); }
  catch { throw new Error(name + ' must contain valid JSON.'); }
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || !bundle.idempotency_key || !bundle.source_kind) {
    throw new Error(name + ' needs a monitor bundle with an idempotency key and source kind.');
  }
  if (new TextEncoder().encode(JSON.stringify(bundle)).length > 100000) {
    throw new Error(name + ' exceeds the 100,000-byte import limit.');
  }
  return bundle;
}

function overview(data) {
  const tables = el('div', {}, monitorTables(data));
  const file = el('input', { type: 'file', multiple: true, accept: '.json,.zip,application/json,application/zip' });
  const paste = el('textarea', { rows: 4, spellcheck: 'false', autocomplete: 'off' });
  const result = el('p', { role: 'status' });
  const form = el('form', { class: 'automation-card' },
    el('h2', {}, 'Import monitor bundle'),
    el('p', { class: 'hint' }, 'Choose the JSON from npm run monitor:run or a downloaded GitHub Actions artifact. Your current Cloudflare Access login is used. Safe HTTPS upgrades may apply immediately.'),
    field('JSON files or GitHub Actions ZIP', file), field('Or paste bundle JSON', paste),
    el('button', { type: 'submit' }, 'Import bundle'), result);
  async function refreshTables(current) {
    try {
      const latest = await get('/overview');
      if (current()) tables.replaceChildren(...monitorTables(latest));
    } catch {
      if (current()) result.append(el('span', { class: 'hint' }, ' Reload to refresh the tables.'));
    }
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    result.replaceChildren();
    submit(form, async (current) => {
      if (file.files.length && paste.value.trim()) throw new Error('Choose files or paste JSON. Clear one before importing.');
      const parts = [];
      for (const selected of file.files) {
        if (/\.zip$/i.test(selected.name)) parts.push(...await artifactParts(selected));
        else parts.push({ name: selected.name, text: await selected.text() });
      }
      if (!current()) return;
      if (!parts.length) parts.push({ name: 'The paste box', text: paste.value });
      const bundles = parts.map(parseBundle);
      if (bundles.length > 1 && !confirm(`Import all ${bundles.length} bundles? Safe HTTPS upgrades may apply immediately.`)) return false;
      let importedCount = 0;
      try {
        for (const [index, bundle] of bundles.entries()) {
          if (!current()) return;
          const { run, idempotent } = await post('/import', bundle);
          if (!current()) return;
          importedCount++;
          result.append(el('p', { class: 'hint' },
            `Run #${run.id} ${idempotent ? 'was already imported' : 'imported'} · ${run.staged_count} staged · ${run.auto_applied_count} auto-applied · ${run.discovery_count} discoveries.`,
            bundles.length > 1 ? ` (${index + 1} of ${bundles.length})` : ''));
        }
      } catch (err) {
        if (importedCount > 0 && current()) await refreshTables(current);
        throw err;
      }
      return true;
    }, async (imported, current) => {
      if (!imported) return;
      form.reset();
      await refreshTables(current);
    });
  });
  return [form, tables];
}

export function eventEndedOrExpired(event, nowMs = Date.now()) {
  const ended = event.ends_at * 1000 <= nowMs;
  const expired = event.expires_at * 1000 <= nowMs;
  return { ended, expired };
}

function eventCard(event, refresh) {
  const { ended, expired } = eventEndedOrExpired(event);
  const date = (key) => formatDateTime(event[key] * 1000);
  const card = el('article', { class: 'automation-card', tabindex: '-1' },
    el('h2', {}, event.title),
    el('div', { class: 'row' }, el('span', { class: 'badge' }, event.event_status),
      event.approved ? 'Approved' : null, expired ? 'Expired' : ended ? 'Ended' : null,
      event.listing_id ? listingLink(event.listing_id, event.listing_id) : null),
    meta(event.county, event.location_text, event.url),
    event.summary ? el('p', {}, event.summary) : null,
    el('p', {}, date('starts_at'), ' – ', date('ends_at'), ' · Expires ', date('expires_at')));
  function change(action) {
    submit(card, () => post(`/events/${encodeURIComponent(event.id)}/status`, { action, expected_status: event.event_status }), (result) => {
      const updated = eventCard(result.event, refresh);
      card.replaceWith(updated);
      updated.focus({ preventScroll: true });
      toast(action === 'publish' ? 'Event approved and published.' : 'Event cancelled.');
    }, refresh);
  }
  if (event.event_status !== 'cancelled') {
    card.append(el('div', { class: 'row' },
      event.event_status === 'draft' && !expired && !ended ? button('Approve & Publish', () => change('publish'), '') : null,
      button('Cancel', () => change('cancel'), 'danger')));
  }
  return card;
}

export function localSeconds(value) {
  // A datetime-local string has no offset (YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS).
  // Date applies the device zone on the selected date. Reject times normalized across a spring DST gap.
  const trimmed = String(value ?? '').trim();
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/);
  if (!match) throw new Error('Choose a valid local date and time.');
  const date = new Date(trimmed);
  const expectedLen = match[2] !== undefined ? 19 : 16;
  if (!Number.isFinite(date.getTime()) ||
      new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, expectedLen) !== trimmed) {
    throw new Error('Choose a valid local date and time.');
  }
  return Math.floor(date.getTime() / 1000);
}

function eventForm(queue, refresh) {
  const time = (name) => input(name, 'datetime-local', '', true);
  const form = el('form', { class: 'automation-card', autocomplete: 'off' },
    el('h2', {}, 'Create an event draft'),
    el('p', { class: 'hint' }, 'Use public details only. Leave out private contacts and sensitive locations.'),
    field('Title', input('title', 'text', '', true)),
    field('Summary', el('textarea', { name: 'summary', maxlength: 2000, rows: 2 })),
    el('div', { class: 'grid2' },
      field('County', input('county')), field('Location', input('location_text')),
      field('Website (https://)', input('url', 'url')), field('Linked listing ID (optional)', input('listing_id'))),
    el('p', { class: 'hint' }, `Local time (${Intl.DateTimeFormat().resolvedOptions().timeZone}). The event stays visible until expiry.`),
    el('div', { class: 'grid2' },
      field('Starts', time('starts_at')), field('Ends', time('ends_at')), field('Expires', time('expires_at'))),
    el('button', { type: 'submit' }, 'Save draft'));
  form.addEventListener('input', () => form.setAttribute('data-unsaved', ''));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit(form, () => {
      const body = Object.fromEntries(new FormData(form));
      if (body.url && !/^https:\/\//i.test(body.url)) throw new Error('Use a website starting with https://.');
      for (const key of ['starts_at', 'ends_at', 'expires_at']) body[key] = localSeconds(body[key]);
      if (body.starts_at > body.ends_at || body.ends_at > body.expires_at) {
        throw new Error('The end must be at or after the start. Expiry must be at or after the end.');
      }
      if (!body.listing_id) delete body.listing_id;
      return post('/events', body);
    }, ({ event }) => {
      form.reset();
      queue.querySelector('.empty')?.remove();
      const draft = eventCard(event, refresh);
      queue.prepend(draft);
      draft.focus();
      toast('Draft saved. Review it before publishing.');
    });
  });
  return form;
}

export async function viewAutomation(section, categories, counties, plans = []) {
  const gen = viewGen;
  const key = Object.hasOwn(views, section) ? section : 'proposals';
  const [title, path] = views[key];
  setNav('automation');
  document.title = `${title} · Automation · Directory admin`;
  const nav = el('nav', { class: 'row pills', 'aria-label': 'Automation' },
    Object.entries(views).map(([id, [label]]) => el('a', {
      href: '#/automation/' + id, 'aria-current': id === key ? 'page' : null,
    }, label)));
  const content = el('div', { class: 'automation' }, el('p', { role: 'status' }, 'Loading…'));
  show(pageHead('Automation'), nav, content);
  try {
    const data = await get(path);
    if (gen !== viewGen || !content.isConnected) return;
    if (key === 'overview') {
      content.replaceChildren(...overview(data));
      return;
    }
    const queue = el('div', { 'aria-label': title, role: 'region' });
    const resource = key === 'audit' ? 'proposals' : key;
    const card = (item) => {
      if (key === 'discoveries') return discoveryCard(item, categories, counties, plans);
      if (key === 'events') return eventCard(item, refreshEvents);
      return proposalCard(item, key === 'audit');
    };
    // A conflict refresh supersedes any pending pagination request. Keep
    // the create form mounted so an event in progress survives the reload.
    let pageGen = 0;
    const more = button('Load more', () => loadPage(false));
    function refreshEvents() {
      return loadPage(true);
    }
    async function loadPage(refresh) {
      const request = ++pageGen;
      const current = () => gen === viewGen && request === pageGen && content.isConnected;
      more.disabled = true;
      // Items already decided have left their queues and become receipts.
      const offset = queue.querySelectorAll('.automation-card').length;
      try {
        const page = await get(refresh ? path : path + (path.includes('?') ? '&' : '?') + 'offset=' + offset);
        if (!current()) return;
        if (refresh) queue.replaceChildren();
        append(page);
        if (refresh) toast('This event was already updated elsewhere — refreshed', { long: true });
      } catch (err) {
        if (!current()) return;
        toast(refresh ? `This event was already updated elsewhere. Refresh failed. ${err.message}` : err.message, { long: true });
      } finally {
        if (current()) more.disabled = false;
      }
    }
    function append(page) {
      queue.append(...page[resource].map(card));
      if (!page.total && !queue.childElementCount) queue.append(emptyState('No items in this view'));
      more.hidden = page.offset + page[resource].length >= page.total;
    }
    append(data);
    content.replaceChildren(...(key === 'events' ? [eventForm(queue, refreshEvents)] : []), queue, more);
  } catch (err) {
    if (gen !== viewGen || !content.isConnected) return;
    content.replaceChildren(el('p', { role: 'alert' }, err.message),
      button('Retry', () => viewAutomation(key, categories, counties, plans)));
  }
}
