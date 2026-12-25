// Due for re-check queues and printable call sheet.
import {
  el, api, toast, show, showKeepingPlace, formatDate, todayLocal, telHref, phoneLink,
  badges, emptyState, pageHead, setNav, viewGen,
} from './ui.js';
import {
  runPageAction, expectedListing, checkedWords, acceptingDueState, questionsBadge,
} from './state.js';
import { reportSummary } from './reports.js';
import { startCalls, resumeCalls } from './calls.js';

export function recheckReason(l, { today = todayLocal(), isDueSoon = false } = {}) {
  const acceptState = acceptingDueState(l, today);
  if (l.review_by && l.review_by <= today) return `Re-check date ${formatDate(l.review_by)} has passed`;
  if (l.recheck_due && l.recheck_due <= today) {
    const base = checkedWords(l).replace(/^./, (c) => c.toUpperCase());
    return acceptState === 'due' ? `${base} · Availability stale (confirmed ${formatDate(l.accepting_as_of)})` : base;
  }
  if (acceptState === 'due') {
    return `Availability stale (confirmed ${formatDate(l.accepting_as_of)}) · ${checkedWords(l)}`;
  }
  if (!l.last_verified && !l.last_checked_online) return 'Never checked';
  const nextSoon = [l.review_by, l.recheck_due].filter((d) => d && d > today).sort()[0];
  if (isDueSoon) {
    if (nextSoon) {
      const base = `Due ${formatDate(nextSoon)} · ${checkedWords(l)}`;
      return acceptState === 'soon' ? `${base} · Availability confirmed ${formatDate(l.accepting_as_of)}` : base;
    }
    if (acceptState === 'soon') {
      return `Availability expires soon (confirmed ${formatDate(l.accepting_as_of)}) · ${checkedWords(l)}`;
    }
  }
  return checkedWords(l).replace(/^./, (c) => c.toUpperCase());
}

export function recheckStateClass(l, today = todayLocal()) {
  if ((l.review_by && l.review_by <= today) ||
      (l.recheck_due && l.recheck_due <= today) ||
      acceptingDueState(l, today) === 'due') {
    return 'state-due';
  }
  return l.last_verified ? 'state-ok' : 'state-never';
}

