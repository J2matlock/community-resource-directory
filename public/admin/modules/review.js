import { el, api, formatDateTime, formatDate, pageHead, setNav, show, emptyState, viewGen } from './ui.js';

// Answer choices match the statuses allowed for each review kind.
const REVIEW_KINDS = {
  decision: { label: 'Decision', buttons: [['yes', 'Yes, do it'], ['later', 'Not now'], ['no', 'No']] },
  idea: { label: 'Idea', buttons: [['yes', 'Yes, do it'], ['later', 'Not now'], ['no', 'No']] },
  fyi: { label: 'Claude decided', buttons: [['ok', 'OK'], ['change', 'Change this']] },
  check: { label: 'Check', buttons: [['done', 'Done'], ['dismissed', 'Not needed']] },
  call: { label: 'Phone call', buttons: [['done', 'Done'], ['dismissed', 'Not needed']] },
  task: { label: 'Task', buttons: [['done', 'Done'], ['dismissed', 'Not needed']] },
  info: { label: 'Report', buttons: [] },
};
const REVIEW_ANSWERS = Object.fromEntries(Object.values(REVIEW_KINDS).flatMap((kind) => kind.buttons));

const workflows = {
  open: 'Open', answered: 'Answered (unapplied)', deferred: 'Deferred', completed: 'Completed', all: 'All',
};
const KIND_FILTERS = [
  ['all', 'All'],
  ['call', 'Calls'],
  ['decision', 'Decisions'],
  ['check', 'Checks'],
  ['task', 'Tasks'],
  ['idea', 'Ideas'],
  ['fyi', 'FYI'],
];

export function reviewKind(kind) {
  if (Object.hasOwn(REVIEW_KINDS, kind)) return REVIEW_KINDS[kind];
  return { label: kind ? String(kind) : 'Item', buttons: [['done', 'Done'], ['dismissed', 'Not needed']] };
}

function workflowLabel(state) {
  return Object.hasOwn(workflows, state) ? workflows[state] : String(state || '');
}

function answerLabel(status) {
  return Object.hasOwn(REVIEW_ANSWERS, status) ? REVIEW_ANSWERS[status] : '';
}

export function groupItems(items) {
  const groups = new Map();
  for (const item of items) {
    const name = item.grp || 'Other';
    const sort = Number.isFinite(Number(item.sort)) ? Number(item.sort) : 0;
    let group = groups.get(name);
    if (!group) {
      group = { name, minSort: sort, index: groups.size, items: [] };
      groups.set(name, group);
    } else {
      group.minSort = Math.min(group.minSort, sort);
    }
    group.items.push(item);
  }
  return [...groups.values()].sort((a, b) => a.minSort - b.minSort || a.index - b.index);
}

// Build the POST /review/:id payload cleanly:
// - Prevents hybrid "Deferred · Done" states when clicking Defer
// - Preserves deferral when editing only the note on an already-deferred item
export function buildReviewSaveBody(item, { mode, status, note, deferredUntil = '' }) {
  const body = { status, note, expected_version: item.version };
  if (mode === 'reopen') {
    body.reopen = true;
    body.status = 'open';
    return body;
  }
  const isDeferAction = mode === 'defer' || (mode === 'save' && status === 'later');
  if (isDeferAction) {
    const kind = reviewKind(item.kind);
    const supportsLater = kind.buttons.some(([v]) => v === 'later');
    body.status = status === 'later' && supportsLater ? 'later' : 'open';
    body.workflow_state = 'deferred';
    body.deferred_until = deferredUntil;
    return body;
  }
  if (item.workflow_state === 'deferred' && status === item.status && status === 'open') {
    body.workflow_state = 'deferred';
    body.deferred_until = deferredUntil;
  }
  return body;
}

