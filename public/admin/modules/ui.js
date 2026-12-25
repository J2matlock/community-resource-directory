const COSTS = ['Free', 'Sliding scale', 'Insurance', 'Uninsured OK', 'Private pay'];
const STATUSES = ['Active', 'Temporarily closed', 'Seasonal'];
const AGE_GROUPS = ['Children', 'Youth 16–24', 'Adults', 'Seniors'];

const FIELD_LABELS = {
  name: 'Name',
  organization: 'Parent organization',
  category: 'Category',
  tags: 'Search words',
  phone: 'Phone',
  fax: 'Fax',
  email: 'Email',
  website: 'Website',
  address: 'Office address',
  town: 'Town',
  serves_counties: 'Counties served',
  intake_method: 'How to start',
  service_modes: 'Service options',
  accepting_status: 'Availability',
  accepting_as_of: 'Availability confirmed on',
  languages: 'Languages',
  transit_access: 'Transit access',
  what_to_bring: 'What to bring',
  accessibility: 'Accessibility',
  location_type: 'Location type',
  hours: 'Hours',
  eligibility: 'Who can get help',
  age_groups: 'Age groups',
  cost: 'Cost',
  medicaid_plans: 'Insurance accepted',
  medicaid_notes: 'Insurance notes',
  description: 'Description (public)',
  private_notes: 'Private notes',
  status: 'Status',
  review_by: 'Re-check by',
  visibility: 'Visibility',
  last_verified: 'Last confirmed with the program',
  last_checked_online: 'Last checked online',
  sources: 'Sources',
  retired: 'Retired',
};

