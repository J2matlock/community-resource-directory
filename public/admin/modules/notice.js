// Site notice banner editor and emergency site pause switch.
import {
  el, api, toast, runAction, show, formatDate, todayLocal, pageHead, setNav, viewGen,
} from './ui.js';
import { adminState } from './state.js';

export function pauseToastMessage(requestedPaused, response) {
  if (!requestedPaused && response?.paused && response?.backup_switch) {
    return 'The backup switch (SITE_PAUSED in Cloudflare) is still on, so the site stays paused.';
  }
  return response?.paused ? 'The public site is paused.' : 'The public site is back on.';
}

// One short message under the crisis bar on every public page, e.g. "Code Blue
// shelter open tonight". Optional last day; after it the notice hides itself.
export async function viewNotice() {
  const gen = viewGen;
  setNav('notice');
  document.title = 'Site notice: Directory admin';
  const [{ notice }, pause] = await Promise.all([api('/notice'), api('/pause')]);
  if (gen !== viewGen) return;
  const message = el('textarea', { id: 'n-message', rows: 3, maxlength: 280, 'aria-describedby': 'n-message-hint n-message-err' });
  message.value = notice.message || '';
  const count = el('span', { class: 'hint', id: 'n-count', 'aria-live': 'polite' });
  const updateCount = () => { count.textContent = `${message.value.length} of 280 characters`; };
  message.addEventListener('input', updateCount);
  updateCount();

  const endsOn = el('input', { type: 'date', id: 'n-ends', value: notice.ends_on || '', 'aria-describedby': 'n-ends-hint n-ends-err' });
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

  let saved = {
    message: notice.message || '',
    ends_on: notice.ends_on || '',
    level: notice.level || 'info',
  };

  async function save(values, button) {
    msgErr.hidden = true; endErr.hidden = true; message.removeAttribute('aria-invalid'); endsOn.removeAttribute('aria-invalid');
    if (form.inert) return;
    form.inert = true;
    await runAction(button, async () => {
      try {
        const r = await api('/notice', { method: 'PUT', body: values });
        if (gen !== viewGen) return;
        const nextLevel = r.notice.level || 'info';
        message.value = r.notice.message || '';
        endsOn.value = r.notice.ends_on || '';
        for (const radio of form.querySelectorAll('[name="n-level"]')) {
          radio.checked = radio.value === nextLevel;
        }
        updateCount();
        showStatus(r.notice);
        saved = { message: message.value, ends_on: endsOn.value, level: nextLevel };
        adminState.dirty = false;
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
    save({
      message: message.value,
      ends_on: endsOn.value,
      level: form.querySelector('[name="n-level"]:checked')?.value || 'info',
    }, form.querySelector('button[type="submit"]'));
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

  // Unsent edits to message, end date, or style count as unsaved.
  const updateDirty = () => {
    const levelNow = form.querySelector('[name="n-level"]:checked')?.value || 'info';
    adminState.dirty = message.value !== saved.message
      || endsOn.value !== saved.ends_on
      || levelNow !== saved.level;
  };
  form.addEventListener('input', updateDirty);
  form.addEventListener('change', updateDirty);

  show(
    pageHead('Site notice'),
    el('p', { class: 'lede' }, 'A short message shown under the red crisis bar on every public page. Use it for things like Code Blue nights, a closed office, or when HEAP opens.'),
    status,
    form,
    pauseSection(pause),
  );
}

// One switch that makes every public page show only the crisis numbers and 211
// (for example if wrong information spreads, or the site is attacked). The
// admin panel keeps working. Two steps, so it can't be pressed by accident.
export function pauseSection(initial) {
  const gen = viewGen;
  const box = el('section', { class: 'pause-box', 'aria-labelledby': 'pause-h' });
  function render(state) {
    const confirmArea = el('div', { class: 'pause-confirm', hidden: true });
    const statusText = state.paused
      ? 'The public site is PAUSED. Visitors see only the crisis numbers and 211.'
      : 'The public site is on.';
    let cancelBtn = null;
    const set = (paused, button) => runAction(button, async () => {
      if (cancelBtn) cancelBtn.disabled = true;
      try {
        const r = await api('/pause', { method: 'PUT', body: { paused } });
        if (gen !== viewGen || !box.isConnected) return;
        const msg = pauseToastMessage(paused, r);
        toast(msg, { long: !paused && r.paused && r.backup_switch });
        box.replaceChildren(...render(r));
        box.querySelector('#pause-h')?.focus({ preventScroll: true });
      } finally {
        if (gen === viewGen && cancelBtn?.isConnected) cancelBtn.disabled = false;
      }
    });
    const toggleBtn = state.paused
      ? el('button', { type: 'button', onclick: (e) => set(false, e.currentTarget) }, 'Turn the public site back on')
      : el('button', { type: 'button', class: 'danger', onclick: () => {
        confirmArea.hidden = false;
        confirmArea.querySelector('button')?.focus();
      } }, 'Pause the public site');
    const confirmBtn = el('button', { type: 'button', class: 'danger', onclick: (e) => set(true, e.currentTarget) }, 'Yes, pause it now');
    cancelBtn = el('button', { type: 'button', class: 'secondary', onclick: () => {
      confirmArea.hidden = true;
      toggleBtn.focus();
    } }, 'Cancel');
    confirmArea.append(
      el('p', {}, 'Are you sure? Every public page will show only the crisis numbers and 211 until you turn it back on.'),
      el('div', { class: 'review-buttons' }, confirmBtn, cancelBtn));
    return [
      el('h2', { id: 'pause-h', tabindex: '-1' }, 'Site pause'),
      el('p', { class: `pause-status${state.paused ? ' on' : ''}`, role: 'status' }, statusText),
      state.backup_switch ? el('p', { class: 'note' }, 'The backup switch (SITE_PAUSED in the Cloudflare dashboard) is on, so the site stays paused until that setting is removed. See HANDOFF.md.') : null,
      el('p', { class: 'note' }, 'Use this if wrong information is spreading or the site is being misused. This admin panel keeps working while the site is paused.'),
      toggleBtn,
      confirmArea,
    ].filter(Boolean);
  }
  box.replaceChildren(...render(initial));
  return box;
}
