// Filter matching, category list, active filter chips, and search notes UI.
// Pure filter and note-splitting helpers are safe to import in Node tests.

import { $, el, hidden, setChildren } from './dom.js';
import {
  CARE_COMPARE, COST_LABELS, DV, FALLBACK_SUGGESTIONS,
  PLAN_UNLISTED_LABEL, UNSPECIFIED_PLAN, withPhoneLinks,
} from './format.js';
import { CHIP_KEYS, FILTER_KEYS, MORE_FILTER_KEYS, STARTS, clearFilters } from './url-state.js';

export var FILTER_LABELS = {
  walkIn: 'Ways to get help',
  phoneOnline: 'Ways to get help',
  accepting: 'Availability',
  late: 'Hours',
  start: 'Topic',
  county: 'County',
  plan: 'Insurance',
  cost: 'Cost',
  age: 'Age group',
  category: 'Category',
};

export function has(list, v) {
  return Array.isArray(list) && list.indexOf(v) !== -1;
}

export function filtersActive(state) {
  return FILTER_KEYS.some(function (k) { return state[k]; });
}

export function matchesFilters(l, state, skipCategory, opts) {
  opts = opts || {};
  var matchesAccess = opts.matchesAccess !== undefined
    ? opts.matchesAccess
    : (typeof window !== 'undefined' && window.SADKSearch ? window.SADKSearch.matchesAccess : null);
  var accessDay = opts.accessDay || '';
  if (!skipCategory && state.category && l.category !== state.category) return false;
  if (state.county && !has(l.serves_counties, state.county) && !has(l.serves_counties, 'Regional')) return false;
  if (state.start && !skipCategory && (!Object.prototype.hasOwnProperty.call(STARTS, state.start) || !has(STARTS[state.start], l.category))) return false;
  if (matchesAccess) {
    if (!matchesAccess(l, state, accessDay)) return false;
  } else if ((state.plan && !has(l.medicaid_plans, state.plan))
    || (state.cost && !has(l.cost, state.cost))
    || state.late || state.walkIn || state.phoneOnline || state.accepting) {
    return false;
  }
  if (state.age && l.age_groups && l.age_groups.length && !has(l.age_groups, state.age)) return false;
  return true;
}

// What the search understood as wishes rather than needs: a place, or free
// and low-cost help. Those come first; nothing else is hidden.
export function wishesLine(state, lastSearch) {
  if (!state.q || !state.q.trim()) return '';
  var place = lastSearch && lastSearch.places && lastSearch.places.length;
  return (place ? ' Places in or serving ' + lastSearch.places.join(' and ') + ' come first.' : '')
    + (lastSearch && lastSearch.lowCost ? ' Free and low-cost places come ' + (place ? 'next.' : 'first.') : '');
}

export function filterValueLabel(k, v) {
  if (k === 'start') {
    var startBtn = typeof document !== 'undefined' ? document.querySelector('[data-start="' + v + '"]') : null;
    return startBtn ? startBtn.textContent.trim() : v;
  }
  if (k === 'walkIn' || k === 'phoneOnline' || k === 'accepting') {
    var accessBtn = typeof document !== 'undefined' ? document.querySelector('[data-access="' + k + '"]') : null;
    return accessBtn ? accessBtn.textContent.trim() : k;
  }
  if (k === 'late') return 'Evening or 24-hour help';
  if (k === 'category' && v === DV) return 'Local help';
  if (k === 'county') return v + ' County';
  if (k === 'cost') return Object.prototype.hasOwnProperty.call(COST_LABELS, v) ? COST_LABELS[v] : v;
  if (k === 'plan' && v === UNSPECIFIED_PLAN) return PLAN_UNLISTED_LABEL;
  return v;
}

export function detectInput(text) {
  return typeof window !== 'undefined' && window.SADKSafety
    ? window.SADKSafety.detectInput(text)
    : { safety: false, urgentNotes: [] };
}