const main = typeof document === 'undefined' ? null : document.getElementById('main');
// A live binding shared by the router, its views and their async actions.
export let viewGen = 0;
export function beginView() {
  return ++viewGen;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value') node.value = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false || c === '') continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

// Every failure ends up as one plain message. An expired Cloudflare login
// usually shows up as a failed request (the login page is on another site),
// or as a page instead of data: both say to reload. Typed changes to a
// listing are kept on this device (see "drafts"), so reloading is safe.
const MSG_OFFLINE = 'Couldn\'t reach the site. Check your connection and try again. If you\'ve been away a while, your login may have expired: reload the page to log in again.';
const MSG_LOGIN = 'Your login has expired. Reload the page to log in again.';
async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`/api/admin${path}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
  } catch {
    throw Object.assign(new Error(MSG_OFFLINE), { status: 0 });
  }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error(MSG_LOGIN), { status: res.status });
  if (!res.ok) throw Object.assign(new Error(data?.error || `Something went wrong on the site (error ${res.status}). Please try again in a minute.`), { status: res.status, data });
  // A page instead of data (a login page or a Wi-Fi sign-in page): nothing was saved.
  if (!data || typeof data !== 'object') throw Object.assign(new Error(MSG_LOGIN), { status: 401 });
  if (method !== 'GET' && typeof window !== 'undefined') window.dispatchEvent(new Event('admin-write'));
  return data;
}

function toast(message, { long = false } = {}) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = message;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), long ? 9000 : 3500);
}

// Runs a button's action. If it fails (expired login, no signal), the button
// comes back and the reason shows next to it and is read out.
async function runAction(button, fn) {
  const gen = viewGen;
  button.disabled = true;
  const old = button.parentNode?.querySelector(':scope > .action-error');
  old?.remove();
  try {
    await fn();
  } catch (err) {
    if (gen !== viewGen || !button.isConnected) return;
    button.disabled = false;
    button.after(el('p', { class: 'action-error', role: 'alert' }, err.message || 'That did not work. Please try again.'));
  }
}

// Replaces the page. A new page starts at the top with focus on <main>.
function show(...nodes) {
  main.replaceChildren(...nodes.flat().filter(Boolean));
  main.inert = false;
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

// Replaces the page but keeps the owner's place: same scroll position, and
// focus on the element matching `focus` (a CSS selector, e.g. the button they
// pressed) instead of jumping to the top. Used after Save, Verified today,
// Retire, Restore and Mark handled.
function showKeepingPlace({ focus }, ...nodes) {
  const top = window.scrollY;
  main.replaceChildren(...nodes.flat().filter(Boolean));
  main.inert = false;
  window.scrollTo(0, top);
  const target = focus ? main.querySelector(focus) : null;
  if (target) target.focus({ preventScroll: true }); else main.focus({ preventScroll: true });
}

const defaultTimezone = 'America/New_York';
let regionTimezone = defaultTimezone;
export function setRegionTimezone(timezone) {
  regionTimezone = timezone || defaultTimezone;
}
export function getRegionTimezone() {
  return regionTimezone;
}

// A real calendar date as YYYY-MM-DD (rejects rolled-over dates like 2026-02-30).
function isRealDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function formatDate(iso) {
  if (iso === null || iso === undefined || iso === '') return '';
  const text = String(iso);
  const d = new Date(text.length === 10 ? `${text}T12:00:00Z` : text);
  return Number.isNaN(d.getTime())
    ? text
    : d.toLocaleDateString('en-US', { timeZone: regionTimezone, year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(iso) {
  if (iso === null || iso === undefined || iso === '') return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleString('en-US', {
      timeZone: regionTimezone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    });
}

// Match the server's calendar day even when the device is in another zone.
function todayLocal(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: regionTimezone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

// A tap-to-call link, the same way the public site makes them: tel:+1 and the
// 10 digits, with an extension after a comma; short codes (211, 988) as they
// are. Anything else (a count, odd formatting) gets no link.
function telHref(phone) {
  const p = String(phone ?? '').trim();
  if (/^\d{3}$/.test(p)) return `tel:${p}`;
  const m = p.match(/^\((\d{3})\) (\d{3})-(\d{4})(?: x(\d+))?$/);
  if (!m) return null;
  return `tel:+1${m[1]}${m[2]}${m[3]}${m[4] ? `,${m[4]}` : ''}`;
}

function phoneLink(phone) {
  const href = telHref(phone);
  return href ? el('a', { class: 'item-phone', href }, phone) : null;
}

function badges(l) {
  return [
    l.visibility === 'Internal' ? el('span', { class: 'badge internal' }, 'Internal') : null,
    l.retired ? el('span', { class: 'badge retired' }, 'Retired') : null,
    l.status === 'Temporarily closed' ? el('span', { class: 'badge closed' }, 'Temporarily closed') : null,
    l.status === 'Seasonal' ? el('span', { class: 'badge seasonal' }, 'Seasonal') : null,
  ];
}

function emptyState(title, text) {
  return el('div', { class: 'empty' }, el('p', { class: 'empty-title' }, title), text ? el('p', {}, text) : null);
}

function pageHead(title, ...extra) {
  return el('div', { class: 'page-head' }, el('h1', { tabindex: '-1' }, title), ...extra);
}

function setNav(name) {
  for (const a of document.querySelectorAll('[data-nav]')) {
    if (a.dataset.nav === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

function textField(name, label, type, hint, value, opts = {}) {
  const id = `f-${name}`;
  const input = type === 'textarea'
    ? el('textarea', { id, name, rows: opts.rows ?? 4, 'aria-describedby': hint ? `${id}-hint ${id}-err` : `${id}-err` })
    : el('input', { id, name, type, 'aria-describedby': hint ? `${id}-hint ${id}-err` : `${id}-err`, autocomplete: 'off', 'aria-required': opts.required ? 'true' : null });
  input.value = value ?? '';
  return el('div', { class: `field${opts.private ? ' private' : ''}`, 'data-field': name },
    el('label', { for: id }, label),
    hint ? el('span', { class: 'hint', id: `${id}-hint` }, hint) : null,
    input,
    el('p', { class: 'error-text', id: `${id}-err`, hidden: true }),
  );
}

export function planOptions(plans, ...selections) {
  // A list fetched separately can lag a rename. Keep stored selections in
  // their original order so unrelated edits also leave array order intact.
  return [...new Set([...selections.flat(), ...plans])];
}

function checkGroup(name, legend, options, selected, hint) {
  const id = `f-${name}`;
  return el('fieldset', { 'data-field': name, 'aria-describedby': hint ? `${id}-hint ${id}-err` : `${id}-err` },
    el('legend', {}, legend),
    hint ? el('p', { class: 'hint group-hint', id: `${id}-hint` }, hint) : null,
    el('div', { class: 'checks' }, ...options.map((o) => el('label', {},
      el('input', { type: 'checkbox', name, value: o, checked: selected.includes(o) }), o))),
    el('p', { class: 'error-text', id: `${id}-err`, hidden: true }),
  );
}

function selectField(name, label, options, value, hint, blankLabel = name === 'category' ? 'Choose a category…' : 'Choose one…') {
  const id = `f-${name}`;
  const sel = el('select', { id, name, 'aria-describedby': hint ? `${id}-hint ${id}-err` : `${id}-err`, 'aria-required': name === 'category' ? 'true' : null },
    ...options.map((o) => el('option', { value: o }, o || blankLabel)));
  sel.value = value;
  return el('div', { class: 'field', 'data-field': name },
    el('label', { for: id }, label),
    hint ? el('span', { class: 'hint', id: `${id}-hint` }, hint) : null,
    sel,
    el('p', { class: 'error-text', id: `${id}-err`, hidden: true }));
}

function clearErrors(form) {
  for (const f of form.querySelectorAll('[data-field]')) {
    f.classList.remove('invalid');
    for (const c of f.querySelectorAll('[aria-invalid]')) c.removeAttribute('aria-invalid');
    const err = f.querySelector('.error-text');
    if (err) { err.hidden = true; err.textContent = ''; }
  }
  form.querySelector('.summary')?.remove();
}

function fieldLabel(wrap, field) {
  const node = wrap?.querySelector('label, legend');
  if (node) {
    const text = node.textContent.trim();
    if (text) return text;
  }
  return Object.hasOwn(FIELD_LABELS, field) ? FIELD_LABELS[field] : field;
}

function showProblems(form, { errors = {}, warnings = [], error }, onSaveAnyway) {
  clearErrors(form);
  const items = [];
  for (const [field, msg] of Object.entries(errors)) {
    const wrap = form.querySelector(`[data-field="${CSS.escape(field)}"]`);
    if (wrap) {
      const parentDetails = wrap.closest('details');
      if (parentDetails) parentDetails.open = true;
      wrap.classList.add('invalid');
      for (const c of wrap.querySelectorAll('input, select, textarea')) c.setAttribute('aria-invalid', 'true');
      const err = wrap.querySelector('.error-text');
      if (err) { err.textContent = msg; err.hidden = false; }
    }
    const label = fieldLabel(wrap, field);
    items.push(el('li', {}, wrap ? el('a', {
      href: `#f-${encodeURIComponent(field)}`,
      onclick: (e) => {
        e.preventDefault();
        const details = wrap.closest('details');
        if (details) details.open = true;
        wrap.querySelector('input, select, textarea')?.focus();
      },
    }, `${label}: ${msg}`) : msg));
  }
  const isWarnOnly = !Object.keys(errors).length && warnings.length;
  const box = el('div', { class: `summary${isWarnOnly ? ' warn' : ''}`, tabindex: '-1', role: 'alert' },
    el('h2', {}, isWarnOnly ? 'Please check before saving' : 'Not saved yet'),
    error && !isWarnOnly ? el('p', {}, error) : null,
    items.length ? el('ul', {}, items) : null,
    warnings.length ? el('ul', {}, warnings.map((w) => el('li', {}, w))) : null,
    isWarnOnly ? el('p', {}, el('button', { type: 'button', onclick: onSaveAnyway }, 'Save anyway')) : null,
  );
  form.prepend(box);
  box.focus();
}

