import { api, el, emptyState, formatDateTime, pageHead, setNav, show, toast, viewGen } from './ui.js';

const views = {
  proposals: ['Staged diffs', '/proposals?status=pending'],
  discoveries: ['Discovery inbox', '/discoveries?status=pending'],
  audit: ['Auto-applied audit log', '/proposals?status=auto_applied'],
  overview: ['Domain health & monitor runs', '/overview'],
  events: ['Pop-up events', '/events'],
};

const get = path => api('/automation' + path);
const post = (path, body) => api('/automation' + path, { method: 'POST', body });
const button = (label, onClick, style = 'secondary') => el('button', { type: 'button', class: style, onclick: onClick }, label);
const field = (label, control) => el('div', { class: 'field' }, el('label', {}, label, control));
const input = (name, type = 'text', value = '', required = false) => el('input', { name, type, value, required });
const listingLink = (id, label) => el('a', { href: '#/edit/' + encodeURIComponent(id) }, label);
const meta = (...values) => el('p', { class: 'meta-line' }, values.filter(Boolean).join(' · '));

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
      await onConflict();
      return;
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

const FIELD_LABELS = {
  name: 'Name', organization: 'Parent organization', category: 'Category', tags: 'Search words', phone: 'Phone',
  fax: 'Fax', email: 'Email', website: 'Website', address: 'Office address', town: 'Town', serves_counties: 'Counties served',
  intake_method: 'How to start', service_modes: 'Service options', accepting_status: 'Availability',
  accepting_as_of: 'Availability confirmed on', languages: 'Languages', transit_access: 'Transit access',
  what_to_bring: 'What to bring', accessibility: 'Accessibility', location_type: 'Location type',
  hours: 'Hours', eligibility: 'Who can get help', age_groups: 'Age groups', cost: 'Cost', medicaid_plans: 'Insurance',
  medicaid_notes: 'Insurance notes', description: 'Description (public)', private_notes: 'Private notes', status: 'Status',
  review_by: 'Re-check by', visibility: 'Visibility', last_verified: 'Last confirmed with the program',
  last_checked_online: 'Last checked online', sources: 'Sources', retired: 'Retired',
};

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

function parsePayload(raw) {
  if (!raw || typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function safeHttpsSources(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const url = cleanStr(item.url);
    if (!url || !/^https:\/\//i.test(url)) continue;
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password) continue;
    if (seen.has(parsed.href)) continue;
    seen.add(parsed.href);
    out.push({ url, label: cleanStr(item.label) });
    if (out.length >= 3) break;
  }
  return out;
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
    if (value.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
      return value.map(formatObject).join('\n');
    }
    return value.map(item => (item && typeof item === 'object' && !Array.isArray(item) ? formatObject(item) : String(item))).join(', ');
  }
  return JSON.stringify(value, null, 2);
}

function diff(field, audit, select) {
  const old = JSON.parse(field.old_json);
  const next = JSON.parse(field.new_json);
  const label = FIELD_LABELS[field.field] || field.field[0].toUpperCase() + field.field.slice(1).replaceAll('_', ' ');
  const side = (sideLabel, value, style) => el('div', { class: 'change-col ' + style },
    el('p', { class: 'change-label' }, sideLabel), el('p', { class: 'change-text' }, display(value)));
  const changed = JSON.stringify(field.current_value) !== JSON.stringify(audit ? next : old);
  return el('section', { class: 'automation-diff' },
    el('h3', { class: 'change-field' }, label,
      field.owner_conflict === 1 ? el('span', { class: 'badge internal' }, 'Edited by owner — protected') : null),
    select ? el('div', { class: 'checks' }, el('label', {}, select, `Apply ${label}`)) : null,
    el('div', { class: 'change-cols' }, side('Old', old, 'before'), side('New', next, 'after')),
    changed ? el('p', { class: 'inline-warn' }, 'Current value · ', display(field.current_value)) : null,
    field.reason ? meta(field.reason) : null);
}