function historyFor(item, history) {
  const box = el('details', { class: 'review-history' }, el('summary', {}, 'Recent review history'));
  function draw(rows) {
    const changes = rows.filter((row) => row.review_item_id === item.id);
    const state = (workflow, status) => [workflowLabel(workflow), answerLabel(status)].filter(Boolean).join(' · ');
    box.append(changes.length ? el('ul', {}, changes.map((row) => el('li', {},
      el('strong', {}, formatDateTime(row.changed_at)), ' · ', row.actor,
      el('p', {}, state(row.old_workflow_state, row.old_status), ' → ', state(row.new_workflow_state, row.new_status)),
      row.old_note !== row.new_note ? el('p', { class: 'review-detail' }, row.old_note || '(empty)', ' → ', row.new_note || '(empty)') : null)))
      : el('p', { class: 'hint' }, 'No changes for this item in the latest 25 review changes.'));
  }
  if (history) draw(history);
  // Listing detail and POST receipts omit history. Fetch it only if opened.
  else {
    const message = el('p', { role: 'status' });
    box.append(message);
    box.addEventListener('toggle', load);
    async function load() {
      const gen = viewGen;
      if (!box.open) return;
      box.removeEventListener('toggle', load);
      message.textContent = 'Loading history…';
      try {
        const data = await api('/review?workflow=all&linked=all');
        if (gen !== viewGen || !box.isConnected) return;
        draw(data.history);
        message.remove();
      } catch (err) {
        if (gen !== viewGen || !box.isConnected) return;
        message.textContent = err.message;
        box.addEventListener('toggle', load);
      }
    }
  }
  return box;
}

// Note-only edits can stay open until the rest of the answer is known.
export function answerFields(item) {
  const kind = reviewKind(item.kind);
  const select = el('select', { 'aria-label': `Answer for ${item.title}` },
    el('option', { value: 'open' }, 'Keep open'),
    kind.buttons.map(([value, label]) => el('option', { value }, label)));
  select.value = kind.buttons.some(([v]) => v === item.status) ? item.status : 'open';
  const note = el('textarea', { rows: 2, maxlength: 2000, value: item.owner_note ?? '',
    'aria-label': `Note for ${item.title}`, placeholder: 'Private answer or partial note' });
  const box = el('div', { class: 'attention-controls' }, select, note);
  function read() {
    return { id: item.id, expected_version: item.version, status: select.value, note: note.value };
  }
  return { box, select, note, read };
}

export function reviewCard(item, { inline = false, workflow = 'all', history, heading } = {}) {
  const kind = reviewKind(item.kind);
  const title = el(heading || (inline ? 'h3' : 'h2'), { class: 'attention-title' }, item.title);
  const card = el('article', { class: 'attention-item review-card' },
    el('p', { class: 'meta-line' }, [kind.label, item.grp, workflowLabel(item.workflow_state),
      item.deferred_until && `Until ${formatDate(item.deferred_until)}`, item.source].filter(Boolean).join(' · ')),
    title,
    item.detail ? el('p', { class: 'review-detail' }, item.detail) : null,
    inline ? null : item.listing_id ? el('a', { href: `#/edit/${encodeURIComponent(item.listing_id)}` }, 'Open linked listing')
      : el('span', { class: 'hint' }, 'Unlinked to listing'));
  if (item.kind === 'info') return card;
  const { box, select, note, read } = answerFields(item);
  const until = el('input', { type: 'date', value: item.deferred_until ?? '', 'aria-label': 'Defer until (optional)' });
  const initialStatus = select.value;
  const initialNote = note.value;
  const initialUntil = until.value;
  const controls = el('fieldset', { class: 'review-edit' }, el('legend', { class: 'visually-hidden' }, item.title), box);
  const message = el('div', { role: 'status', tabindex: '-1' });
  card.append(controls, historyFor(item, history), message);
  const syncUnsaved = () => {
    const dirty = select.value !== initialStatus || note.value !== initialNote || until.value !== initialUntil;
    if (dirty) card.setAttribute('data-unsaved', '');
    else card.removeAttribute('data-unsaved');
  };
  card.addEventListener('input', syncUnsaved);
  card.addEventListener('change', syncUnsaved);
  const action = (label, mode) => el('button', { type: 'button', class: mode === 'save' ? '' : 'secondary',
    onclick: () => save(mode) }, label);
  controls.append(el('div', { class: 'review-buttons' },
    action('Save answer', 'save'),
    item.workflow_state !== 'open' ? action('Reopen', 'reopen') : null,
    el('details', {}, el('summary', {}, 'Defer…'), el('label', {}, 'Until (optional)', until), action('Defer', 'defer'))));

  async function save(mode) {
    const gen = viewGen;
    const { status, note: text } = read();
    const body = buildReviewSaveBody(item, { mode, status, note: text, deferredUntil: until.value });
    message.replaceChildren();
    controls.disabled = true;
    try {
      const { item: saved } = await api(`/review/${encodeURIComponent(item.id)}`, { method: 'POST', body });
      if (gen !== viewGen || !card.isConnected) return;
      const state = saved.workflow_state;
      const banner = el('div', { class: 'callout', role: 'status', tabindex: '-1' },
        state === 'answered' ? 'Saved as answered — stays in Answered (unapplied) until applied to listings'
          : `Saved · ${workflowLabel(state)}`,
        ' · ', el('a', { href: `#/review?workflow=${encodeURIComponent(state)}` }, `View ${workflowLabel(state)}`));
      card.removeAttribute('data-unsaved');
      const keepInlineControls = inline && state === 'open';
      if (!keepInlineControls && (inline || (workflow !== 'all' && workflow !== state))) {
        card.replaceChildren(title, banner, historyFor(saved));
      } else {
        const updated = reviewCard(saved, { inline, workflow, heading });
        updated.prepend(banner);
        card.replaceWith(updated);
      }
      banner.focus({ preventScroll: true });
    } catch (err) {
      if (gen !== viewGen || !card.isConnected) return;
      controls.disabled = false;
      message.replaceChildren(el('p', { class: 'action-error' }, err.message));
      if (err.status === 409) {
        message.append(el('button', { type: 'button', onclick: async (e) => {
          const button = e.currentTarget;
          button.disabled = controls.disabled = true;
          try {
            const { items, history: freshHistory } = await api('/review?workflow=all&linked=all');
            if (gen !== viewGen || !button.isConnected) return;
            const fresh = items.find((i) => i.id === item.id);
            if (!fresh) throw new Error('This review item is no longer available.');
            const updated = reviewCard(fresh, { inline, workflow, history: freshHistory, heading });
            const draft = el('div', { class: 'callout', tabindex: '-1' },
              el('p', {}, 'Latest version loaded. Compare your unsaved answer before saving again.'),
              el('p', { class: 'review-detail' }, [answerLabel(select.value) || 'Open', note.value, until.value].filter(Boolean).join(' · ')));
            updated.prepend(draft);
            updated.setAttribute('data-unsaved', '');
            card.replaceWith(updated);
            draft.focus();
          } catch (error) {
            if (gen !== viewGen || !button.isConnected) return;
            button.disabled = controls.disabled = false;
            message.append(el('p', { role: 'alert' }, error.message));
          }
        } }, 'Reload latest answer'));
      }
      message.focus();
    }
  }
  return card;
}

