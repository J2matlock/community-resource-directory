import {
  el, api, toast, show, pageHead, setNav, formatDateTime, formatDate, telHref, badges,
  COSTS, STATUSES, textField, selectField, checkGroup, showProblems, beginView, viewGen,
  planOptions, classify422, nextDraftLock, isDraftLockCleared,
} from './ui.js';
import { reportLabel, dispositionSelect } from './reports.js';
import { answerFields } from './review.js';

const outcomes = {
  confirmed: 'Confirmed no changes', changed: 'Saved changes', no_answer: 'No answer',
  left_message: 'Left message', callback: 'Schedule callback', closed: 'Closed',
};

// Preserve queue priority between offices. A program may connect two groups
// through its organization and its shared switchboard.
export function groupOffices(rows) {
  const unique = new Map(rows.map((l) => [l.id, l]));
  const offices = new Map();
  const keys = new Map();
  for (const l of unique.values()) {
    const org = l.organization?.trim().toLowerCase();
    const phone = telHref(l.phone)?.split(',')[0];
    const contacts = [org && 'org:' + org, phone].filter(Boolean);
    keys.set(l.id, contacts);
    for (const key of contacts) {
      if (!offices.has(key)) offices.set(key, []);
      offices.get(key).push(l.id);
    }
  }
  const groups = [];
  const seen = new Set();
  for (const id of unique.keys()) {
    if (seen.has(id)) continue;
    const group = new Set([id]);
    for (const member of group) {
      seen.add(member);
      for (const key of keys.get(member)) {
        for (const sibling of offices.get(key) || []) group.add(sibling);
        offices.delete(key);
      }
    }
    groups.push([...group]);
  }
  return groups;
}

// Recompute office groups when returning to skipped listings so the "1 of N"
// office counter only reflects programs still in the skipped queue.
export function recomputeSkippedGroups(groups, skipped) {
  const skippedSet = new Set(skipped);
  const nextGroups = [];
  const seen = new Set();
  for (const g of Array.isArray(groups) ? groups : []) {
    if (!Array.isArray(g)) continue;
    const kept = g.filter((id) => skippedSet.has(id) && !seen.has(id));
    if (kept.length) {
      for (const id of kept) seen.add(id);
      nextGroups.push(kept);
    }
  }
  for (const id of skipped) {
    if (!seen.has(id)) {
      seen.add(id);
      nextGroups.push([id]);
    }
  }
  return nextGroups;
}

// Store only IDs and unsaved input in this tab. An uncertain POST keeps
// its exact payload until the server acknowledges that operation.
const storageKey = 'admin:call-session';
let session;
try { session = JSON.parse(sessionStorage.getItem(storageKey)); } catch { /* blocked */ }
function persist() {
  try {
    if (session) {
      // Never put rejected text back into storage when another card saves.
      const drafts = Object.fromEntries(Object.entries(session.drafts).filter(([, draft]) => !draft.rejected));
      sessionStorage.setItem(storageKey, JSON.stringify({ ...session, drafts }));
    } else sessionStorage.removeItem(storageKey);
    return true;
  } catch { return false; }
}

export function startCalls(rows) {
  if (!rows.length) { toast('No listings in this batch.'); return; }
  if (session && Object.keys(session.drafts).length) {
    toast('Resume the call session to finish your unsaved work.', { long: true });
    location.hash = '#/calls';
    return;
  }
  const groups = groupOffices(rows);
  session = { groups, queue: groups.flat(), index: 0, skipped: [], drafts: {} };
  persist();
  location.hash = '#/calls';
}

export function resumeCalls() {
  return session ? el('a', { class: 'button secondary', href: '#/calls' }, 'Resume call session') : null;
}

export function recentEvents(rows = [], inSession = false) {
  if (!rows.length && !inSession) return null;
  const callback = rows[0]?.outcome === 'callback' ? rows[0] : null;
  return el('section', { class: 'recent-events' }, el('h2', {}, 'Recent verification events'),
    callback ? el('p', { class: 'callout' }, `Callback on ${formatDate(callback.callback_on)}`, callback.note ? ` · ${callback.note}` : '') : null,
    rows.length ? el('details', { open: !inSession }, el('summary', {}, `Saved events (${rows.length})`),
      el('ul', {}, rows.map((event) => el('li', {},
        [formatDateTime(event.created_at), event.method ? event.method.replaceAll('_', ' ') : '',
          event.outcome === 'online_checked' ? 'Checked online' : (Object.hasOwn(outcomes, event.outcome) ? outcomes[event.outcome] : event.outcome),
          formatDate(event.callback_on), event.note, event.actor].filter(Boolean).join(' · ')))))
      : el('p', { class: 'hint' }, 'No verification events yet.'));
}

