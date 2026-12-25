// Categories and insurance plans managed lists.
import { el, api, toast, runAction, show, pageHead, setNav, viewGen } from './ui.js';
import { lists, loadLists } from './state.js';

export async function viewLists() {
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
      const input = el('input', {
        type: 'text',
        value: item.name,
        'aria-label': item.locked ? `${item.name} (used by the site, can't be renamed here)` : `New name for ${item.name}`,
        readonly: item.locked,
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.closest('li').querySelector('button.rename')?.click();
        }
      });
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
    function update(nextItems, message) {
      lists[kind] = nextItems.map((item) => item.name);
      draw(nextItems);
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
