// Public directory orchestrator: loads public listings once, then searches,
// filters and builds handouts in the browser. All listing text is inserted
// with textContent, never as HTML. Written for older phones too.

import { $, clearAllCopyFallbacks, el, setChildren } from './directory/dom.js';
import {
  COST_LABELS, DV, PLAN_UNLISTED_LABEL, UNSPECIFIED_PLAN,
  defaultOrder, linkId, sensitiveListing,
} from './directory/format.js';
import {
  MORE_FILTER_KEYS, clearFilters, filterUrl, forgetDrawn, initialState,
  loadDrawn, parseDirectoryUrl, purgeLegacySearch, rememberFromList,
  rememberList, saveDrawn, sharedListIds, showBackLink, singleListingId, writeUrl,
} from './directory/url-state.js';
import {
  createCategoryNav, detectInput, filtersActive, matchesFilters,
  renderClear, renderFilterControls, renderPlanNote, renderSearchHelp,
  resetNoteSignatures, showNotes, wishesLine,
} from './directory/search-ui.js';
import { PAGE, createCardsController } from './directory/cards.js';
import { createHandoutController } from './directory/handout.js';
import { createEventsController } from './directory/events.js';

// Site settings come from <body data-...> (set by `npm run apply-region`).
var SITE = document.body.dataset || {};
var SITE_NAME = SITE.siteName || 'Resource directory';
var HELP_LINE = SITE.fallback || 'call 211';
var FALLBACK = 'Sorry, the resources could not load. Please try again, or ' + HELP_LINE + '.';

var state = initialState();
var accessDay = window.SADKSearch && window.SADKSearch.todayLocal ? window.SADKSearch.todayLocal() : '';
var data = null;
var allInOrder = [];
var engine = null;
var dictionary = null;
var lastSearch = { mode: 'all', notes: [], suggestions: [], safety: false };
// One search per distinct query: kept until the words change.
var searchCache = { q: null, result: null };
var earlyCard = null;
var listingState = null;
var offline = false;
var narrow = window.matchMedia ? window.matchMedia('(max-width: 40rem)') : { matches: false };

// Coming Back from a listing: redraw as many cards as before and return to
// the same spot. Only a Back/Forward visit restores; a fresh visit starts at top.
var navEntry = window.performance && performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
var restoring = Boolean(navEntry && navEntry.type === 'back_forward');
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

function toggleQuickExit(on) {
  if (window.SADKSafety) window.SADKSafety.show(on);
}

function findListing(id) {
  return data ? data.listings.filter(function (x) { return x.id === id || linkId(x) === id; })[0] : null;
}

function runSearch(q) {
  if (searchCache.q !== q) {
    searchCache.q = q;
    searchCache.result = engine.search(q);
  }
  return searchCache.result;
}

function searched() {
  var q = state.q.trim();
  if (!q) {
    lastSearch = { mode: 'all', notes: [], suggestions: [], safety: false };
    return allInOrder;
  }
  if (!engine) {
    lastSearch = { mode: 'exact', notes: [], suggestions: [], safety: false };
    var lower = q.toLowerCase();
    return data.listings.filter(function (l) {
      return (l.name + ' ' + l.description + ' ' + l.tags.join(' ')).toLowerCase().indexOf(lower) !== -1;
    });
  }
  lastSearch = runSearch(q);
  return lastSearch.results;
}

function isSensitive() {
  if (state.category === DV || (listingState && listingState.is_sensitive)) return true;
  var q = state.q.trim();
  if (q && detectInput(q).safety) return true;
  if (q && engine) {
    var r = runSearch(q);
    if (r.safety || sensitiveListing(r.results[0])) return true;
  }
  if (!data) return false;
  var single = singleListingId();
  if (single) return sensitiveListing(findListing(single));
  return sharedListIds().some(function (id) { return sensitiveListing(findListing(id)); });
}

function results() {
  var list = searched().filter(function (l) {
    return matchesFilters(l, state, false, { accessDay: accessDay });
  });
  // Temporarily closed listings stay shown but move to the end.
  return list.filter(function (l) { return l.status !== 'Temporarily closed'; })
    .concat(list.filter(function (l) { return l.status === 'Temporarily closed'; }));
}

// Leaves the page's own search untouched (state, last result, cache).
function countWith(patch) {
  var saved = {};
  var keptSearch = lastSearch;
  var keptCache = searchCache;
  Object.keys(patch).forEach(function (k) { saved[k] = state[k]; state[k] = patch[k]; });
  var n = results().length;
  Object.keys(saved).forEach(function (k) { state[k] = saved[k]; });
  lastSearch = keptSearch;
  searchCache = keptCache;
  return n;
}