const backLink = () => el('p', { class: 'back-link' }, el('a', { href: '#/recheck' }, 'Back to re-checks'));

// The router already began a view. Advancing or retrying starts a new one.
export async function viewCalls(plans, gen = beginView()) {
  setNav('recheck');
  document.title = 'Call session: Directory admin';
  if (!session) { show(pageHead('No active call session', backLink())); return; }
  const active = session;
  const { queue, index, skipped, groups, drafts } = active;
  if (index === queue.length) {
    const again = skipped.length ? el('button', { type: 'button', onclick: () => {
      const nextGroups = recomputeSkippedGroups(active.groups, skipped);
      active.groups = nextGroups;
      active.queue = nextGroups.flat();
      active.index = 0;
      active.skipped = [];
      persist();
      viewCalls(plans);
    } }, `Return to skipped listings (${skipped.length})`) : null;
    if (!again) { session = null; persist(); }
    show(pageHead('Call session summary', backLink()), el('p', { role: 'status' },
      `${queue.length - skipped.length} saved · ${skipped.length} skipped`), again);
    return;
  }

  const id = queue[index];
  const path = `/listings/${encodeURIComponent(id)}`;
  const loading = el('p', { role: 'status' }, 'Loading listing…');
  show(pageHead('Call session', backLink()), loading);
  function advance(skip) {
    if (skip) skipped.push(id);
    active.index++;
    persist();
    viewCalls(plans);
  }
  try {
    const detail = await api(path + '?limit=1');
    if (gen !== viewGen || !loading.isConnected || location.hash !== '#/calls') return;
    const group = (Array.isArray(groups) ? groups.find((ids) => Array.isArray(ids) && ids.includes(id)) : null) || [id];
    const l = detail.listing;
    const href = telHref(l.phone);
    const form = callForm(detail, plans, drafts, path, advance);
    const metaText = [l.organization, l.town, l.category].filter(Boolean).join(' · ');
    const badgeNodes = badges(l).filter(Boolean);
    show(pageHead('Call session', backLink()),
      el('div', { class: 'call-progress' },
        el('strong', {}, `${index + 1} of ${queue.length}`),
        el('progress', { max: queue.length, value: index + 1, 'aria-label': 'Call session position' }),
        group.length > 1 ? `Same organization or phone · ${group.indexOf(id) + 1} of ${group.length} programs` : null),
      el('div', { class: 'call-head' },
        el('div', {},
          el('h2', {}, l.name),
          metaText ? el('p', { class: 'meta-line' }, metaText) : null,
          badgeNodes.length ? el('p', { class: 'edit-badges' }, badgeNodes) : null),
        href ? el('a', { class: 'button call-phone', href }, `Call ${l.phone}`) : l.phone || 'No phone listed'),
      l.address ? el('p', {}, l.address) : null,
      el('p', { class: 'meta-line' }, [
        l.last_verified ? `Last confirmed ${formatDate(l.last_verified)}` : 'Never confirmed',
        l.last_checked_online && `Checked online ${formatDate(l.last_checked_online)}`,
      ].filter(Boolean).join(' · ')),
      recentEvents(detail.verification_events, true), form);
    form.closest('main').scrollIntoView({ block: 'start' });
  } catch (err) {
    if (gen !== viewGen) return;
    if (loading.isConnected) {
      loading.replaceWith(el('div', { role: 'alert' }, el('p', {}, err.message),
        el('button', { type: 'button', onclick: () => viewCalls(plans) }, 'Retry loading'),
        el('button', { type: 'button', class: 'secondary', onclick: () => advance(true) }, 'Skip')));
    }
  }
}