function proposalCard(p, audit) {
  const path = `/proposals/${p.id}/`;
  const version = { expected_listing_version: p.listing_version };
  const evidence = JSON.parse(p.evidence_json);
  const multi = !audit && p.fields.length > 1;
  const selections = p.fields.map(f => ({
    field: f,
    checkbox: multi ? el('input', { type: 'checkbox', autocomplete: 'off', checked: f.owner_conflict !== 1 }) : null,
  }));
  const card = el('article', { class: 'automation-card' },
    el('h2', {}, listingLink(p.listing_id, p.listing_name)),
    el('div', { class: 'row' },
      audit
        ? `Tier 1 · ${PROPOSAL_TYPES[p.proposal_type] || PROPOSAL_TYPES.https_upgrade} · ${formatDateTime(p.applied_at)}`
        : `Tier 2 · ${PROPOSAL_TYPES[p.proposal_type] || p.proposal_type.replaceAll('_', ' ')}`,
      el('span', { class: 'badge' }, `Confidence ${Math.round(p.confidence * 100)}%`)),
    p.summary ? el('p', {}, p.summary) : null,
    selections.map(({ field: f, checkbox }) => diff(f, audit, checkbox)),
    el('details', {}, el('summary', {}, 'Evidence'), el('pre', {}, display(evidence))));
  if (audit) {
    card.append(button('Undo', () => submit(card, async () => {
      try { return await post(path + 'undo', version); }
      catch (err) {
        if (err.status === 409) err.message = 'Undo blocked. The current website was kept. ' + err.message;
        throw err;
      }
    }, r => receipt(card, 'Restored the previous website.', r.listing)), ''));
    return card;
  }

  if (p.fields.length === 0) {
    card.append(el('div', { class: 'row' },
      el('a', { class: 'button secondary', href: '#/edit/' + encodeURIComponent(p.listing_id) }, 'Open listing'),
      button('Dismiss', () => submit(card, () => post(path + 'reject', {}), () => receipt(card, 'Proposal dismissed.')), 'danger')));
    return card;
  }

  const accepting = p.fields.find(f => f.field === 'accepting_status');
  const nextStatus = accepting && JSON.parse(accepting.new_json);
  if (accepting && nextStatus !== accepting.current_value && !p.fields.some(f => f.field === 'accepting_as_of')) {
    const observedDay = typeof evidence?.observed_at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(evidence.observed_at)
      ? evidence.observed_at.slice(0, 10) : '';
    card.append(el('p', { class: 'callout' }, nextStatus === 'unknown'
      ? 'Approving will clear the availability confirmation date.'
      : `Approving will update the availability confirmation date to ${observedDay || 'today'}.`));
  }
  const hasConflict = p.fields.some(f => f.owner_conflict === 1);
  const override = el('input', { type: 'checkbox', autocomplete: 'off' });
  const selectedFields = () => (multi ? selections.filter(s => s.checkbox.checked).map(s => s.field) : p.fields);
  const approve = button('Approve', () => {
    const chosen = selectedFields();
    if (!chosen.length) return;
    const needsOverride = chosen.some(f => f.owner_conflict === 1);
    if (needsOverride && !override.checked) return;
    const body = { ...version };
    if (multi) body.field_ids = chosen.map(f => f.id);
    if (needsOverride && override.checked) body.override_owner_conflict = true;
    submit(card, () => post(path + 'approve', body), r => receipt(card, 'Proposal approved.', r.listing));
  }, '');
  const syncApprove = () => {
    const chosen = selectedFields();
    const needsOverride = chosen.some(f => f.owner_conflict === 1);
    approve.disabled = !chosen.length || (needsOverride && !override.checked);
  };
  if (hasConflict) {
    override.addEventListener('change', syncApprove);
    card.append(el('div', { class: 'checks' }, el('label', {}, override, 'Override my earlier edit')));
  }
  for (const { checkbox } of selections) {
    checkbox?.addEventListener('change', () => {
      card.setAttribute('data-unsaved', '');
      syncApprove();
    });
  }
  syncApprove();
  card.append(el('div', { class: 'row' }, approve, button('Reject', () =>
    submit(card, () => post(path + 'reject', {}), () => receipt(card, 'Proposal rejected.')), 'danger')));
  return card;
}

function select(name, values, current, placeholder) {
  const control = el('select', { name, required: name === 'category' },
    placeholder ? el('option', { value: '' }, placeholder) : null,
    values.map(value => el('option', { value }, value)));
  control.value = values.includes(current) ? current : '';
  return control;
}

