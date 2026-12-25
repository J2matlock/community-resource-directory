// Edit-form serialization, source round-tripping, and session draft recovery.
import { el, toast, formatDateTime, FIELD_LABELS } from './ui.js';

// Sources as text in the form: one per line, "web address | what it shows | date seen".
// When a source has a date seen but no label, emit "url | | YYYY-MM-DD" so the
// date stays in the third slot on round-trip.
export function sourcesToText(list) {
  return (Array.isArray(list) ? list : []).map((s) => {
    if (!s || typeof s !== 'object') return '';
    const url = String(s.url ?? '').trim();
    const label = String(s.label ?? '').trim();
    const seen = String(s.seen ?? '').trim();
    if (!url && !label && !seen) return '';
    if (seen) return label ? `${url} | ${label} | ${seen}` : `${url} | | ${seen}`;
    if (label) return `${url} | ${label}`;
    return url;
  }).filter(Boolean).join('\n');
}

export function textToSources(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const parts = line.split('|').map((p) => p.trim());
    const url = parts[0] || '';
    let label = parts[1] || '';
    let seen = parts[2] || '';
    // Tolerate legacy 2-part dated lines "url | YYYY-MM-DD" with an empty label.
    if (parts.length === 2 && /^\d{4}-\d{2}-\d{2}$/.test(label)) {
      seen = label;
      label = '';
    }
    return { url, label, seen };
  });
}

export function readForm(form) {
  const v = (n) => form.elements[n]?.value ?? '';
  const checked = (n) => [...form.querySelectorAll(`input[name="${CSS.escape(n)}"]:checked`)].map((i) => i.value);
  return {
    name: v('name'),
    organization: v('organization'),
    category: v('category'),
    tags: v('tags').split(',').map((t) => t.trim()).filter(Boolean),
    phone: v('phone'),
    fax: v('fax'),
    email: v('email'),
    website: v('website'),
    address: v('address'),
    town: v('town'),
    intake_method: checked('intake_method'),
    service_modes: checked('service_modes'),
    accepting_status: v('accepting_status'),
    accepting_as_of: v('accepting_as_of'),
    languages: v('languages').split('\n').map((t) => t.trim()).filter(Boolean),
    transit_access: v('transit_access'),
    what_to_bring: v('what_to_bring'),
    accessibility: v('accessibility'),
    location_type: v('location_type'),
    serves_counties: checked('serves_counties'),
    hours: v('hours'),
    eligibility: v('eligibility'),
    age_groups: checked('age_groups'),
    cost: checked('cost'),
    medicaid_plans: checked('medicaid_plans'),
    medicaid_notes: v('medicaid_notes'),
    description: v('description'),
    private_notes: v('private_notes'),
    status: v('status'),
    review_by: v('review_by'),
    visibility: form.querySelector('input[name="visibility"]:checked')?.value,
    last_verified: v('last_verified'),
    last_checked_online: v('last_checked_online'),
    sources: textToSources(v('sources')),
    ...(form.elements.handle_note ? { handle_note: v('handle_note') } : {}),
    confirm_office_address: form.elements.confirm_office_address?.checked === true,
  };
}

// Puts one saved value back into the edit form.
export function setFormValue(form, name, value) {
  const boxes = form.querySelectorAll(`input[name="${CSS.escape(name)}"]`);
  if (boxes.length && (boxes[0].type === 'checkbox' || boxes[0].type === 'radio')) {
    if (name === 'confirm_office_address') { boxes[0].checked = value === true; return; }
    for (const b of boxes) b.checked = Array.isArray(value) ? value.includes(b.value) : b.value === value;
    return;
  }
  const ctl = form.elements[name];
  if (!ctl) return;
  if (name === 'languages') ctl.value = Array.isArray(value) ? value.join('\n') : String(value ?? '');
  else if (name === 'tags') ctl.value = Array.isArray(value) ? value.join(', ') : String(value ?? '');
  else if (name === 'sources') ctl.value = Array.isArray(value) ? sourcesToText(value) : String(value ?? '');
  else ctl.value = value ?? '';
}