function callForm({ listing: l, open_reports: reports, review_items: items }, plans, drafts, path, advance) {
  const draft = drafts[l.id];
  const saved = draft?.payload;
  // Snapshot the controls before restoring a draft. Inputs normalize nulls,
  // dates and line breaks, and checkbox order may differ from storage order.
  const edits = el('div', { class: 'call-edits' },
    el('div', { class: 'grid2' },
      textField('hours', 'Hours', 'text', '', l.hours),
      textField('phone', 'Phone', 'tel', '', l.phone),
      selectField('status', 'Status', STATUSES, l.status),
      textField('review_by', 'Re-check by', 'date', '', l.review_by)),
    textField('eligibility', 'Eligibility', 'textarea', '', l.eligibility, { rows: 2 }),
    checkGroup('cost', 'Cost', [...new Set([...COSTS, ...l.cost])], l.cost),
    checkGroup('medicaid_plans', 'Medicaid plans', planOptions(plans, l.medicaid_plans, saved?.changes.medicaid_plans || []), l.medicaid_plans),
    textField('medicaid_notes', 'Insurance notes', 'text', '', l.medicaid_notes),
    textField('website', 'Website', 'url', '', l.website),
    textField('private_notes', 'Private listing notes', 'textarea', 'Never enter client information or shelter locations.', l.private_notes, { rows: 2 }));
  const controls = [...edits.querySelectorAll('[data-field]')].map((wrap) => {
    const key = wrap.dataset.field;
    const inputs = [...wrap.querySelectorAll('input, select, textarea')];
    const read = () => (Array.isArray(l[key])
      ? inputs.filter((input) => input.checked).map((input) => input.value)
      : inputs[0].value);
    const baseline = read();
    if (saved && Object.hasOwn(saved.changes, key)) {
      const value = saved.changes[key];
      if (Array.isArray(value)) {
        for (const input of inputs) input.checked = value.includes(input.value);
      } else inputs[0].value = value;
    }
    return { key, read, baseline };
  });
  function readControlValues() {
    const values = {};
    for (const { key, read } of controls) values[key] = read();
    return values;
  }
  function changes() {
    const result = {};
    for (const { key, read, baseline } of controls) {
      const value = read();
      if (JSON.stringify(value) !== JSON.stringify(baseline)) result[key] = value;
    }
    return result;
  }

  const disposition = dispositionSelect('Disposition for selected reports');
  disposition.value = draft?.disposition || '';
  const boxes = reports.map((r) => el('input', { type: 'checkbox', value: r.id,
    checked: saved?.resolve_report_ids.includes(r.id) }));
  const reportArea = reports.length ? el('fieldset', {}, el('legend', {}, 'Resolve selected visitor reports'),
    el('div', { class: 'checks report-checks' }, reports.map((r, i) => el('label', {}, boxes[i], reportLabel(r)))),
    disposition) : null;
  const questions = items.map((item) => {
    const answer = answerFields(item);
    const prior = saved?.review_answers.find((a) => a.id === item.id);
    if (prior) { answer.select.value = prior.status; answer.note.value = prior.note; }
    return { item, ...answer };
  });
  const reviewArea = questions.map(({ item, box }) => el('fieldset', {},
    el('legend', {}, item.title), item.detail ? el('p', { class: 'review-detail' }, item.detail) : null, box));
  const note = el('textarea', { id: 'call-note', maxlength: 500, rows: 3, value: saved?.note ?? '' });
  const date = el('input', { type: 'date', name: 'callback_on', value: draft?.date ?? '' });
  const retire = el('input', { type: 'checkbox', name: 'confirm_retire', checked: draft?.pending && saved.confirm_retire });
  const callback = el('label', {}, 'Callback date', date);
  const closed = el('div', { class: 'checks' }, el('label', {}, retire, 'I confirm this program is closed. Retire this listing and hide it from the public site.'));
  const options = el('fieldset', {}, el('legend', {}, 'Call outcome'),
    el('div', { class: 'checks outcomes' }, Object.entries(outcomes).map(([value, label]) =>
      el('label', {}, el('input', { type: 'radio', name: 'outcome', value, required: true,
        checked: saved?.outcome === value }), label))), callback, closed);
  const panel = el('fieldset', { class: 'call-panel' },
    el('legend', { class: 'visually-hidden' }, 'Verify listing'),
    el('div', { class: 'call-layout' }, edits, el('div', {},
      reportArea, reviewArea.length ? el('h3', {}, 'Open questions') : null, ...reviewArea,
      el('div', { class: 'field' }, el('label', { for: 'call-note' }, 'Private verification note'),
        el('span', { class: 'hint' }, 'Saved with this call. Leave partial answers open to finish later.'), note), options)));
  const save = el('button', { type: 'submit', class: 'save' }, 'Save & Next');
  const skip = el('button', { type: 'button', class: 'secondary', onclick: () => advance(true) }, 'Skip');
  const discard = el('button', { type: 'button', class: 'secondary', hidden: !draft || draft.pending, onclick: () => {
    if (!confirm('Discard the unsaved call draft for this listing?')) return;
    delete drafts[l.id];
    persist();
    viewCalls(plans);
  } }, 'Discard draft');

  // Keep conflict comparisons and transient/memory-only notes in separate slots
  // so keep() never wipes the conflict comparison list.
  const statusCompare = el('div');
  const statusNote = el('div');
  const status = el('div', { role: 'status', tabindex: '-1' }, statusCompare, statusNote);
  const form = el('form', { class: 'call-form', autocomplete: 'off' }, status, discard, panel,
    el('div', { class: 'actions-bar' }, el('div', { class: 'actions-inner' }, save, skip,
      el('span', { class: 'actions-note' }, 'Ctrl + Enter to save · Return to skipped listings at the end'))));

  function update() {
    const outcome = form.elements.outcome.value;
    callback.hidden = date.disabled = outcome !== 'callback';
    date.required = !date.disabled;
    closed.hidden = retire.disabled = outcome !== 'closed';
    retire.required = !retire.disabled;
    if (retire.disabled) retire.checked = false;
    disposition.required = boxes.some((b) => b.checked);
  }

  // A previously open question might have been answered elsewhere. Keep
  // its draft visible until the caller explicitly accounts for it.
  const unavailable = saved?.review_answers.filter((a) => !items.some((i) => i.id === a.id)) || [];
  let missing = unavailable;
  function read() {
    const outcome = form.elements.outcome.value;
    return {
      expected_version: l.version, outcome, changes: changes(), note: note.value,
      callback_on: outcome === 'callback' ? date.value : '',
      confirm_retire: outcome === 'closed' && retire.checked,
      resolve_report_ids: boxes.filter((b) => b.checked).map((b) => Number(b.value)),
      report_disposition: disposition.value || 'unconfirmed',
      review_answers: [...missing, ...questions.flatMap(({ item, read: readAnswer }) => {
        const answer = readAnswer();
        return answer.status === item.status && answer.note === item.owner_note ? [] : [answer];
      })],
    };
  }

  let pending = draft?.pending ? saved : null;
  let busy = false;
  let draftLock = draft?.lock || (draft?.rejected ? { kind: 'safety', fields: [], snapshot: {} } : null);
  let rejected = Boolean(draftLock);
  let endSessionBtn = null;

  function endStuckSession() {
    if (busy) return;
    if (!confirm('A previous save attempt may have already gone through on the server. Discarding this pending call will clear all unsaved call drafts and end this call session. Continue?')) {
      return;
    }
    session = null;
    persist();
    form.removeAttribute('data-unsaved');
    toast('Call session ended. Check this listing to see whether the last save went through.', { long: true });
    location.hash = '#/recheck';
  }

  function renderPendingNotice(message) {
    endSessionBtn = el('button', { type: 'button', class: 'danger', disabled: busy, onclick: endStuckSession }, 'Discard & end session');
    statusNote.replaceChildren(
      el('p', { class: 'inline-warn' }, message),
      el('p', {}, endSessionBtn),
    );
  }

  function keep() {
    drafts[l.id] = {
      payload: pending || read(),
      date: date.value,
      disposition: disposition.value,
      pending: !!pending,
      rejected,
      lock: draftLock,
    };
    discard.hidden = !!pending;
    const savedToStorage = persist();
    if (!savedToStorage || rejected) {
      form.setAttribute('data-unsaved', '');
      if (!pending) {
        statusNote.replaceChildren(el('p', { class: 'inline-warn' }, 'Draft held in memory only. Keep this page open.'));
      }
    } else if (!pending) {
      form.removeAttribute('data-unsaved');
      statusNote.replaceChildren();
    }
  }
  function lock() {
    panel.disabled = busy || !!pending;
    discard.hidden = !drafts[l.id] || !!pending;
    skip.disabled = busy;
    save.disabled = busy;
    if (endSessionBtn) endSessionBtn.disabled = busy;
    save.textContent = busy ? 'Saving…' : pending ? 'Retry Save & Next' : 'Save & Next';
  }

  update();
  lock();
  if (pending) {
    renderPendingNotice('Save unconfirmed. Retry the same call before making further edits.');
  } else if (saved) {
    const changed = l.version !== saved.expected_version || saved.review_answers.some((a) =>
      !items.some((i) => i.id === a.id && i.version === a.expected_version));
    if (changed) {
      const displayVal = (val) => (Array.isArray(val) ? val.join(', ') : val) || '(empty)';
      const comparisons = Object.keys(saved.changes).map((key) =>
        el('li', {}, `${key.replaceAll('_', ' ')} · ${displayVal(l[key])}`));
      for (const answer of saved.review_answers) {
        const item = items.find((i) => i.id === answer.id);
        if (item && item.version !== answer.expected_version) {
          comparisons.push(el('li', {}, `${item.title} · ${item.status} · ${item.owner_note}`));
        }
      }
      if (comparisons.length) statusCompare.append(el('strong', {}, 'Latest saved values'), el('ul', {}, comparisons));
    }
    statusCompare.append(el('p', { class: 'callout' }, changed
      ? 'The listing or questions changed. Your draft is back. Check each field and answer before saving.'
      : 'Your call draft is back. Check your answers before saving.'));
    if (rejected) {
      form.setAttribute('data-unsaved', '');
      statusNote.replaceChildren(el('p', { class: 'inline-warn' }, 'Draft held in memory only. Keep this page open.'));
    }
    if (missing.length) {
      const acknowledge = el('input', { type: 'checkbox', required: true, onchange: () => {
        missing = acknowledge.checked ? [] : unavailable;
        keep();
      } });
      panel.prepend(el('div', { class: 'callout' },
        el('p', {}, 'These questions are no longer open. Copy any needed answers into your call note.'),
        missing.map((a) => el('p', {}, `#${a.id} · ${a.status} · ${a.note}`)),
        el('div', { class: 'checks' }, el('label', {}, acknowledge, 'I have kept what I need. Omit these answers.'))));
    }
  }

  async function submit(confirmWarnings = false) {
    const gen = viewGen;
    if (busy || (!pending && !form.reportValidity())) return;
    const submittedControls = readControlValues();
    if (!pending) {
      const payload = read();
      if (payload.outcome === 'confirmed' && Object.keys(payload.changes).length) {
        showProblems(form, { error: 'You edited this listing. Choose Saved changes or undo those edits.' });
        return;
      }
      pending = { ...payload, operation_id: crypto.randomUUID(), confirm_warnings: confirmWarnings };
    }
    busy = true;
    form.setAttribute('aria-busy', 'true');
    keep();
    lock();
    let result;
    try {
      result = await api(path + '/call-session', { method: 'POST', body: pending });
      if (gen !== viewGen || !form.isConnected) return;
      if (!result.ok || !result.event) throw new Error('No call receipt received.');
    } catch (err) {
      if (gen !== viewGen || !form.isConnected) return;
      busy = false;
      form.removeAttribute('aria-busy');
      if (err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403 && err.status !== 408) {
        pending = null;
        if (classify422(err).kind !== 'none') {
          draftLock = nextDraftLock(draftLock, err, submittedControls);
          rejected = Boolean(draftLock);
        }
        keep();
        lock();
        showProblems(form, err.data || { error: err.message }, () => submit(true));
        if (err.status === 409) {
          form.querySelector('.summary')?.append(
            el('button', { type: 'button', onclick: () => viewCalls(plans) }, 'Reload latest and keep draft'));
        }
      } else {
        lock();
        renderPendingNotice(`${err.message} Retry to confirm the same save. Your notes are preserved.`);
        status.focus();
      }
      return;
    }
    draftLock = null;
    rejected = false;
    delete drafts[l.id];
    persist();
    form.removeAttribute('data-unsaved');
    form.removeAttribute('aria-busy');
    if (!form.isConnected || location.hash !== '#/calls') return;
    toast(`${l.name} · Call saved`);
    advance(false);
  }

  function handleFormEdit() {
    update();
    if (busy || pending) return;
    form.querySelector('.summary.warn')?.remove();
    // Never unlock Rule 1/2 safety rejections on input; structural field-level
    // 422s unlock only once every flagged field changes from its rejected value.
    if (draftLock && isDraftLockCleared(draftLock, readControlValues())) {
      draftLock = null;
      rejected = false;
    }
    keep();
  }

  form.addEventListener('input', handleFormEdit);
  form.addEventListener('change', handleFormEdit);
  form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  form.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    else if (e.key === 'Enter' && e.target.matches('input')) e.preventDefault();
  });
  return form;
}