function discoveryCard(d, categories, counties) {
  const path = `/discoveries/${d.id}/decision`;
  const payload = parsePayload(d.payload_json);
  const why = Object.hasOwn(payload, 'why_valuable') ? cleanStr(payload.why_valuable) : '';
  const rawCounties = Object.hasOwn(payload, 'serves_counties') && Array.isArray(payload.serves_counties)
    ? payload.serves_counties
    : (Object.hasOwn(payload, 'service_counties') && Array.isArray(payload.service_counties) ? payload.service_counties : []);
  const servesCounties = stringList(rawCounties).filter(c => counties.includes(c));
  const initialCounty = counties.includes(d.county) ? d.county : '';

  const prefillRows = [];
  const addDetail = (label, value) => {
    prefillRows.push(el('dt', {}, label), el('dd', {}, value));
  };
  if (servesCounties.length > 1 || (servesCounties.length === 1 && servesCounties[0] !== (d.county || ''))) {
    addDetail('Counties served', servesCounties.join(', '));
  }
  const ageGroups = Object.hasOwn(payload, 'age_groups') ? stringList(payload.age_groups) : [];
  if (ageGroups.length) addDetail('Age groups', ageGroups.join(', '));
  const cost = Object.hasOwn(payload, 'cost') ? stringList(payload.cost) : [];
  if (cost.length) addDetail('Cost', cost.join(', '));
  const plans = Object.hasOwn(payload, 'medicaid_plans') ? stringList(payload.medicaid_plans) : [];
  if (plans.length) addDetail('Insurance', plans.join(', '));
  const hours = Object.hasOwn(payload, 'hours') ? cleanStr(payload.hours) : '';
  if (hours) addDetail('Hours', hours);
  const eligibility = Object.hasOwn(payload, 'eligibility') ? cleanStr(payload.eligibility) : '';
  if (eligibility) addDetail('Eligibility', eligibility);
  const description = Object.hasOwn(payload, 'description') ? cleanStr(payload.description) : '';
  if (description) addDetail('Description', description);
  const intake = Object.hasOwn(payload, 'intake_method')
    ? stringList(payload.intake_method).filter(v => Object.hasOwn(INTAKE_LABELS, v)).map(v => INTAKE_LABELS[v])
    : [];
  const modes = Object.hasOwn(payload, 'service_modes')
    ? stringList(payload.service_modes).filter(v => Object.hasOwn(SERVICE_MODE_LABELS, v)).map(v => SERVICE_MODE_LABELS[v])
    : [];
  const howToGetHelp = [...new Set([...intake, ...modes])];
  if (howToGetHelp.length) addDetail('How to get help', howToGetHelp.join(', '));
  const acceptingRaw = Object.hasOwn(payload, 'accepting_status') ? cleanStr(payload.accepting_status) : '';
  if (acceptingRaw && Object.hasOwn(ACCEPTING_LABELS, acceptingRaw)) {
    const asOf = Object.hasOwn(payload, 'accepting_as_of') ? cleanStr(payload.accepting_as_of) : '';
    const dateNote = /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? ` (as of ${asOf})` : '';
    addDetail('Availability', ACCEPTING_LABELS[acceptingRaw] + dateNote);
  }
  const sources = Object.hasOwn(payload, 'sources') ? safeHttpsSources(payload.sources) : [];
  if (sources.length) {
    addDetail('Sources', el('ul', { class: 'discovery-sources' }, sources.map(s => el('li', {},
      el('a', { href: s.url, target: '_blank', rel: 'noopener noreferrer' }, s.label || s.url)))));
  }
  const prefillBox = prefillRows.length ? el('div', { class: 'discovery-prefill-box' },
    el('dl', { class: 'discovery-prefill' }, prefillRows),
    el('p', { class: 'hint discovery-prefill-note' }, 'These details will be copied into the listing automatically when you click Approve.')) : null;

  const sourceLabel = Object.hasOwn(SOURCE_KINDS, d.source_kind) ? SOURCE_KINDS[d.source_kind] : d.source_kind;
  const visibility = select('visibility', ['Internal', 'Public'], 'Internal');
  const approve = el('button', { type: 'submit' }, 'Approve as Internal listing');
  visibility.addEventListener('change', () => { approve.textContent = `Approve as ${visibility.value} listing`; });
  const decide = (action, message) => submit(form, () => post(path, { action }), () => receipt(form, message));
  const form = el('form', { class: 'automation-card', autocomplete: 'off' },
    el('h2', {}, d.name),
    meta(sourceLabel, d.county, d.category, `Relevance score ${d.score}`),
    why ? el('p', { class: 'discovery-summary' }, why) : null,
    prefillBox,
    el('div', { class: 'grid2' },
      field('Name', input('name', 'text', d.name, true)),
      field('Category', select('category', categories, d.category, 'Choose a category…')),
      field('County served', select('county', counties, d.county, 'Unspecified')),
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
  form.addEventListener('submit', e => {
    e.preventDefault();
    const { county, confirm_office_address, ...values } = Object.fromEntries(new FormData(form));
    const serves_counties = servesCounties.length > 0 && county === initialCounty
      ? servesCounties
      : (county ? [county] : []);
    const listing_patch = { ...values, serves_counties, confirm_office_address: !!confirm_office_address };
    submit(form, async current => {
      try { return await post(path, { action: 'approve', listing_patch }); }
      catch (err) {
        if (!current() || !err.data?.warnings?.length || Object.keys(err.data.errors || {}).length) throw err;
        if (!confirm(err.data.warnings.join('\n') + '\nSave anyway?')) throw err;
        return post(path, { action: 'approve', listing_patch: { ...listing_patch, confirm_warnings: true } });
      }
    }, r => receipt(form, `Created ${r.listing.visibility} listing.`, r.listing));
  });
  return form;
}

function table(title, headings, rows) {
  return el('section', {}, el('h2', {}, title), rows.length
    ? el('div', { class: 'monitor-table', tabindex: '0', role: 'region', 'aria-label': title },
      el('table', {},
        el('thead', {}, el('tr', {}, headings.map(h => el('th', { scope: 'col' }, h)))),
        el('tbody', {}, rows.map(row => el('tr', {}, row.map(value => el('td', {}, value === '' || value == null ? '—' : value)))))))
    : el('p', { class: 'hint' }, 'No records yet.'));
}

function monitorTables({ domains, sources, runs }) {
  const date = value => value && formatDateTime(value);
  return [
    table('Domains', ['Domain', 'Enabled sources', 'Failing sources', 'Last check', 'Last success'],
      domains.map(d => [d.domain || 'No domain', d.enabled_sources, d.failing_sources, date(d.last_checked_at), date(d.last_success_at)])),
    table('Monitored sources', ['Source', 'Last status', 'HTTP', 'Failures in a row', 'Last success', 'Error'],
      sources.map(s => [el('div', {}, el('strong', {}, s.name), meta(s.domain, SOURCE_KINDS[s.kind] || s.kind, s.enabled ? '' : 'Disabled'), s.url),
        s.last_status, s.last_http_status, s.consecutive_failures, date(s.last_success_at), s.error_note])),
    table('Recent monitor runs', ['Run', 'Finished', 'Status', 'Checked', 'Errors', 'Staged', 'Auto-applied', 'Discovered'],
      runs.map(r => [`#${r.id} · ${SOURCE_KINDS[r.source_kind] || r.source_kind}`, date(r.finished_at), r.status, r.checked_count,
        r.error_count, r.staged_count, r.auto_applied_count, r.discovery_count])),
  ];
}

// Read only the monitor artifact's bundle*.json entries, in memory. The ZIP
// central directory gives the sizes even for streamed uploads. Never use
// archive paths on disk or send the digest to the server.
async function artifactParts(file) {
  const invalid = new Error('Cannot read this monitor ZIP. Extract it and select the bundle JSON files.');
  if (file.size > 32000000 || file.size < 22) throw invalid;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const u16 = pos => view.getUint16(pos, true);
  const u32 = pos => view.getUint32(pos, true);
  const end = bytes.length - 22;
  if (u32(end) !== 0x06054b50 || u16(end + 10) > 1000) throw invalid;
  let pos = u32(end + 16);
  const parts = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let remaining = 32000000;
  for (let i = 0; i < u16(end + 10); i++) {
    if (pos + 46 > end || u32(pos) !== 0x02014b50) throw invalid;
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + u16(pos + 28)));
    const entry = pos;
    pos += 46 + u16(pos + 28) + u16(pos + 30) + u16(pos + 32);
    if (!/(^|\/)bundle[^/]*\.json$/i.test(name)) continue;
    const header = u32(entry + 42);
    const method = u16(entry + 10);
    const size = u32(entry + 24);
    remaining -= size;
    if (remaining < 0 || size > 1000000 || header + 30 > end || u32(header) !== 0x04034b50 ||
        (u16(entry + 8) & 1) || ![0, 8].includes(method)) throw invalid;
    const start = header + 30 + u16(header + 26) + u16(header + 28);
    const stop = start + u32(entry + 20);
    if (stop > u32(end + 16)) throw invalid;
    let stream = file.slice(start, stop).stream();
    if (method === 8) {
      try { stream = stream.pipeThrough(new DecompressionStream('deflate-raw')); }
      catch { throw invalid; }
    }
    const reader = stream.getReader();
    const data = new Uint8Array(size);
    let offset = 0;
    let crc = -1;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > size) { await reader.cancel(); throw invalid; }
      data.set(value, offset);
      offset += value.length;
      for (const byte of value) {
        crc ^= byte;
        for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
      }
    }
    if (offset !== size || (~crc >>> 0) !== u32(entry + 16)) throw invalid;
    parts.push({ name, text: decoder.decode(data) });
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
  form.addEventListener('submit', e => {
    e.preventDefault();
    result.textContent = '';
    submit(form, async current => {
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
      for (const [index, bundle] of bundles.entries()) {
        if (!current()) return;
        const { run, idempotent } = await post('/import', bundle);
        if (!current()) return;
        result.append(el('span', { class: 'hint' },
          `Run #${run.id} ${idempotent ? 'was already imported' : 'imported'} · ${run.staged_count} staged · ${run.auto_applied_count} auto-applied · ${run.discovery_count} discoveries.`,
          bundles.length > 1 ? ` (${index + 1} of ${bundles.length})` : ''));
      }
      return true;
    }, async (imported, current) => {
      if (!imported) return;
      form.reset();
      try {
        const latest = await get('/overview');
        if (current()) tables.replaceChildren(...monitorTables(latest));
      } catch {
        if (current()) result.textContent += ' Reload to refresh the tables.';
      }
    });
  });
  return [form, tables];
}

