// Listings index and Retired archive views.
import {
  el, api, toast, show, showKeepingPlace, badges, emptyState, pageHead, setNav, viewGen,
} from './ui.js';
import {
  lists, listFilters, listPlace, loadLists, runPageAction, expectedListing,
  verifiedState, restoredMessage, questionsBadge,
} from './state.js';

export async function viewListings() {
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
        el('a', {
          class: 'item-name',
          href: `#/edit/${encodeURIComponent(l.id)}`,
          'data-id': l.id,
          onclick: () => { listPlace.y = window.scrollY; listPlace.id = l.id; },
        }, l.name),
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

export async function viewRetired({ again = null } = {}) {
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
        el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(l.id)}` }, l.name),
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