export async function viewRecheck({ again = null, openUnconfirmed = false, openSoon = false } = {}) {
  const gen = viewGen;
  setNav('recheck');
  document.title = 'Due for re-check: Directory admin';
  const { listings, due_soon: dueSoon = [], unconfirmed, reported = [], open_calls: openCalls = [],
    callbacks_due: callbacks = [], callbacks_upcoming: upcoming = [] } = await api('/recheck');
  if (gen !== viewGen) return;
  const today = todayLocal();
  const dueSoonIds = new Set(dueSoon.map((s) => s.id));
  const callsByListing = new Map();
  for (const c of openCalls) {
    if (!callsByListing.has(c.listing_id)) callsByListing.set(c.listing_id, []);
    callsByListing.get(c.listing_id).push(c);
  }
  const reportedByListing = new Map(reported.map((r) => [r.id, r]));
  const reason = (l) => recheckReason(l, { today, isDueSoon: dueSoonIds.has(l.id) });

  // After "Verified today" the page is drawn again (counts, lists and the
  // visitor reports change), keeping the place: focus goes to the next
  // listing's button, or the page heading when the list is done.
  const item = (l, i, all) => {
    const next = all[i + 1] ?? all[i - 1];
    const qCount = (callsByListing.get(l.id) || []).length;
    const li = el('li', { class: `item${l.visibility === 'Internal' ? ' is-internal' : ''}${qCount ? ' has-questions' : ''}`, 'data-id': l.id },
      el('div', { class: 'item-main' },
        el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(l.id)}` }, l.name),
        el('p', { class: 'item-meta' },
          el('span', { class: `state ${recheckStateClass(l, today)}` }, reason(l)),
          telHref(l.phone) ? [' · ', phoneLink(l.phone)] : l.phone ? ` · ${l.phone}` : '')),
      el('div', { class: 'item-side' },
        el('span', { class: 'item-badges' }, questionsBadge(l.id, qCount, l.name), badges(l)),
        el('button', { type: 'button', class: 'secondary', onclick: (e) => {
          const btn = e.currentTarget;
          runPageAction(btn, async () => {
            await api(`/listings/${encodeURIComponent(l.id)}/verify`, { method: 'POST', body: { ...expectedListing(l), resolve_report_ids: [] } });
            if (gen !== viewGen) return;
            toast(`${l.name}: confirmed today.`);
            const scope = btn.closest('details.unconfirmed') ? 'details.unconfirmed ' : btn.closest('details.due-soon') ? 'details.due-soon ' : '.due-list ';
            await viewRecheck({
              again: next ? `${scope}li[data-id="${CSS.escape(next.id)}"] button` : 'h1',
              openUnconfirmed: Boolean(document.querySelector('details.unconfirmed')?.open),
              openSoon: Boolean(document.querySelector('details.due-soon')?.open),
            }).catch(() => {
              if (gen !== viewGen) return;
              btn.closest('li')?.remove();
              toast('Done. The list couldn\'t refresh: reload the page to see the new counts.', { long: true });
            });
          });
        } }, 'Verified today', el('span', { class: 'visually-hidden' }, `: ${l.name}`))));
    return li;
  };
  const weekly = Math.max(1, Math.ceil(unconfirmed.length / 52));
  const soonWithSite = dueSoon.filter((l) => Boolean(l.website)).length;
  const soonNoSite = dueSoon.length - soonWithSite;
  (again ? (...n) => showKeepingPlace({ focus: again }, ...n) : show)(
    pageHead('Due for re-check', el('div', { class: 'row' }, resumeCalls(),
      el('button', { type: 'button', onclick: (e) => {
        const btn = e.currentTarget;
        runPageAction(btn, async () => {
          const byId = new Map([...callbacks, ...listings].map((l) => [l.id, l]));
          // The report summary carries reason counts, including a numeric "phone".
          if (reported.some((r) => !byId.has(r.id))) {
            const data = await api('/listings');
            if (gen !== viewGen) return;
            for (const l of data.listings) if (!l.retired) byId.set(l.id, l);
          }
          startCalls([...callbacks, ...reported.map((r) => byId.get(r.id)).filter(Boolean), ...listings]);
          if (gen === viewGen && btn.isConnected) btn.disabled = false;
        });
      } }, 'Start Call Session'))),
    el('p', { class: 'section-intro' }, 'Call sessions group due callbacks, visitor reports and overdue checks by office.'),
    callbacks.length || upcoming.length ? el('section', { class: 'callbacks', 'aria-labelledby': 'callbacks-h' },
      el('h2', { id: 'callbacks-h', tabindex: '-1' }, `Callbacks due (${callbacks.length})`),
      el('ul', { class: 'items' }, [...callbacks, ...upcoming].map((c) => el('li', { class: 'item' },
        el('div', { class: 'item-main' },
          el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(c.id)}` }, c.name),
          el('p', { class: 'item-meta' }, c.callback_on > today ? 'Upcoming · ' : 'Due · ', formatDate(c.callback_on), c.note ? ` · ${c.note}` : '')),
        phoneLink(c.phone) || (c.phone ? el('span', { class: 'item-side' }, c.phone) : null))))) : null,
    reported.length ? el('section', { class: 'reported', 'aria-labelledby': 'reports-h' },
      el('h2', { id: 'reports-h', tabindex: '-1' }, `Reported by visitors · listings with open reports ${reported.length}`),
      el('p', { class: 'note' }, 'Anonymous one-tap reports from the public site. They never change a listing, and the counts are not verified (anyone can tap). Check these first, especially any with 2 or more reports.'),
      el('ul', { class: 'items' }, reported.map((r) => {
        const rq = (callsByListing.get(r.id) || []).length;
        return el('li', { class: `item${rq ? ' has-questions' : ''}` },
          el('div', { class: 'item-main' },
            el('a', { class: 'item-name', href: `#/edit/${encodeURIComponent(r.id)}` }, r.name),
            el('p', { class: 'item-meta' },
              el('span', { class: `state ${r.total >= 2 ? 'state-due' : 'state-never'}` }, `${r.total} report${r.total === 1 ? '' : 's'}`),
              ` · ${reportSummary(r)} · latest ${formatDate(r.latest)}`,
              // `phone` is a count; the listing's own number is `listing_phone`.
              telHref(r.listing_phone) ? [' · ', phoneLink(r.listing_phone)] : r.listing_phone ? ` · ${r.listing_phone}` : null)),
          rq ? el('div', { class: 'item-side' }, el('span', { class: 'item-badges' }, questionsBadge(r.id, rq, r.name))) : null);
      })))
      : null,
    el('p', { class: 'lede' }, `Due now: ${listings.length}. Coming due in the next 30 days: ${dueSoon.length}. Food, shelter, rent help, crisis and domestic violence listings are re-checked every 3 months; everything else every 12 months, counted from the last check (by phone, or online by research). Call or email them, then press "Verified today" or edit the listing.`),
    callSheetPanel({ due: listings, dueSoon, unconfirmed, callsByListing, reportedByListing, callbacks, upcoming }, reason),
    el('h2', { id: 'due-h', tabindex: '-1' }, 'Due now'),
    listings.length ? el('ul', { class: 'items due-list' }, listings.map(item)) : emptyState('All caught up', 'Nothing is due for a re-check right now.'),
    dueSoon.length ? el('details', { class: 'due-soon', open: openSoon },
      el('summary', { id: 'soon-h' }, `Coming due in the next 30 days (${dueSoon.length})`),
      el('p', { class: 'section-intro' }, `${soonWithSite} have a website (can be checked online first with /refresh-info); ${soonNoSite} have no website (need a phone call or email). Checking a batch early spreads re-checks out smoothly.`),
      el('ul', { class: 'items' }, dueSoon.map(item))) : null,
    unconfirmed.length ? el('details', { class: 'unconfirmed', open: openUnconfirmed },
      el('summary', {}, `Not yet confirmed with the program by phone or email (${unconfirmed.length})`),
      el('p', { class: 'section-intro' }, `These were checked online but nobody has called them yet. About ${weekly} a week gets through all of them in a year. Oldest checks are first.`),
      el('ul', { class: 'items' }, unconfirmed.map(item))) : null,
  );
}