var handoutCtrl = createHandoutController({
  getData: function () { return data; },
  findListing: findListing,
  isSensitive: isSensitive,
  narrow: narrow,
  siteName: SITE_NAME,
  siteDomain: SITE.domain || '',
  helpLine: HELP_LINE,
});

var cardsCtrl = createCardsController({
  getData: function () { return data; },
  getState: function () { return state; },
  getAccessDay: function () { return accessDay; },
  findListing: findListing,
  handoutHas: handoutCtrl.has,
  onToggleHandout: handoutCtrl.toggleHandout,
  onRememberFromList: function () { rememberFromList(state); },
});

var eventsCtrl = createEventsController({
  getData: function () { return data; },
});

var categoryNav = createCategoryNav(function (c, toggle) {
  var next = toggle && state.category === c ? '' : c;
  setState({ category: next, start: '' });
  // On phones, close the list and jump to the results so the change is clear.
  if (narrow.matches) {
    $('browse').open = false;
    $('result-status').focus();
    $('result-status').scrollIntoView({ block: 'start' });
  }
});

// The place is saved as the visitor leaves (to a listing, or anywhere).
window.addEventListener('pagehide', function () {
  if (data && !window.sadkOfflineDisabled && !state.q && !isSensitive() && !singleListingId() && !sharedListIds().length) {
    saveDrawn(state, cardsCtrl.getShown());
  }
});

function readUrl() {
  var parsed = parseDirectoryUrl(location.pathname, location.search, location.hash);
  state = parsed.state;
  if (location.pathname + location.search + location.hash !== parsed.cleanUrl) {
    history.replaceState(null, '', parsed.cleanUrl);
  }
  if (parsed.quickExit) toggleQuickExit(true);
}

function clearAll(focusId) {
  forgetDrawn(state);
  setState(clearFilters({ q: '', category: '' }));
  forgetDrawn(state);
  $(focusId || 'q').focus();
}

function skipTarget(id, label) {
  $('skip-main').href = '#' + id;
  $('skip-main').textContent = label;
}

function showMissing() {
  skipTarget('result-status', 'Skip to listing status');
  document.title = 'Listing not found: ' + SITE_NAME;
  $('page-title').textContent = 'Listing not found';
  setChildren($('result-status'), [
    'That listing was not found. It may have moved or closed. ',
    el('a', { href: '/' }, 'Search all resources'), ', or call ', el('a', { href: 'tel:211' }, '211'), ' for help.',
  ]);
  setChildren($('results'), []);
}

function showOfflineNote(savedAt) {
  var d = savedAt ? new Date(savedAt) : null;
  var when = d && !isNaN(d) ? d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : 'earlier';
  var note = $('offline-note');
  var notSaved = location.hash === '#not-saved';
  if (notSaved) history.replaceState(null, '', location.pathname + location.search);
  note.textContent = (notSaved ? 'That page isn\'t saved on this phone yet, so here is the directory. ' : '')
    + (navigator.onLine === false ? 'You\'re offline' : 'No signal or a slow connection')
    + ', so this is the copy saved on this device on ' + when + '. Details may have changed.';
  var age = d ? (Date.now() - d.getTime()) / 86400000 : NaN;
  if (age > 14 || !isFinite(age)) {
    note.setAttribute('role', 'alert');
    note.insertBefore(el('strong', {}, age > 60
      ? 'Warning! This copy is over 60 days old. Call ahead before relying on any listing. '
      : age > 14 ? 'This copy is over 14 days old. Details may be out of date. '
        : 'The age of this copy is unknown. Call ahead. '), note.firstChild);
    note.appendChild(el('button', { type: 'button', class: 'secondary', onclick: function () { location.reload(); } }, 'Refresh'));
  }
  note.hidden = false;
}

function uiContext() {
  return {
    state: state,
    data: data,
    allInOrder: allInOrder,
    lastSearch: lastSearch,
    isSensitive: isSensitive,
    setState: setState,
    clearAll: clearAll,
    countWith: countWith,
    toggleQuickExit: toggleQuickExit,
  };
}

