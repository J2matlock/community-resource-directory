// Shared admin state and listing-status helpers (leaf layer above ui.js).
import {
  main, el, api, runAction, show, isRealDate, formatDate, todayLocal, viewGen,
} from './ui.js';

export let focusAttentionNext = false;
export let linkedRequest = null;

export const adminState = {
  counties: ['Regional'], // filled from the server's region settings
  dirty: false,
  // The edit form's "keep the draft now" function while a save of it is waiting.
  pendingDraft: null,
  get focusAttentionNext() { return focusAttentionNext; },
  set focusAttentionNext(v) { focusAttentionNext = Boolean(v); },
  get linkedRequest() { return linkedRequest; },
  set linkedRequest(v) { linkedRequest = v; },
};

export const lists = { categories: [], plans: [] };

export const listFilters = { q: '', retired: false, questions: false, visibility: '', category: '' };

// Where the owner was in the list, so coming back from a listing lands on it
// again (with 400+ listings, starting over at the top on every edit is slow).
export const listPlace = { y: 0, id: '' };

export function hasUnsaved() {
  if (adminState.dirty) return true;
  if (!main) return false;
  return Boolean(main.querySelector('[data-unsaved]') || main.querySelector('#f-verify-note')?.value);
}

// These actions replace the entire page on success. Keep the current controls
// still while saving and refreshing, without locking navigation or the next page.
export async function runPageAction(button, action) {
  const gen = viewGen;
  if (main.inert) return;
  main.inert = true;
  try {
    await runAction(button, action);
  } finally {
    if (gen === viewGen) main.inert = false;
  }
}

export function showError(err) {
  const missing = err.status === 404;
  show(el('div', { class: 'error-page', role: 'alert' },
    el('h1', {}, missing ? 'Not found' : 'Something went wrong'),
    el('p', {}, missing ? 'That listing or page doesn\'t exist. It may have been removed, or the link is wrong.' : err.message),
    el('p', {}, missing
      ? el('a', { class: 'button', href: '#/listings' }, 'Go to all listings')
      : el('button', { type: 'button', onclick: () => location.reload() }, 'Reload'))));
}

export async function loadLists() {
  const gen = viewGen;
  const [c, p] = await Promise.all([api('/lists/categories'), api('/lists/plans')]);
  if (gen !== viewGen) return;
  lists.categories = c.items.map((i) => i.name);
  lists.plans = p.items.map((i) => i.name);
  return [c, p];
}

export function expectedListing(listing) {
  return { expected_version: listing.version, expected_updated_at: listing.updated_at };
}

// Display only: when a listing was last checked and whether a re-check is due.
// Matches the server's 90-day availability confirmation rule (src/db/admin.js).
export function acceptingDueState(l, today = todayLocal()) {
  if (!['accepting', 'waitlist', 'not_accepting'].includes(l?.accepting_status)) return '';
  if (!isRealDate(l?.accepting_as_of)) return '';
  const age = Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${l.accepting_as_of}T12:00:00Z`)) / 86400000);
  if (age >= 90) return 'due';
  if (age >= 60) return 'soon';
  return '';
}

export function checkedWords(l) {
  if (l.last_verified) return `confirmed ${formatDate(l.last_verified)}`;
  if (l.last_checked_online) return `checked online ${formatDate(l.last_checked_online)}`;
  return 'never checked';
}

export function verifiedStatus(l, today = todayLocal()) {
  if (l.review_by && l.review_by <= today) {
    return { className: 'state-due', text: `Re-check due (${formatDate(l.review_by)})` };
  }
  const due = l.recheck_due;
  if (due && due <= today) {
    return { className: 'state-due', text: `Re-check due · ${checkedWords(l)}` };
  }
  if (acceptingDueState(l, today) === 'due') {
    return { className: 'state-due', text: `Availability stale (confirmed ${formatDate(l.accepting_as_of)})` };
  }
  if (!due) return { className: 'state-never', text: 'Not checked yet' };
  return l.last_verified
    ? { className: 'state-ok', text: `Confirmed ${formatDate(l.last_verified)}` }
    : { className: 'state-never', text: `Checked online ${formatDate(l.last_checked_online)} · not yet confirmed` };
}

export function verifiedState(l, today = todayLocal()) {
  const { className, text } = verifiedStatus(l, today);
  return el('span', { class: `state ${className}` }, text);
}

export function restoredMessage(l) {
  return l.visibility === 'Internal'
    ? 'Restored. It is Internal, so only you see it.'
    : 'Restored. It shows on the public site again.';
}

export function questionsBadge(listingId, count, listingName) {
  if (!count) return null;
  return el('a', {
    class: 'badge questions-link',
    href: `#/edit/${encodeURIComponent(listingId)}`,
    onclick: () => {
      adminState.focusAttentionNext = true;
      listPlace.y = window.scrollY;
      listPlace.id = listingId;
    },
  },
  `${count} open question${count === 1 ? '' : 's'} · check & verify`,
  listingName ? el('span', { class: 'visually-hidden' }, `: ${listingName}`) : null);
}
