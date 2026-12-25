// Anonymous barrier reports (from the Community needs page).
import { el, api, formatDateTime, emptyState, pageHead, setNav, show, viewGen } from './ui.js';

// Fallback plain-language labels matching public/needs.html in case the public
// summary endpoint is paused or temporarily unreachable.
export const BARRIER_FALLBACK_LABELS = {
  transportation: 'Getting a ride or bus to appointments, work or shopping',
  procedure_escort: 'No one to drive me home and stay after a procedure with anesthesia or sedation',
  housing_cost: 'Rent or housing costs too much',
  homeless: 'No safe place to stay / shelter full or far away',
  home_repair: "Can't afford home repairs or accessibility changes",
  utilities: 'Heating, electric or other utility bills',
  food: 'Not enough food',
  child_care: 'Child care costs or no openings',
  dental: 'Finding a dentist who takes my insurance',
  medical: 'Finding a doctor or specialist who takes my insurance',
  mental_health: 'Getting mental health care (wait times, no openings)',
  substance_use: 'Getting help for alcohol or drug use',
  home_care: 'Getting home care aides or help at home',
  disability: 'Disability services or equipment',
  paperwork: 'Applications, paperwork, IDs or benefits are too confusing',
  internet_phone: 'No phone, internet or computer access',
  legal: 'Legal help',
  jobs: 'Finding work or job training',
  isolation: 'Loneliness or no one to help',
  other: 'Something else',
};

export function buildBarrierLabels(summary) {
  const labels = new Map(Object.entries(BARRIER_FALLBACK_LABELS));
  for (const b of summary?.barriers || []) {
    if (b?.id && b?.label) labels.set(b.id, b.label);
  }
  return labels;
}

export async function viewBarriers() {
  const gen = viewGen;
  setNav('barriers');
  document.title = 'Barrier reports: Directory admin';
  const [data, summary] = await Promise.all([
    api('/barriers'),
    fetch('/api/barriers/summary', { headers: { Accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null)).catch(() => null),
  ]);
  if (gen !== viewGen) return;
  const labels = buildBarrierLabels(summary);
  const { reports, totals } = data;
  const total = totals?.total_reports ?? data.total ?? reports.length;
  if (!total) {
    show(pageHead('Barrier reports'), emptyState('No reports yet', 'Anonymous reports from the Community needs page will show here.'));
    return;
  }
  const byBarrier = Object.assign(Object.create(null), totals?.by_barrier || null);
  const byCounty = Object.assign(Object.create(null), totals?.by_county || null);
  const grouped = Array.isArray(totals);
  if (grouped) {
    for (const { barrier, count } of totals) byBarrier[barrier] = (byBarrier[barrier] || 0) + count;
  }
  // Older APIs may return only barrier/county pairs. Adding those counts
  // would count multi-barrier reports more than once in their county.
  const countBarriers = !grouped && !totals?.by_barrier;
  const countCounties = !totals?.by_county;
  function countPage(rows) {
    for (const r of rows) {
      if (countBarriers) {
        for (const b of r.barriers) byBarrier[b] = (byBarrier[b] || 0) + 1;
      }
      if (countCounties) byCounty[r.county] = (byCounty[r.county] || 0) + 1;
    }
  }
  let counted = reports.length;
  if (countBarriers || countCounties) {
    countPage(reports);
    while (counted < total && data.limit) {
      try {
        const page = await api(`/barriers?limit=${data.limit}&offset=${counted}`);
        if (gen !== viewGen) return;
        if (page.offset !== counted || page.total !== total || !page.reports.length) break;
        countPage(page.reports);
        counted += page.reports.length;
      } catch {
        if (gen !== viewGen) return;
        break;
      }
    }
  }
  const scope = (fallback) => (fallback && counted < total ? `Latest ${counted} reports` : 'All reports');
  const tally = (counts, label) => el('ul', { class: 'tally' },
    Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([key, n]) =>
      el('li', {}, el('span', { class: 'tally-label' }, label(key)), el('span', { class: 'tally-count' }, String(n)))));
  show(
    pageHead('Barrier reports'),
    el('p', { class: 'lede' }, `${total} anonymous reports. Comments are only visible here. The public page shows totals only, and hides any number under 5.`),
    el('h2', {}, `${scope(countBarriers)} by barrier (exact counts, admin only)`),
    tally(byBarrier, (b) => labels.get(b) || b),
    el('h2', {}, `${scope(countCounties)} by county (exact counts, admin only)`),
    tally(byCounty, (county) => county || 'Unspecified'),
    el('h2', {}, 'Latest reports'),
    el('ul', { class: 'note-list' }, reports.map((r) => el('li', { class: 'note-card' },
      el('p', { class: 'note-meta' }, `${formatDateTime(r.created_at)} · ${r.county}${r.reporter ? ` · ${r.reporter}` : ''}`),
      el('ul', { class: 'chips', 'aria-label': 'Barriers' }, r.barriers.map((b) => el('li', {}, labels.get(b) || b))),
      r.comment ? el('p', { class: 'note-text' }, el('span', { class: 'note-label' }, 'Comment: '), r.comment) : null))),
  );
}