export async function viewReview(params) {
  const gen = viewGen;
  setNav('review');
  document.title = 'Review: Directory admin';
  const rawWorkflow = params.get('workflow') || 'open';
  const workflow = Object.hasOwn(workflows, rawWorkflow) ? rawWorkflow : 'open';
  const unlinked = params.get('linked') === 'no';
  const rawKind = params.get('kind') || 'all';
  const kind = KIND_FILTERS.some(([k]) => k === rawKind) ? rawKind : 'all';
  const path = (state, only = unlinked, selectedKind = kind) =>
    `?workflow=${encodeURIComponent(state)}&linked=${only ? 'no' : 'all'}${selectedKind !== 'all' ? `&kind=${encodeURIComponent(selectedKind)}` : ''}`;
  const { items, history } = await api(`/review?workflow=${encodeURIComponent(workflow)}&linked=${unlinked ? 'no' : 'all'}`);
  if (gen !== viewGen) return;
  const pills = el('nav', { class: 'row pills', 'aria-label': 'Review filters' },
    Object.entries(workflows).map(([state, label]) => el('a', {
      href: '#/review' + path(state), 'aria-current': state === workflow ? 'page' : null,
    }, label)),
    el('label', {}, el('input', { type: 'checkbox', checked: unlinked, onchange: (e) => {
      location.hash = '#/review' + path(workflow, e.target.checked);
    } }), 'Unlinked to listing'));
  const kindPills = el('nav', { class: 'row pills', 'aria-label': 'Kind filters' },
    KIND_FILTERS.map(([k, label]) => el('a', {
      href: '#/review' + path(workflow, unlinked, k), 'aria-current': k === kind ? 'page' : null,
    }, label)));
  const visible = items.filter((item) =>
    (workflow === 'all' || item.kind !== 'info') &&
    (kind === 'all' || item.kind === kind));
  const groups = groupItems(visible);
  show(pageHead('Review queue'), pills, kindPills, groups.length
    ? groups.map((group, idx) => el('section', { class: 'review-group', 'aria-labelledby': `review-grp-${idx}` },
      el('h2', { id: `review-grp-${idx}` }, `${group.name} (${group.items.length})`),
      el('div', { class: 'attention-list' }, group.items.map((item) =>
        reviewCard(item, { workflow, history, heading: 'h3' })))))
    : emptyState('No items in this view', 'Choose All or change the listing or kind filter.'));
}
