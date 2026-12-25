// Admin panel router, Excel export, and bootstrap.
// Every value from the database or the provider form is shown with
// textContent or input.value, never as HTML (rule 5).

import {
  main, el, api, MSG_LOGIN, MSG_OFFLINE, toast, viewGen, beginView, setRegionTimezone,
} from './modules/ui.js';
import { adminState, lists, hasUnsaved, showError, loadLists } from './modules/state.js';
import { refreshHealth } from './modules/health.js';
import { viewListings, viewRetired } from './modules/listings.js';
import { viewEdit } from './modules/editor.js';
import { viewRecheck } from './modules/recheck.js';
import { viewRequests, listingFromRequest } from './modules/requests.js';
import { viewNotice } from './modules/notice.js';
import { viewLists } from './modules/lists.js';
import { viewBarriers } from './modules/barriers.js';
import { viewReview } from './modules/review.js';
import { viewAutomation } from './modules/automation.js';
import { viewCalls } from './modules/calls.js';

export { listingFromRequest };

export function parseAdminRoute(rawHash) {
  const hash = rawHash || '#/listings';
  const qIndex = hash.indexOf('?');
  const path = qIndex >= 0 ? hash.slice(0, qIndex) : hash;
  const query = qIndex >= 0 ? hash.slice(qIndex + 1) : '';
  const params = new URLSearchParams(query);

  if (path === '#/edit' || path.startsWith('#/edit/')) {
    const rawId = path.startsWith('#/edit/') ? path.slice(7) : '';
    if (!rawId) return { view: 'not-found' };
    let id;
    try { id = decodeURIComponent(rawId); } catch { return { view: 'not-found' }; }
    if (!id.trim()) return { view: 'not-found' };
    const rawHandle = Number(params.get('handle_request_id'));
    const handleRequest = Number.isSafeInteger(rawHandle) && rawHandle > 0 ? rawHandle : null;
    return { view: 'edit', id, handleRequest };
  }
  if (path === '#/new') {
    return { view: 'new', fromRequest: params.has('from-request') };
  }
  if (path === '#/calls') return { view: 'calls' };
  if (path === '#/recheck' || path.startsWith('#/recheck/')) {
    const section = path.split('/')[2] || '';
    return { view: 'recheck', section };
  }
  if (path === '#/lists') return { view: 'lists' };
  if (path === '#/requests') {
    const parsed = Number(params.get('offset'));
    const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    return { view: 'requests', offset };
  }
  if (path === '#/retired') return { view: 'retired' };
  if (path === '#/barriers') return { view: 'barriers' };
  if (path === '#/automation' || path.startsWith('#/automation/')) {
    const section = path.split('/')[2] || '';
    return { view: 'automation', section };
  }
  if (path === '#/review') return { view: 'review', params };
  if (path === '#/notice/pause') return { view: 'notice', focusPause: true };
  if (path === '#/notice') return { view: 'notice', focusPause: false };
  return { view: 'listings' };
}

function focusSection(target) {
  const node = document.getElementById(target) || main;
  node.focus({ preventScroll: true });
  node.scrollIntoView({ block: 'start' });
}

function initAdmin() {
  document.querySelector('.skip-link')?.addEventListener('click', (event) => {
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
    adminState.pendingDraft?.();
    const gen = beginView();
    main.inert = false;
    main.replaceChildren(el('p', { class: 'loading', role: 'status' }, 'Loading…'));
    adminState.dirty = false;
    const hash = location.hash || '#/listings';
    shownHash = hash;
    try {
      const target = parseAdminRoute(hash);
      if (target.view === 'not-found') {
        showError(Object.assign(new Error('Not found'), { status: 404 }));
      } else if (target.view === 'edit') {
        await viewEdit(target.id, { handleRequest: target.handleRequest });
      } else if (target.view === 'new') {
        let prefill = null;
        let fromRequest = null;
        let okToPublish = false;
        if (target.fromRequest) {
          try {
            const saved = JSON.parse(sessionStorage.getItem('prefill') || 'null');
            if (saved) { prefill = saved.listing; fromRequest = saved.requestId; okToPublish = saved.okToPublish === true; }
          } catch { /* ignore */ }
        }
        await viewEdit(null, { prefill, fromRequest, okToPublish });
      } else if (target.view === 'calls') {
        await loadLists();
        if (gen !== viewGen) return;
        await viewCalls(lists.plans, gen);
      } else if (target.view === 'recheck') {
        await viewRecheck({ openSoon: target.section === 'soon' });
        if (gen !== viewGen) return;
        if (target.section) focusSection(`${target.section}-h`);
      } else if (target.view === 'lists') await viewLists();
      else if (target.view === 'requests') await viewRequests({ offset: target.offset });
      else if (target.view === 'retired') await viewRetired();
      else if (target.view === 'barriers') await viewBarriers();
      else if (target.view === 'automation') {
        if (target.section === 'discoveries') await loadLists();
        if (gen !== viewGen) return;
        await viewAutomation(target.section, lists.categories, adminState.counties, lists.plans);
      } else if (target.view === 'review') await viewReview(target.params);
      else if (target.view === 'notice') {
        await viewNotice();
        if (gen === viewGen && target.focusPause) focusSection('pause-h');
      } else await viewListings();
    } catch (err) {
      if (gen === viewGen) showError(err);
    }
  }

  // Export to Excel: downloaded here, so a failure (expired login, no signal)
  // shows a message instead of leaving the admin panel for a page of code.
  // Toast fires even if the owner switched tabs while the file was preparing.
  let exporting = false;
  document.querySelector('.util-export')?.addEventListener('click', async (e) => {
    e.preventDefault();
    if (exporting) return;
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
      toast('Excel file downloaded.');
    } catch (err) {
      toast(err.message, { long: true });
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
      adminState.counties = region.counties;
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
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && main) {
  initAdmin();
}