function renderList() {
  var single = singleListingId();
  var list = $('results');
  var ctx = uiContext();

  if (single) {
    restoring = false;
    cardsCtrl.hideShowMore();
    renderClear(false, ctx);
    var l = findListing(single);
    if (sensitiveListing(l) && single !== linkId(l)) history.replaceState(null, '', '/listing/' + linkId(l));
    $('finder').hidden = true;
    showBackLink($('back-link'));
    $('plan-note').hidden = true;
    if (!l) { showMissing(); return; }
    document.title = sensitiveListing(l) ? 'Local help: ' + SITE_NAME : l.name + ': ' + SITE_NAME;
    $('page-title').textContent = l.name;
    toggleQuickExit(sensitiveListing(l));
    $('result-status').textContent = '';
    skipTarget('listing-card', 'Skip to listing');
    var node = cardsCtrl.cardFor(l, true);
    if (node.parentNode && node.parentNode.parentNode === list) return;
    setChildren(list, [el('li', {}, node)]);
    return;
  }

  var shared = sharedListIds();
  if (shared.length) {
    restoring = false;
    cardsCtrl.hideShowMore();
    renderClear(false, ctx);
    skipTarget('result-status', 'Skip to shared list');
    var picked = shared.map(findListing).filter(Boolean);
    var neutralList = picked.map(linkId).join(',');
    if (picked.some(sensitiveListing) && neutralList !== shared.join(',')) {
      history.replaceState(null, '', '/?list=' + neutralList);
    }
    $('finder').hidden = true;
    showBackLink($('back-link'));
    $('plan-note').hidden = true;
    $('page-title').textContent = 'Shared list';
    document.title = 'Shared list: ' + SITE_NAME;
    toggleQuickExit(isSensitive());
    $('result-status').textContent = picked.length
      ? 'Someone shared ' + picked.length + (picked.length === 1 ? ' resource' : ' resources') + ' with you.'
        + (picked.length < shared.length ? ' Some on the list are no longer listed.' : '')
      : 'These resources are no longer listed. Search all resources, or call 211.';
    setChildren(list, picked.map(function (x) { return el('li', {}, cardsCtrl.cardFor(x, false)); }));
    return;
  }

  skipTarget('q', 'Skip to search');
  $('finder').hidden = false;
  $('back-link').hidden = true;
  rememberList(filterUrl(state));
  var items = results();
  var rel = lastSearch.related && lastSearch.related.length ? new Set(lastSearch.related) : null;
  if (rel && !items.some(function (x) { return rel.has(x); })) rel = null;
  var total = data.listings.length;
  var active = Object.keys(state).some(function (k) { return k === 'q' ? state.q.trim() : state[k]; });
  var mode = lastSearch.mode;
  var sensitive = isSensitive();
  var blocked = !items.length && (filtersActive(state) || state.category) && countWith(clearFilters({ category: '' })) > 0;
  $('result-status').textContent = !items.length
    ? (blocked ? 'No matches with the filters you chose. Clear filters below, or ' + HELP_LINE + '.' : 'No matches. Try different words or pick a category below, or ' + HELP_LINE + '.')
    : mode === 'unsure'
      ? (sensitive
        ? 'We\u2019re not sure what you meant by that search. These are guesses. Try a category below, or ' + HELP_LINE + '.'
        : 'We\'re not sure what you meant by "' + state.q.trim() + '". These are guesses. Try a category below, or ' + HELP_LINE + '.')
      : (mode === 'partial'
        ? (lastSearch.corrected && !sensitive ? 'Showing results for "' + lastSearch.corrected + '": ' : 'Showing ') + items.length + ' resources that match some of your words.'
        : lastSearch.corrected && !sensitive
          ? 'Showing results for "' + lastSearch.corrected + '": ' + items.length + ' of ' + total + ' resources.'
          : 'Showing ' + items.length + ' of ' + total + ' resources' + (active ? ' that match' : '') + '.')
        + wishesLine(state, lastSearch);
  if (lastSearch.intersection && items.length) $('result-status').textContent += ' Call to confirm your plan. Related matches may not take it.';
  var moreCount = MORE_FILTER_KEYS.filter(function (k) { return state[k]; }).length;
  $('filter-count').textContent = moreCount ? moreCount + ' on' : '';
  ctx.lastSearch = lastSearch;
  renderSearchHelp(items.length, ctx);
  renderClear(active, ctx);
  renderPlanNote(ctx);
  setChildren(list, []);
  $('list-live').textContent = '';
  var place = restoring ? loadDrawn(state) : { shown: 0, y: 0 };
  cardsCtrl.startPages(items, rel, place.shown > PAGE ? Math.min(place.shown, items.length) : PAGE);
  if (restoring) {
    restoring = false;
    if (place.y) window.scrollTo(0, place.y);
  }
}