function eventCard(event, refresh) {
  const expired = event.expires_at * 1000 <= Date.now();
  const date = key => formatDateTime(event[key] * 1000);
  const card = el('article', { class: 'automation-card', tabindex: '-1' },
    el('h2', {}, event.title),
    el('div', { class: 'row' }, el('span', { class: 'badge' }, event.event_status),
      event.approved ? 'Approved' : null, expired ? 'Expired' : null,
      event.listing_id ? listingLink(event.listing_id, event.listing_id) : null),
    meta(event.county, event.location_text, event.url),
    event.summary ? el('p', {}, event.summary) : null,
    el('p', {}, date('starts_at'), ' – ', date('ends_at'), ' · Expires ', date('expires_at')));
  function change(action) {
    submit(card, () => post(`/events/${event.id}/status`, { action, expected_status: event.event_status }), result => {
      const updated = eventCard(result.event, refresh);
      card.replaceWith(updated);
      updated.focus({ preventScroll: true });
      toast(action === 'publish' ? 'Event approved and published.' : 'Event cancelled.');
    }, refresh);
  }
  if (event.event_status !== 'cancelled') card.append(el('div', { class: 'row' },
    event.event_status === 'draft' && !expired ? button('Approve & Publish', () => change('publish'), '') : null,
    button('Cancel', () => change('cancel'), 'danger')));
  return card;
}

function localSeconds(value) {
  // A datetime-local string has no offset. Date applies the device zone
  // on the selected date. Reject times normalized across a spring DST gap.
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) ||
      new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) !== value) {
    throw new Error('Choose a valid local date and time.');
  }
  return Math.floor(date.getTime() / 1000);
}

function eventForm(queue, refresh) {
  const time = name => input(name, 'datetime-local', '', true);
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
  form.addEventListener('submit', e => {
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

export async function viewAutomation(section, categories, counties) {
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
    const card = item => {
      if (key === 'discoveries') return discoveryCard(item, categories, counties);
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
      button('Retry', () => viewAutomation(key, categories, counties)));
  }
}
