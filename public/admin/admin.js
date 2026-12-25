// Admin panel. Every value from the database or the provider form is shown
// with textContent or input.value, never as HTML (rule 5).

import {
  COSTS, STATUSES, main, el, api, MSG_LOGIN, MSG_OFFLINE, toast, runAction, show, showKeepingPlace,
  formatDate, formatDateTime, todayLocal, telHref, phoneLink, badges, emptyState, pageHead, setNav,
  textField, checkGroup, selectField, showProblems, viewGen, beginView, setRegionTimezone, planOptions,
} from './modules/ui.js';
import { viewAutomation } from './modules/automation.js';
import { refreshHealth } from './modules/health.js';
import { viewReview, reviewCard } from './modules/review.js';
import { reportSummary, reportControl } from './modules/reports.js';
import { startCalls, viewCalls, resumeCalls, recentEvents } from './modules/calls.js';

let COUNTIES = ['Regional']; // filled from the server's region settings
const AGE_GROUPS = ['Children', 'Youth 16–24', 'Adults', 'Seniors'];
let lists = { categories: [], plans: [] };
let dirty = false;
// The edit form's "keep the draft now" function while a save of it is waiting.
let pendingDraft = null;

// ---------- helpers ----------
function showError(err) {
  const missing = err.status === 404;
  show(el('div', { class: 'error-page', role: 'alert' },
    el('h1', {}, missing ? 'Not found' : 'Something went wrong'),
    el('p', {}, missing ? 'That listing or page doesn\'t exist. It may have been removed, or the link is wrong.' : err.message),
    el('p', {}, missing
      ? el('a', { class: 'button', href: '#/listings' }, 'Go to all listings')
      : el('button', { type: 'button', onclick: () => location.reload() }, 'Reload'))));
}

// Display only: when a listing was last checked and whether a re-check is due
// (the same date the "Due for re-check" view uses: the server works it out,
// 3 months for basic-needs and safety categories, 12 for the rest, or a
// re-check date that has passed). Words carry the meaning; colour only supports it.
function checkedWords(l) {
  if (l.last_verified) return `confirmed ${formatDate(l.last_verified)}`;
  if (l.last_checked_online) return `checked online ${formatDate(l.last_checked_online)}`;
  return 'never checked';
}

function verifiedState(l) {
  const today = todayLocal();
  if (l.review_by && l.review_by <= today) return el('span', { class: 'state state-due' }, `Re-check due (${formatDate(l.review_by)})`);
  const due = l.recheck_due;
  if (!due) return el('span', { class: 'state state-never' }, 'Not checked yet');
  if (due <= today) return el('span', { class: 'state state-due' }, `Re-check due · ${checkedWords(l)}`);
  return el('span', { class: `state ${l.last_verified ? 'state-ok' : 'state-never'}` }, l.last_verified ? `Confirmed ${formatDate(l.last_verified)}` : `Checked online ${formatDate(l.last_checked_online)} · not yet confirmed`);
}

async function loadLists() {
  const gen = viewGen;
  const [c, p] = await Promise.all([api('/lists/categories'), api('/lists/plans')]);
  if (gen !== viewGen) return;
  lists = { categories: c.items.map((i) => i.name), plans: p.items.map((i) => i.name) };
  return [c, p];
}

// These actions replace the entire page on success. Keep the current controls
// still while saving and refreshing, without locking navigation or the next page.
async function runPageAction(button, action) {
  const gen = viewGen;
  if (main.inert) return;
  main.inert = true;
  try {
    await runAction(button, action);
  } finally {
    if (gen === viewGen) main.inert = false;
  }
}

// ---------- Listings view ----------
const listFilters = { q: '', retired: false, questions: false, visibility: '', category: '' };
// Where the owner was in the list, so coming back from a listing lands on it
// again (with 400+ listings, starting over at the top on every edit is slow).
const listPlace = { y: 0, id: '' };
// When the owner clicks an "open questions" highlight badge, jump straight to
// the open-questions box at the top of the Edit page.
let focusAttentionNext = false;

function questionsBadge(listingId, count, listingName) {
  if (!count) return null;
  return el('a', {
    class: 'badge questions-link',
    href: `#/edit/${encodeURIComponent(listingId)}`,
    onclick: () => { focusAttentionNext = true; listPlace.y = window.scrollY; listPlace.id = listingId; },
  },
  `${count} open question${count === 1 ? '' : 's'} · check & verify`,
  listingName ? el('span', { class: 'visually-hidden' }, `: ${listingName}`) : null);
}

async function viewListings() {
  const gen = viewGen;
  setNav('listings');
  document.title = 'Listings: Directory admin';
  const [{ listings }] = await Promise.all([api('/listings'), loadLists()]);
  if (gen !== viewGen) return;

  const results = el('ul', { class: 'items', 'aria-label': 'Listings' });
  const count = el('p', { class: 'count-line', role: 'status' });
  const questionsLabel = el('span');

  function render() {
    const q = listFilters.q.trim().toLowerCase();
    const withQuestions = listings.filter((l) => (listFilters.retired || !l.retired) && l.open_questions > 0).length;
    questionsLabel.textContent = `Has open questions (${withQuestions})`;
    const shown = listings.filter((l) => {
      if (!listFilters.retired && l.retired) return false;
      if (listFilters.questions && !(l.open_questions > 0)) return false;
      if (listFilters.visibility && l.visibility !== listFilters.visibility) return false;
      if (listFilters.category && l.category !== listFilters.category) return false;
      if (!q) return true;
      return [l.name, l.organization, l.category, l.town, l.tags.join(' '), l.phone, l.private_notes].join(' ').toLowerCase().includes(q);
    });
    count.textContent = `${shown.length} of ${listings.length} listings`;
    results.replaceChildren(...shown.map((l) => el('li', { class: `item${l.retired ? ' is-retired' : ''}${l.visibility === 'Internal' ? ' is-internal' : ''}${l.open_questions > 0 ? ' has-questions' : ''}` },
      el('div', { class: 'item-main' },
        el('a', { class: 'item-name', href: `#/edit/${l.id}`, 'data-id': l.id, onclick: () => { listPlace.y = window.scrollY; listPlace.id = l.id; } }, l.name),
        el('p', { class: 'item-meta' }, [l.category, l.town].filter(Boolean).join(' · '))),
      el('div', { class: 'item-side' },
        el('span', { class: 'item-badges' }, questionsBadge(l.id, l.open_questions, l.name), badges(l)),
        verifiedState(l)),
    )));
    if (!shown.length) {
      results.append(el('li', { class: 'item-empty' }, emptyState('No listings match', 'Try fewer or different words, or change the filters above.')));
    }
  }

  const search = el('input', { type: 'search', id: 'list-search', 'aria-describedby': 'list-search-hint', value: listFilters.q, oninput: (e) => { listFilters.q = e.target.value; render(); } });
  const vis = el('select', { id: 'list-vis', onchange: (e) => { listFilters.visibility = e.target.value; render(); } },
    el('option', { value: '' }, 'Public and Internal'), el('option', { value: 'Public' }, 'Public only'), el('option', { value: 'Internal' }, 'Internal only'));
  vis.value = listFilters.visibility;
  const cat = el('select', { id: 'list-cat', onchange: (e) => { listFilters.category = e.target.value; render(); } },
    el('option', { value: '' }, 'All categories'), ...lists.categories.map((c) => el('option', { value: c }, c)));
  cat.value = listFilters.category;

  show(
    pageHead('Listings', el('a', { href: '#/new', class: 'button' }, '+ Add a listing')),
    el('div', { class: 'toolbar filter-panel' },
      el('div', { class: 'field field-search' }, el('label', { for: 'list-search' }, 'Search'),
        el('span', { class: 'hint', id: 'list-search-hint' }, 'Name, town, category, search words, phone or private notes.'), search),
      el('div', { class: 'field' }, el('label', { for: 'list-vis' }, 'Visibility'), vis),
      el('div', { class: 'field' }, el('label', { for: 'list-cat' }, 'Category'), cat),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: listFilters.questions, onchange: (e) => { listFilters.questions = e.target.checked; render(); } }), questionsLabel),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: listFilters.retired, onchange: (e) => { listFilters.retired = e.target.checked; render(); } }), 'Show retired'),
    ),
    count,
    results,
  );
  render();
  if (listPlace.id) {
    const link = results.querySelector(`a[data-id="${CSS.escape(listPlace.id)}"]`);
    if (link) { window.scrollTo(0, listPlace.y); link.focus({ preventScroll: true }); }
    listPlace.id = '';
  }
}

// ---------- Edit / Add view ----------
// Sources as text in the form: one per line, "web address | what it shows | date seen".
function sourcesToText(list) {
  return (list || []).map((s) => [s.url, s.label, s.seen].filter(Boolean).join(' | ')).join('\n');
}
function textToSources(text) {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [url = '', label = '', seen = ''] = line.split('|').map((p) => p.trim());
    return { url, label, seen };
  });
}

function readForm(form) {
  const v = (n) => form.elements[n]?.value ?? '';
  const checked = (n) => [...form.querySelectorAll(`input[name="${n}"]:checked`)].map((i) => i.value);
  return {
    name: v('name'), organization: v('organization'), category: v('category'),
    tags: v('tags').split(',').map((t) => t.trim()).filter(Boolean),
    phone: v('phone'), fax: v('fax'), email: v('email'), website: v('website'),
    address: v('address'), town: v('town'),
    intake_method: checked('intake_method'), service_modes: checked('service_modes'),
    accepting_status: v('accepting_status'), accepting_as_of: v('accepting_as_of'),
    languages: v('languages').split('\n').map((t) => t.trim()).filter(Boolean),
    transit_access: v('transit_access'), what_to_bring: v('what_to_bring'),
    accessibility: v('accessibility'), location_type: v('location_type'),
    serves_counties: checked('serves_counties'), hours: v('hours'), eligibility: v('eligibility'),
    age_groups: checked('age_groups'), cost: checked('cost'), medicaid_plans: checked('medicaid_plans'),
    medicaid_notes: v('medicaid_notes'), description: v('description'), private_notes: v('private_notes'),
    status: v('status'), review_by: v('review_by'), visibility: form.querySelector('input[name="visibility"]:checked')?.value,
    last_verified: v('last_verified'),
    last_checked_online: v('last_checked_online'),
    sources: textToSources(v('sources')),
    ...(form.elements.handle_note ? { handle_note: v('handle_note') } : {}),
    confirm_office_address: form.elements.confirm_office_address?.checked === true,
  };
}

// ---------- Change history ----------
// Changes made in the same save are grouped into one card: when, who, then
// each field's Before and After. For longer text the words that changed are
// marked (struck through = removed, highlighted = added). Text only, no HTML.
const FIELD_LABELS = {
  name: 'Name', organization: 'Parent organization', category: 'Category', tags: 'Search words', phone: 'Phone',
  fax: 'Fax', email: 'Email', website: 'Website', address: 'Office address', town: 'Town', serves_counties: 'Counties served',
  intake_method: 'How to start', service_modes: 'Service options', accepting_status: 'Availability',
  accepting_as_of: 'Availability confirmed on', languages: 'Languages', transit_access: 'Transit access',
  what_to_bring: 'What to bring', accessibility: 'Accessibility', location_type: 'Location type',
  hours: 'Hours', eligibility: 'Who can get help', age_groups: 'Age groups', cost: 'Cost', medicaid_plans: 'Insurance accepted',
  medicaid_notes: 'Insurance notes', description: 'Description (public)', private_notes: 'Private notes', status: 'Status',
  review_by: 'Re-check by', visibility: 'Visibility', last_verified: 'Last confirmed with the program', last_checked_online: 'Last checked online', sources: 'Sources', retired: 'Retired',
};