export function splitNotes(text, result, detectFn) {
  result = result || {};
  var fallback = detectFn ? detectFn(text) : detectInput(text);
  var urgent = (result.urgentNotes || []).slice();
  (fallback.urgentNotes || []).forEach(function (n) {
    if (!urgent.some(function (u) { return u.kind === n.kind; })) urgent.push(n);
  });
  var other = (result.noteDetails || result.notes || []).filter(function (n) {
    var txt = n && n.text ? n.text : n;
    return !urgent.some(function (u) { return u.text === txt; });
  });
  var linked = new Set();
  var extraGuides = [];
  function collectGuide(id, lang) {
    if (!id || linked.has(id)) return;
    linked.add(id);
    extraGuides.push({ id: id, lang: lang || '' });
  }
  var urgentEntries = urgent.map(function (n) {
    var message = n.text || n;
    if (n.related_learn) {
      message = message.replace(/ Search Learn for \u201c[^\u201d]+\u201d\.$/, '');
      collectGuide(n.related_learn, n.lang);
    }
    return { text: message, lang: n.lang || '' };
  });
  var ordinaryEntries = other.map(function (n) {
    var message = n.text || n;
    if (n.related_learn) {
      message = message.replace(/ Search Learn for \u201c[^\u201d]+\u201d\.$/, '');
      collectGuide(n.related_learn, n.lang);
    }
    return { text: message, lang: n.lang || '' };
  });
  (result.related_learn || []).forEach(function (id) { collectGuide(id, ''); });
  return {
    urgent: urgentEntries,
    ordinary: ordinaryEntries,
    guides: extraGuides,
    safety: Boolean(fallback.safety),
  };
}

var lastAlertSig = '';
var lastNoteSig = '';

export function resetNoteSignatures() {
  lastAlertSig = '';
  lastNoteSig = '';
}

var GUIDE_TITLES = {
  'winter-heat': 'winter heat and utility shutoffs',
  'eviction-lockout': 'eviction and lockouts',
  'family-caregiver': 'caregiver support',
  'overdose-treatment': 'overdose and treatment',
  'safety-planning': 'safety planning',
  'returning-home': 'returning home after jail or prison',
  'hospital-discharge': 'leaving the hospital safely',
  'benefits-cut-off': 'benefits cut off or denied',
  'medical-bills': 'medical bills and denials',
};

function guideLink(id, lang) {
  if (!id) return null;
  var title = Object.prototype.hasOwnProperty.call(GUIDE_TITLES, id) ? GUIDE_TITLES[id] : id.replace(/-/g, ' ');
  var label = lang === 'es' ? 'Leer la gu\u00eda en ingl\u00e9s' : 'Read the guide on ' + title;
  return el('a', { href: '/learn#' + encodeURIComponent(id), class: 'guide-link' }, label);
}

// Urgent notes go into #search-alert (role="alert"); ordinary notes and Learn
// guide links go into #search-note (aria-live="polite"). Each container is
// deduped by a stable signature string so typing does not double-announce.
export function showNotes(text, result) {
  var split = splitNotes(text, result);
  var alertBox = $('search-alert');
  var noteBox = $('search-note');
  var alertSig = split.urgent.length ? JSON.stringify(split.urgent) : '';
  var noteSig = (split.ordinary.length || split.guides.length)
    ? JSON.stringify({ o: split.ordinary, g: split.guides })
    : '';

  if (alertBox && alertSig !== lastAlertSig) {
    lastAlertSig = alertSig;
    var alertNodes = split.urgent.map(function (entry) {
      return el('p', { lang: entry.lang || null }, withPhoneLinks(entry.text));
    });
    setChildren(alertBox, alertNodes);
  }

  if (noteBox && noteSig !== lastNoteSig) {
    lastNoteSig = noteSig;
    var noteNodes = split.ordinary.map(function (entry) {
      return el('p', { lang: entry.lang || null }, withPhoneLinks(entry.text));
    });
    split.guides.forEach(function (g) {
      var link = guideLink(g.id, g.lang);
      if (link) noteNodes.push(el('p', { lang: g.lang || null }, link));
    });
    setChildren(noteBox, noteNodes);
    noteBox.hidden = !noteNodes.length;
  }

  return split.safety;
}

// Categories are built once and updated in place so keyboard focus stays put.
export function createCategoryNav(onPick) {
  var buttons = Object.create(null);

  function build(categories) {
    buttons = Object.create(null);
    var ul = $('categories');
    setChildren(ul, []);
    var all = el('button', { type: 'button', 'aria-pressed': 'true', onclick: function () { onPick('', false); } },
      el('span', { class: 'cat-name' }, 'All'));
    buttons[''] = { button: all, li: el('li', {}, all) };
    ul.appendChild(buttons[''].li);
    categories.forEach(function (c) {
      var count = el('span', { class: 'count' });
      var b = el('button', { type: 'button', 'aria-pressed': 'false', onclick: function () { onPick(c, true); } },
        el('span', { class: 'cat-name' }, c), count);
      buttons[c] = { button: b, li: el('li', {}, b), count: count };
      ul.appendChild(buttons[c].li);
    });
  }

  function update(searchedItems, state, opts) {
    var counts = Object.create(null);
    searchedItems.forEach(function (l) {
      if (matchesFilters(l, state, true, opts)) counts[l.category] = (counts[l.category] || 0) + 1;
    });
    Object.keys(buttons).forEach(function (c) {
      var entry = buttons[c];
      entry.button.setAttribute('aria-pressed', String(!state.start && state.category === c));
      if (c === '') return;
      var n = counts[c] || 0;
      entry.count.textContent = '(' + n + ')';
      entry.li.hidden = n === 0 && state.category !== c;
    });
  }

  return { build: build, update: update };
}

