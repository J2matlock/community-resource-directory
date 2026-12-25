import { api, el, formatDate } from './ui.js';

let generation = 0;
export async function refreshHealth() {
  const current = ++generation;
  const strip = document.getElementById('health');
  try {
    const { backup, daily_maintenance: maintenance, pause, counts: c } = await api('/health');
    // Health counts sources. Several failed sources can share a domain.
    const overview = c.failing_sources ? await api('/automation/overview').catch(() => null) : null;
    const failingDomains = overview?.domains?.filter((d) => d.domain && d.failing_sources > 0).length || 0;
    if (current !== generation) return;
    const age = Date.now() - Date.parse(backup.last_success_at);
    const days = Math.floor(age / 86400000);
    const hours = Math.floor(age / 3600000);
    const ageText = !Number.isFinite(age) ? 'none recorded'
      : days ? `${days} day${days === 1 ? '' : 's'} ago` : hours ? `${hours}h ago` : 'under 1h ago';
    const stale = age > 8 * 86400000;
    const badge = (alert, text) => el('span', { class: `health-status ${alert ? 'warn' : ''}` }, text);
    const link = (path, label, count) => el('a', { href: '#/' + path }, el('strong', {}, count), ' ', label);
    const focused = strip.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    strip.replaceChildren(
      el('div', { class: 'row' },
        badge(backup.status === 'failed' || stale || !Number.isFinite(age),
          `Backup ${backup.status} · ${stale ? 'overdue · ' : ''}last success ${ageText}`),
        badge(['failed', 'unknown'].includes(maintenance.status),
          [`Daily maintenance ${maintenance.status}`, formatDate(maintenance.updated_at)].filter(Boolean).join(' · ')),
        el('a', { href: '#/notice/pause' }, pause.state === 'unknown' ? 'Site paused · check settings' : pause.paused ? 'Site paused' : 'Site on · Pause')),
      el('div', { class: 'row' },
        link('requests', 'open requests', c.open_requests),
        c.unsent_request_emails ? badge(true, `${c.unsent_request_emails} unsent request emails`) : null,
        link('recheck/reports', 'open visitor reports', c.open_reports),
        link('review', 'open questions', c.open_questions),
        link('review?workflow=answered', 'answered (unapplied)', c.answered_unapplied),
        link('review?linked=no', 'unlinked open', c.unlinked_open_questions),
        link('recheck/callbacks', 'callbacks due', c.callbacks_due),
        link('recheck/due', 'rechecks due now', c.due_now),
        link('recheck/soon', 'due soon', c.due_soon)),
      el('div', { class: 'row automation-health' },
        link('automation/proposals', c.pending_proposals === 1 ? 'pending proposal' : 'pending proposals', c.pending_proposals),
        link('automation/discoveries', c.pending_discoveries === 1 ? 'pending discovery' : 'pending discoveries', c.pending_discoveries),
        c.failing_sources && !overview?.domains ? link('automation/overview', c.failing_sources === 1 ? 'failing source' : 'failing sources', c.failing_sources)
          : link('automation/overview', failingDomains === 1 ? 'failing domain' : 'failing domains', failingDomains)));
    if (focused) strip.querySelector(`a[href="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    updatePauseBanner(pause.paused);
    setNavCount('automation', c.pending_proposals + c.pending_discoveries);
    setNavCount('requests', c.open_requests);
    setNavCount('recheck', c.due_now);
    setNavCount('review', c.open_questions);
  } catch {
    if (current === generation) strip.replaceChildren('Operational health unavailable. ',
      el('button', { type: 'button', class: 'secondary', onclick: refreshHealth }, 'Retry'));
  }
}

function setNavCount(nav, n) {
  const badge = document.querySelector(`[data-nav="${nav}"] .count`);
  if (!badge) return;
  if (!n) { badge.replaceChildren(); return; }
  const label = badge.dataset.label;
  badge.replaceChildren(String(n), label ? el('span', { class: 'visually-hidden' }, ` ${label}`) : '');
}

function updatePauseBanner(paused) {
  let b = document.getElementById('pause-banner');
  if (!paused) { b?.remove(); return; }
  if (b) return;
  b = el('p', { id: 'pause-banner', class: 'pause-banner', role: 'status' }, 'The public site is paused. ', el('a', { href: '#/notice/pause' }, 'Check pause settings'));
  document.querySelector('.admin-header')?.after(b);
}