function whoChanged(by) {
  if (!by) return '';
  if (by.includes('@')) return 'by you';
  return `by ${by.replace(/\s+\d{4}-\d{2}-\d{2}$/, '')}`;
}

// Word-level differences (longest common subsequence). Returns
// [{ text, kind: 'same' | 'del' | 'ins' }]; null if the texts are too long.
function wordDiff(a, b) {
  const x = a.split(/(\s+)/), y = b.split(/(\s+)/);
  if (x.length * y.length > 400000) return null;
  const n = x.length, m = y.length, L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  const push = (text, kind) => { const last = out[out.length - 1]; if (last && last.kind === kind) last.text += text; else out.push({ text, kind }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { push(x[i], 'same'); i++; j++; } else if (L[i + 1][j] >= L[i][j + 1]) { push(x[i], 'del'); i++; } else { push(y[j], 'ins'); j++; }
  }
  while (i < n) push(x[i++], 'del');
  while (j < m) push(y[j++], 'ins');
  // Mostly rewritten: marking nearly every word helps no one, so show plain text.
  const words = (k) => out.filter((o) => o.kind === k).reduce((t, o) => t + o.text.split(/\s+/).filter(Boolean).length, 0);
  if (words('same') < Math.max(words('del'), words('ins')) * 0.6) return null;
  return out;
}

function diffSide(parts, side) {
  const p = el('p', { class: 'change-text' });
  for (const part of parts) {
    if (part.kind === 'same') p.append(part.text);
    else if (part.kind === side) p.append(el(side, {}, el('span', { class: 'visually-hidden' }, side === 'del' ? ' [removed: ' : ' [added: '), part.text, el('span', { class: 'visually-hidden' }, '] ')));
  }
  return p;
}

function restoreButton(h, listing, handleRequest) {
  const gen = viewGen;
  if (!Object.hasOwn(FIELD_LABELS, h.field) || h.field === 'retired' || !h.old_json) return null;
  let previous;
  try { previous = JSON.parse(h.old_json); } catch { return null; }
  const current = listing[h.field];
  if (Array.isArray(current) ? !Array.isArray(previous) : typeof previous !== 'string') return null;
  const display = (v) => (Array.isArray(v) ? (h.field === 'sources' ? sourcesToText(v) : v.join(', ')) : v) || '(empty)';
  const label = FIELD_LABELS[h.field];
  return el('button', { type: 'button', class: 'secondary restore-field', onclick: () => {
    if (hasUnsaved()) { toast('Save your changes first.'); return; }
    const body = { history_id: h.id, expected_version: listing.version };
    const feedback = el('div', { role: 'alert' });
    const dialog = el('dialog', { 'aria-labelledby': 'restore-title', onclose: () => dialog.remove() },
      el('h2', { id: 'restore-title' }, `Restore ${label}?`),
      el('strong', {}, 'Current value'), el('p', { class: 'change-text' }, display(current)),
      el('strong', {}, 'Restored value'), el('p', { class: 'change-text' }, display(previous)),
      feedback,
      el('div', { class: 'row' }, el('button', { type: 'button', class: 'secondary', autofocus: true, onclick: () => dialog.close() }, 'Cancel'),
        el('button', { type: 'button', onclick: (e) => runPageAction(e.currentTarget, async () => {
          try {
            await api(`/listings/${encodeURIComponent(listing.id)}/restore-field`, { method: 'POST', body });
          } catch (err) {
            if (gen !== viewGen || !dialog.isConnected) return;
            if (err.data?.warnings?.length && !Object.keys(err.data.errors || {}).length) {
              body.confirm_warnings = true;
              feedback.replaceChildren(el('p', { class: 'inline-warn' }, err.data.warnings.join(' ')));
            }
            if (err.data?.errors?.address?.includes('Tick')) {
              feedback.replaceChildren(el('label', {}, el('input', { type: 'checkbox', onchange: (e) => {
                body.confirm_office_address = e.target.checked;
              } }), 'I confirm this is a public office address.'));
            }
            throw new Error(Object.values(err.data?.errors || {}).join(' ') || err.message);
          }
          if (gen !== viewGen || !dialog.isConnected) return;
          dialog.close();
          toast(`${label} restored.`);
          await viewEdit(listing.id, { handleRequest, again: '.history-heading' }).catch(() => {
            if (gen === viewGen) toast('Restored. Reload to see the latest version.');
          });
        }) }, 'Restore this value')));
    main.append(dialog);
    dialog.showModal();
  } }, 'Restore this value', el('span', { class: 'visually-hidden' }, ` for ${label}`));
}

function changeRow(h, listing, handleRequest) {
  const label = FIELD_LABELS[h.field] || h.field.replace(/_/g, ' ');
  if (h.redacted) return el('li', { class: 'change' }, el('p', { class: 'change-field' }, label),
    el('span', { class: 'hint' }, 'Redacted for safety — cannot restore'));
  if (h.field === 'created') return el('li', { class: 'change' }, el('p', { class: 'change-field' }, 'Listing created'), el('p', { class: 'change-text' }, h.new_value || ''));
  const before = h.old_value ?? '', after = h.new_value ?? '';
  const long = before.length > 60 && after.length > 60;
  const parts = long ? wordDiff(before, after) : null;
  const col = (title, text, side) => el('div', { class: `change-col ${side}` },
    el('p', { class: 'change-label' }, title),
    parts ? diffSide(parts, side === 'before' ? 'del' : 'ins') : el('p', { class: 'change-text' }, text || '(empty)'));
  return el('li', { class: 'change' }, el('p', { class: 'change-field' }, label),
    el('div', { class: 'change-cols' }, col('Before', before, 'before'), col('After', after, 'after')), restoreButton(h, listing, handleRequest));
}

function historyList(history, listing, handleRequest) {
  const groups = [];
  for (const h of history) {
    const g = groups[groups.length - 1];
    if (g && g.at === h.changed_at && g.by === h.changed_by) g.rows.push(h);
    else groups.push({ at: h.changed_at, by: h.changed_by, rows: [h] });
  }
  return el('ol', { class: 'history-list' }, groups.map((g) => el('li', { class: 'history-save' },
    el('h3', {}, `${formatDateTime(g.at)} `, el('span', { class: 'who' }, whoChanged(g.by))),
    el('ul', { class: 'changes' }, g.rows.map((h) => changeRow(h, listing, handleRequest))))));
}

function expectedListing(listing) {
  return { expected_version: listing.version, expected_updated_at: listing.updated_at };
}

// `again` is set when the page is rebuilt after Save, Verified today, Retire or
// Restore: the scroll position is kept and focus goes to that button.
async function viewEdit(id, { prefill = null, fromRequest = null, okToPublish = false, again = null, handleRequest = null, verificationNote = '' } = {}) {
  const jumpToQuestions = focusAttentionNext;
  focusAttentionNext = false;
  const gen = viewGen;
  setNav('listings');
  let listing = null;
  let history = [];
  let verificationEvents = [];
  let reviewItems = [];
  let reports = [];
  let siblings = [];
  const [data] = await Promise.all([
    id ? api(`/listings/${encodeURIComponent(id)}`) : null,
    loadLists(),
  ]);
  if (gen !== viewGen) return;
  if (id) {
    listing = data.listing;
    history = data.history;
    verificationEvents = data.verification_events;
    reviewItems = data.review_items || [];
    reports = data.open_reports || [];
    siblings = data.siblings || [];
  }
  const l = listing ?? {
    // No category until the owner picks one: a pre-filled one could put a
    // half-done listing in the wrong place on the public site.
    name: '', organization: '', category: '', tags: [], phone: '', fax: '', email: '', website: '',
    address: '', town: '', serves_counties: [], hours: '', eligibility: '', age_groups: [], cost: [], medicaid_plans: [],
    medicaid_notes: '', description: '', private_notes: '', status: 'Active', review_by: '', visibility: 'Public', last_verified: '', last_checked_online: '',
    ...(prefill ?? {}),
  };
  document.title = `${id ? `Edit: ${l.name}` : 'Add a listing'}: Directory admin`;

  // Keep stored order so saving unrelated edits doesn't protect reordered fields.
  function accessGroup(key, choices) {
    const selected = l[key] || [];
    const options = [...selected, ...Object.keys(choices).filter((v) => !selected.includes(v))];
    const group = checkGroup(key, FIELD_LABELS[key], options, selected);
    for (const input of group.querySelectorAll('input')) {
      input.nextSibling.textContent = choices[input.value] || input.value;
    }
    return group;
  }
  const statuses = { unknown: 'Unconfirmed', accepting: 'Taking new people', waitlist: 'Waitlist', not_accepting: 'Not taking new people' };
  const availability = selectField('accepting_status', 'Availability', Object.keys(statuses), l.accepting_status || 'unknown');
  for (const option of availability.querySelectorAll('option')) option.textContent = statuses[option.value];

  // Sections are for reading only; every field keeps its own label, name and id.
  const section = (key, title, intro, ...children) => el('section', { class: `form-section section-${key}`, 'aria-labelledby': `sec-${key}` },
    el('h2', { id: `sec-${key}` }, title),
    intro ? el('p', { class: 'section-intro' }, intro) : null,
    ...children);

  const form = el('form', { class: 'listing-form', novalidate: true, 'aria-label': id ? 'Edit listing' : 'Add listing' },
    handleRequest ? section('request', `Handle request #${handleRequest}`, 'Check the correction with a trusted source. Saving marks this request handled.',
      linkedRequest?.id === handleRequest ? el('p', { class: 'review-detail' }, linkedRequest.correction) : null,
      textField('handle_note', 'Handling note (optional)', 'text', 'Up to 500 characters.', linkedRequest?.id === handleRequest ? linkedRequest.note : '')) : null,
    section('basics', 'Basics', null,
      textField('name', 'Name (required)', 'text', 'Organization or program name.', l.name, { required: true }),
      textField('organization', 'Parent organization', 'text', 'Groups programs from the same agency, e.g. "Open Door Mission".', l.organization),
      selectField('category', 'Category (required)', l.category ? lists.categories : ['', ...lists.categories], l.category, 'Add or rename categories under "Categories & plans".'),
      textField('tags', 'Search words', 'text', 'Separate with commas, e.g. food pantry, groceries.', l.tags.join(', '))),
    section('contact', 'Contact, address and hours', 'General lines and addresses only. Staff names, direct lines and personal emails go in Private notes.',
      el('div', { class: 'grid2' },
        textField('phone', 'Phone', 'tel', 'General line only, e.g. (518) 555-1234 x12.', l.phone),
        textField('fax', 'Fax', 'tel', '', l.fax)),
      el('div', { class: 'grid2' },
        textField('email', 'Email', 'email', 'General address only.', l.email),
        textField('website', 'Website', 'url', 'e.g. https://example.org', l.website)),
      textField('address', 'Office address', 'text', 'Street, town, NY ZIP. Leave blank if there is no public address.', l.address),
      el('div', { class: 'field field-confirm', 'data-field': 'confirm_office_address' },
        el('div', { class: 'checks' }, el('label', {}, el('input', { type: 'checkbox', name: 'confirm_office_address', 'aria-describedby': 'f-confirm-hint' }),
          'This is an office address, not a shelter')),
        el('span', { class: 'hint', id: 'f-confirm-hint' }, 'Needed for domestic violence programs. Never store where a shelter is.')),
      el('div', { class: 'grid2' },
        textField('town', 'Town', 'text', 'Filled in from the address if left blank.', l.town),
        textField('hours', 'Hours', 'text', 'e.g. Monday–Friday, 9 AM–4 PM', l.hours))),
    section('who', 'Who it serves and cost', null,
      checkGroup('serves_counties', 'Counties served', COUNTIES, l.serves_counties, 'Regional = shows for every county.'),
      textField('eligibility', 'Who can get help', 'textarea', 'e.g. "60+ or have a disability"', l.eligibility, { rows: 2 }),
      checkGroup('age_groups', 'Age groups', AGE_GROUPS, l.age_groups, 'Leave all unticked if open to all ages.'),
      checkGroup('cost', 'Cost', COSTS, l.cost),
      checkGroup('medicaid_plans', 'Insurance accepted', planOptions(lists.plans, l.medicaid_plans), l.medicaid_plans, 'Tick only plans you have confirmed. Add plans under "Categories & plans".'),
      textField('medicaid_notes', 'Insurance notes', 'text', 'e.g. "Does not take UnitedHealthcare Medicaid"', l.medicaid_notes)),
    el('details', { class: 'form-section section-access' },
      el('summary', {}, 'Optional access details (walk-in, telehealth, availability, languages, transit)'),
      el('p', { class: 'section-intro' }, 'Skip these unless you already know them or automation suggested them. Availability is shown for 90 days after confirmation.'),
      accessGroup('intake_method', { walk_in: 'Walk-in', phone: 'Phone', online: 'Online',
        referral_required: 'Referral required', appointment_only: 'Appointment only', drop_in: 'Drop-in' }),
      accessGroup('service_modes', { in_person: 'In person', telehealth: 'Telehealth', mobile: 'Mobile',
        home_visit: 'Home visits', phone_only: 'Phone only' }),
      el('div', { class: 'grid2' }, availability,
        textField('accepting_as_of', 'Availability confirmed on', 'date', '', l.accepting_as_of)),
      textField('location_type', 'Location type', 'text', 'For example, office or mobile clinic.', l.location_type),
      textField('languages', 'Languages', 'textarea', 'One language per line.', (l.languages || []).join('\n'), { rows: 2 }),
      textField('transit_access', 'Transit access', 'textarea', '', l.transit_access, { rows: 2 }),
      textField('accessibility', 'Accessibility', 'textarea', '', l.accessibility, { rows: 2 }),
      textField('what_to_bring', 'What to bring', 'textarea', '', l.what_to_bring, { rows: 2 })),
    section('description', 'Public description', null,
      textField('description', 'Description (public)', 'textarea', 'Plain summary anyone can understand.', l.description, { rows: 5 }),
      textField('sources', 'Sources (public)', 'textarea', 'Shown on the listing as "Source". Up to 3, one per line: web address | what it shows | date seen. Example: https://example.org/hours | Hours page | 2026-10-11', sourcesToText(l.sources), { rows: 3 })),
    section('private', 'Private: only you see this', 'Never shown on the public site. Never put client information here.',
      textField('private_notes', 'Private notes', 'textarea', 'Staff names, direct lines, scripts, intake tips.', l.private_notes, { rows: 5, private: true })),
    section('status', 'Status and checks', null,
      el('fieldset', { class: 'visibility', 'data-field': 'visibility', 'aria-describedby': 'f-visibility-err' },
        el('legend', {}, 'Visibility'),
        el('div', { class: 'checks' },
          el('label', { class: 'vis-public' }, el('input', { type: 'radio', name: 'visibility', value: 'Public', checked: l.visibility === 'Public' }), 'Public'),
          el('label', { class: 'vis-internal' }, el('input', { type: 'radio', name: 'visibility', value: 'Internal', checked: l.visibility === 'Internal' }), 'Internal (only you see the whole listing)')),
        el('p', { class: 'error-text', id: 'f-visibility-err', hidden: true })),
      el('div', { class: 'grid2' },
        selectField('status', 'Status', STATUSES, l.status),
        textField('review_by', 'Re-check by', 'date', 'Optional date to check this listing again.', l.review_by)),
      el('div', { class: 'grid2' },
        textField('last_verified', 'Last confirmed with the program', 'date', listing && !handleRequest ? 'By phone or email. Or press "Verified today" in the bar at the bottom.' : 'The date you last confirmed the details with them.', l.last_verified),
        textField('last_checked_online', 'Last checked online', 'date', 'Checked against their website or an official source (research sets this).', l.last_checked_online)),
      listing && !handleRequest ? el('div', { class: 'field private' },
        el('label', { for: 'f-verify-note' }, 'Confirmation note for "Verified today" (optional, private)'),
        el('span', { class: 'hint', id: 'f-verify-note-hint' }, 'Saved to private notes when you press "Verified today" — e.g. "Called front desk: takes Fidelis & CDPHP Medicaid, taking new patients." Never shown publicly.'),
        el('input', { id: 'f-verify-note', value: verificationNote, type: 'text', maxlength: 500, autocomplete: 'off', 'data-ignore-dirty': 'true', 'aria-describedby': 'f-verify-note-hint' })) : null),
  );

  // Unsaved means different from what was loaded, so typing a value back
  // clears it. Changes are kept on this device as a draft (this tab only)
  // until saved, so a failed save, a lost signal or an expired login never
  // costs the owner their typing.
  // One draft per listing, per request, or for a plain new listing.
  const draftKey = handleRequest ? `draft:handle:${handleRequest}` : listing ? `draft:${listing.id}` : fromRequest ? `draft:request:${fromRequest}` : 'draft:new';
  const loaded = JSON.stringify(readForm(form));
  let draftTimer;
  let storedDraft;
  // Flush pending changes before leaving the editor.
  // Only the changed fields are kept (so private notes are stored only when
  // they were edited), and nothing at all after a save was refused for what
  // the text says (rules 1 and 2), until a save succeeds.
  let draftsPaused = false;
  const writeDraft = () => {
    clearTimeout(draftTimer);
    if (pendingDraft === writeDraft) pendingDraft = null;
    if (draftsPaused || gen !== viewGen || !form.isConnected) return;
    const now = readForm(form);
    const base = JSON.parse(loaded);
    const keys = Object.keys(now).filter((k) => k !== 'handle_note' && JSON.stringify(now[k]) !== JSON.stringify(base[k]));
    try {
      if (keys.length) {
        const pick = (o) => Object.fromEntries(keys.map((k) => [k, o[k]]));
        const draft = JSON.stringify({ at: Date.now(), base: pick(base), values: pick(now) });
        sessionStorage.setItem(draftKey, draft);
        storedDraft = draft;
      } else sessionStorage.removeItem(draftKey);
    } catch { /* storage full or blocked: the form itself still works */ }
  };
  const dropDraft = () => {
    clearTimeout(draftTimer);
    if (pendingDraft === writeDraft) pendingDraft = null;
    try { sessionStorage.removeItem(draftKey); } catch { /* nothing kept */ }
  };
  const onInput = (e) => {
    if (e?.target?.dataset?.ignoreDirty === 'true') return;
    if (!form.isConnected || gen !== viewGen) return; // a late "change" while leaving the page
    dirty = JSON.stringify(readForm(form)) !== loaded;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(writeDraft, 400);
    pendingDraft = writeDraft;
  };
  form.addEventListener('input', onInput);
  form.addEventListener('change', onInput);

  // One save at a time: a second tap while the first is on its way would add
  // a new listing twice. The Save button says so while it waits.
  function unfinishedAnswer() {
    const pending = main.querySelector('.review-card[data-unsaved]');
    if (!pending) return false;
    pending.querySelector('textarea')?.focus();
    toast('Save your review answer first. Choose Keep open for a partial note.');
    return true;
  }
  let saving = false;
  async function save(confirmWarnings = false) {
    if (saving || main.inert || gen !== viewGen || unfinishedAnswer()) return;
    saving = true;
    main.inert = true;
    const saveButton = form.querySelector('.actions-bar .save');
    const label = saveButton?.textContent;
    if (saveButton) { saveButton.setAttribute('aria-disabled', 'true'); saveButton.textContent = 'Saving…'; }
    try {
      await saveOnce(confirmWarnings);
    } finally {
      if (gen === viewGen && form.isConnected) {
        saving = false;
        main.inert = false;
        form.querySelector('.summary')?.focus();
        if (saveButton) { saveButton.removeAttribute('aria-disabled'); saveButton.textContent = label; }
      }
    }
  }

  async function saveOnce(confirmWarnings) {
    const values = readForm(form);
    const body = { ...values, confirm_warnings: confirmWarnings };
    if (handleRequest) {
      const base = JSON.parse(loaded);
      for (const [name, value] of Object.entries(values)) {
        if (JSON.stringify(value) === JSON.stringify(base[name])) delete body[name];
      }
      body.handle_request_id = handleRequest;
      body.handle_note = values.handle_note;
    }
    if (listing) Object.assign(body, expectedListing(listing));
    // A full PUT requires the private grouping key even though it isn't edited here.
    if (listing && !handleRequest) body.organization_key = listing.organization_key ?? '';
    if (fromRequest) body.from_request_id = fromRequest;
    // Avoid a timed write while validation is in flight. Leaving the editor
    // can still flush pendingDraft, which a late rejection must also clear.
    clearTimeout(draftTimer);
    try {
      const res = listing
        ? await api(`/listings/${encodeURIComponent(listing.id)}`, { method: handleRequest ? 'PATCH' : 'PUT', body })
        : await api('/listings', { method: 'POST', body });
      if (gen !== viewGen || !form.isConnected) return;
      if (!res.listing?.id) throw Object.assign(new Error(MSG_LOGIN), { status: 401 });
      dirty = false;
      dropDraft();
      if (fromRequest) sessionStorage.removeItem('prefill');

      toast(fromRequest || handleRequest ? 'Saved. The request is marked handled.' : 'Saved.');
      if (handleRequest) {
        linkedRequest = null;
        location.hash = '#/requests';
        return;
      }
      if (!listing) location.hash = `#/edit/${res.listing.id}`;
      // Saved: if only the refresh fails, say so, without "Not saved".
      if (listing) await viewEdit(res.listing.id, { again: '.actions-bar .save', verificationNote: form.querySelector('#f-verify-note')?.value }).catch(() => {
        if (gen === viewGen) toast('Saved. The page couldn\'t refresh: reload it to see the latest.', { long: true });
      });
    } catch (err) {
      // Rejected for what it says (rule 1 or 2, a bad phone…): nothing of it is
      // kept on the device. Any other failure keeps the typing as a draft.
      const warningOnly = err.data?.warnings?.length && !Object.keys(err.data.errors || {}).length;
      const rejected = err.status === 422 && !warningOnly;
      if (gen !== viewGen || !form.isConnected) {
        if (rejected && storedDraft) {
          try {
            if (sessionStorage.getItem(draftKey) === storedDraft) sessionStorage.removeItem(draftKey);
          } catch { /* blocked */ }
        }
        return;
      }
      if (rejected) { draftsPaused = true; dropDraft(); } else writeDraft();
      if (err.status === 422 && err.data) showProblems(form, err.data, () => save(true));
      else if (err.status === 409 && listing) {
        showProblems(form, { error: handleRequest ? err.message : 'This listing was saved somewhere else (another tab?) after you opened it. Your changes are kept on this device: "Load the latest version" shows the other changes, then offers to put yours back.', errors: {} });
        form.querySelector('.summary')?.append(el('p', {}, el('button', { type: 'button', onclick: async (e) => {
          const btn = e.currentTarget;
          if (saving || main.inert) return;
          pendingDraft?.();
          await runPageAction(btn, async () => {
            await viewEdit(listing.id, { handleRequest, verificationNote: form.querySelector('#f-verify-note')?.value });
          });
        } }, 'Load the latest version')));
      } else showProblems(form, { error: `${err.message}${err.status === 0 || err.status === 401 || err.status === 403 ? ' Your changes are kept on this device and will be offered back after you reload. (If it did save, you\'ll see it after you reload.)' : ''}`, errors: {} });
    }
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); save(false); });

  // Pinned bar at the bottom of the form: Save and Verified today only.
  // Retire sits in its own box below the form so it can't be pressed by mistake.
  const actions = el('div', { class: 'actions-bar' },
    el('div', { class: 'actions-inner' },
      el('button', { type: 'submit', class: 'save' }, handleRequest ? 'Save & mark handled' : id ? 'Save changes' : 'Add listing'),
      listing && !handleRequest ? el('button', { type: 'button', class: 'secondary', onclick: (e) => {
        if (dirty) { toast('Save your changes first.'); return; }
        if (unfinishedAnswer()) return;
        runPageAction(e.currentTarget, async () => {
          const note = form.querySelector('#f-verify-note')?.value?.trim() || '';
          await api(`/listings/${encodeURIComponent(listing.id)}/verify`, { method: 'POST', body: { note, resolve_report_ids: [], ...expectedListing(listing) } });
          if (gen !== viewGen) return;

          toast(note ? 'Marked as verified today with your note.' : 'Marked as verified today.');
          await viewEdit(listing.id, { again: '.actions-bar .secondary' }).catch(() => {
            if (gen === viewGen) toast('Verified. The page couldn\'t refresh: reload it to see the date.', { long: true });
          });
        });
      } }, 'Verified today') : null,
      el('p', { class: 'actions-note' }, id ? 'Changes go live as soon as you save.' : 'New listings go live when saved as Public.')),
  );
  form.append(actions);

  const retireZone = listing && !handleRequest ? el('section', { class: `retire-zone${listing.retired ? ' is-retired' : ''}`, 'aria-labelledby': 'sec-retire' },
    el('h2', { id: 'sec-retire' }, listing.retired ? 'Restore this listing' : 'Retire this listing'),
    el('p', {}, listing.retired
      ? 'This listing is retired: hidden from the public site but kept with its history. Restore puts it back.'
      : 'Retiring hides it from the public site. It is kept with its history and you can restore it any time from "Retired".'),
    el('button', { type: 'button', class: listing.retired ? 'secondary' : 'danger', onclick: (e) => {
      if (hasUnsaved()) { toast('Save your changes first.'); return; }
      runPageAction(e.currentTarget, async () => {
        await api(`/listings/${encodeURIComponent(listing.id)}/${listing.retired ? 'restore' : 'retire'}`, { method: 'POST', body: expectedListing(listing) });
        if (gen !== viewGen) return;

        toast(listing.retired ? restoredMessage(listing) : 'Retired. It no longer shows on the public site.');
        await viewEdit(listing.id, { again: '.retire-zone button' }).catch(() => {
          if (gen === viewGen) toast('Done. The page couldn\'t refresh: reload it to see the change.', { long: true });
        });
      });
    } }, listing.retired ? 'Restore' : 'Retire')) : null;

  const head = [
    el('p', { class: 'back-link' }, el('a', { href: '#/listings' }, 'All listings')),
    el('h1', {}, id ? l.name : 'Add a listing'),
    listing ? el('div', { class: 'edit-meta' },
      el('p', { class: 'edit-badges' }, badges(listing), verifiedState(listing)),
      el('p', { class: 'meta-line' },
        listing.visibility === 'Public' && !listing.retired ? el('a', { href: `/listing/${listing.public_id || listing.id}` }, 'View on public site') : 'Not shown on the public site',
        ` · Link name: ${listing.id}`)) : null,
    fromRequest ? el('div', { class: 'callout' },
      el('p', {}, `Pre-filled from provider request #${fromRequest}. Choose a category and check everything, then save. The request will be marked handled.`),
      el('p', {}, okToPublish
        ? 'The provider said it is OK to publish. The listing starts as Internal; switch it to Public once you have confirmed the details.'
        : 'The provider did NOT say it is OK to publish. Keep it Internal unless they agree.')) : null,
  ];

  const attentionBox = reports.length || reviewItems.length ? el('section', { class: 'attention-box', 'aria-labelledby': 'attn-h' },
    el('h2', { id: 'attn-h', tabindex: '-1' }, 'Open questions & reports for this listing'),
    reports.length ? el('ul', { class: 'attention-list' }, reports.map(reportControl)) : null,
    reviewItems.map((item) => reviewCard(item, { inline: true }))) : null;

  const siblingsBox = siblings.length ? el('section', { class: 'siblings-box', 'aria-labelledby': 'sib-h' },
    el('h2', { id: 'sib-h' }, `Other active listings for ${listing.organization}`),
    el('p', { class: 'section-intro' }, 'Check whether changes to phone, address or hours here also apply to these sibling listings.'),
    el('ul', { class: 'siblings-list' }, siblings.map((s) => {
      const sameAddr = listing.address && s.address && listing.address.trim().toLowerCase() === s.address.trim().toLowerCase();
      return el('li', {},
        el('a', { href: `#/edit/${encodeURIComponent(s.id)}` }, s.name),
        ` (${s.category}${sameAddr ? ' · same address' : ''})`,
        s.phone ? ` · ${s.phone}` : '',
        s.hours ? ` · ${s.hours}` : '');
    }))) : null;

  const historySection = listing ? [
    recentEvents(verificationEvents),
    el('h2', { class: 'history-heading', tabindex: '-1' }, 'Change history'),
    history.length ? historyList(history, listing, handleRequest) : emptyState('No changes yet', 'Each save will show here with what changed.'),
  ] : [];

  dirty = false;
  const draftBox = draftOffer(draftKey, form, onInput);
  if (again) showKeepingPlace({ focus: again }, ...head, draftBox, attentionBox, siblingsBox, form, retireZone, ...historySection);
  else {
    show(...head, draftBox, attentionBox, siblingsBox, form, retireZone, ...historySection);
    if (jumpToQuestions) {
      const attn = main.querySelector('#attn-h');
      if (attn) { attn.scrollIntoView({ block: 'start' }); attn.focus({ preventScroll: true }); }
    }
  }
}

