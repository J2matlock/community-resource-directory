// Edit / Add listing form view.
import {
  COSTS, STATUSES, AGE_GROUPS, FIELD_LABELS, main, el, api, MSG_LOGIN, toast,
  show, showKeepingPlace, badges, emptyState, setNav, textField, checkGroup,
  selectField, showProblems, viewGen, planOptions, classify422, nextDraftLock,
  isDraftLockCleared,
} from './ui.js';
import {
  adminState, lists, loadLists, hasUnsaved, runPageAction, expectedListing,
  verifiedState, restoredMessage,
} from './state.js';
import { sourcesToText, readForm, draftOffer } from './drafts.js';
import { historyList } from './history.js';
import { reviewCard } from './review.js';
import { reportControl } from './reports.js';
import { recentEvents } from './calls.js';

// `again` is set when the page is rebuilt after Save, Verified today, Retire or
// Restore: the scroll position is kept and focus goes to that button.
export async function viewEdit(id, { prefill = null, fromRequest = null, okToPublish = false, again = null, handleRequest = null, verificationNote = '' } = {}) {
  const jumpToQuestions = adminState.focusAttentionNext;
  adminState.focusAttentionNext = false;
  const gen = viewGen;
  setNav('listings');
  let listing = null;
  let history = [];
  let verificationEvents = [];
  let reviewItems = [];
  let reports = [];
  let siblings = [];
  const [data] = await Promise.all([
    id ? api(`/listings/${encodeURIComponent(id)}`) : null,
    loadLists(),
  ]);
  if (gen !== viewGen) return;
  if (id) {
    listing = data.listing;
    history = data.history;
    verificationEvents = data.verification_events;
    reviewItems = data.review_items || [];
    reports = data.open_reports || [];
    siblings = data.siblings || [];
  }
  const l = listing ?? {
    // No category until the owner picks one: a pre-filled one could put a
    // half-done listing in the wrong place on the public site.
    name: '', organization: '', category: '', tags: [], phone: '', fax: '', email: '', website: '',
    address: '', town: '', serves_counties: [], hours: '', eligibility: '', age_groups: [], cost: [], medicaid_plans: [],
    medicaid_notes: '', description: '', private_notes: '', status: 'Active', review_by: '', visibility: 'Public',
    last_verified: '', last_checked_online: '',
    ...(prefill ?? {}),
  };
  document.title = `${id ? `Edit: ${l.name}` : 'Add a listing'}: Directory admin`;

  // Keep stored order so saving unrelated edits doesn't protect reordered fields.
  function accessGroup(key, choices) {
    const selected = l[key] || [];
    const options = [...selected, ...Object.keys(choices).filter((v) => !selected.includes(v))];
    const group = checkGroup(key, FIELD_LABELS[key], options, selected);
    for (const input of group.querySelectorAll('input')) {
      input.nextSibling.textContent = Object.hasOwn(choices, input.value) ? choices[input.value] : input.value;
    }
    return group;
  }
  const statuses = { unknown: 'Unconfirmed', accepting: 'Taking new people', waitlist: 'Waitlist', not_accepting: 'Not taking new people' };
  const currentAvail = Object.hasOwn(statuses, l.accepting_status) ? l.accepting_status : 'unknown';
  const availability = selectField('accepting_status', 'Availability', Object.keys(statuses), currentAvail);
  for (const option of availability.querySelectorAll('option')) {
    option.textContent = Object.hasOwn(statuses, option.value) ? statuses[option.value] : option.value;
  }

  // Preserve an existing category even if it is not in the managed list yet.
  const categoryOptions = l.category
    ? (lists.categories.includes(l.category) ? lists.categories : [l.category, ...lists.categories])
    : ['', ...lists.categories];

  // Sections are for reading only; every field keeps its own label, name and id.
  const section = (key, title, intro, ...children) => el('section', { class: `form-section section-${key}`, 'aria-labelledby': `sec-${key}` },
    el('h2', { id: `sec-${key}` }, title),
    intro ? el('p', { class: 'section-intro' }, intro) : null,
    ...children);

  const form = el('form', { class: 'listing-form', novalidate: true, 'aria-label': id ? 'Edit listing' : 'Add listing' },
    handleRequest ? section('request', `Handle request #${handleRequest}`, 'Check the correction with a trusted source. Saving marks this request handled.',
      adminState.linkedRequest?.id === handleRequest ? el('p', { class: 'review-detail' }, adminState.linkedRequest.correction) : null,
      textField('handle_note', 'Handling note (optional)', 'text', 'Up to 500 characters.', adminState.linkedRequest?.id === handleRequest ? adminState.linkedRequest.note : '')) : null,
    section('basics', 'Basics', null,
      textField('name', 'Name (required)', 'text', 'Organization or program name.', l.name, { required: true }),
      textField('organization', 'Parent organization', 'text', 'Groups programs from the same agency, e.g. "Open Door Mission".', l.organization),
      selectField('category', 'Category (required)', categoryOptions, l.category, 'Add or rename categories under "Categories & plans".'),
      textField('tags', 'Search words', 'text', 'Separate with commas, e.g. food pantry, groceries.', (l.tags || []).join(', '))),
    section('contact', 'Contact, address and hours', 'General lines and addresses only. Staff names, direct lines and personal emails go in Private notes.',
      el('div', { class: 'grid2' },
        textField('phone', 'Phone', 'tel', 'General line only, e.g. (518) 555-1234 x12.', l.phone),
        textField('fax', 'Fax', 'tel', '', l.fax)),
      el('div', { class: 'grid2' },
        textField('email', 'Email', 'email', 'General address only.', l.email),
        textField('website', 'Website', 'url', 'e.g. https://example.org', l.website)),
      textField('address', 'Office address', 'text', 'Street, town, NY ZIP. Leave blank if there is no public address.', l.address),
      el('div', { class: 'field field-confirm', 'data-field': 'confirm_office_address' },
        el('div', { class: 'checks' }, el('label', {}, el('input', { type: 'checkbox', name: 'confirm_office_address', 'aria-describedby': 'f-confirm-hint f-confirm_office_address-err' }),
          'This is an office address, not a shelter')),
        el('span', { class: 'hint', id: 'f-confirm-hint' }, 'Needed for domestic violence programs. Never store where a shelter is.'),
        el('p', { class: 'error-text', id: 'f-confirm_office_address-err', hidden: true })),
      el('div', { class: 'grid2' },
        textField('town', 'Town', 'text', 'Filled in from the address if left blank.', l.town),
        textField('hours', 'Hours', 'text', 'e.g. Monday–Friday, 9 AM–4 PM', l.hours))),
    section('who', 'Who it serves and cost', null,
      checkGroup('serves_counties', 'Counties served', adminState.counties, l.serves_counties || [], 'Regional = shows for every county.'),
      textField('eligibility', 'Who can get help', 'textarea', 'e.g. "60+ or have a disability"', l.eligibility, { rows: 2 }),
      checkGroup('age_groups', 'Age groups', AGE_GROUPS, l.age_groups || [], 'Leave all unticked if open to all ages.'),
      checkGroup('cost', 'Cost', COSTS, l.cost || []),
      checkGroup('medicaid_plans', 'Insurance accepted', planOptions(lists.plans, l.medicaid_plans || []), l.medicaid_plans || [], 'Tick only plans you have confirmed. Add plans under "Categories & plans".'),
      textField('medicaid_notes', 'Insurance notes', 'text', 'e.g. "Does not take UnitedHealthcare Medicaid"', l.medicaid_notes)),
    el('details', { class: 'form-section section-access' },
      el('summary', {}, 'Optional access details (walk-in, telehealth, availability, languages, transit)'),
      el('p', { class: 'section-intro' }, 'Skip these unless you already know them or automation suggested them. Availability is shown for 90 days after confirmation.'),
      accessGroup('intake_method', {
        walk_in: 'Walk-in', phone: 'Phone', online: 'Online',
        referral_required: 'Referral required', appointment_only: 'Appointment only', drop_in: 'Drop-in',
      }),
      accessGroup('service_modes', {
        in_person: 'In person', telehealth: 'Telehealth', mobile: 'Mobile',
        home_visit: 'Home visits', phone_only: 'Phone only',
      }),
      el('div', { class: 'grid2' }, availability,
        textField('accepting_as_of', 'Availability confirmed on', 'date', '', l.accepting_as_of)),
      textField('location_type', 'Location type', 'text', 'For example, office or mobile clinic.', l.location_type),
      textField('languages', 'Languages', 'textarea', 'One language per line.', (l.languages || []).join('\n'), { rows: 2 }),
      textField('transit_access', 'Transit access', 'textarea', '', l.transit_access, { rows: 2 }),
      textField('accessibility', 'Accessibility', 'textarea', '', l.accessibility, { rows: 2 }),
      textField('what_to_bring', 'What to bring', 'textarea', '', l.what_to_bring, { rows: 2 })),
    section('description', 'Public description', null,
      textField('description', 'Description (public)', 'textarea', 'Plain summary anyone can understand.', l.description, { rows: 5 }),
      textField('sources', 'Sources (public)', 'textarea', 'Shown on the listing as "Source". Up to 3, one per line: web address | what it shows | date seen (use url | | 2026-10-11 if there is no label). Example: https://example.org/hours | Hours page | 2026-10-11', sourcesToText(l.sources), { rows: 3 })),
    section('private', 'Private: only you see this', 'Never shown on the public site. Never put client information here.',
      textField('private_notes', 'Private notes', 'textarea', 'Staff names, direct lines, scripts, intake tips.', l.private_notes, { rows: 5, private: true })),
    section('status', 'Status and checks', null,
      el('fieldset', { class: 'visibility', 'data-field': 'visibility', 'aria-describedby': 'f-visibility-err' },
        el('legend', {}, 'Visibility'),
        el('div', { class: 'checks' },
          el('label', { class: 'vis-public' }, el('input', { type: 'radio', name: 'visibility', value: 'Public', checked: l.visibility === 'Public' }), 'Public'),
          el('label', { class: 'vis-internal' }, el('input', { type: 'radio', name: 'visibility', value: 'Internal', checked: l.visibility === 'Internal' }), 'Internal (only you see the whole listing)')),
        el('p', { class: 'error-text', id: 'f-visibility-err', hidden: true })),
      el('div', { class: 'grid2' },
        selectField('status', 'Status', STATUSES, l.status),
        textField('review_by', 'Re-check by', 'date', 'Optional date to check this listing again.', l.review_by)),
      el('div', { class: 'grid2' },
        textField('last_verified', 'Last confirmed with the program', 'date', listing && !handleRequest ? 'By phone or email. Or press "Verified today" in the bar at the bottom.' : 'The date you last confirmed the details with them.', l.last_verified),
        textField('last_checked_online', 'Last checked online', 'date', 'Checked against their website or an official source (research sets this).', l.last_checked_online)),
      listing && !handleRequest ? el('div', { class: 'field private' },
        el('label', { for: 'f-verify-note' }, 'Confirmation note for "Verified today" (optional, private)'),
        el('span', { class: 'hint', id: 'f-verify-note-hint' }, 'Saved to private notes when you press "Verified today" — e.g. "Called front desk: takes Fidelis & CDPHP Medicaid, taking new patients." Never shown publicly.'),
        el('input', { id: 'f-verify-note', value: verificationNote, type: 'text', maxlength: 500, autocomplete: 'off', 'data-ignore-dirty': 'true', 'aria-describedby': 'f-verify-note-hint' })) : null),
  );

  // Unsaved means different from what was loaded, so typing a value back
  // clears it. Changes are kept on this device as a draft (this tab only)
  // until saved, so a failed save, a lost signal or an expired login never
  // costs the owner their typing.
  const draftKey = handleRequest ? `draft:handle:${handleRequest}` : listing ? `draft:${listing.id}` : fromRequest ? `draft:request:${fromRequest}` : 'draft:new';
  const loaded = JSON.stringify(readForm(form));
  let draftTimer;
  let storedDraft;
  // Rule 1/2 safety rejections lock drafts until a save succeeds; structural
  // field-level 422s stay locked until every flagged field changes.
  let draftLock = null;
  const writeDraft = () => {
    clearTimeout(draftTimer);
    if (adminState.pendingDraft === writeDraft) adminState.pendingDraft = null;
    if (draftLock || gen !== viewGen || !form.isConnected) return;
    const now = readForm(form);
    const base = JSON.parse(loaded);
    const keys = Object.keys(now).filter((k) => k !== 'handle_note' && JSON.stringify(now[k]) !== JSON.stringify(base[k]));
    try {
      if (keys.length) {
        const pick = (o) => Object.fromEntries(keys.map((k) => [k, o[k]]));
        const draft = JSON.stringify({ at: Date.now(), base: pick(base), values: pick(now) });
        sessionStorage.setItem(draftKey, draft);
        storedDraft = draft;
      } else sessionStorage.removeItem(draftKey);
    } catch { /* storage full or blocked: the form itself still works */ }
  };
  const dropDraft = () => {
    clearTimeout(draftTimer);
    if (adminState.pendingDraft === writeDraft) adminState.pendingDraft = null;
    try { sessionStorage.removeItem(draftKey); } catch { /* nothing kept */ }
  };
  const onInput = (e) => {
    if (e?.target?.dataset?.ignoreDirty === 'true') return;
    if (!form.isConnected || gen !== viewGen) return; // a late "change" while leaving the page
    const now = readForm(form);
    adminState.dirty = JSON.stringify(now) !== loaded;
    if (draftLock) {
      if (isDraftLockCleared(draftLock, now)) {
        draftLock = null;
      } else {
        clearTimeout(draftTimer);
        if (adminState.pendingDraft === writeDraft) adminState.pendingDraft = null;
        return;
      }
    }
    clearTimeout(draftTimer);
    draftTimer = setTimeout(writeDraft, 400);
    adminState.pendingDraft = writeDraft;
  };
  form.addEventListener('input', onInput);
  form.addEventListener('change', onInput);

  // One save at a time: a second tap while the first is on its way would add
  // a new listing twice. The Save button says so while it waits.
  function unfinishedAnswer() {
    const pending = main.querySelector('.review-card[data-unsaved]');
    if (!pending) return false;
    pending.querySelector('textarea')?.focus();
    toast('Save your review answer first. Choose Keep open for a partial note.');
    return true;
  }
  let saving = false;
  async function save(confirmWarnings = false) {
    if (saving || main.inert || gen !== viewGen || unfinishedAnswer()) return;
    saving = true;
    main.inert = true;
    const saveButton = form.querySelector('.actions-bar .save');
    const label = saveButton?.textContent;
    if (saveButton) { saveButton.setAttribute('aria-disabled', 'true'); saveButton.textContent = 'Saving…'; }
    try {
      await saveOnce(confirmWarnings);
    } finally {
      if (gen === viewGen && form.isConnected) {
        saving = false;
        main.inert = false;
        form.querySelector('.summary')?.focus();
        if (saveButton) { saveButton.removeAttribute('aria-disabled'); saveButton.textContent = label; }
      }
    }
  }

  async function saveOnce(confirmWarnings) {
    const values = readForm(form);
    const body = { ...values, confirm_warnings: confirmWarnings };
    if (handleRequest) {
      const base = JSON.parse(loaded);
      for (const [name, value] of Object.entries(values)) {
        if (JSON.stringify(value) === JSON.stringify(base[name])) delete body[name];
      }
      body.handle_request_id = handleRequest;
      body.handle_note = values.handle_note;
    }
    if (listing) Object.assign(body, expectedListing(listing));
    // A full PUT requires the private grouping key even though it isn't edited here.
    if (listing && !handleRequest) body.organization_key = listing.organization_key ?? '';
    if (fromRequest) body.from_request_id = fromRequest;
    // Avoid a timed write while validation is in flight. Leaving the editor
    // can still flush pendingDraft, which a late rejection must also clear.
    clearTimeout(draftTimer);
    try {
      const res = listing
        ? await api(`/listings/${encodeURIComponent(listing.id)}`, { method: handleRequest ? 'PATCH' : 'PUT', body })
        : await api('/listings', { method: 'POST', body });
      if (gen !== viewGen || !form.isConnected) return;
      if (!res.listing?.id) throw Object.assign(new Error(MSG_LOGIN), { status: 401 });
      draftLock = null;
      adminState.dirty = false;
      dropDraft();
      if (fromRequest) sessionStorage.removeItem('prefill');

      toast(fromRequest || handleRequest ? 'Saved. The request is marked handled.' : 'Saved.');
      if (handleRequest) {
        adminState.linkedRequest = null;
        location.hash = '#/requests';
        return;
      }
      if (!listing) location.hash = `#/edit/${encodeURIComponent(res.listing.id)}`;
      // Saved: if only the refresh fails, say so, without "Not saved".
      if (listing) {
        await viewEdit(res.listing.id, { again: '.actions-bar .save', verificationNote: form.querySelector('#f-verify-note')?.value }).catch(() => {
          if (gen === viewGen) toast('Saved. The page couldn\'t refresh: reload it to see the latest.', { long: true });
        });
      }
    } catch (err) {
      const info = classify422(err);
      const rejected = info.kind !== 'none';
      if (gen !== viewGen || !form.isConnected) {
        if (rejected && storedDraft) {
          try {
            if (sessionStorage.getItem(draftKey) === storedDraft) sessionStorage.removeItem(draftKey);
          } catch { /* blocked */ }
        }
        return;
      }
      if (rejected) {
        draftLock = nextDraftLock(draftLock, err, values);
        dropDraft();
      } else {
        writeDraft();
      }
      if (err.status === 422 && err.data) showProblems(form, err.data, () => save(true));
      else if (err.status === 409 && listing) {
        showProblems(form, { error: handleRequest ? err.message : 'This listing was saved somewhere else (another tab?) after you opened it. Your changes are kept on this device: "Load the latest version" shows the other changes, then offers to put yours back.', errors: {} });
        form.querySelector('.summary')?.append(el('p', {}, el('button', { type: 'button', onclick: async (e) => {
          const btn = e.currentTarget;
          if (saving || main.inert) return;
          adminState.pendingDraft?.();
          await runPageAction(btn, async () => {
            await viewEdit(listing.id, { handleRequest, verificationNote: form.querySelector('#f-verify-note')?.value });
          });
        } }, 'Load the latest version')));
      } else {
        showProblems(form, { error: `${err.message}${err.status === 0 || err.status === 401 || err.status === 403 ? ' Your changes are kept on this device and will be offered back after you reload. (If it did save, you\'ll see it after you reload.)' : ''}`, errors: {} });
      }
    }
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); save(false); });

  // Pinned bar at the bottom of the form: Save and Verified today only.
  // Retire sits in its own box below the form so it can't be pressed by mistake.
  const actions = el('div', { class: 'actions-bar' },
    el('div', { class: 'actions-inner' },
      el('button', { type: 'submit', class: 'save' }, handleRequest ? 'Save & mark handled' : id ? 'Save changes' : 'Add listing'),
      listing && !handleRequest ? el('button', { type: 'button', class: 'secondary', onclick: (e) => {
        if (adminState.dirty) { toast('Save your changes first.'); return; }
        if (unfinishedAnswer()) return;
        runPageAction(e.currentTarget, async () => {
          const note = form.querySelector('#f-verify-note')?.value?.trim() || '';
          await api(`/listings/${encodeURIComponent(listing.id)}/verify`, { method: 'POST', body: { note, resolve_report_ids: [], ...expectedListing(listing) } });
          if (gen !== viewGen) return;

          toast(note ? 'Marked as verified today with your note.' : 'Marked as verified today.');
          await viewEdit(listing.id, { again: '.actions-bar .secondary' }).catch(() => {
            if (gen === viewGen) toast('Verified. The page couldn\'t refresh: reload it to see the date.', { long: true });
          });
        });
      } }, 'Verified today') : null,
      el('p', { class: 'actions-note' }, id ? 'Changes go live as soon as you save.' : 'New listings go live when saved as Public.')),
  );
  form.append(actions);

  const retireZone = listing && !handleRequest ? el('section', { class: `retire-zone${listing.retired ? ' is-retired' : ''}`, 'aria-labelledby': 'sec-retire' },
    el('h2', { id: 'sec-retire' }, listing.retired ? 'Restore this listing' : 'Retire this listing'),
    el('p', {}, listing.retired
      ? 'This listing is retired: hidden from the public site but kept with its history. Restore puts it back.'
      : 'Retiring hides it from the public site. It is kept with its history and you can restore it any time from "Retired".'),
    el('button', { type: 'button', class: listing.retired ? 'secondary' : 'danger', onclick: (e) => {
      if (hasUnsaved()) { toast('Save your changes first.'); return; }
      runPageAction(e.currentTarget, async () => {
        await api(`/listings/${encodeURIComponent(listing.id)}/${listing.retired ? 'restore' : 'retire'}`, { method: 'POST', body: expectedListing(listing) });
        if (gen !== viewGen) return;

        toast(listing.retired ? restoredMessage(listing) : 'Retired. It no longer shows on the public site.');
        await viewEdit(listing.id, { again: '.retire-zone button' }).catch(() => {
          if (gen === viewGen) toast('Done. The page couldn\'t refresh: reload it to see the change.', { long: true });
        });
      });
    } }, listing.retired ? 'Restore' : 'Retire')) : null;

  const head = [
    el('p', { class: 'back-link' }, el('a', { href: '#/listings' }, 'All listings')),
    el('h1', {}, id ? l.name : 'Add a listing'),
    listing ? el('div', { class: 'edit-meta' },
      el('p', { class: 'edit-badges' }, badges(listing), verifiedState(listing)),
      el('p', { class: 'meta-line' },
        listing.visibility === 'Public' && !listing.retired
          ? el('a', { href: `/listing/${encodeURIComponent(listing.public_id || listing.id)}` }, 'View on public site')
          : 'Not shown on the public site',
        ` · Link name: ${listing.id}`)) : null,
    fromRequest ? el('div', { class: 'callout' },
      el('p', {}, `Pre-filled from provider request #${fromRequest}. Choose a category and check everything, then save. The request will be marked handled.`),
      el('p', {}, okToPublish
        ? 'The provider said it is OK to publish. The listing starts as Internal; switch it to Public once you have confirmed the details.'
        : 'The provider did NOT say it is OK to publish. Keep it Internal unless they agree.')) : null,
  ];

  const attentionBox = reports.length || reviewItems.length ? el('section', { class: 'attention-box', 'aria-labelledby': 'attn-h' },
    el('h2', { id: 'attn-h', tabindex: '-1' }, 'Open questions & reports for this listing'),
    reports.length ? el('ul', { class: 'attention-list' }, reports.map(reportControl)) : null,
    reviewItems.map((item) => reviewCard(item, { inline: true }))) : null;

  const siblingsBox = siblings.length ? el('section', { class: 'siblings-box', 'aria-labelledby': 'sib-h' },
    el('h2', { id: 'sib-h' }, `Other active listings for ${listing.organization}`),
    el('p', { class: 'section-intro' }, 'Check whether changes to phone, address or hours here also apply to these sibling listings.'),
    el('ul', { class: 'siblings-list' }, siblings.map((s) => {
      const sameAddr = listing.address && s.address && listing.address.trim().toLowerCase() === s.address.trim().toLowerCase();
      return el('li', {},
        el('a', { href: `#/edit/${encodeURIComponent(s.id)}` }, s.name),
        ` (${s.category}${sameAddr ? ' · same address' : ''})`,
        s.phone ? ` · ${s.phone}` : '',
        s.hours ? ` · ${s.hours}` : '');
    }))) : null;

  const historySection = listing ? [
    recentEvents(verificationEvents),
    el('h2', { class: 'history-heading', tabindex: '-1' }, 'Change history'),
    history.length ? historyList(history, listing, { handleRequest, onRestored: viewEdit, hasUnsaved }) : emptyState('No changes yet', 'Each save will show here with what changed.'),
  ] : [];

  adminState.dirty = false;
  const draftBox = draftOffer(draftKey, form, onInput);
  if (again) showKeepingPlace({ focus: again }, ...head, draftBox, attentionBox, siblingsBox, form, retireZone, ...historySection);
  else {
    show(...head, draftBox, attentionBox, siblingsBox, form, retireZone, ...historySection);
    if (jumpToQuestions) {
      const attn = main.querySelector('#attn-h');
      if (attn) { attn.scrollIntoView({ block: 'start' }); attn.focus({ preventScroll: true }); }
    }
  }
}