function render() {
  if (!$('q') || !data) return;
  var ctx = uiContext();
  renderFilterControls(ctx);
  categoryNav.update(searched(), state, { accessDay: accessDay });
  renderList();
  handoutCtrl.renderHandoutBar();
}

function setState(patch) {
  Object.keys(patch).forEach(function (k) { state[k] = patch[k]; });
  writeUrl(state);
  render();
}

function refreshAvailability() {
  if (!accessDay || document.hidden || !$('q') || !window.SADKSearch) return;
  var today = window.SADKSearch.todayLocal();
  if (today === accessDay) return;
  accessDay = today;
  cardsCtrl.refreshAvailability(today, earlyCard);
  if (state.accepting) render();
  else renderFilterControls(uiContext());
}

function fillSelect(id, values, labelFor) {
  var sel = $(id);
  values.forEach(function (v) { sel.appendChild(el('option', { value: v }, labelFor ? labelFor(v) : v)); });
}

function wireControls() {
  var timer;
  $('q').addEventListener('input', function (e) {
    clearTimeout(timer);
    state.q = e.target.value;
    var urgent = showNotes(state.q, {});
    toggleQuickExit(urgent || state.category === DV);
    timer = setTimeout(function () { if ($('q')) setState({ q: state.q }); }, 200);
  });
  $('search-form').addEventListener('submit', function (e) {
    e.preventDefault();
    clearTimeout(timer);
    setState({ q: $('q').value });
    $('result-status').focus();
  });
  Array.prototype.forEach.call(document.querySelectorAll('#finder select[data-key]'), function (sel) {
    sel.addEventListener('change', function () {
      var patch = {};
      patch[sel.getAttribute('data-key')] = sel.value;
      setState(patch);
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-start]'), function (btn) {
    btn.addEventListener('click', function () {
      setState({ category: '', start: state.start === btn.dataset.start ? '' : btn.dataset.start });
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('[data-access]'), function (btn) {
    btn.addEventListener('click', function () {
      var key = btn.dataset.access;
      var patch = {};
      patch[key] = state[key] ? '' : '1';
      setState(patch);
    });
  });
  $('after-hours').addEventListener('click', function () { setState({ late: state.late ? '' : '1' }); });

  handoutCtrl.wireEvents(
    function () {
      var items = cardsCtrl.getPageItems();
      if (data && singleListingId()) items = [findListing(singleListingId())].filter(Boolean);
      else if (data && sharedListIds().length) items = sharedListIds().map(findListing).filter(Boolean);
      return items;
    },
    function () {
      var total = cardsCtrl.getPageItems().length;
      var drawn = cardsCtrl.getShown();
      if (drawn < total) cardsCtrl.appendPage('none', total - drawn);
    }
  );

  function reset(e) {
    clearTimeout(timer);
    if (!$('q')) return;
    var sensitive = isSensitive() || Boolean(e.detail && e.detail.sensitive);
    var isForget = e.type === 'sadk-forget';
    $('q').value = state.q = '';
    searchCache = { q: null, result: null };
    resetNoteSignatures();
    showNotes('', {});
    clearAllCopyFallbacks();
    handoutCtrl.onReset(isForget);
    if (sensitive || isForget) {
      state = initialState();
      listingState = null;
      document.title = SITE_NAME;
      $('page-title').textContent = 'Find help';
      history.replaceState(null, '', '/');
      setChildren($('results'), []);
      $('finder').hidden = false;
      $('back-link').hidden = true;
      var copied = document.querySelectorAll('.copied');
      for (var i = 0; i < copied.length; i++) {
        copied[i].removeAttribute('data-copy-revision');
        copied[i].textContent = '';
      }
    }
    if (isForget) {
      var boxes = document.querySelectorAll('.actions input[type="checkbox"]');
      for (var j = 0; j < boxes.length; j++) boxes[j].checked = false;
    }
    toggleQuickExit(false);
    render();
  }
  window.addEventListener('sadk-reset', reset);
  window.addEventListener('sadk-forget', reset);
  window.addEventListener('popstate', function () { readUrl(); render(); });
}

function drawEarlyListing() {
  var node = $('listing-data');
  var id = singleListingId();
  if (!node || !id) return;
  var l;
  try { l = JSON.parse(node.textContent); } catch (e) { return; }
  if (!l || l.id !== id || sensitiveListing(l) || (listingState && listingState.is_sensitive)) return;
  $('finder').hidden = true;
  showBackLink($('back-link'));
  document.title = l.name + ': ' + SITE_NAME;
  $('page-title').textContent = l.name;
  $('result-status').textContent = '';
  skipTarget('listing-card', 'Skip to listing');
  earlyCard = { listing: l, json: JSON.stringify(l), node: cardsCtrl.cardFor(l, true) };
  setChildren($('results'), [el('li', {}, earlyCard.node)]);
}

function start() {
  purgeLegacySearch();
  wireControls();
  readUrl();
  if (state.age || state.late) $('filters').open = true;
  var marker = $('listing-state');
  if (marker && singleListingId()) {
    try { listingState = JSON.parse(marker.textContent); } catch (e) { listingState = null; }
    if (listingState && listingState.state === 'missing') {
      $('finder').hidden = true;
      showBackLink($('back-link'));
      showMissing();
      return;
    }
    if (listingState) {
      var canonical = listingState.public_id || listingState.id;
      if (canonical && canonical !== singleListingId()) history.replaceState(null, '', '/listing/' + canonical);
    }
  }
  if (!$('q').value) $('q').value = state.q;
  else state.q = $('q').value;
  showNotes(state.q, {});
  toggleQuickExit(isSensitive()
    || /^h-/.test(singleListingId() || '')
    || sharedListIds().some(function (id) { return /^h-/.test(id); }));
  drawEarlyListing();
  window.setInterval(refreshAvailability, 60000);
  window.addEventListener('focus', refreshAvailability);
  window.addEventListener('pageshow', function (event) {
    if (event.persisted) { refreshAvailability(); eventsCtrl.renderEvents(); }
  });
  var words = fetch('/content/words.json', { headers: { Accept: 'application/json' } })
    .then(function (r) { return r.ok ? r.json() : null; })
    .catch(function () { return null; });
  words = Promise.race([words, new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 6000); })]);
  fetch('/api/listings', { headers: { Accept: 'application/json' } })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      offline = Boolean(res.headers.get('X-From-Offline-Copy') || res.headers.get('X-Saved-At'));
      if (offline && $('offline-note')) showOfflineNote(res.headers.get('X-Saved-At'));
      return res.json();
    })
    .then(function (json) { return words.then(function (w) { dictionary = w; return json; }); })
    .then(function (json) {
      if (!$('q')) return;
      data = json;
      window.dispatchEvent(new Event('directory-ready'));
      if (earlyCard && listingState && listingState.state === 'found' && offline) {
        var id = earlyCard.listing.id;
        var cached = findListing(id);
        var revision = json.revision || json.public_revision || (cached && cached.revision);
        if (!cached) data.listings.push(earlyCard.listing);
        else if (!revision || Number(listingState.revision) > Number(revision)) {
          data.listings[data.listings.indexOf(cached)] = earlyCard.listing;
        }
      }
      handoutCtrl.migrate();
      cardsCtrl.resetCache(earlyCard, json.listings);
      searchCache = { q: null, result: null };
      fillSelect('f-county', data.counties.filter(function (c) { return c !== 'Regional'; }), function (c) { return c + ' County'; });
      fillSelect('f-plan', data.medicaid_plans.filter(function (p) { return p !== UNSPECIFIED_PLAN; }));
      if (data.medicaid_plans.indexOf(UNSPECIFIED_PLAN) !== -1) {
        $('f-plan').appendChild(el('option', { value: UNSPECIFIED_PLAN }, PLAN_UNLISTED_LABEL));
      }
      fillSelect('f-cost', data.costs, function (c) {
        return Object.prototype.hasOwnProperty.call(COST_LABELS, c) ? COST_LABELS[c] : c;
      });
      fillSelect('f-age', data.age_groups);
      engine = window.SADKSearch ? window.SADKSearch.create(data.listings, dictionary, { towns: data.towns, counties: data.counties }) : null;
      allInOrder = defaultOrder(data.listings);
      searchCache = { q: null, result: null };
      categoryNav.build(data.categories);
      eventsCtrl.renderEvents();
      render();
    })
    .catch(function () {
      if (!$('q') || earlyCard) return;
      $('result-status').textContent = FALLBACK;
      setChildren($('result-clear'), [el('button', { type: 'button', class: 'secondary', onclick: function () { location.reload(); } }, 'Try again')]);
      $('result-clear').hidden = false;
    });
}

try {
  start();
} catch (e) {
  if ($('result-status')) $('result-status').textContent = FALLBACK;
}