// Printable call sheet for a batch of verification calls.
export function callSheetPanel({ due, dueSoon, unconfirmed, callsByListing, reportedByListing, callbacks, upcoming }, reason) {
  const combinedSoon = [...due, ...dueSoon];
  const noWebsiteSoon = combinedSoon.filter((l) => !l.website);
  const pools = {
    due,
    soon: combinedSoon,
    nosite: noWebsiteSoon,
    callbacks,
    upcoming,
    unconfirmed,
  };
  const allCats = [...new Set([...due, ...dueSoon, ...unconfirmed, ...callbacks, ...upcoming].map((l) => l.category).filter(Boolean))].sort();
  const which = el('select', { id: 'cs-which' },
    due.length ? el('option', { value: 'due' }, `Due now (${due.length})`) : null,
    callbacks.length ? el('option', { value: 'callbacks' }, `Callbacks due (${callbacks.length})`) : null,
    upcoming.length ? el('option', { value: 'upcoming' }, `Upcoming callbacks (${upcoming.length})`) : null,
    dueSoon.length ? el('option', { value: 'soon' }, `Due now + next 30 days (${combinedSoon.length})`) : null,
    noWebsiteSoon.length ? el('option', { value: 'nosite' }, `Due / soon, no website (${noWebsiteSoon.length})`) : null,
    el('option', { value: 'unconfirmed' }, `Not yet confirmed by phone (${unconfirmed.length})`));
  const cat = el('select', { id: 'cs-cat' }, el('option', { value: '' }, 'All categories'), ...allCats.map((c) => el('option', { value: c }, c)));
  const count = el('select', { id: 'cs-count' }, ...[10, 20, 40].map((n) => el('option', { value: String(n) }, `${n} listings`)), el('option', { value: '0' }, 'All'));
  const priv = el('input', { type: 'checkbox', id: 'cs-private' });
  function selected() {
    const pool = Object.hasOwn(pools, which.value) ? pools[which.value] : [];
    const chosen = pool.filter((l) => !cat.value || l.category === cat.value);
    return count.value === '0' ? chosen : chosen.slice(0, Number(count.value));
  }
  return el('section', { class: 'call-sheet-panel', 'aria-labelledby': 'cs-h' },
    el('h2', { id: 'cs-h' }, 'Print a call sheet'),
    el('p', { class: 'section-intro' }, 'Pick a batch to call this week, for example 10 at a time. The sheet lists each number, what the site says now, any visitor reports or open To-review questions, and boxes to tick.'),
    el('div', { class: 'toolbar' },
      el('div', { class: 'field' }, el('label', { for: 'cs-which' }, 'Which list'), which),
      el('div', { class: 'field' }, el('label', { for: 'cs-cat' }, 'Category'), cat),
      el('div', { class: 'field' }, el('label', { for: 'cs-count' }, 'How many'), count),
      el('div', { class: 'checks' }, el('label', {}, priv, 'Include my private notes'))),
    el('p', { class: 'row' },
      el('button', { type: 'button', onclick: () => printCallSheet(selected(), reason, priv.checked, { callsByListing, reportedByListing }) }, 'Print call sheet'),
      el('button', { type: 'button', class: 'secondary', onclick: () => startCalls(selected()) }, 'Start Call Session')));
}

