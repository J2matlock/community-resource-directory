// Pure rules shared by the Worker and offline tools. Old imports can still
// contain just a name. Once assigned, a slug survives display-name edits.
export const DV_CATEGORY = 'Domestic Violence';
export const FAST_RECHECK_CATEGORIES = [
  'Crisis Help', 'Crisis', DV_CATEGORY, 'Housing and Shelter', 'Food',
  'Rent, Utility and Emergency Help', 'Rent & Utilities', 'Substance Use and Recovery',
];

export function slugifyCategory(name) {
  return String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'category';
}

const fast = new Set(FAST_RECHECK_CATEGORIES.map(slugifyCategory));

export function defaultBehaviorFlags(name) {
  const slug = slugifyCategory(name);
  if (slug === 'domestic-violence') return ['sensitive', 'fast_recheck'];
  if (slug === 'crisis' || slug === 'crisis-help') return ['crisis', 'fast_recheck'];
  return fast.has(slug) ? ['fast_recheck'] : [];
}

export function categoryHasFlag(category, flag) {
  let flags = Array.isArray(category) ? category : category?.behavior_flags;
  if (typeof flags === 'string') {
    try { flags = JSON.parse(flags); } catch { flags = []; }
  }
  if (Array.isArray(flags) && flags.includes(flag)) return true;
  const name = typeof category === 'string' ? category : category?.category ?? category?.name;
  return defaultBehaviorFlags(category?.category_slug || category?.slug || name).includes(flag);
}

export const isFastRecheckCategory = category => categoryHasFlag(category, 'fast_recheck');
export const isSensitiveCategoryName = category => categoryHasFlag(category, 'sensitive');