function restoredMessage(l) {
  return l.visibility === 'Internal' ? 'Restored. It is Internal, so only you see it.' : 'Restored. It shows on the public site again.';
}

// Puts one saved value back into the edit form.
function setFormValue(form, name, value) {
  const boxes = form.querySelectorAll(`input[name="${name}"]`);
  if (boxes.length && (boxes[0].type === 'checkbox' || boxes[0].type === 'radio')) {
    if (name === 'confirm_office_address') { boxes[0].checked = value === true; return; }
    for (const b of boxes) b.checked = Array.isArray(value) ? value.includes(b.value) : b.value === value;
    return;
  }
  const ctl = form.elements[name];
  if (!ctl) return;
  ctl.value = name === 'languages' ? value.join('\n') : name === 'tags' ? value.join(', ') : name === 'sources' ? sourcesToText(value) : value;
}

// A draft left from before (failed save, lost signal, expired login, a
// reload): offer to put the changes back. Only fields changed in the draft
// are restored, so edits saved elsewhere in the meantime are kept.
function draftOffer(key, form, onInput) {
  let draft = null;
  try { draft = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch { draft = null; }
  if (!draft || !draft.values || !draft.base) return null;
  // Remove handling notes written by older versions before offering a draft.
  if (Object.hasOwn(draft.values, 'handle_note') || Object.hasOwn(draft.base, 'handle_note')) {
    delete draft.values.handle_note;
    delete draft.base.handle_note;
    try {
      sessionStorage.removeItem(key);
      sessionStorage.setItem(key, JSON.stringify(draft));
    } catch { /* storage may be blocked */ }
  }
  const changed = Object.keys(draft.values).filter((k) => JSON.stringify(draft.values[k]) !== JSON.stringify(draft.base[k]));
  const current = readForm(form);
  const differs = changed.filter((k) => JSON.stringify(draft.values[k]) !== JSON.stringify(current[k]));
  if (!differs.length) { try { sessionStorage.removeItem(key); } catch { /* nothing kept */ } return null; }
  const when = new Date(draft.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const label = (k) => form.querySelector(`[data-field="${k}"] label, [data-field="${k}"] legend`)?.textContent.replace(/\s*\(required\)/, '') || k;
  const box = el('section', { class: 'draft-offer', role: 'region', 'aria-labelledby': 'draft-h' },
    el('h2', { id: 'draft-h' }, 'You have unsaved changes'),
    el('p', { role: 'status' }, `From ${when}, not saved yet: ${differs.map(label).join(', ')}.`),
    el('div', { class: 'row' },
      el('button', { type: 'button', onclick: () => {
        for (const k of differs) setFormValue(form, k, draft.values[k]);
        onInput();
        box.remove();
        toast('Your changes are back. Press Save to keep them.');
        form.querySelector(`[data-field="${differs[0]}"] input, [data-field="${differs[0]}"] textarea, [data-field="${differs[0]}"] select`)?.focus();
      } }, 'Put my changes back'),
      el('button', { type: 'button', class: 'secondary', onclick: () => {
        try { sessionStorage.removeItem(key); } catch { /* nothing kept */ }
        box.remove();
        form.querySelector('input, select, textarea')?.focus();
      } }, 'Discard them')));
  return box;
}

// ---------- Due for re-check ----------
async function viewRecheck({ again = null, openUnconfirmed = false, openSoon = false } = {}) {
  const gen = viewGen;
  setNav('recheck');
  document.title = 'Due for re-check: Directory admin';
  const { listings, due_soon: dueSoon = [], unconfirmed, reported = [], open_calls: openCalls = [],
    callbacks_due: callbacks = [], callbacks_upcoming: upcoming = [] } = await api('/recheck');
  if (gen !== viewGen) return;
  const today = todayLocal();
  const callsByListing = new Map();
  for (const c of openCalls) {
    if (!callsByListing.has(c.listing_id)) callsByListing.set(c.listing_id, []);
    callsByListing.get(c.listing_id).push(c);
  }
  const reportedByListing = new Map(reported.map((r) => [r.id, r]));
  const reason = (l) => {
    if (l.review_by && l.review_by <= today) return `Re-check date ${formatDate(l.review_by)} has passed`;
    if (!l.last_verified && !l.last_checked_online) return 'Never checked';
    const nextSoon = [l.review_by, l.recheck_due].filter((d) => d && d > today).sort()[0];
    if (dueSoon.some((s) => s.id === l.id) && nextSoon) return `Due ${formatDate(nextSoon)} · ${checkedWords(l)}`;
    return checkedWords(l).replace(/^./, (c) => c.toUpperCase());
  };
  // After "Verified today" the page is drawn again (counts, lists and the
  // visitor reports change), keeping the place: focus goes to the next
  // listing's button, or the page heading when the list is done.
  const item = (l, i, all) => {
    const next = all[i + 1] ?? all[i - 1];
    const qCount = (callsByListing.get(l.id) || []).length;
    const li = el('li', { class: `item${l.visibility === 'Internal' ? ' is-internal' : ''}${qCount ? ' has-questions' : ''}`, 'data-id': l.id },
      el('div', { class: 'item-main' },
        el('a', { class: 'item-name', href: `#/edit/${l.id}` }, l.name),
        el('p', { class: 'item-meta' }, el('span', { class: `state ${(l.review_by && l.review_by <= today) || l.last_verified ? 'state-due' : 'state-never'}` }, reason(l)),
          telHref(l.phone) ? [' · ', phoneLink(l.phone)] : l.phone ? ` · ${l.phone}` : '')),
      el('div', { class: 'item-side' },
        el('span', { class: 'item-badges' }, questionsBadge(l.id, qCount, l.name), badges(l)),
        el('button', { type: 'button', class: 'secondary', onclick: (e) => { const btn = e.currentTarget; runPageAction(btn, async () => {
          await api(`/listings/${encodeURIComponent(l.id)}/verify`, { method: 'POST', body: { ...expectedListing(l), resolve_report_ids: [] } });
          if (gen !== viewGen) return;
          toast(`${l.name}: confirmed today.`);
          const scope = btn.closest('details.unconfirmed') ? 'details.unconfirmed ' : btn.closest('details.due-soon') ? 'details.due-soon ' : '.due-list ';
          await viewRecheck({
            again: next ? `${scope}li[data-id="${CSS.escape(next.id)}"] button` : 'h1',
            openUnconfirmed: Boolean(document.querySelector('details.unconfirmed')?.open),
            openSoon: Boolean(document.querySelector('details.due-soon')?.open),
          })
            .catch(() => {
              if (gen !== viewGen) return;
              btn.closest('li')?.remove(); toast('Done. The list couldn\'t refresh: reload the page to see the new counts.', { long: true });
            });
        }); } }, 'Verified today', el('span', { class: 'visually-hidden' }, `: ${l.name}`))));
    return li;
  };
  const weekly = Math.max(1, Math.ceil(unconfirmed.length / 52));
  const soonWithSite = dueSoon.filter((l) => Boolean(l.website)).length;
  const soonNoSite = dueSoon.length - soonWithSite;
  (again ? (...n) => showKeepingPlace({ focus: again }, ...n) : show)(
    pageHead('Due for re-check', el('div', { class: 'row' }, resumeCalls(),
      el('button', { type: 'button', onclick: (e) => runPageAction(e.currentTarget, async () => {
        const byId = new Map([...callbacks, ...listings].map((l) => [l.id, l]));
        // The report summary carries reason counts, including a numeric "phone".
        if (reported.some((r) => !byId.has(r.id))) {
          const data = await api('/listings');
          if (gen !== viewGen) return;
          for (const l of data.listings) if (!l.retired) byId.set(l.id, l);
        }
        startCalls([...callbacks, ...reported.map((r) => byId.get(r.id)).filter(Boolean), ...listings]);
        e.target.disabled = false;
      }) }, 'Start Call Session'))),
    el('p', { class: 'section-intro' }, 'Call sessions group due callbacks, visitor reports and overdue checks by office.'),
    callbacks.length || upcoming.length ? el('section', { class: 'callbacks' },
      el('h2', { id: 'callbacks-h', tabindex: '-1' }, `Callbacks due (${callbacks.length})`),
      el('ul', { class: 'items' }, [...callbacks, ...upcoming].map((c) => el('li', { class: 'item' },
        el('div', { class: 'item-main' },
          el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(c.id)}` }, c.name),
          el('p', { class: 'item-meta' }, c.callback_on > today ? 'Upcoming · ' : 'Due · ', formatDate(c.callback_on), c.note ? ` · ${c.note}` : '')),
        phoneLink(c.phone))))) : null,
    reported.length ? el('section', { class: 'reported', 'aria-labelledby': 'reports-h' },
      el('h2', { id: 'reports-h', tabindex: '-1' }, `Reported by visitors · listings with open reports ${reported.length}`),
      el('p', { class: 'note' }, 'Anonymous one-tap reports from the public site. They never change a listing, and the counts are not verified (anyone can tap). Check these first, especially any with 2 or more reports.'),
      el('ul', { class: 'items' }, reported.map((r) => {
        const rq = (callsByListing.get(r.id) || []).length;
        return el('li', { class: `item${rq ? ' has-questions' : ''}` },
          el('div', { class: 'item-main' },
            el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(r.id)}` }, r.name),
            el('p', { class: 'item-meta' },
              el('span', { class: `state ${r.total >= 2 ? 'state-due' : 'state-never'}` }, `${r.total} report${r.total === 1 ? '' : 's'}`),
              ` · ${reportSummary(r)} · latest ${formatDate(r.latest)}`,
              // `phone` is a count; the listing's own number is `listing_phone`.
              telHref(r.listing_phone) ? [' · ', phoneLink(r.listing_phone)] : null)),
          rq ? el('div', { class: 'item-side' }, el('span', { class: 'item-badges' }, questionsBadge(r.id, rq, r.name))) : null);
      })))
      : null,
    el('p', { class: 'lede' }, `Due now: ${listings.length}. Coming due in the next 30 days: ${dueSoon.length}. Food, shelter, rent help, crisis and domestic violence listings are re-checked every 3 months; everything else every 12 months, counted from the last check (by phone, or online by research). Call or email them, then press "Verified today" or edit the listing.`),
    callSheetPanel({ due: listings, dueSoon, unconfirmed, callsByListing, reportedByListing, callbacks, upcoming }, reason),
    el('h2', { id: 'due-h', tabindex: '-1' }, 'Due now'),
    listings.length ? el('ul', { class: 'items due-list' }, listings.map(item)) : emptyState('All caught up', 'Nothing is due for a re-check right now.'),
    dueSoon.length ? el('details', { class: 'due-soon', open: openSoon },
      el('summary', { id: 'soon-h' }, `Coming due in the next 30 days (${dueSoon.length})`),
      el('p', { class: 'section-intro' }, `${soonWithSite} have a website (can be checked online first with /refresh-info); ${soonNoSite} have no website (need a phone call or email). Checking a batch early spreads re-checks out smoothly.`),
      el('ul', { class: 'items' }, dueSoon.map(item))) : null,
    unconfirmed.length ? el('details', { class: 'unconfirmed', open: openUnconfirmed },
      el('summary', {}, `Not yet confirmed with the program by phone or email (${unconfirmed.length})`),
      el('p', { class: 'section-intro' }, `These were checked online but nobody has called them yet. About ${weekly} a week gets through all of them in a year. Oldest checks are first.`),
      el('ul', { class: 'items' }, unconfirmed.map(item))) : null,
  );
}