// Removable chips for each active search/filter plus a single clear-all control.
export function renderClear(show, ctx) {
  var box = $('result-clear');
  if (!box) return;
  if (!show) {
    setChildren(box, []);
    box.hidden = true;
    return;
  }
  var state = ctx.state;
  var sensitive = ctx.isSensitive();
  var nodes = [];
  CHIP_KEYS.forEach(function (k) {
    var raw = k === 'q' ? state.q.trim() : state[k];
    if (!raw) return;
    var label = k === 'q'
      ? (sensitive ? 'Search filter' : 'Search: \u201c' + raw + '\u201d')
      : (k === 'category' && raw === DV ? 'Local help' : filterValueLabel(k, raw));
    nodes.push(el('button', {
      type: 'button',
      class: 'active-chip',
      'data-remove-filter': k,
      onclick: function () {
        var patch = {};
        patch[k] = '';
        ctx.setState(patch);
        $('result-status').focus();
      },
    }, hidden('Remove filter: '), label, el('span', { class: 'chip-x', 'aria-hidden': 'true' }, '\u00d7')));
  });
  if (!nodes.length) {
    setChildren(box, []);
    box.hidden = true;
    return;
  }
  var onlySearch = state.q.trim() && !Object.keys(state).some(function (k) { return k !== 'q' && state[k]; });
  // Focus lands on the result line, not the search box: on a phone the
  // box would pop the keyboard up over the freshly cleared list.
  nodes.push(el('button', {
    type: 'button',
    class: 'clear-all-btn',
    onclick: function () { ctx.clearAll('result-status'); },
  }, onlySearch ? 'Clear search' : 'Clear all'));
  setChildren(box, nodes);
  box.hidden = false;
}

// The insurance filter shows only places known to take that plan. Many
// others take Medicaid but haven't said which plans: one tap shows those.
export function renderPlanNote(ctx) {
  var state = ctx.state;
  var data = ctx.data;
  var note = $('plan-note');
  note.hidden = !state.plan;
  if (!state.plan) { setChildren(note, []); return; }
  if (state.plan === UNSPECIFIED_PLAN) {
    setChildren(note, ['Showing places that take Medicaid but haven\'t said which plans. Call to check that they take yours.']);
    return;
  }
  var medicaidPlan = !/medicare/i.test(state.plan) && data.medicaid_plans.indexOf(UNSPECIFIED_PLAN) !== -1;
  setChildren(note, [
    'Showing places known to take ' + state.plan + '. Always call to confirm. ',
    medicaidPlan ? el('button', {
      type: 'button',
      class: 'linklike',
      onclick: function () { ctx.setState({ plan: UNSPECIFIED_PLAN }); $('result-status').focus(); },
    }, 'Instead, show places that take Medicaid but haven\'t listed plans') : null,
  ]);
}

function careCompareNote() {
  return el('p', {}, 'Choosing a nursing home, home health agency or hospice? Medicare\u2019s ',
    el('a', { href: 'https://www.medicare.gov/care-compare/', rel: 'noopener noreferrer' }, 'Care Compare'),
    ' lists every Medicare-approved option near you, with ratings. This directory lists only some of them.');
}

// Filters (and the category) whose removal would bring results back.
function blockingFilters(state, countWith) {
  return FILTER_KEYS.concat(['category']).filter(function (k) {
    if (!state[k]) return false;
    var patch = {};
    patch[k] = '';
    return countWith(patch) > 0;
  });
}

