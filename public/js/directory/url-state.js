// URL query/hash parsing, filter state helpers and tab-scoped scroll memory.
// Pure helpers are safe to import in Node tests.

import { DV, MAX_HANDOUT } from './format.js';

export var PARAMS = {
  category: 'category',
  county: 'county',
  plan: 'plan',
  cost: 'cost',
  age: 'age',
  start: 'start',
  late: 'late',
  walkIn: 'walkIn',
  phoneOnline: 'phoneOnline',
  accepting: 'accepting',
};

export var STARTS = {
  food: ['Food'],
  housing: ['Housing and Shelter', 'Affordable and Senior Apartments', 'Rent, Utility and Emergency Help'],
  mental: ['Mental Health', 'Crisis Help'],
  recovery: ['Substance Use and Recovery'],
  health: ['Medical', 'Urgent Care', 'Hospitals', 'Dental', 'Optometrists', 'Ophthalmology', 'Navigation and Advocacy', 'Social Services'],
  legal: ['Legal Help', 'Rent, Utility and Emergency Help', 'Social Services'],
};

export var FILTER_KEYS = Object.keys(PARAMS).filter(function (key) { return key !== 'category'; });
export var MORE_FILTER_KEYS = ['age', 'late'];
export var CHIP_KEYS = ['q', 'start', 'category', 'county', 'cost', 'plan', 'age', 'late', 'walkIn', 'phoneOnline', 'accepting'];
export var LAST_LIST_KEY = 'last-list';

export function clearFilters(patch) {
  patch = patch || {};
  FILTER_KEYS.forEach(function (key) { patch[key] = ''; });
  return patch;
}

export function initialState() {
  return clearFilters({ q: '', category: '' });
}

export function parseDirectoryUrl(pathname, search, hash) {
  pathname = pathname || '/';
  search = search || '';
  hash = hash || '';
  if (hash === '#local-help') {
    return {
      state: clearFilters({ q: '', category: DV }),
      cleanUrl: '/',
      quickExit: true,
    };
  }
  var next = initialState();
  var p = new URLSearchParams(search);
  next.q = (p.get('q') || '').slice(0, 400);
  Object.keys(PARAMS).forEach(function (key) { next[key] = p.get(PARAMS[key]) || ''; });
  next.category = next.category || p.get('cat') || '';
  if (!Object.prototype.hasOwnProperty.call(STARTS, next.start)) next.start = '';
  ['walkIn', 'phoneOnline', 'accepting'].forEach(function (key) {
    if (next[key] !== '1') next[key] = '';
  });
  p.delete('cat');
  p.delete('q');
  if (next.category === DV) p.delete('category');
  var qs = p.toString();
  var cleanUrl = pathname + (qs ? '?' + qs : '') + hash;
  return {
    state: next,
    cleanUrl: cleanUrl,
    quickExit: next.category === DV,
  };
}

export function filterUrl(state) {
  var p = new URLSearchParams();
  Object.keys(PARAMS).forEach(function (key) {
    if (key === 'category' && state.category === DV) return;
    if (state[key]) p.set(PARAMS[key], state[key]);
  });
  return '/' + (p.toString() ? '?' + p : '');
}

// A shared list: /?list=id1,id2 shows just those listings, in that order.
export function sharedListIds(search) {
  var s = search !== undefined ? search : (typeof location !== 'undefined' ? location.search : '');
  var raw = new URLSearchParams(s).get('list') || '';
  return raw.split(',').filter(function (id) { return /^[a-z0-9-]{1,80}$/.test(id); }).slice(0, MAX_HANDOUT);
}

export function singleListingId(pathname) {
  var p = pathname !== undefined ? pathname : (typeof location !== 'undefined' ? location.pathname : '');
  var m = p.match(/^\/listing\/([a-z0-9-]{1,80})$/);
  return m ? m[1] : null;
}

export function purgeLegacySearch() {
  ['sessionStorage', 'localStorage'].forEach(function (name) {
    try {
      var store = window[name];
      for (var i = store.length - 1; i >= 0; i--) {
        var k = store.key(i);
        var list = k === 'last-list' || k === 'from-list';
        var legacy = k.indexOf('drawn:?') === 0;
        if (!list && !legacy && k.indexOf('scroll:') !== 0) continue;
        var url = list ? store.getItem(k) : k.slice(k.indexOf(':') + 1);
        var params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
        var unsafe = params.has('q') || params.get('category') === DV;
        if (!legacy) params.forEach(function (_, key) {
          if (!Object.prototype.hasOwnProperty.call(PARAMS, key)) unsafe = true;
        });
        if (unsafe) store.removeItem(k);
      }
    } catch (err) { /* private mode */ }
  });
}

export function rememberList(url) {
  if (typeof window !== 'undefined' && window.sadkOfflineDisabled) return;
  try { sessionStorage.setItem(LAST_LIST_KEY, url); } catch (e) { /* private mode */ }
}

export function rememberFromList(state) {
  if (typeof window !== 'undefined' && window.sadkOfflineDisabled) return;
  try { sessionStorage.setItem('from-list', filterUrl(state)); } catch (e) { /* private mode */ }
}

export function writeUrl(state) {
  var url = filterUrl(state);
  if (location.pathname + location.search !== url) history.replaceState(null, '', url);
  rememberList(url);
}

// "<- Back to your results" on a listing goes to the search the visitor came
// from (this tab only), or to all resources.
export function showBackLink(backLinkEl) {
  if (!backLinkEl) return;
  var last = '';
  try { last = sessionStorage.getItem(LAST_LIST_KEY) || ''; } catch (e) { /* private mode */ }
  var a = backLinkEl.querySelector('a');
  var useLast = /^\/\?[^/]*$/.test(last);
  a.setAttribute('href', useLast ? last : '/');
  a.textContent = useLast ? '\u2190 Back to your results' : '\u2190 All resources';
  backLinkEl.hidden = false;
  // Came straight from those results in this tab: go Back, which returns to
  // the same place in the list (a new visit would start at the top).
  a.onclick = function (e) {
    var from = '';
    try { from = sessionStorage.getItem('from-list') || ''; } catch (err) { /* private mode */ }
    if (useLast && from === last && history.length > 1) { e.preventDefault(); history.back(); }
  };
}

export function drawnKey(state) {
  return 'scroll:' + filterUrl(state).slice(1);
}

export function saveDrawn(state, shown) {
  if (typeof window !== 'undefined' && window.sadkOfflineDisabled) return;
  try {
    sessionStorage.setItem(drawnKey(state), JSON.stringify({ shown: shown, y: Math.round(window.scrollY || 0) }));
  } catch (e) { /* private mode: start small */ }
}

export function loadDrawn(state) {
  try {
    return JSON.parse(sessionStorage.getItem(drawnKey(state)) || 'null') || { shown: 0, y: 0 };
  } catch (e) {
    return { shown: 0, y: 0 };
  }
}

export function forgetDrawn(state) {
  try { sessionStorage.removeItem(drawnKey(state)); } catch (e) { /* nothing stored */ }
}