// ---------- Printable call sheet ----------
// A paper list for a batch of verification calls: who to call, what the site
// says now, open To-review questions and visitor reports, and boxes to tick.
// Work through it, then press "Verified today" or edit each listing. Private
// notes are left off unless you ask for them.
function callSheetPanel({ due, dueSoon, unconfirmed, callsByListing, reportedByListing, callbacks, upcoming }, reason) {
  const combinedSoon = [...due, ...dueSoon];
  const noWebsiteSoon = combinedSoon.filter((l) => !l.website);
  const pools = {
    due: due.length ? due : unconfirmed,
    soon: combinedSoon.length ? combinedSoon : unconfirmed,
    nosite: noWebsiteSoon, callbacks, upcoming,
    unconfirmed,
  };
  const allCats = [...new Set([...due, ...dueSoon, ...unconfirmed, ...callbacks, ...upcoming].map((l) => l.category).filter(Boolean))].sort();
  const which = el('select', { id: 'cs-which' },
    el('option', { value: 'due' }, due.length ? `Due now (${due.length})` : `Not yet confirmed (${unconfirmed.length})`),
    callbacks.length ? el('option', { value: 'callbacks' }, `Callbacks due (${callbacks.length})`) : null,
    upcoming.length ? el('option', { value: 'upcoming' }, `Upcoming callbacks (${upcoming.length})`) : null,
    dueSoon.length ? el('option', { value: 'soon' }, `Due now + next 30 days (${combinedSoon.length})`) : null,
    noWebsiteSoon.length ? el('option', { value: 'nosite' }, `Due / soon, no website (${noWebsiteSoon.length})`) : null,
    el('option', { value: 'unconfirmed' }, `Not yet confirmed by phone (${unconfirmed.length})`));
  const cat = el('select', { id: 'cs-cat' }, el('option', { value: '' }, 'All categories'), ...allCats.map((c) => el('option', { value: c }, c)));
  const count = el('select', { id: 'cs-count' }, ...[10, 20, 40].map((n) => el('option', { value: String(n) }, `${n} listings`)), el('option', { value: '0' }, 'All'));
  const priv = el('input', { type: 'checkbox', id: 'cs-private' });
  function selected() {
    const chosen = pools[which.value].filter((l) => !cat.value || l.category === cat.value);
    return count.value === '0' ? chosen : chosen.slice(0, Number(count.value));
  }
  return el('section', { class: 'call-sheet-panel', 'aria-labelledby': 'cs-h' },
    el('h2', { id: 'cs-h' }, 'Print a call sheet'),
    el('p', { class: 'section-intro' }, 'Pick a batch to call this week, for example 10 at a time. The sheet lists each number, what the site says now, any visitor reports or open To-review questions, and boxes to tick.'),
    el('div', { class: 'toolbar' },
      el('div', { class: 'field' }, el('label', { for: 'cs-which' }, 'Which list'), which),
      el('div', { class: 'field' }, el('label', { for: 'cs-cat' }, 'Category'), cat),
      el('div', { class: 'field' }, el('label', { for: 'cs-count' }, 'How many'), count),
      el('div', { class: 'checks' }, el('label', {}, priv, 'Include my private notes'))),
    el('p', { class: 'row' },
      el('button', { type: 'button', onclick: () => printCallSheet(selected(), reason, priv.checked, { callsByListing, reportedByListing }) }, 'Print call sheet'),
      el('button', { type: 'button', class: 'secondary', onclick: () => startCalls(selected()) }, 'Start Call Session')));
}

