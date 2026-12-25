import { api, el, formatDate } from './ui.js';

export function formatBackupAge(lastSuccessAt, now = Date.now()) {
  const parsed = Date.parse(lastSuccessAt);
  if (!Number.isFinite(parsed)) {
    return { age: NaN, text: 'none recorded', stale: false, unknown: true };
  }
  const age = Math.max(0, now - parsed);
  const days = Math.floor(age / 86400000);
  const hours = Math.floor(age / 3600000);
  const text = days ? `${days} day${days === 1 ? '' : 's'} ago` : hours ? `${hours}h ago` : 'under 1h ago';
  return { age, text, stale: age > 8 * 86400000, unknown: false };
}

let generation = 0;
export async function refreshHealth() {
  const current = ++generation;
  const strip = document.getElementById('health');
  if (!strip) return;
  try {
    const { backup, daily_maintenance: maintenance, pause, counts: c } = await api('/health');
    // Health counts sources. Several failed sources can share a domain.
    const overview = c.failing_sources ? await api('/automation/overview').catch(() => null) : null;
    const failingDomains = overview?.domains?.filter((d) => d.domain && d.failing_sources > 0).length || 0;
    if (current !== generation) return;
    const backupAge = formatBackupAge(backup.last_success_at);
    const badge = (alert, text) => el('span', { class: `health-status ${alert ? 'warn' : ''}` }, text);
    const plural = (n, one, many) => (n === 1 ? one : many);
    const link = (path, one, many, count) => el('a', { href: '#/' + path }, el('strong', {}, count), ' ', plural(count, one, many));
    const focused = strip.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    const existingDetails = strip.querySelector('.health-details');
    const isWide = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 40.01rem)').matches
      : true;
    const isOpen = existingDetails ? existingDetails.open : isWide;
    const backupWarn = backup.status === 'failed' || backupAge.stale || backupAge.unknown;
    const maintWarn = ['failed', 'unknown'].includes(maintenance.status);
    const hasWarn = backupWarn || maintWarn || pause.paused || c.unsent_request_emails > 0 || failingDomains > 0;
    const attentionTotal = (c.open_requests || 0) + (c.open_reports || 0) + (c.open_questions || 0)
      + (c.due_now || 0) + (c.pending_proposals || 0) + (c.pending_discoveries || 0);
    const summaryBits = [
      pause.paused ? 'Site paused' : (backupWarn || maintWarn ? 'Check site health' : 'Site health'),
      attentionTotal ? `${attentionTotal} ${plural(attentionTotal, 'item', 'items')} to review` : 'All clear',
    ];
    const details = el('details', { class: 'health-details', open: isOpen || null },
      el('summary', { class: `health-summary ${hasWarn ? 'warn' : ''}` }, summaryBits.join(' · ')),
      el('div', { class: 'row' },
        badge(backupWarn,
          `Backup ${backup.status} · ${backupAge.stale ? 'overdue · ' : ''}last success ${backupAge.text}`),
        badge(maintWarn,
          [`Daily maintenance ${maintenance.status}`, formatDate(maintenance.updated_at)].filter(Boolean).join(' · ')),
        el('a', { href: '#/notice/pause' }, pause.state === 'unknown' ? 'Site paused · check settings' : pause.paused ? 'Site paused' : 'Site on · Pause')),
      el('div', { class: 'row' },
        link('requests', 'open request', 'open requests', c.open_requests),
        c.unsent_request_emails ? badge(true, `${c.unsent_request_emails} ${plural(c.unsent_request_emails, 'unsent request email', 'unsent request emails')}`) : null,
        link('recheck/reports', 'open visitor report', 'open visitor reports', c.open_reports),
        link('review', 'open question', 'open questions', c.open_questions),
        link('review?workflow=answered', 'answered (unapplied)', 'answered (unapplied)', c.answered_unapplied),
        link('review?linked=no', 'unlinked open', 'unlinked open', c.unlinked_open_questions),
        link('recheck/callbacks', 'callback due', 'callbacks due', c.callbacks_due),
        link('recheck/due', 'recheck due now', 'rechecks due now', c.due_now),
        link('recheck/soon', 'due soon', 'due soon', c.due_soon)),
      el('div', { class: 'row automation-health' },
        link('automation/proposals', 'pending proposal', 'pending proposals', c.pending_proposals),
        link('automation/discoveries', 'pending discovery', 'pending discoveries', c.pending_discoveries),
        c.failing_sources && !overview?.domains
          ? link('automation/overview', 'failing source', 'failing sources', c.failing_sources)
          : link('automation/overview', 'failing domain', 'failing domains', failingDomains)));
    strip.replaceChildren(details);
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
