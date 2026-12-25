// Provider requests inbox.
import {
  COSTS, AGE_GROUPS, el, api, toast, show, showKeepingPlace,
  formatDate, formatDateTime, phoneLink, emptyState, pageHead, setNav, viewGen,
} from './ui.js';
import { adminState, lists, listFilters, loadLists, runPageAction } from './state.js';

export const REQUEST_LABELS = [
  ['organization', 'Organization'], ['correction', 'What needs to be corrected'], ['services', 'Services'], ['eligibility', 'Who can get help, and ages'],
  ['age_groups', 'Age groups'], ['cost', 'Cost'], ['medicaid', 'Insurance accepted'], ['counties', 'Counties served'],
  ['address', 'Address'], ['hours', 'Hours'], ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'],
  ['how_to_start', 'How clients start'], ['submitter_name', 'Submitted by'], ['submitter_contact', 'Submitter contact'],
  ['ok_to_publish', 'OK to publish'],
];

export function requestValue(f, key) {
  if (!f || typeof f !== 'object') return '';
  if (key === 'address') return f.no_public_address ? 'No public address' : f.address;
  // Corrections have no "OK to publish" question.
  if (key === 'ok_to_publish') return f.request_type === 'correction' ? '' : f.ok_to_publish ? 'Yes' : 'No';
  if (!Object.hasOwn(f, key)) return '';
  const v = f[key];
  return Array.isArray(v) ? v.join(', ') : v;
}

// The listing name and id from a correction ("Warren County DSS [listing: warren-county-dss]").
export function correctionListingName(text) {
  return String(text || '').replace(/\s*\[listing: [a-z0-9-]+\]\s*$/, '').trim();
}

export function correctionListingId(text) {
  return (String(text || '').match(/\[listing: ([a-z0-9-]+)\]\s*$/) || [])[1] || '';
}

export function listingFromRequest(r, { plans = lists.plans, counties = adminState.counties } = {}) {
  const f = r.fields || {};
  const pick = (vals, allowed) => (Array.isArray(vals) ? vals.filter((v) => allowed.includes(v)) : []);
  return {
    name: f.organization ?? '',
    description: [f.services, f.how_to_start ? `How to start: ${f.how_to_start}` : ''].filter(Boolean).join('\n\n'),
    eligibility: f.eligibility ?? '',
    age_groups: pick(f.age_groups, AGE_GROUPS),
    cost: pick(f.cost, COSTS),
    medicaid_plans: pick(f.medicaid_plans, plans),
    medicaid_notes: f.medicaid ?? '',
    serves_counties: pick(f.counties, counties),
    address: f.no_public_address ? '' : (f.address ?? ''),
    hours: f.hours ?? '',
    phone: f.phone ?? '',
    email: f.email ?? '',
    website: f.website ?? '',
    private_notes: `From provider request #${r.id} (${formatDate(r.created_at)}), submitted by ${f.submitter_name ?? ''} (${f.submitter_contact ?? ''}).`,
    // Starts hidden, with no category, so nothing goes public until the owner
    // has checked it and chosen to publish.
    visibility: 'Internal',
    category: '',
  };
}