function printCallSheet(chosen, reason, withPrivate, { callsByListing = new Map(), reportedByListing = new Map() } = {}) {
  const sheet = document.getElementById('call-sheet') || document.body.appendChild(el('section', { id: 'call-sheet', class: 'call-sheet', 'aria-hidden': 'true' }));
  const row = (label, value) => (value ? el('p', {}, el('strong', {}, `${label}: `), value) : null);
  sheet.replaceChildren(
    el('h1', {}, 'Verification calls'),
    el('p', { class: 'cs-sub' }, `Printed ${formatDate(todayLocal())} · ${chosen.length} listings. Ask: are the phone, hours, address, who can get help, cost and insurance still right?`),
    el('ol', {}, chosen.map((l) => {
      const rep = reportedByListing.get(l.id);
      const repText = rep ? reportSummary(rep) : '';
      const qs = (callsByListing.get(l.id) || []).map((q) => (q.detail ? `${q.title} — ${q.detail.split('\n')[0]}` : q.title));
      return el('li', {},
        el('div', { class: 'cs-head' }, el('h2', {}, l.name), el('span', { class: 'cs-phone' }, l.phone || 'No phone listed')),
        el('p', { class: 'cs-meta' }, [l.category, l.town, reason(l)].filter(Boolean).join(' · ')),
        row('Hours', l.hours), row('Address', l.address), row('Who can get help', l.eligibility),
        row('Cost', l.cost.join(', ')), row('Callback', formatDate(l.callback_on)),
        row('Insurance', [l.medicaid_plans.join(', '), l.medicaid_notes].filter(Boolean).join('. ')),
        row('Website', l.website),
        repText ? row('Visitor reports', repText) : null,
        qs.length ? el('div', { class: 'cs-questions' }, el('strong', {}, 'Open questions to ask:'), el('ul', {}, qs.map((q) => el('li', {}, q)))) : null,
        withPrivate ? row('Private notes', l.private_notes) : null,
        el('p', { class: 'cs-boxes' }, '☐ Still right   ☐ Changed (note below)   ☐ No answer / left message   ☐ Closed'),
        el('p', { class: 'cs-notes' }, 'Notes: '));
    })));
  document.body.classList.add('print-call-sheet');
  window.print();
}
window.addEventListener('afterprint', () => {
  document.body.classList.remove('print-call-sheet');
  document.getElementById('call-sheet')?.remove();
});