export function renderSearchHelp(count, ctx) {
  var state = ctx.state;
  var data = ctx.data;
  var lastSearch = ctx.lastSearch;
  var sensitive = ctx.isSensitive();
  showNotes(state.q, lastSearch);
  // Not a live region, and only rebuilt when it changes, so screen readers don't repeat it.
  var wantCare = CARE_COMPARE.indexOf(state.category) !== -1;
  var catNote = $('category-note');
  if (catNote && catNote.hidden === wantCare) {
    setChildren(catNote, wantCare ? [careCompareNote()] : []);
    catNote.hidden = !wantCare;
  }
  var suggest = (lastSearch.mode === 'unsure' || !count) && state.q.trim()
    ? (lastSearch.suggestions.length ? lastSearch.suggestions : FALLBACK_SUGGESTIONS)
      .filter(function (c) { return data.categories.indexOf(c) !== -1; })
    : [];
  // No matches because of the filters: one button per filter, with how many
  // results taking it off would give.
  var blocking = !count ? blockingFilters(state, ctx.countWith) : [];
  var nodes = [];
  if (blocking.length) {
    nodes.push(el('p', {}, 'Or remove a filter:'), el('div', { class: 'suggest-buttons' }, blocking.map(function (k) {
      var patch = {};
      patch[k] = '';
      var n = ctx.countWith(patch);
      return el('button', {
        type: 'button',
        class: 'secondary',
        onclick: function () { ctx.setState(patch); $('result-status').focus(); },
      }, 'Clear ' + FILTER_LABELS[k].toLowerCase() + ' filter \u00b7 ' + filterValueLabel(k, state[k]) + ' (' + n + (n === 1 ? ' result)' : ' results)'));
    })));
  }
  if (!count && (state.category || filtersActive(state))) {
    var reset = clearFilters({});
    if (state.category) reset.q = '';
    if (ctx.countWith(reset)) {
      nodes.push(el('button', {
        type: 'button',
        class: 'secondary',
        onclick: function () { ctx.setState(reset); $('result-status').focus(); },
      }, state.category ? 'Show all in category' : 'Clear all filters'));
    }
  }
  // A guessed spelling can always be undone: search the words exactly as typed.
  if (lastSearch.corrected && state.q.trim()) {
    var typed = state.q.trim();
    nodes.push(el('p', {}, el('button', {
      type: 'button',
      class: 'linklike',
      onclick: function () { ctx.setState({ q: '"' + typed + '"' }); $('result-status').focus(); },
    }, sensitive ? 'Search exactly as typed' : 'Search for "' + typed + '" exactly as typed')));
  }
  if (suggest.length) {
    nodes.push(el('p', {}, lastSearch.mode === 'unsure' ? 'Did you mean:' : 'Or try a category:'), el('div', { class: 'suggest-buttons' }, suggest.map(function (c) {
      // Keep the filters if the category has matches with them; otherwise drop them.
      var keep = ctx.countWith({ q: '', category: c, start: '' }) > 0;
      return el('button', {
        type: 'button',
        class: 'secondary',
        onclick: function () {
          ctx.setState(keep ? { q: '', category: c, start: '' } : clearFilters({ q: '', category: c }));
          $('result-status').focus();
        },
      }, c, keep || !filtersActive(state) ? '' : ' (all filters off)');
    })));
  }
  setChildren($('search-suggest'), nodes);
  $('search-suggest').hidden = !nodes.length;
  ctx.toggleQuickExit(sensitive);
}

export function renderFilterControls(ctx) {
  var state = ctx.state;
  var data = ctx.data;
  var allInOrder = ctx.allInOrder;
  var selects = document.querySelectorAll('#finder select[data-key]');
  for (var i = 0; i < selects.length; i++) selects[i].value = state[selects[i].getAttribute('data-key')] || '';
  if ($('q').value !== state.q) $('q').value = state.q;
  var moreCount = MORE_FILTER_KEYS.filter(function (k) { return state[k]; }).length;
  $('filter-count').textContent = moreCount ? moreCount + ' on' : '';
  $('browse-current').textContent = state.category
    ? 'Showing: ' + (state.category === DV ? 'Local help' : state.category)
    : '';
  Array.prototype.forEach.call(document.querySelectorAll('[data-start]'), function (btn) {
    btn.setAttribute('aria-pressed', String(state.start === btn.dataset.start));
  });
  var accessGroup = document.querySelector('.access-filters');
  var today = window.SADKSearch ? window.SADKSearch.todayLocal() : '';
  var anyAccess = false;
  Array.prototype.forEach.call(document.querySelectorAll('[data-access]'), function (btn) {
    var key = btn.dataset.access;
    var active = Boolean(state[key]);
    var filter = {};
    filter[key] = true;
    var hasAny = active || Boolean(data && window.SADKSearch && allInOrder.some(function (l) {
      return window.SADKSearch.matchesAccess(l, filter, today);
    }));
    btn.hidden = !hasAny;
    btn.setAttribute('aria-pressed', String(active));
    if (hasAny) anyAccess = true;
  });
  if (accessGroup) accessGroup.hidden = !anyAccess;
  $('after-hours').setAttribute('aria-pressed', String(Boolean(state.late)));
  $('late-note').hidden = !state.late;
}