// Pure diff/conflict analyzer for session drafts.
// Uses JSON.stringify for deep comparison so arrays (counties, plans, sources)
// are compared by value rather than object identity.
export function analyzeDraft(draft, current) {
  if (!draft || typeof draft !== 'object' || !draft.values || !draft.base) {
    return { differs: [], conflicts: [] };
  }
  const changed = Object.keys(draft.values).filter(
    (k) => k !== 'handle_note' && JSON.stringify(draft.values[k]) !== JSON.stringify(draft.base[k]),
  );
  const differs = changed.filter((k) => JSON.stringify(draft.values[k]) !== JSON.stringify(current[k]));
  const conflicts = differs.filter((k) => JSON.stringify(current[k]) !== JSON.stringify(draft.base[k]));
  return { differs, conflicts };
}

// A draft left from before (failed save, lost signal, expired login, a
// reload): offer to put the changes back. Only fields changed in the draft
// are restored, so edits saved elsewhere in the meantime are kept.
export function draftOffer(key, form, onInput) {
  let draft = null;
  try { draft = JSON.parse(sessionStorage.getItem(key) || 'null'); } catch { draft = null; }
  if (!draft || !draft.values || !draft.base) return null;
  // Remove handling notes written by older versions before offering a draft.
  if (Object.hasOwn(draft.values, 'handle_note') || Object.hasOwn(draft.base, 'handle_note')) {
    delete draft.values.handle_note;
    delete draft.base.handle_note;
    try {
      sessionStorage.removeItem(key);
      sessionStorage.setItem(key, JSON.stringify(draft));
    } catch { /* storage may be blocked */ }
  }
  const current = readForm(form);
  const { differs, conflicts } = analyzeDraft(draft, current);
  if (!differs.length) {
    try { sessionStorage.removeItem(key); } catch { /* nothing kept */ }
    return null;
  }
  const when = formatDateTime(draft.at) || 'earlier';
  const label = (k) => {
    const escaped = CSS.escape(k);
    const node = form.querySelector(`[data-field="${escaped}"] label, [data-field="${escaped}"] legend`);
    const text = node?.textContent.replace(/\s*\(required\)/, '').trim();
    return text || (Object.hasOwn(FIELD_LABELS, k) ? FIELD_LABELS[k] : k);
  };
  const box = el('section', { class: 'draft-offer', role: 'region', 'aria-labelledby': 'draft-h' },
    el('h2', { id: 'draft-h' }, 'You have unsaved changes'),
    el('p', { role: 'status' }, `From ${when}, not saved yet: ${differs.map(label).join(', ')}.`),
    conflicts.length ? el('p', { class: 'inline-warn' },
      `Also changed on the server since your draft: ${conflicts.map(label).join(', ')}. Putting your changes back will replace those fields until you save.`) : null,
    el('div', { class: 'row' },
      el('button', { type: 'button', onclick: () => {
        for (const k of differs) {
          setFormValue(form, k, draft.values[k]);
          const wrap = form.querySelector(`[data-field="${CSS.escape(k)}"]`);
          const det = wrap?.closest('details');
          if (det) det.open = true;
        }
        onInput();
        box.remove();
        toast('Your changes are back. Press Save to keep them.');
        const firstEsc = CSS.escape(differs[0]);
        const fieldEl = form.querySelector(`[data-field="${firstEsc}"] input, [data-field="${firstEsc}"] textarea, [data-field="${firstEsc}"] select`);
        const parentDetails = fieldEl?.closest('details');
        if (parentDetails) parentDetails.open = true;
        fieldEl?.focus();
      } }, 'Put my changes back'),
      el('button', { type: 'button', class: 'secondary', onclick: () => {
        try { sessionStorage.removeItem(key); } catch { /* nothing kept */ }
        box.remove();
        form.querySelector('input, select, textarea')?.focus();
      } }, 'Discard them')));
  return box;
}