// ---------- Retired (archive) ----------
async function viewRetired({ again = null } = {}) {
  const gen = viewGen;
  setNav('retired');
  document.title = 'Retired: Directory admin';
  const { listings } = await api('/listings');
  if (gen !== viewGen) return;
  const retired = listings.filter((l) => l.retired);
  const list = el('ul', { class: 'items' }, retired.map((l, i) => {
    const next = retired[i + 1] ?? retired[i - 1];
    const li = el('li', { class: `item is-retired${l.open_questions > 0 ? ' has-questions' : ''}`, 'data-id': l.id },
      el('div', { class: 'item-main' },
        el('a', { class: 'item-name', href: `#/edit/${l.id}` }, l.name),
        el('p', { class: 'item-meta' }, [l.category, l.town].filter(Boolean).join(' · '))),
      el('div', { class: 'item-side' },
        el('span', { class: 'item-badges' }, questionsBadge(l.id, l.open_questions, l.name)),
        el('button', { type: 'button', class: 'secondary', onclick: (e) => runPageAction(e.currentTarget, async () => {
          await api(`/listings/${encodeURIComponent(l.id)}/restore`, { method: 'POST', body: expectedListing(l) });
          if (gen !== viewGen) return;
          toast(`${l.name}: ${restoredMessage(l)}`);
          await viewRetired({ again: next ? `li[data-id="${CSS.escape(next.id)}"] button` : 'h1' })
            .catch(() => {
              if (gen !== viewGen) return;
              li.remove(); toast('Restored. The list couldn\'t refresh: reload the page to see it.', { long: true });
            });
        }) }, 'Restore', el('span', { class: 'visually-hidden' }, `: ${l.name}`))));
    return li;
  }));
  (again ? (...n) => showKeepingPlace({ focus: again }, ...n) : show)(
    pageHead('Retired listings'),
    el('p', { class: 'lede' }, `${retired.length} retired (archived) listings. They are hidden from the public site but kept here with their history. Open one to see or edit it, or press Restore to put it back.`),
    retired.length ? list : emptyState('Nothing retired', 'Listings you retire will wait here, ready to restore.'),
  );
}

// ---------- Barrier reports (anonymous, from the Community needs page) ----------
async function viewBarriers() {
  const gen = viewGen;
  setNav('barriers');
  document.title = 'Barrier reports: Directory admin';
  const [data, summary] = await Promise.all([
    api('/barriers'),
    fetch('/api/barriers/summary', { headers: { Accept: 'application/json' } })
      .then(res => res.json()).catch(() => null),
  ]);
  if (gen !== viewGen) return;
  const labels = new Map((summary?.barriers || []).map(b => [b.id, b.label]));
  const { reports, totals } = data;
  const total = totals?.total_reports ?? data.total ?? reports.length;
  if (!total) {
    show(pageHead('Barrier reports'), emptyState('No reports yet', 'Anonymous reports from the Community needs page will show here.'));
    return;
  }
  const byBarrier = totals?.by_barrier ?? Object.create(null);
  const byCounty = totals?.by_county ?? Object.create(null);
  const grouped = Array.isArray(totals);
  if (grouped) {
    for (const { barrier, count } of totals) byBarrier[barrier] = (byBarrier[barrier] || 0) + count;
  }
  // Older APIs may return only barrier/county pairs. Adding those counts
  // would count multi-barrier reports more than once in their county.
  const countBarriers = !grouped && !totals?.by_barrier;
  const countCounties = !totals?.by_county;
  function countPage(rows) {
    for (const r of rows) {
      if (countBarriers) {
        for (const b of r.barriers) byBarrier[b] = (byBarrier[b] || 0) + 1;
      }
      if (countCounties) byCounty[r.county] = (byCounty[r.county] || 0) + 1;
    }
  }
  let counted = reports.length;
  if (countBarriers || countCounties) {
    countPage(reports);
    while (counted < total && data.limit) {
      try {
        const page = await api(`/barriers?limit=${data.limit}&offset=${counted}`);
        if (gen !== viewGen) return;
        if (page.offset !== counted || page.total !== total || !page.reports.length) break;
        countPage(page.reports);
        counted += page.reports.length;
      } catch {
        if (gen !== viewGen) return;
        break;
      }
    }
  }
  const scope = fallback => fallback && counted < total ? `Latest ${counted} reports` : 'All reports';
  const tally = (counts, label) => el('ul', { class: 'tally' },
    Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([key, n]) =>
      el('li', {}, el('span', { class: 'tally-label' }, label(key)), el('span', { class: 'tally-count' }, String(n)))));
  show(
    pageHead('Barrier reports'),
    el('p', { class: 'lede' }, `${total} anonymous reports. Comments are only visible here. The public page shows totals only, and hides any number under 5.`),
    el('h2', {}, `${scope(countBarriers)} by barrier (exact counts, admin only)`),
    tally(byBarrier, b => labels.get(b) || b),
    el('h2', {}, `${scope(countCounties)} by county (exact counts, admin only)`),
    tally(byCounty, county => county || 'Unspecified'),
    el('h2', {}, 'Latest reports'),
    el('ul', { class: 'note-list' }, reports.map((r) => el('li', { class: 'note-card' },
      el('p', { class: 'note-meta' }, `${formatDateTime(r.created_at)} · ${r.county}${r.reporter ? ` · ${r.reporter}` : ''}`),
      el('ul', { class: 'chips', 'aria-label': 'Barriers' }, r.barriers.map((b) => el('li', {}, labels.get(b) || b))),
      r.comment ? el('p', { class: 'note-text' }, el('span', { class: 'note-label' }, 'Comment: '), r.comment) : null))),
  );
}

// ---------- Site notice ----------
// One short message under the crisis bar on every public page, e.g. "Code Blue
// shelter open tonight". Optional last day; after it the notice hides itself.
async function viewNotice() {
  const gen = viewGen;
  setNav('notice');
  document.title = 'Site notice: Directory admin';
  const [{ notice }, pause] = await Promise.all([api('/notice'), api('/pause')]);
  if (gen !== viewGen) return;
  const message = el('textarea', { id: 'n-message', rows: 3, maxlength: 280, 'aria-describedby': 'n-message-hint n-message-err' });
  message.value = notice.message;
  const count = el('span', { class: 'hint', id: 'n-count', 'aria-live': 'polite' });
  const updateCount = () => { count.textContent = `${message.value.length} of 280 characters`; };
  message.addEventListener('input', updateCount); updateCount();
  // Unsent notice text counts as unsaved, so leaving the page asks first.
  let savedMessage = notice.message;
  message.addEventListener('input', () => { dirty = message.value !== savedMessage; });
  const endsOn = el('input', { type: 'date', id: 'n-ends', value: notice.ends_on, 'aria-describedby': 'n-ends-hint n-ends-err' });
  const level = (v, text) => el('label', {}, el('input', { type: 'radio', name: 'n-level', value: v, checked: (notice.level || 'info') === v }), text);
  const msgErr = el('p', { class: 'error-text', id: 'n-message-err', hidden: true });
  const endErr = el('p', { class: 'error-text', id: 'n-ends-err', hidden: true });
  const status = el('p', { class: 'notice-status' });
  const today = todayLocal();
  const showStatus = (n) => {
    status.textContent = !n.message ? 'No notice is showing on the public site.'
      : n.ends_on && n.ends_on < today ? `Not showing: its last day (${formatDate(n.ends_on)}) has passed.`
        : `Showing on every public page${n.ends_on ? ` through ${formatDate(n.ends_on)}` : ' until you clear it'}.`;
  };
  showStatus(notice);
  async function save(values, button) {
    msgErr.hidden = true; endErr.hidden = true; message.removeAttribute('aria-invalid'); endsOn.removeAttribute('aria-invalid');
    if (form.inert) return;
    form.inert = true;
    await runAction(button, async () => {
      try {
        const r = await api('/notice', { method: 'PUT', body: values });
        if (gen !== viewGen) return;
        message.value = r.notice.message; endsOn.value = r.notice.ends_on; updateCount(); showStatus(r.notice);
        savedMessage = r.notice.message; dirty = false;
        toast(r.notice.message ? 'Notice saved. It shows on the public site now.' : 'Notice cleared.');
        button.disabled = false;
      } catch (err) {
        if (gen !== viewGen) return;
        form.inert = false;
        const e = err.data?.errors || {};
        if (e.message) { msgErr.textContent = e.message; msgErr.hidden = false; message.setAttribute('aria-invalid', 'true'); message.focus(); }
        if (e.ends_on) { endErr.textContent = e.ends_on; endErr.hidden = false; endsOn.setAttribute('aria-invalid', 'true'); if (!e.message) endsOn.focus(); }
        if (e.message || e.ends_on) { button.disabled = false; return; }
        throw err;
      }
    });
    if (gen === viewGen) form.inert = false;
  }
  const form = el('form', { class: 'notice-form', novalidate: true, onsubmit: (e) => {
    e.preventDefault();
    save({ message: message.value, ends_on: endsOn.value, level: form.querySelector('[name="n-level"]:checked')?.value || 'info' }, form.querySelector('button[type="submit"]'));
  } },
    el('div', { class: 'field' }, el('label', { for: 'n-message' }, 'Notice text'),
      el('span', { class: 'hint', id: 'n-message-hint' }, 'One short line, e.g. "Code Blue: the Glens Falls warming center is open tonight from 7 PM." Plain text; no client information.'),
      message, count, msgErr),
    el('fieldset', { class: 'field' }, el('legend', {}, 'How it looks'),
      el('div', { class: 'checks' }, level('info', 'Notice (yellow)'), level('urgent', 'Important (red)'))),
    el('div', { class: 'field' }, el('label', { for: 'n-ends' }, 'Last day to show it (optional)'),
      el('span', { class: 'hint', id: 'n-ends-hint' }, 'After this day the notice hides itself. Leave blank to show it until you clear it.'),
      endsOn, endErr),
    el('div', { class: 'row' },
      el('button', { type: 'submit' }, 'Save notice'),
      el('button', { type: 'button', class: 'secondary', onclick: (e) => save({ message: '', ends_on: '', level: 'info' }, e.currentTarget) }, 'Clear notice')));
  show(
    pageHead('Site notice'),
    el('p', { class: 'lede' }, 'A short message shown under the red crisis bar on every public page. Use it for things like Code Blue nights, a closed office, or when HEAP opens.'),
    status,
    form,
    pauseSection(pause),
  );
}

