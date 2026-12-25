// Change history rendering and field-level restore (callbacks avoid circular import with editor.js).
import { FIELD_LABELS, main, el, api, toast, formatDateTime, viewGen } from './ui.js';
import { runPageAction, hasUnsaved as defaultHasUnsaved } from './state.js';
import { sourcesToText } from './drafts.js';

export function whoChanged(by) {
  if (!by) return '';
  if (by.includes('@')) return 'by you';
  return `by ${by.replace(/\s+\d{4}-\d{2}-\d{2}$/, '')}`;
}

// Word-level differences (longest common subsequence). Returns
// [{ text, kind: 'same' | 'del' | 'ins' }]; null if the texts are too long.
export function wordDiff(a, b) {
  const x = a.split(/(\s+)/), y = b.split(/(\s+)/);
  if (x.length * y.length > 400000) return null;
  const n = x.length, m = y.length, L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    }
  }
  const out = [];
  const push = (text, kind) => {
    const last = out[out.length - 1];
    if (last && last.kind === kind) last.text += text;
    else out.push({ text, kind });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) { push(x[i], 'same'); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) { push(x[i], 'del'); i++; }
    else { push(y[j], 'ins'); j++; }
  }
  while (i < n) push(x[i++], 'del');
  while (j < m) push(y[j++], 'ins');
  // Mostly rewritten: marking nearly every word helps no one, so show plain text.
  const words = (k) => out.filter((o) => o.kind === k).reduce((t, o) => t + o.text.split(/\s+/).filter(Boolean).length, 0);
  if (words('same') < Math.max(words('del'), words('ins')) * 0.6) return null;
  return out;
}

export function diffSide(parts, side) {
  const p = el('p', { class: 'change-text' });
  for (const part of parts) {
    if (part.kind === 'same') p.append(part.text);
    else if (part.kind === side) {
      p.append(el(side, {},
        el('span', { class: 'visually-hidden' }, side === 'del' ? ' [removed: ' : ' [added: '),
        part.text,
        el('span', { class: 'visually-hidden' }, '] ')));
    }
  }
  return p;
}

export function restoreButton(h, listing, { handleRequest = null, onRestored, hasUnsaved = defaultHasUnsaved } = {}) {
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
      el('div', { class: 'row' },
        el('button', { type: 'button', class: 'secondary', autofocus: true, onclick: () => dialog.close() }, 'Cancel'),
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
              feedback.replaceChildren(el('div', { class: 'checks' }, el('label', {}, el('input', { type: 'checkbox', onchange: (ev) => {
                body.confirm_office_address = ev.target.checked;
              } }), 'I confirm this is a public office address.')));
            }
            throw new Error(Object.values(err.data?.errors || {}).join(' ') || err.message);
          }
          if (gen !== viewGen || !dialog.isConnected) return;
          dialog.close();
          toast(`${label} restored.`);
          if (onRestored) {
            await onRestored(listing.id, { handleRequest, again: '.history-heading' }).catch(() => {
              if (gen === viewGen) toast('Restored. Reload to see the latest version.');
            });
          }
        }) }, 'Restore this value')));
    main.append(dialog);
    dialog.showModal();
  } }, 'Restore this value', el('span', { class: 'visually-hidden' }, ` for ${label}`));
}

export function changeRow(h, listing, opts = {}) {
  const label = Object.hasOwn(FIELD_LABELS, h.field) ? FIELD_LABELS[h.field] : h.field.replace(/_/g, ' ');
  if (h.redacted) {
    return el('li', { class: 'change' }, el('p', { class: 'change-field' }, label),
      el('span', { class: 'hint' }, 'Redacted for safety — cannot restore'));
  }
  if (h.field === 'created') {
    return el('li', { class: 'change' }, el('p', { class: 'change-field' }, 'Listing created'), el('p', { class: 'change-text' }, h.new_value || ''));
  }
  const before = h.old_value ?? '', after = h.new_value ?? '';
  const long = before.length > 60 && after.length > 60;
  const parts = long ? wordDiff(before, after) : null;
  const col = (title, text, side) => el('div', { class: `change-col ${side}` },
    el('p', { class: 'change-label' }, title),
    parts ? diffSide(parts, side === 'before' ? 'del' : 'ins') : el('p', { class: 'change-text' }, text || '(empty)'));
  return el('li', { class: 'change' }, el('p', { class: 'change-field' }, label),
    el('div', { class: 'change-cols' }, col('Before', before, 'before'), col('After', after, 'after')),
    restoreButton(h, listing, opts));
}

export function historyList(history, listing, opts = {}) {
  const groups = [];
  for (const h of history) {
    const g = groups[groups.length - 1];
    if (g && g.at === h.changed_at && g.by === h.changed_by) g.rows.push(h);
    else groups.push({ at: h.changed_at, by: h.changed_by, rows: [h] });
  }
  return el('ol', { class: 'history-list' }, groups.map((g) => el('li', { class: 'history-save' },
    el('h3', {}, `${formatDateTime(g.at)} `, el('span', { class: 'who' }, whoChanged(g.by))),
    el('ul', { class: 'changes' }, g.rows.map((h) => changeRow(h, listing, opts))))));
}