// Rules 1 and 2 draft-storage protection: classify 422 rejections into safety
// refusals (keep drafts locked until a save succeeds) vs structural field
// errors (unlock only once every flagged field changes from its rejected value).
const SAFETY_ERROR_RE = /client information|social security|date of birth|medical record|medicaid id|shelter|domestic violence|office address|street address|coordinates|private details|map link|link to a map|personal details|sensitive location|encoded|encoding/i;

function classify422(err) {
  if (err?.status !== 422) return { kind: 'none', fields: [] };
  const errors = err.data?.errors && typeof err.data.errors === 'object' && !Array.isArray(err.data.errors)
    ? err.data.errors : {};
  const errorKeys = Object.keys(errors);
  const warningOnly = Boolean(err.data?.warnings?.length) && errorKeys.length === 0;
  if (warningOnly) return { kind: 'none', fields: [] };
  const fields = errorKeys.filter((k) => k && k !== '_form');
  // Whole-form 422s with no field keys (e.g. call-session note, review answer,
  // handle_note) always lock drafts as safety until a save succeeds.
  if (!fields.length) return { kind: 'safety', fields: [] };
  const texts = [err.message, err.data?.error, ...Object.values(errors)].filter((t) => typeof t === 'string');
  if (texts.some((t) => SAFETY_ERROR_RE.test(t))) return { kind: 'safety', fields };
  return { kind: 'field', fields };
}

function nextDraftLock(prevLock, err, submittedValues) {
  const info = classify422(err);
  if (info.kind === 'none') return prevLock;
  if (prevLock?.kind === 'safety' || info.kind === 'safety') {
    return { kind: 'safety', fields: [], snapshot: {} };
  }
  const snapshot = {};
  for (const field of info.fields) {
    snapshot[field] = submittedValues && Object.hasOwn(submittedValues, field)
      ? submittedValues[field]
      : undefined;
  }
  return { kind: 'field', fields: info.fields, snapshot };
}

function isDraftLockCleared(lock, currentValues) {
  if (!lock) return true;
  if (lock.kind === 'safety') return false;
  if (!Array.isArray(lock.fields) || !lock.fields.length) return false;
  return lock.fields.every((field) => {
    const cur = currentValues && Object.hasOwn(currentValues, field) ? currentValues[field] : undefined;
    return JSON.stringify(cur) !== JSON.stringify(lock.snapshot[field]);
  });
}

export {
  COSTS, STATUSES, AGE_GROUPS, FIELD_LABELS, main, el, api, MSG_LOGIN, MSG_OFFLINE, toast, runAction,
  show, showKeepingPlace, isRealDate, formatDate, formatDateTime, todayLocal, telHref, phoneLink,
  badges, emptyState, pageHead, setNav, textField, checkGroup, selectField, clearErrors, fieldLabel,
  showProblems, classify422, nextDraftLock, isDraftLockCleared,
};