// ---------- Emergency pause ----------
// One switch that makes every public page show only the crisis numbers and 211
// (for example if wrong information spreads, or the site is attacked). The
// admin panel keeps working. Two steps, so it can't be pressed by accident.
function pauseSection(initial) {
  const gen = viewGen;
  const box = el('section', { class: 'pause-box', 'aria-labelledby': 'pause-h' });
  function render(state) {
    const confirmArea = el('div', { class: 'pause-confirm', hidden: true });
    const statusText = state.paused
      ? 'The public site is PAUSED. Visitors see only the crisis numbers and 211.'
      : 'The public site is on.';
    const set = (paused, button) => runAction(button, async () => {
      const r = await api('/pause', { method: 'PUT', body: { paused } });
      if (gen !== viewGen) return;
      toast(r.paused ? 'The public site is paused.' : 'The public site is back on.');
      box.replaceChildren(...render(r));
    });
    const main = state.paused
      ? el('button', { type: 'button', onclick: (e) => set(false, e.currentTarget) }, 'Turn the public site back on')
      : el('button', { type: 'button', class: 'danger', onclick: () => { confirmArea.hidden = false; confirmArea.querySelector('button').focus(); } }, 'Pause the public site');
    confirmArea.append(
      el('p', {}, 'Are you sure? Every public page will show only the crisis numbers and 211 until you turn it back on.'),
      el('div', { class: 'review-buttons' },
        el('button', { type: 'button', class: 'danger', onclick: (e) => set(true, e.currentTarget) }, 'Yes, pause it now'),
        el('button', { type: 'button', class: 'secondary', onclick: () => { confirmArea.hidden = true; } }, 'Cancel')));
    return [
      el('h2', { id: 'pause-h', tabindex: '-1' }, 'Site pause'),
      el('p', { class: `pause-status${state.paused ? ' on' : ''}`, role: 'status' }, statusText),
      state.backup_switch ? el('p', { class: 'note' }, 'The backup switch (SITE_PAUSED in the Cloudflare dashboard) is on, so the site stays paused until that setting is removed. See HANDOFF.md.') : null,
      el('p', { class: 'note' }, 'Use this if wrong information is spreading or the site is being misused. This admin panel keeps working while the site is paused.'),
      main,
      confirmArea,
    ].filter(Boolean);
  }
  box.replaceChildren(...render(initial));
  return box;
}

// ---------- Categories & plans ----------
async function viewLists() {
  const gen = viewGen;
  setNav('lists');
  document.title = 'Categories and plans: Directory admin';
  const data = await loadLists();
  if (gen !== viewGen) return;
  const [c, p] = data;

  function section(kind, title, items, help) {
    const ul = el('ul', { class: 'items list-items' });
    // Each response replaces this entire list. Serialize changes within it.
    async function change(path, options) {
      const panel = ul.parentNode;
      if (panel.inert) return;
      panel.inert = true;
      try {
        return await api(path, options);
      } finally {
        if (gen === viewGen) panel.inert = false;
      }
    }
    const draw = (rows) => ul.replaceChildren(...rows.map((item) => {
      // Names the site's safety features, search words or Learn page use can't
      // be renamed here (the server refuses too); the note says why.
      const input = el('input', { type: 'text', value: item.name, 'aria-label': item.locked ? `${item.name} (used by the site, can't be renamed here)` : `New name for ${item.name}`, readonly: item.locked });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.closest('li').querySelector('button.rename')?.click(); } });
      return el('li', {},
        el('span', { class: 'grow' }, input, item.locked ? el('span', { class: 'locked-note' }, 'Locked') : null),
        el('span', { class: 'used' }, `${item.used} listing${item.used === 1 ? '' : 's'}`),
        el('button', { type: 'button', class: 'secondary rename', disabled: item.locked, onclick: (e) => runAction(e.currentTarget, async () => {
          const r = await change(`/lists/${kind}/${encodeURIComponent(item.name)}`, { method: 'PUT', body: { name: input.value } });
          if (gen !== viewGen || !r) return;
          update(r.items, 'Renamed. Listings using it were updated.');
        }) }, 'Rename', el('span', { class: 'visually-hidden' }, `: ${item.name}`)),
        // Remove only works when nothing uses the item; otherwise the button is
        // disabled and the "N listings" count beside it says why. The server
        // refuses too, and runAction shows its reason if that ever happens.
        el('button', { type: 'button', class: 'danger', disabled: item.used > 0 || item.locked, onclick: (e) => {
          runAction(e.currentTarget, async () => {
            const r = await change(`/lists/${kind}/${encodeURIComponent(item.name)}`, { method: 'DELETE' });
            if (gen !== viewGen || !r) return;
            update(r.items, 'Removed.');
          });
        } }, 'Remove', el('span', { class: 'visually-hidden' }, `${item.used > 0 || item.locked ? ' (in use)' : ''}: ${item.name}`)));
    }));
    draw(items);
    function update(items, message) {
      lists[kind] = items.map(item => item.name);
      draw(items);
      toast(message);
    }
    const addInput = el('input', { type: 'text', id: `add-${kind}`, 'aria-describedby': `add-${kind}-err` });
    return [el('section', { class: 'list-section', 'aria-labelledby': `h-${kind}` },
      el('h2', { id: `h-${kind}` }, title),
      el('p', { class: 'section-intro' }, help),
      ul,
      el('form', { class: 'toolbar add-row', onsubmit: async (e) => {
        e.preventDefault();
        const err = e.currentTarget.parentNode.querySelector(`#add-${kind}-err`);
        try {
          const r = await change(`/lists/${kind}`, { method: 'POST', body: { name: addInput.value } });
          if (gen !== viewGen || !r) return;
          addInput.value = ''; addInput.removeAttribute('aria-invalid'); err.hidden = true; err.textContent = '';
          update(r.items, 'Added.');
        } catch (x) {
          if (gen !== viewGen) return;
          addInput.setAttribute('aria-invalid', 'true'); err.textContent = x.message; err.hidden = false; addInput.focus();
        }
      } },
      el('div', { class: 'field' }, el('label', { for: `add-${kind}` }, `Add a ${kind === 'plans' ? 'plan' : 'category'}`), addInput),
      el('button', { type: 'submit' }, 'Add')),
      el('p', { class: 'error-text', id: `add-${kind}-err`, role: 'alert', hidden: true }))];
  }

  show(
    pageHead('Categories & insurance plans'),
    ...section('categories', 'Categories', c.items, 'Renaming updates every listing in that category. A category in use can\'t be removed. Names marked "Locked" are built into the search words, safety features or Learn page, so ask Claude to rename those: Claude changes them everywhere at once.'),
    ...section('plans', 'Insurance plans', p.items, 'Renaming updates every listing that lists that plan.'),
  );
}

// ---------- Requests inbox (Phase 5) ----------
const REQUEST_LABELS = [
  ['organization', 'Organization'], ['correction', 'What needs to be corrected'], ['services', 'Services'], ['eligibility', 'Who can get help, and ages'],
  ['age_groups', 'Age groups'], ['cost', 'Cost'], ['medicaid', 'Insurance accepted'], ['counties', 'Counties served'],
  ['address', 'Address'], ['hours', 'Hours'], ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'],
  ['how_to_start', 'How clients start'], ['submitter_name', 'Submitted by'], ['submitter_contact', 'Submitter contact'],
  ['ok_to_publish', 'OK to publish'],
];

function requestValue(f, key) {
  if (key === 'address') return f.no_public_address ? 'No public address' : f.address;
  // Corrections have no "OK to publish" question.
  if (key === 'ok_to_publish') return f.request_type === 'correction' ? '' : f.ok_to_publish ? 'Yes' : 'No';
  const v = f[key];
  return Array.isArray(v) ? v.join(', ') : v;
}

// The listing name and id from a correction ("Warren County DSS [listing: warren-county-dss]").
function correctionListingName(text) {
  return String(text || '').replace(/\s*\[listing: [a-z0-9-]+\]\s*$/, '').trim();
}
function correctionListingId(text) {
  return (String(text || '').match(/\[listing: ([a-z0-9-]+)\]\s*$/) || [])[1] || '';
}

export function listingFromRequest(r) {
  const f = r.fields;
  const pick = (vals, allowed) => (Array.isArray(vals) ? vals.filter((v) => allowed.includes(v)) : []);
  return {
    name: f.organization ?? '',
    description: [f.services, f.how_to_start ? `How to start: ${f.how_to_start}` : ''].filter(Boolean).join('\n\n'),
    eligibility: f.eligibility ?? '',
    age_groups: pick(f.age_groups, AGE_GROUPS),
    cost: pick(f.cost, COSTS),
    medicaid_plans: pick(f.medicaid_plans, lists.plans),
    medicaid_notes: f.medicaid ?? '',
    serves_counties: pick(f.counties, COUNTIES),
    address: f.no_public_address ? '' : (f.address ?? ''),
    hours: f.hours ?? '', phone: f.phone ?? '', email: f.email ?? '', website: f.website ?? '',
    private_notes: `From provider request #${r.id} (${formatDate(r.created_at)}), submitted by ${f.submitter_name ?? ''} (${f.submitter_contact ?? ''}).`,
    // Starts hidden, with no category, so nothing goes public until the owner
    // has checked it and chosen to publish.
    visibility: 'Internal',
    category: '',
  };
}

