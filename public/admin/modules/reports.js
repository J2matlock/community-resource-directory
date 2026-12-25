import { el, api, runAction, formatDateTime, viewGen } from './ui.js';

const reasons = {
  phone: "The phone number didn't work",
  closed: 'Closed or moved',
  full: 'Not taking new people',
  hours_wrong: 'Hours are wrong',
  appointment_required: 'Appointment required',
  insurance_wrong: 'Insurance information is wrong',
  cost_wrong: 'Cost information is wrong',
  website_broken: 'Website link is broken',
};
const dispositions = {
  confirmed_fixed: 'Confirmed fixed',
  confirmed_accurate: 'Confirmed accurate',
  unconfirmed: 'Unconfirmed',
  callback: 'Callback',
  duplicate: 'Duplicate',
  not_applicable: 'Not applicable',
};

export function reportSummary(counts) {
  if (!counts || typeof counts !== 'object') return '';
  return Object.entries(reasons)
    .filter(([key]) => Object.hasOwn(counts, key) && counts[key])
    .map(([key, label]) => `${label} (${counts[key]})`).join(', ');
}

export function reportLabel(report) {
  const reason = Object.hasOwn(reasons, report.reason) ? reasons[report.reason] : report.reason;
  return `#${report.id} · ${reason} · ${formatDateTime(report.created_at)}`;
}

export function dispositionSelect(label) {
  return el('select', { 'aria-label': label, required: true },
    el('option', { value: '' }, 'Choose disposition…'),
    Object.entries(dispositions).map(([value, text]) => el('option', { value }, text)));
}

export function reportControl(report) {
  const gen = viewGen;
  const select = dispositionSelect(`Disposition for report #${report.id}`);
  const row = el('li', { class: 'attention-item' }, el('strong', {}, reportLabel(report)),
    el('div', { class: 'row report-actions' }, select,
      el('button', { type: 'button', onclick: (e) => {
        if (!select.reportValidity()) return;
        runAction(e.currentTarget, async () => {
          const disposition = select.value;
          select.disabled = true;
          try {
            await api(`/reports/${encodeURIComponent(report.id)}/disposition`, { method: 'POST', body: { disposition } });
            if (gen !== viewGen || !row.isConnected) return;
            const label = Object.hasOwn(dispositions, disposition) ? dispositions[disposition] : disposition;
            const saved = el('p', { role: 'status', tabindex: '-1' }, `Report #${report.id} resolved · ${label}`);
            row.replaceChildren(saved);
            saved.focus({ preventScroll: true });
          } finally {
            if (gen === viewGen && select.isConnected) select.disabled = false;
          }
        });
      } }, 'Resolve', el('span', { class: 'visually-hidden' }, ` report #${report.id}`))));
  return row;
}