export function printCallSheet(chosen, reason, withPrivate, { callsByListing = new Map(), reportedByListing = new Map() } = {}) {
  if (!chosen.length) {
    toast('No listings match those call sheet filters.');
    return;
  }
  const sheet = document.getElementById('call-sheet') || document.body.appendChild(el('section', { id: 'call-sheet', class: 'call-sheet', 'aria-hidden': 'true' }));
  const row = (label, value) => (value ? el('p', {}, el('strong', {}, `${label}: `), value) : null);
  sheet.replaceChildren(
    el('h1', {}, 'Verification calls'),
    el('p', { class: 'cs-sub' }, `Printed ${formatDate(todayLocal())} · ${chosen.length} listing${chosen.length === 1 ? '' : 's'}. Ask: are the phone, hours, address, who can get help, cost and insurance still right?`),
    el('ol', {}, chosen.map((l) => {
      const rep = reportedByListing.get(l.id);
      const repText = rep ? reportSummary(rep) : '';
      const qs = (callsByListing.get(l.id) || []).map((q) => (q.detail ? `${q.title} — ${q.detail.split('\n')[0]}` : q.title));
      return el('li', {},
        el('div', { class: 'cs-head' }, el('h2', {}, l.name), el('span', { class: 'cs-phone' }, l.phone || 'No phone listed')),
        el('p', { class: 'cs-meta' }, [l.category, l.town, reason(l)].filter(Boolean).join(' · ')),
        row('Hours', l.hours), row('Address', l.address), row('Who can get help', l.eligibility),
        row('Cost', (l.cost || []).join(', ')), row('Callback', formatDate(l.callback_on)),
        row('Insurance', [(l.medicaid_plans || []).join(', '), l.medicaid_notes].filter(Boolean).join('. ')),
        row('Website', l.website),
        repText ? row('Visitor reports', repText) : null,
        qs.length ? el('div', { class: 'cs-questions' }, el('strong', {}, 'Open questions to ask:'), el('ul', {}, qs.map((q) => el('li', {}, q)))) : null,
        withPrivate ? row('Private notes', l.private_notes) : null,
        el('p', { class: 'cs-boxes' }, '☐ Still right   ☐ Changed (note below)   ☐ No answer / left message   ☐ Closed'),
        el('p', { class: 'cs-notes' }, 'Notes: '));
    })));
  document.body.classList.add('print-call-sheet');
  window.print();
}

if (typeof window !== 'undefined') {
  window.addEventListener('afterprint', () => {
    document.body.classList.remove('print-call-sheet');
    document.getElementById('call-sheet')?.remove();
  });
}