let linkedRequest = null;
async function viewRequests({ again = null, offset = 0 } = {}) {
  const gen = viewGen;
  setNav('requests');
  document.title = 'Requests: Directory admin';
  const [data, { listings: allListings }] = await Promise.all([
    api(`/requests?limit=25&offset=${offset}`),
    api('/listings').catch(() => ({ listings: [] })),
    loadLists(),
  ]);
  if (gen !== viewGen) return;
  const byId = new Map(allListings.map((l) => [l.id, l]));
  const byName = new Map(allListings.map((l) => [l.name.trim().toLowerCase(), l]));
  const matchListing = (org) => {
    const lid = correctionListingId(org);
    if (lid && byId.has(lid)) return byId.get(lid);
    const clean = correctionListingName(org).toLowerCase();
    return clean && byName.has(clean) ? byName.get(clean) : null;
  };
  const { requests, total, limit } = data;
  const pager = () => el('nav', { class: 'row pager', 'aria-label': 'Request pages' },
    offset ? el('a', { class: 'button secondary', href: `#/requests?offset=${Math.max(0, offset - limit)}` }, 'Previous page') : null,
    requests.length ? `${offset + 1}–${offset + requests.length} of ${total} · New first` : '',
    offset + limit < total ? el('a', { class: 'button secondary', href: `#/requests?offset=${offset + limit}` }, 'Next page') : null);
  const open = requests.filter((r) => r.status === 'New');
  const handled = requests.filter((r) => r.status !== 'New');

  const card = (r) => {
    const note = el('input', { type: 'text', id: `note-${r.id}`, placeholder: 'e.g. Declined: outside our area' });
    const isCorrection = r.fields.request_type === 'correction';
    const isNew = r.status === 'New';
    const current = r.listing_id ? byId.get(r.listing_id) : isCorrection ? matchListing(r.fields.organization) : null;
    const currentBox = current ? el('div', { class: 'current-listing-box' },
      el('p', { class: 'current-listing-title' }, 'What our listing shows right now'),
      el('dl', {}, [
        current.phone ? [el('dt', {}, 'Saved phone'), el('dd', {}, phoneLink(current.phone) || current.phone)] : null,
        current.hours ? [el('dt', {}, 'Hours'), el('dd', {}, current.hours)] : null,
        current.address ? [el('dt', {}, 'Address'), el('dd', {}, current.address)] : null,
        current.website ? [el('dt', {}, 'Website'), el('dd', {}, current.website)] : null,
      ].flat().filter(Boolean)),
      el('p', { class: 'hint' }, 'Always confirm changes by calling our saved number above or checking the organization\'s official website — don\'t rely on a new number or link typed into a public form.')) : null;
    // The request below this one (or above, for the last) gets focus after
    // Mark handled, so the owner can carry on down the list.
    const i = open.indexOf(r);
    const next = open[i + 1] ?? open[i - 1];
    return el('article', { class: `request ${isCorrection ? 'is-correction' : 'is-new-listing'}${isNew ? '' : ' is-handled'}`, 'aria-labelledby': `req-kind-${r.id} req-${r.id}` },
      el('div', { class: 'request-top' },
        el('span', { class: `req-kind ${isCorrection ? 'correction' : 'new-listing'}`, id: `req-kind-${r.id}` }, isCorrection ? 'Correction to a listing' : 'New listing request'),
        el('span', { class: 'req-id' }, `Request #${r.id}`),
        isNew ? null : el('span', { class: 'req-handled' }, 'Handled')),
      el('h2', { id: `req-${r.id}`, tabindex: '-1' }, r.fields.organization || '(no name)'),
      el('p', { class: 'meta-line' }, `Received ${formatDateTime(r.created_at)}`,
        r.status !== 'New' ? ` · Handled ${formatDateTime(r.handled_at)}${r.handled_note ? `: ${r.handled_note}` : ''}` : '',
        r.listing_id ? [' · ', el('a', { href: `#/edit/${encodeURIComponent(r.listing_id)}` }, 'Open the listing')] : null),
      r.email_sent ? null : el('p', { class: 'inline-warn' }, 'Email was not sent; this copy is the only record.'),
      currentBox,
      el('dl', {}, REQUEST_LABELS.flatMap(([k, label]) => {
        const v = requestValue(r.fields, k);
        return v ? [el('dt', {}, label), el('dd', {}, v)] : [];
      })),
      isNew ? el('div', { class: 'request-actions' },
        r.listing_id ? el('a', { class: 'button', href: `#/edit/${encodeURIComponent(r.listing_id)}?handle_request_id=${r.id}`,
          onclick: () => { linkedRequest = { id: r.id, correction: r.fields.correction || r.fields.services, note: note.value }; },
        }, 'Edit listing & mark handled') : isCorrection
          ? el('p', { class: 'next-step' }, 'Next: ',
            correctionListingId(r.fields.organization)
              ? el('a', { href: `#/edit/${encodeURIComponent(correctionListingId(r.fields.organization))}` }, 'open the listing')
              : el('a', { href: '#/listings', onclick: () => { listFilters.q = correctionListingName(r.fields.organization); } }, 'find the listing'),
            ', call or email to confirm, edit it, then mark this handled.')
          : el('div', { class: 'row' },
            el('button', { type: 'button', onclick: () => {
              sessionStorage.setItem('prefill', JSON.stringify({ requestId: r.id, okToPublish: r.fields.ok_to_publish === true, listing: listingFromRequest(r) }));
              location.hash = '#/new?from-request';
            } }, 'Create listing from this', el('span', { class: 'visually-hidden' }, `: ${r.fields.organization || 'request'}`))),
        el('div', { class: 'toolbar handled-row' },
          el('div', { class: 'field' }, el('label', { for: `note-${r.id}` }, 'Short reason (optional)'), note),
          el('button', { type: 'button', class: 'secondary', onclick: (e) => runPageAction(e.currentTarget, async () => {
            await api(`/requests/${encodeURIComponent(r.id)}/handled`, { method: 'POST', body: { note: note.value } });
            if (gen !== viewGen) return;
            toast('Marked handled.');
            await viewRequests({ offset, again: next ? `#req-${next.id}` : '.handled summary' });
          }) }, 'Mark handled', el('span', { class: 'visually-hidden' }, `: ${r.fields.organization || 'request'}`)))) : null,
    );
  };

  const page = [
    pageHead('Provider requests'), pager(),
    open.length ? el('p', { class: 'lede' }, `${open.length} new on this page. Call or email the provider to confirm details before creating a listing.`) : null,
    open.length ? open.map(card) : offset ? null : emptyState('No new requests', 'When a provider fills in the request form, it shows here and in your email.'),
    handled.length ? el('details', { class: 'handled', open: !open.length }, el('summary', {}, `Handled (${handled.length})`), ...handled.map(card)) : null,
    total > limit ? pager() : null,
  ];
  if (again) showKeepingPlace({ focus: again }, ...page);
  else show(...page);
}

// ---------- router ----------
function hasUnsaved() {
  return dirty || main.querySelector('[data-unsaved]') || main.querySelector('#f-verify-note')?.value;
}

function focusSection(target) {
  const node = document.getElementById(target) || main;
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block: 'start' });
}

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  focusSection('main');
});
// Keep the current route when skipping navigation or cancelling a page change.
let shownHash = location.hash === '#main' ? '#/listings' : location.hash || '#/listings';
async function route() {
  if (location.hash === '#main') {
    history.replaceState(null, '', shownHash);
    if (!main.querySelector('.loading')) { focusSection('main'); return; }
  }
  if (main.querySelector('.call-form[aria-busy="true"]')) {
    history.replaceState(null, '', shownHash);
    toast('Please wait for the call to save.');
    return;
  }
  if (hasUnsaved() && !confirm('You have unsaved changes. Leave without saving?')) {
    history.replaceState(null, '', shownHash);
    const filter = main.querySelector('.pills input');
    if (filter) filter.checked = shownHash.includes('linked=no');
    return;
  }
  pendingDraft?.();
  const gen = beginView();
  main.inert = false;
  main.replaceChildren(el('p', { class: 'loading', role: 'status' }, 'Loading…'));
  dirty = false;
  const hash = location.hash || '#/listings';
  shownHash = hash;
  try {
    const [path, query] = hash.split('?');
    const params = new URLSearchParams(query);
    if (path.startsWith('#/edit/')) {
      const handleRequest = Number(params.get('handle_request_id')) || null;
      await viewEdit(decodeURIComponent(path.slice(7)), { handleRequest });
    } else if (hash.startsWith('#/new')) {
      let prefill = null;
      let fromRequest = null;
      let okToPublish = false;
      if (hash.includes('from-request')) {
        try {
          const saved = JSON.parse(sessionStorage.getItem('prefill') || 'null');
          if (saved) { prefill = saved.listing; fromRequest = saved.requestId; okToPublish = saved.okToPublish === true; }
        } catch { /* ignore */ }
      }
      await viewEdit(null, { prefill, fromRequest, okToPublish });
    } else if (path === '#/calls') {
      await loadLists();
      if (gen !== viewGen) return;
      await viewCalls(lists.plans, gen);
    } else if (path.startsWith('#/recheck')) {
      const section = path.split('/')[2];
      await viewRecheck({ openSoon: section === 'soon' });
      if (gen !== viewGen) return;
      if (section) focusSection(`${section}-h`);
    } else if (hash === '#/lists') await viewLists();
    else if (path === '#/requests') await viewRequests({ offset: Number(params.get('offset')) || 0 });
    else if (hash === '#/retired') await viewRetired();
    else if (hash === '#/barriers') await viewBarriers();
    else if (path === '#/automation' || path.startsWith('#/automation/')) {
      const section = path.split('/')[2];
      if (section === 'discoveries') await loadLists();
      if (gen !== viewGen) return;
      await viewAutomation(section, lists.categories, COUNTIES);
    }
    else if (path === '#/review') await viewReview(params);
    else if (path === '#/notice/pause') { await viewNotice(); if (gen === viewGen) focusSection('pause-h'); }
    else if (hash === '#/notice') await viewNotice();
    else await viewListings();
  } catch (err) {
    if (gen === viewGen) showError(err);
  }
}

// Export to Excel: downloaded here, so a failure (expired login, no signal)
// shows a message instead of leaving the admin panel for a page of code.
let exporting = false;
document.querySelector('.util-export')?.addEventListener('click', async (e) => {
  e.preventDefault();
  if (exporting) return;
  const gen = viewGen;
  exporting = true;
  const link = e.currentTarget;
  toast('Preparing the Excel file…', { long: true });
  try {
    let res;
    try { res = await fetch(link.href, { credentials: 'same-origin' }); } catch { throw new Error(MSG_OFFLINE); }
    const type = res.headers.get('Content-Type') || '';
    if (res.status === 401 || res.status === 403 || (res.ok && !type.includes('spreadsheetml'))) throw new Error(MSG_LOGIN);
    if (!res.ok) throw new Error(`The export didn't work (error ${res.status}). Please try again in a minute.`);
    const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'resource-directory.xlsx';
    const url = URL.createObjectURL(await res.blob());
    const a = el('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    if (gen === viewGen) toast('Excel file downloaded.');
  } catch (err) {
    if (gen === viewGen) toast(err.message, { long: true });
  } finally {
    exporting = false;
  }
});

window.addEventListener('beforeunload', (e) => { if (hasUnsaved()) { e.preventDefault(); e.returnValue = ''; } });

(async () => {
  const gen = viewGen;
  try {
    const [{ email }, region] = await Promise.all([api('/whoami'), api('/region')]);
    if (gen !== viewGen) return;
    COUNTIES = region.counties;
    setRegionTimezone(region.timezone);
    // Route the latest hash only after the initial settings are ready.
    window.addEventListener('hashchange', route);
    document.getElementById('who').textContent = `Logged in as ${email}`;
    refreshHealth();
    window.addEventListener('admin-write', refreshHealth);
    window.setInterval(() => { if (!document.hidden) refreshHealth(); }, 60_000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshHealth(); });
    await route();
  } catch (err) {
    if (gen === viewGen) showError(err);
  }
})();