export async function viewRequests({ again = null, offset = 0 } = {}) {
  const gen = viewGen;
  const safeOffset = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
  setNav('requests');
  document.title = 'Requests: Directory admin';
  const [data, { listings: allListings }] = await Promise.all([
    api(`/requests?limit=25&offset=${safeOffset}`),
    api('/listings').catch(() => ({ listings: [] })),
    loadLists(),
  ]);
  if (gen !== viewGen) return;
  const byId = new Map(allListings.map((l) => [l.id, l]));
  const byName = new Map(allListings.map((l) => [l.name.trim().toLowerCase(), l]));
  const matchListing = (org) => {
    const lid = correctionListingId(org);
    if (lid && byId.has(lid)) return byId.get(lid);
    const clean = correctionListingName(org).toLowerCase();
    return clean && byName.has(clean) ? byName.get(clean) : null;
  };
  const { requests, total, limit } = data;
  const pager = () => el('nav', { class: 'row pager', 'aria-label': 'Request pages' },
    safeOffset ? el('a', { class: 'button secondary', href: `#/requests?offset=${Math.max(0, safeOffset - limit)}` }, 'Previous page') : null,
    requests.length ? `${safeOffset + 1}–${safeOffset + requests.length} of ${total} · New first` : '',
    safeOffset + limit < total ? el('a', { class: 'button secondary', href: `#/requests?offset=${safeOffset + limit}` }, 'Next page') : null);
  const open = requests.filter((r) => r.status === 'New');
  const handled = requests.filter((r) => r.status !== 'New');

  const card = (r) => {
    const note = el('input', { type: 'text', id: `note-${r.id}`, placeholder: 'e.g. Declined: outside our area' });
    const isCorrection = r.fields.request_type === 'correction';
    const isNew = r.status === 'New';
    const current = r.listing_id ? byId.get(r.listing_id) : isCorrection ? matchListing(r.fields.organization) : null;
    const currentBox = current ? el('div', { class: 'current-listing-box' },
      el('p', { class: 'current-listing-title' }, 'What our listing shows right now'),
      el('dl', {}, [
        current.phone ? [el('dt', {}, 'Saved phone'), el('dd', {}, phoneLink(current.phone) || current.phone)] : null,
        current.hours ? [el('dt', {}, 'Hours'), el('dd', {}, current.hours)] : null,
        current.address ? [el('dt', {}, 'Address'), el('dd', {}, current.address)] : null,
        current.website ? [el('dt', {}, 'Website'), el('dd', {}, current.website)] : null,
      ].flat().filter(Boolean)),
      el('p', { class: 'hint' }, 'Always confirm changes by calling our saved number above or checking the organization\'s official website — don\'t rely on a new number or link typed into a public form.')) : null;
    // The request below this one (or above, for the last) gets focus after
    // Mark handled, so the owner can carry on down the list.
    const i = open.indexOf(r);
    const next = open[i + 1] ?? open[i - 1];
    return el('article', { class: `request ${isCorrection ? 'is-correction' : 'is-new-listing'}${isNew ? '' : ' is-handled'}`, 'aria-labelledby': `req-kind-${r.id} req-${r.id}` },
      el('div', { class: 'request-top' },
        el('span', { class: `req-kind ${isCorrection ? 'correction' : 'new-listing'}`, id: `req-kind-${r.id}` }, isCorrection ? 'Correction to a listing' : 'New listing request'),
        el('span', { class: 'req-id' }, `Request #${r.id}`),
        isNew ? null : el('span', { class: 'req-handled' }, 'Handled')),
      el('h2', { id: `req-${r.id}`, tabindex: '-1' }, r.fields.organization || '(no name)'),
      el('p', { class: 'meta-line' }, `Received ${formatDateTime(r.created_at)}`,
        r.status !== 'New' ? ` · Handled ${formatDateTime(r.handled_at)}${r.handled_note ? `: ${r.handled_note}` : ''}` : '',
        r.listing_id ? [' · ', el('a', { href: `#/edit/${encodeURIComponent(r.listing_id)}` }, 'Open the listing')] : null),
      r.email_sent ? null : el('p', { class: 'inline-warn' }, 'Email was not sent; this copy is the only record.'),
      currentBox,
      el('dl', {}, REQUEST_LABELS.flatMap(([k, label]) => {
        const v = requestValue(r.fields, k);
        return v ? [el('dt', {}, label), el('dd', {}, v)] : [];
      })),
      isNew ? el('div', { class: 'request-actions' },
        r.listing_id ? el('a', {
          class: 'button',
          href: `#/edit/${encodeURIComponent(r.listing_id)}?handle_request_id=${encodeURIComponent(r.id)}`,
          onclick: () => { adminState.linkedRequest = { id: r.id, correction: r.fields.correction || r.fields.services, note: note.value }; },
        }, 'Edit listing & mark handled') : isCorrection
          ? el('p', { class: 'next-step' }, 'Next: ',
            correctionListingId(r.fields.organization)
              ? el('a', { href: `#/edit/${encodeURIComponent(correctionListingId(r.fields.organization))}` }, 'open the listing')
              : el('a', { href: '#/listings', onclick: () => { listFilters.q = correctionListingName(r.fields.organization); } }, 'find the listing'),
            ', call or email to confirm, edit it, then mark this handled.')
          : el('div', { class: 'row' },
            el('button', { type: 'button', onclick: () => {
              sessionStorage.setItem('prefill', JSON.stringify({ requestId: r.id, okToPublish: r.fields.ok_to_publish === true, listing: listingFromRequest(r) }));
              location.hash = '#/new?from-request';
            } }, 'Create listing from this', el('span', { class: 'visually-hidden' }, `: ${r.fields.organization || 'request'}`))),
        el('div', { class: 'toolbar handled-row' },
          el('div', { class: 'field' }, el('label', { for: `note-${r.id}` }, 'Short reason (optional)'), note),
          el('button', { type: 'button', class: 'secondary', onclick: (e) => runPageAction(e.currentTarget, async () => {
            await api(`/requests/${encodeURIComponent(r.id)}/handled`, { method: 'POST', body: { note: note.value } });
            if (gen !== viewGen) return;
            toast('Marked handled.');
            await viewRequests({ offset: safeOffset, again: next ? `#req-${next.id}` : '.handled summary' });
          }) }, 'Mark handled', el('span', { class: 'visually-hidden' }, `: ${r.fields.organization || 'request'}`)))) : null,
    );
  };

  const page = [
    pageHead('Provider requests'), pager(),
    open.length ? el('p', { class: 'lede' }, `${open.length} new on this page. Call or email the provider to confirm details before creating a listing.`) : null,
    open.length ? open.map(card) : safeOffset ? null : emptyState('No new requests', 'When a provider fills in the request form, it shows here and in your email.'),
    handled.length ? el('details', { class: 'handled', open: !open.length }, el('summary', {}, `Handled (${handled.length})`), ...handled.map(card)) : null,
    total > limit ? pager() : null,
  ];
  if (again) showKeepingPlace({ focus: again }, ...page);
  else show(...page);
}
