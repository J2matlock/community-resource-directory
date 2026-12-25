// Public directory: loads the public listings once, then searches and filters
// them in the browser. All listing text is inserted with textContent, never
// as HTML. Written for older phones too (no ?. ?? or replaceChildren).

(function () {
  'use strict';

  var PARAMS = { category: 'category', county: 'county', plan: 'plan', cost: 'cost', age: 'age', start: 'start', late: 'late',
    walkIn: 'walkIn', phoneOnline: 'phoneOnline', accepting: 'accepting' };
  var STARTS = {
    food: ['Food'],
    housing: ['Housing and Shelter', 'Affordable and Senior Apartments', 'Rent, Utility and Emergency Help'],
    mental: ['Mental Health', 'Crisis Help'],
    recovery: ['Substance Use and Recovery'],
    health: ['Medical', 'Urgent Care', 'Hospitals', 'Dental', 'Optometrists', 'Ophthalmology', 'Navigation and Advocacy', 'Social Services'],
    legal: ['Legal Help', 'Rent, Utility and Emergency Help', 'Social Services'],
  };
  var UNSPECIFIED_PLAN = 'Medicaid (call to check plan)';
  var PLAN_UNLISTED_LABEL = 'Medicaid, plan not listed (call to check)';
  var COST_LABELS = { 'Sliding scale': 'Price based on income (sliding scale)', 'Uninsured OK': 'No insurance needed' };
  var MAX_HANDOUT = 30;
  var HANDOUT_KEY = 'handout-ids';
  // Site settings come from <body data-…> (set by `npm run apply-region`).
  var SITE = document.body.dataset || {};
  var SITE_NAME = SITE.siteName || 'Resource directory';
  var HELP_LINE = SITE.fallback || 'call 211';
  var FALLBACK = 'Sorry, the resources could not load. Please try again, or ' + HELP_LINE + '.';

  function $(id) { return document.getElementById(id); }
  function clearFilters(patch) {
    FILTER_KEYS.forEach(function (key) { patch[key] = ''; });
    return patch;
  }
  var FILTER_KEYS = Object.keys(PARAMS).filter(function (key) { return key !== 'category'; });
  var MORE_FILTER_KEYS = ['age', 'late'];
  var CHIP_KEYS = ['q', 'start', 'category', 'county', 'cost', 'plan', 'age', 'late', 'walkIn', 'phoneOnline', 'accepting'];
  var state = clearFilters({ q: '', category: '' });
  var accessDay = window.SADKSearch && window.SADKSearch.todayLocal ? window.SADKSearch.todayLocal() : '';
  var data = null;
  var handout = loadHandout();
  var categoryButtons = {};
  var narrow = window.matchMedia ? window.matchMedia('(max-width: 40rem)') : { matches: false };

  // ---------- small DOM helpers ----------
  function flatten(list, out) {
    out = out || [];
    for (var i = 0; i < list.length; i++) {
      if (Array.isArray(list[i])) flatten(list[i], out); else out.push(list[i]);
    }
    return out;
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === undefined || v === null || v === false) return;
      if (k === 'class') node.className = v;
      else if (k.indexOf('on') === 0) node.addEventListener(k.slice(2), v);
      else if (k === 'checked') node.checked = Boolean(v);
      else node.setAttribute(k, v === true ? '' : v);
    });
    flatten(Array.prototype.slice.call(arguments, 2)).forEach(function (c) {
      if (c === undefined || c === null || c === false || c === '') return;
      node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    });
    return node;
  }

  function hidden(text) { return el('span', { class: 'visually-hidden' }, text); }

  function setChildren(node, children) {
    while (node.firstChild) node.removeChild(node.firstChild);
    flatten(children).forEach(function (c) { if (c) node.appendChild(c instanceof Node ? c : document.createTextNode(String(c))); });
  }

  // ---------- formatting ----------
  function telHref(phone) {
    if (/^\d{3}$/.test(phone)) return 'tel:' + phone;
    var m = phone.match(/^\((\d{3})\) (\d{3})-(\d{4})(?: x(\d+))?$/);
    if (!m) return null;
    return 'tel:+1' + m[1] + m[2] + m[3] + (m[4] ? ',' + m[4] : '');
  }

  function safeWebsite(url) {
    try {
      var u = new URL(url);
      if (u.username || u.password) return null;
      return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
    } catch (e) {
      return null;
    }
  }

  function websiteLabel(url) {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; }
  }

  function mapsHref(address) {
    if (!address || /^p\.?\s*o\.?\s*box/i.test(address)) return null;
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
  }

  function formatDate(iso) {
    if (!iso) return '';
    var d = new Date(iso + 'T12:00:00');
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  }

  // Two honest stamps: confirmed with the program itself, or checked online
  // against its own website or an official source.
  function checkedLine(l) {
    if (l.last_verified) return 'Confirmed with the program: ' + formatDate(l.last_verified);
    if (l.last_checked_online) return 'Checked online: ' + formatDate(l.last_checked_online);
    return 'Not yet checked';
  }

  // Where the listing's details come from: up to 3 links, one per line, each
  // with the month it was checked ("Info from: wahacaa.org (October 2026)").
  function sourcesBlock(l, single) {
    var srcs = (l.sources || []).filter(function (s) { return s && s.url && safeWebsite(s.url); });
    if (!srcs.length) return null;
    var hosts = srcs.map(function (s) { return websiteLabel(s.url); });
    var forWho = single ? ' (source for this listing)' : ' (source for ' + l.name + ')';
    var items = srcs.map(function (s, i) {
      var href = safeWebsite(s.url);
      var text = hosts[i];
      // Two sources on the same site: add the start of the page path so they differ.
      if (hosts.indexOf(text) !== hosts.lastIndexOf(text)) {
        try {
          var first = new URL(href).pathname.split('/').filter(Boolean)[0] || '';
          if (first) text += '/' + (first.length > 20 ? first.slice(0, 20) + '…' : first);
        } catch (e) { /* keep host */ }
      }
      var d = s.seen ? new Date(s.seen + 'T12:00:00') : null;
      var when = d && !isNaN(d.getTime()) ? ' (' + d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' }) + ')' : '';
      return el('li', {}, el('a', { href: href, rel: 'noopener noreferrer nofollow' }, text, hidden(forWho)), when);
    });
    return el('div', { class: 'card-sources' }, el('p', {}, 'Info from:'), el('ul', {}, items));
  }

  // One-tap "This didn't work" reports: anonymous and tap-only. The visitor
  // picks one reason; Cloudflare's "are you human" check loads only
  // then. Reports go to the owner's re-check list and never change a listing.
  var REPORT_REASONS = [['phone', 'The phone number didn\u2019t work'], ['closed', 'Closed or moved'], ['full', 'Not taking new people'],
    ['hours_wrong', 'Hours are wrong'], ['appointment_required', 'I needed an appointment'],
    ['insurance_wrong', 'Insurance information is wrong'], ['cost_wrong', 'Cost information is wrong'],
    ['website_broken', 'Website link is broken']];
  function alternatives(l) {
    var counties = state.county ? [state.county] : l.serves_counties;
    var matches = data ? data.listings.filter(function (other) {
      return other.status === 'Active' && other.category === l.category && other.id !== l.id
        && (has(counties, 'Regional') || other.serves_counties.some(function (c) {
          return c === 'Regional' || has(counties, c);
        }));
    }).sort(function (a, b) {
      // Prefer a direct county match over a region-wide option.
      return Number(has(a.serves_counties, 'Regional')) - Number(has(b.serves_counties, 'Regional'));
    }).slice(0, 3) : [];
    return el('div', { class: 'help-links' }, matches.map(function (other) {
      return el('a', { href: '/listing/' + linkId(other) }, other.name);
    }), matches.length < 2 ? el('a', { href: 'tel:211' }, 'Call 211 for other options') : null);
  }
  var turnstileLoading = null;
  function loadTurnstile() {
    if (window.turnstile) return Promise.resolve();
    if (turnstileLoading) return turnstileLoading;
    turnstileLoading = new Promise(function (resolve, reject) {
      window.sadkTurnstileReady = resolve;
      var s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=sadkTurnstileReady';
      s.async = true;
      s.onerror = function () { turnstileLoading = null; reject(new Error('load')); };
      document.head.appendChild(s);
    });
    return turnstileLoading;
  }

  function reportBlock(l, who) {
    var keyEl = document.getElementById('turnstile-key');
    var sitekey = keyEl ? keyEl.getAttribute('data-sitekey') : '';
    if (!sitekey) return null;
    var status = el('p', { class: 'report-status', role: 'status', tabindex: '-1' });
    var hint = el('p', { class: 'note' }, 'Tap one. It\u2019s anonymous: we only learn which listing and which button.');
    var sending = false;
    var suggestions = el('div', { 'aria-live': 'polite' });
    var check = el('div', { class: 'report-check' });
    var buttons = el('div', { class: 'report-buttons' });
    var widgetId = null;
    // aria-disabled (not disabled) while sending, so keyboard focus stays on the button.
    function busy(on) {
      sending = on;
      Array.prototype.forEach.call(buttons.querySelectorAll('button'), function (b) { if (on) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled'); });
    }
    function fail(msg) {
      status.textContent = msg + ' You can also use "Report a correction".';
      busy(false);
    }
    function send(reason) {
      if (sending) return;
      busy(true);
      status.textContent = 'Checking you\u2019re human\u2026 If a box appears, tick it.';
      loadTurnstile().then(function () {
        if (widgetId !== null) { try { window.turnstile.remove(widgetId); } catch (e) { /* already gone */ } }
        while (check.firstChild) check.removeChild(check.firstChild);
        widgetId = window.turnstile.render(check, {
          sitekey: sitekey, action: 'report', size: check.clientWidth < 300 ? 'compact' : 'flexible',
          callback: function (token) {
            status.textContent = 'Sending\u2026';
            fetch('/api/listing-reports', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ listing_id: linkId(l), reason: reason, nickname: '', turnstile_token: token }) })
              .then(function (res) {
                if (res.ok) {
                  status.textContent = 'Thanks. We\u2019ll check this listing.';
                  status.focus();
                  while (buttons.firstChild) buttons.removeChild(buttons.firstChild);
                  while (check.firstChild) check.removeChild(check.firstChild);
                  hint.hidden = true;
                  function suggest() {
                    setChildren(suggestions, [el('strong', {}, 'Other places to try'), alternatives(l)]);
                  }
                  suggest();
                  // The single card may have been served before the full list.
                  if (!data) window.addEventListener('directory-ready', suggest, { once: true });
                } else {
                  fail(res.status === 429 ? 'Too many reports right now. Please try again later.' : 'That didn\u2019t send.');
                }
              })
              .catch(function () { fail('That didn\u2019t send. Please check your connection.'); });
          },
          'error-callback': function () { fail('The \u201care you human\u201d check didn\u2019t work.'); },
          'expired-callback': function () { fail('The \u201care you human\u201d check ran out of time. Please tap again.'); },
          'timeout-callback': function () { fail('The \u201care you human\u201d check ran out of time. Please tap again.'); },
        });
      }).catch(function () { fail('The \u201care you human\u201d check didn\u2019t load.'); });
    }
    REPORT_REASONS.forEach(function (r) {
      buttons.appendChild(el('button', { type: 'button', class: 'secondary', onclick: function () { send(r[0]); } }, r[1], hidden(who)));
    });
    return el('details', { class: 'report-box' },
      el('summary', {}, 'Report a problem', hidden(who)),
      hint, buttons, check, status, suggestions);
  }

  var DV = 'Domestic Violence';
  function sensitiveListing(l) { return !!l && (l.is_sensitive || l.category === DV); }
  function linkId(l) {
    if (!sensitiveListing(l)) return l.id;
    if (/^h-[a-z0-9]+$/.test(l.public_id)) return l.public_id;
    if (/^h-[a-z0-9]+$/.test(l.id)) return l.id;
    return window.SADKNeutralId ? window.SADKNeutralId(l.id) : '';
  }
  function findListing(id) {
    return data.listings.filter(function (x) { return x.id === id || linkId(x) === id; })[0];
  }
  function listingUrl(l) { return location.origin + '/listing/' + linkId(l); }

  // Simplify punctuation for SMS but preserve names, including accented letters.
  function plainText(s) {
    return String(s)
      .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
      .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
      .replace(/[\u2010-\u2015\u2212]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/[\u00A0\u2007\u202F]/g, ' ')
      .replace(/\u00B7/g, '-')
      .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
  }

  function safeContact(l) { return l.phone || '211'; }
  function textMessage(l) {
    var lines = sensitiveListing(l) ? ['Number to call: ' + safeContact(l)] : [l.name];
    if (l.status && l.status !== 'Active') lines.push(l.status);
    if (sensitiveListing(l)) return plainText(lines.join('\n'));
    if (l.phone) lines.push(l.phone);
    if (l.address) lines.push(l.address);
    if (l.hours) lines.push(l.hours);
    if (l.website) lines.push(l.website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''));
    return plainText(lines.join('\n'));
  }

  function shareText(l) {
    if (sensitiveListing(l)) return textMessage(l);
    var lines = [l.name];
    if (l.status !== 'Active') lines.push('(' + l.status + ')');
    if (l.phone) lines.push('Phone: ' + l.phone);
    if (l.address) lines.push('Address: ' + l.address);
    if (l.hours) lines.push('Hours: ' + l.hours);
    if (l.website) lines.push(l.website);
    return lines.join('\n');
  }

  // ---------- offline copy ----------
  function showOfflineNote(savedAt) {
    var d = savedAt ? new Date(savedAt) : null;
    var when = d && !isNaN(d) ? d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : 'earlier';
    var note = $('offline-note');
    // Sent here from a page that was never saved on this phone (see /sw.js).
    var notSaved = location.hash === '#not-saved';
    if (notSaved) history.replaceState(null, '', location.pathname + location.search);
    note.textContent = (notSaved ? 'That page isn\'t saved on this phone yet, so here is the directory. ' : '')
      + (navigator.onLine === false ? 'You\'re offline' : 'No signal or a slow connection') + ', so this is the copy saved on this device on ' + when + '. Details may have changed.';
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

  // ---------- URL state ----------
  function purgeLegacySearch() {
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

  function readUrl() {
    if (location.hash === '#local-help') {
      history.replaceState(null, '', '/');
      state = clearFilters({ q: '', category: DV });
      toggleQuickExit(true);
      return;
    }
    var p = new URLSearchParams(location.search);
    state.q = (p.get('q') || '').slice(0, 400);
    Object.keys(PARAMS).forEach(function (key) { state[key] = p.get(PARAMS[key]) || ''; });
    state.category = state.category || p.get('cat') || '';
    if (!Object.prototype.hasOwnProperty.call(STARTS, state.start)) state.start = '';
    ['walkIn', 'phoneOnline', 'accepting'].forEach(function (key) {
      if (state[key] !== '1') state[key] = '';
    });
    p.delete('cat');
    p.delete('q');
    if (state.category === DV) p.delete('category');
    var clean = location.pathname + (p.toString() ? '?' + p : '') + location.hash;
    if (location.pathname + location.search + location.hash !== clean) history.replaceState(null, '', clean);
  }

  function filterUrl() {
    var p = new URLSearchParams();
    Object.keys(PARAMS).forEach(function (key) {
      if (key === 'category' && state.category === DV) return;
      if (state[key]) p.set(PARAMS[key], state[key]);
    });
    return '/' + (p.toString() ? '?' + p : '');
  }

  function writeUrl() {
    var url = filterUrl();
    if (location.pathname + location.search !== url) history.replaceState(null, '', url);
    rememberList(url);
  }

  function rememberFromList() {
    if (window.sadkOfflineDisabled) return;
    try { sessionStorage.setItem('from-list', filterUrl()); } catch (e) { /* private mode */ }
  }

  // "← Back to your results" on a listing goes to the search the visitor came
  // from (this tab only), or to all resources.
  var LAST_LIST_KEY = 'last-list';
  function rememberList(url) {
    if (window.sadkOfflineDisabled) return;
    try { sessionStorage.setItem(LAST_LIST_KEY, url); } catch (e) { /* private mode */ }
  }
  function showBackLink() {
    var last = '';
    try { last = sessionStorage.getItem(LAST_LIST_KEY) || ''; } catch (e) { /* private mode */ }
    var a = $('back-link').querySelector('a');
    var useLast = /^\/\?[^/]*$/.test(last);
    a.setAttribute('href', useLast ? last : '/');
    a.textContent = useLast ? '← Back to your results' : '← All resources';
    $('back-link').hidden = false;
    // Came straight from those results in this tab: go Back, which returns to
    // the same place in the list (a new visit would start at the top).
    a.onclick = function (e) {
      var from = '';
      try { from = sessionStorage.getItem('from-list') || ''; } catch (err) { /* private mode */ }
      if (useLast && from === last && history.length > 1) { e.preventDefault(); history.back(); }
    };
  }

  // A shared list: /?list=id1,id2 shows just those listings, in that order.
  function sharedListIds() {
    var raw = new URLSearchParams(location.search).get('list') || '';
    return raw.split(',').filter(function (id) { return /^[a-z0-9-]{1,80}$/.test(id); }).slice(0, MAX_HANDOUT);
  }

  function singleListingId() {
    var m = location.pathname.match(/^\/listing\/([a-z0-9-]+)$/);
    return m ? m[1] : null;
  }

  // ---------- search ----------
  // The search itself lives in /js/search.js (everyday words from
  // /content/words.json, ranking, typo tolerance), so it can be tested.
  var engine = null;
  var dictionary = null;
  var lastSearch = { mode: 'all', notes: [], suggestions: [], safety: false };
  // One search per distinct query: the same words are asked for several times
  // per render (results, category counts, the sensitive check), so the last
  // answer is kept until the words change.
  var searchCache = { q: null, result: null };

  function runSearch(q) {
    if (searchCache.q !== q) {
      searchCache.q = q;
      searchCache.result = engine.search(q);
    }
    return searchCache.result;
  }

  // With no search, the full list is A to Z, with names that start with a
  // number ("1115 Waiver…") after the letters, so it opens on plain names.
  var allInOrder = [];
  function defaultOrder(list) {
    return list.filter(function (l) { return !/^\d/.test(l.name); }).concat(list.filter(function (l) { return /^\d/.test(l.name); }));
  }

  function searched() {
    var q = state.q.trim();
    if (!q) {
      lastSearch = { mode: 'all', notes: [], suggestions: [], safety: false };
      return allInOrder;
    }
    if (!engine) { // search.js didn't load: plain text match
      lastSearch = { mode: 'exact', notes: [], suggestions: [], safety: false };
      var lower = q.toLowerCase();
      return data.listings.filter(function (l) { return (l.name + ' ' + l.description + ' ' + l.tags.join(' ')).toLowerCase().indexOf(lower) !== -1; });
    }
    lastSearch = runSearch(q);
    return lastSearch.results;
  }

  function detect(text) {
    return window.SADKSafety ? window.SADKSafety.detectInput(text) : { safety: false, urgentNotes: [] };
  }
  function isSensitive() {
    if (state.category === DV || (listingState && listingState.is_sensitive)) return true;
    var q = state.q.trim();
    if (q && detect(q).safety) return true;
    if (q && engine) {
      var r = runSearch(q);
      if (r.safety || sensitiveListing(r.results[0])) return true;
    }
    if (!data) return false;
    var single = singleListingId();
    if (single) return sensitiveListing(findListing(single));
    return sharedListIds().some(function (id) { return sensitiveListing(findListing(id)); });
  }

  // ---------- filtering ----------
  function has(list, v) { return list.indexOf(v) !== -1; }
  function filtersActive() { return FILTER_KEYS.some(function (k) { return state[k]; }); }

  function matchesFilters(l, skipCategory) {
    if (!skipCategory && state.category && l.category !== state.category) return false;
    if (state.county && !has(l.serves_counties, state.county) && !has(l.serves_counties, 'Regional')) return false;
    if (state.start && !skipCategory && !has(STARTS[state.start], l.category)) return false;
    if (window.SADKSearch && window.SADKSearch.matchesAccess) {
      if (!window.SADKSearch.matchesAccess(l, state, accessDay)) return false;
    } else if ((state.plan && !has(l.medicaid_plans, state.plan)) || (state.cost && !has(l.cost, state.cost)) || state.late || state.walkIn || state.phoneOnline || state.accepting) return false;
    if (state.age && l.age_groups.length && !has(l.age_groups, state.age)) return false;
    return true;
  }

  function results() {
    var list = searched().filter(function (l) { return matchesFilters(l, false); });
    // Temporarily closed listings stay visible but move to the end.
    return list.filter(function (l) { return l.status !== 'Temporarily closed'; })
      .concat(list.filter(function (l) { return l.status === 'Temporarily closed'; }));
  }

  // ---------- categories (built once, then updated in place so focus stays) ----------
  function buildCategories() {
    var ul = $('categories');
    var all = el('button', { type: 'button', 'aria-pressed': 'true', onclick: function () { pickCategory(''); } },
      el('span', { class: 'cat-name' }, 'All'));
    categoryButtons[''] = { button: all, li: el('li', {}, all) };
    ul.appendChild(categoryButtons[''].li);
    data.categories.forEach(function (c) {
      var count = el('span', { class: 'count' });
      var b = el('button', { type: 'button', 'aria-pressed': 'false', onclick: function () { pickCategory(state.category === c ? '' : c); } },
        el('span', { class: 'cat-name' }, c), count);
      categoryButtons[c] = { button: b, li: el('li', {}, b), count: count };
      ul.appendChild(categoryButtons[c].li);
    });
  }

  function updateCategories() {
    var counts = {};
    searched().forEach(function (l) {
      if (matchesFilters(l, true)) counts[l.category] = (counts[l.category] || 0) + 1;
    });
    Object.keys(categoryButtons).forEach(function (c) {
      var entry = categoryButtons[c];
      entry.button.setAttribute('aria-pressed', String(!state.start && state.category === c));
      if (c === '') return;
      var n = counts[c] || 0;
      entry.count.textContent = '(' + n + ')';
      entry.li.hidden = n === 0 && state.category !== c;
    });
  }

  function pickCategory(c) {
    setState({ category: c, start: '' });
    // On phones, close the list and jump to the results so the change is visible.
    if (narrow.matches) {
      $('browse').open = false;
      $('result-status').focus();
      $('result-status').scrollIntoView({ block: 'start' });
    }
  }

  // ---------- cards ----------
  function detail(label, value, cls) {
    if (!value || (Array.isArray(value) && !value.length)) return [];
    return [el('dt', {}, label), el('dd', cls ? { class: cls } : {}, value)];
  }

  var intakeLabels = { walk_in: 'Walk-in', drop_in: 'Drop-in', phone: 'Phone', online: 'Online',
    referral_required: 'Referral required', appointment_only: 'Appointment only' };
  var modeLabels = { in_person: 'In person', telehealth: 'Telehealth', mobile: 'Mobile',
    home_visit: 'Home visits', phone_only: 'Phone only' };
  function accessLabels(values, labels) {
    return (values || []).map(function (v) {
      return Object.prototype.hasOwnProperty.call(labels, v) ? labels[v] : '';
    }).filter(Boolean).join(' · ');
  }

  function availability(l) {
    if (!accessDay) return null;
    var status = window.SADKSearch.acceptingStatus(l, accessDay);
    var text = status === 'accepting' ? 'Taking new people' : status === 'waitlist' ? 'Waitlist'
      : status === 'not_accepting' ? 'Not taking new people' : '';
    return text ? el('span', { class: 'badge availability ' + status }, text + ' (as of ' + formatDate(l.accepting_as_of) + ')') : null;
  }

  function card(l, single) {
    var closed = l.status === 'Temporarily closed';
    var tel = l.phone ? telHref(l.phone) : null;
    var web = l.website ? safeWebsite(l.website) : null;
    var map = sensitiveListing(l) ? null : mapsHref(l.address);
    var id = linkId(l);
    var copiedId = 'copied-' + id;
    var who = ' for ' + l.name;

    var phoneValue = tel ? el('a', { href: tel }, hidden('Call ' + l.name + ' at '), l.phone) : l.phone;
    var websiteValue = web ? el('a', { href: web, rel: 'noopener noreferrer' }, websiteLabel(web), hidden(' (website' + who + ')')) : null;
    var addressValue = !sensitiveListing(l) && l.address ? (map ? el('a', { href: map, rel: 'noopener noreferrer' }, l.address, hidden(' (opens map)')) : l.address) : null;
    var emailValue = l.email ? el('a', { href: 'mailto:' + l.email }, l.email) : null;
    var medicaid = [l.medicaid_plans.join(', '), l.medicaid_notes].filter(Boolean).join('. ');
    var costs = l.cost.map(function (c) { return COST_LABELS[c] || c; }).join(', ');
    var title = single ? l.name : el('a', { href: '/listing/' + id, onclick: rememberFromList }, l.name);

    var box = el('input', {
      type: 'checkbox', id: 'h-' + id, checked: handout.has(id),
      onchange: function (e) { toggleHandout(id, e.target.checked); },
    });

    return el('article', { id: single ? 'listing-card' : null, tabindex: single ? '-1' : null, class: 'card' + (closed ? ' is-closed' : ''), 'aria-labelledby': 't-' + id },
      el('h2', { id: 't-' + id }, title),
      el('p', { class: 'meta' }, [l.category, l.town].filter(Boolean).join(' · ')),
      closed ? el('span', { class: 'badge closed' }, 'Temporarily closed') : null,
      l.status === 'Seasonal' ? el('span', { class: 'badge seasonal' }, 'Seasonal') : null,
      availability(l),
      l.description ? el('p', { class: 'desc' }, withPhoneLinks(l.description)) : null,
      el('dl', { class: 'details' },
        detail('Phone', phoneValue, 'phone'),
        detail('Fax', l.fax),
        detail('Address', addressValue),
        detail('Hours', l.hours),
        detail('How to start', accessLabels(l.intake_method, intakeLabels)),
        detail('Services', accessLabels(l.service_modes, modeLabels)),
        detail('Location type', l.location_type),
        detail('Languages', (l.languages || []).join(', ')),
        detail('Accessibility', l.accessibility),
        detail('What to bring', l.what_to_bring),
        detail('Transit access', l.transit_access),
        detail('Who can get help', l.eligibility),
        detail('Ages', l.age_groups.join(', ')),
        detail('Cost', costs),
        detail('Insurance', medicaid),
        detail('Website', websiteValue),
        detail('Email', emailValue),
        detail('Serves', l.serves_counties.map(function (c) { return c === 'Regional' ? 'Whole region' : c + ' County'; }).join(', '))
      ),
      el('p', { class: 'verified' }, checkedLine(l), el('span', { class: 'sep', 'aria-hidden': 'true' }, ' · '),
        el('a', { href: '/request?type=correction&listing=' + encodeURIComponent(sensitiveListing(l) ? 'Local help' : l.name) + '&id=' + encodeURIComponent(id) }, 'Report a correction', hidden(who))),
      sourcesBlock(l, single),
      reportBlock(l, who),
      el('div', { class: 'actions' },
        el('button', { type: 'button', onclick: function () { copy(shareText(l), copiedId, 'Copied the details'); } }, 'Copy details', hidden(who)),
        el('button', { type: 'button', onclick: function () { textListing(l); } }, 'Text', hidden(' details' + who)),
        el('button', { type: 'button', onclick: function () { copy(listingUrl(l), copiedId, 'Copied the link'); } }, 'Copy link', hidden(who)),
        el('label', { for: 'h-' + id }, box, 'Add to handout', hidden(': ' + l.name)),
        el('span', { id: copiedId, class: 'copied', role: 'status', 'aria-live': 'polite' })
      )
    );
  }

  // Each card is built once and kept, so a new search or filter only moves
  // cards around instead of rebuilding them. A kept card remembers its
  // "Did something not work?" state, which is fine.
  var cardNodes = {};
  function cardFor(l, single) {
    var key = linkId(l) + (single ? '|single' : '');
    var node = cardNodes[key];
    if (!node) {
      node = card(l, single);
      cardNodes[key] = node;
    }
    var box = node.querySelector('.actions input[type="checkbox"]');
    if (box) {
      box.checked = handout.has(linkId(l));
      box.disabled = !data;
    }
    return node;
  }

  // ---------- rendering ----------
  // Results are drawn a page at a time: the first 24, then more when the
  // visitor presses "Show more" or scrolls near the end.
  var PAGE = 24;
  // Scrolling draws at most this many extra pages per list; after that only
  // the button does, so the page can't run away from the 211 line below it.
  var AUTO_PAGES = 2;
  var pageItems = [];
  var relatedMatches = null;
  var shown = 0;
  var autoAppends = 0;
  var showMoreButton = null;
  var moreWatcher = null;

  // Coming Back from a listing (a full page load on many phones): redraw as
  // many cards as before and return to the same spot. The browser's own scroll
  // restore is turned off, because it runs before the list has loaded and
  // lands at the bottom of a short page. Only a Back/Forward visit restores;
  // a fresh visit to the same search starts at the top with one page.
  var navEntry = window.performance && performance.getEntriesByType ? performance.getEntriesByType('navigation')[0] : null;
  var restoring = Boolean(navEntry && navEntry.type === 'back_forward');
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  function drawnKey() { return 'scroll:' + filterUrl().slice(1); }
  function saveDrawn() {
    try { sessionStorage.setItem(drawnKey(), JSON.stringify({ shown: shown, y: Math.round(window.scrollY || 0) })); } catch (e) { /* private mode: start small */ }
  }
  function loadDrawn() {
    try { return JSON.parse(sessionStorage.getItem(drawnKey()) || 'null') || { shown: 0, y: 0 }; } catch (e) { return { shown: 0, y: 0 }; }
  }
  function forgetDrawn() {
    try { sessionStorage.removeItem(drawnKey()); } catch (e) { /* nothing stored */ }
  }
  // The place is saved as the visitor leaves (to a listing, or anywhere).
  window.addEventListener('pagehide', function () {
    if (data && !window.sadkOfflineDisabled && !state.q && !isSensitive() && !singleListingId() && !sharedListIds().length) saveDrawn();
  });

  // Draws the next "count" cards (one page unless told otherwise). "focus" is
  // 'new' (the button: move to the first new card so a screen reader isn't
  // dropped), 'auto' (scrolling: stay put, unless the button just disappeared
  // under the keyboard user's focus) or 'none' (printing: never move it).
  function appendPage(focus, count) {
    var list = $('results');
    var next = pageItems.slice(shown, shown + (count || PAGE));
    var first = null;
    next.forEach(function (x, offset) {
      var index = shown + offset;
      var label = '';
      if (relatedMatches) {
        var related = relatedMatches.has(x);
        if (!index || related !== relatedMatches.has(pageItems[index - 1])) {
          label = related ? 'Check details / related matches' : 'Exact / strong matches';
        }
      }
      var li = el('li', {}, label ? el('h2', { class: 'confidence' }, label) : null, cardFor(x, false));
      if (!first) first = li;
      list.appendChild(li);
    });
    shown += next.length;
    var hadFocus = document.activeElement === showMoreButton;
    renderShowMore();
    if (first && (focus === 'new' || (focus === 'auto' && hadFocus && $('show-more').hidden))) {
      var link = first.querySelector('h2 a');
      if (link) link.focus();
    }
  }

  function renderShowMore() {
    var box = $('show-more');
    var left = pageItems.length - shown;
    if (!showMoreButton) {
      showMoreButton = el('button', { type: 'button', class: 'secondary', onclick: function () {
        appendPage('new');
        // Say the new count too, since focus alone only reads out one link.
        $('list-live').textContent = 'Showing ' + shown + ' of ' + pageItems.length;
      } });
      box.appendChild(showMoreButton);
    }
    showMoreButton.textContent = 'Show more (' + left + ' left)';
    box.hidden = left <= 0;
    if (left > 0 && autoAppends < AUTO_PAGES) watchShowMore(); else unwatchShowMore();
  }

  function hideShowMore() {
    pageItems = [];
    shown = 0;
    $('show-more').hidden = true;
    unwatchShowMore();
  }

  // Scrolling near the button draws the next page by itself where the
  // browser can watch for that; the button stays for keyboards and old phones.
  function watchShowMore() {
    if (!window.IntersectionObserver) return;
    var box = $('show-more');
    if (!moreWatcher) {
      moreWatcher = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) {
          if (entries[i].isIntersecting && shown < pageItems.length && autoAppends < AUTO_PAGES) {
            autoAppends++;
            appendPage('auto');
          }
        }
      }, { rootMargin: '300px 0px' });
    }
    // Watch afresh, so a re-render that leaves the button on screen still fires.
    moreWatcher.unobserve(box);
    moreWatcher.observe(box);
  }

  function unwatchShowMore() {
    if (moreWatcher) moreWatcher.unobserve($('show-more'));
  }

  // The browser's own Print (not the handout) should print every match, not
  // just the cards drawn so far.
  window.addEventListener('beforeprint', function () {
    if (document.body.classList.contains('print-handout')) return;
    if (!$('handout')) return;
    if ($('review').hasAttribute('open')) {
      buildHandout(selected());
      document.body.classList.add('print-handout');
      return;
    }
    var items = pageItems;
    if (data && singleListingId()) items = [findListing(singleListingId())].filter(Boolean);
    else if (data && sharedListIds().length) items = sharedListIds().map(findListing).filter(Boolean);
    if (isSensitive() || items.some(sensitiveListing)) {
      // Use a separate print tree. Notes, suggestions and the page heading can
      // also identify a program even when the card itself is hidden.
      buildHandout(items);
      document.body.classList.add('print-handout');
      return;
    }
    if (shown < pageItems.length) appendPage('none', pageItems.length - shown);
  });

  // Removable chips for each active search/filter plus a single clear-all control.
  function renderClear(show) {
    var box = $('result-clear');
    if (!box) return;
    if (!show) {
      setChildren(box, []);
      box.hidden = true;
      return;
    }
    var sensitive = isSensitive();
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
          setState(patch);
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
      onclick: function () { clearAll('result-status'); },
    }, onlySearch ? 'Clear search' : 'Clear all'));
    setChildren(box, nodes);
    box.hidden = false;
  }

  // "focusId" is where focus goes afterwards: the search box from the filters
  // panel, the result line from the button in the results.
  function clearAll(focusId) {
    // Forget the drawn count for the old search, and for the fresh full list.
    forgetDrawn();
    setState(clearFilters({ q: '', category: '' }));
    forgetDrawn();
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
    setChildren($('result-status'), ['That listing was not found. It may have moved or closed. ', el('a', { href: '/' }, 'Search all resources'), ', or call ', el('a', { href: 'tel:211' }, '211'), ' for help.']);
    setChildren($('results'), []);
  }

  function renderList() {
    var single = singleListingId();
    var list = $('results');

    if (single) {
      restoring = false;
      hideShowMore();
      renderClear(false);
      var l = findListing(single);
      // A DV listing opened by its old, named address: swap in the neutral one.
      if (sensitiveListing(l) && single !== linkId(l)) history.replaceState(null, '', '/listing/' + linkId(l));
      $('finder').hidden = true;
      showBackLink();
      $('plan-note').hidden = true;
      if (!l) {
        showMissing();
        return;
      }
      // Domestic violence listings get a neutral tab title (it shows in history).
      document.title = sensitiveListing(l) ? 'Local help: ' + SITE_NAME : l.name + ': ' + SITE_NAME;
      $('page-title').textContent = l.name;
      toggleQuickExit(sensitiveListing(l));
      $('result-status').textContent = '';
      // The card drawn early is already here: keep it (and the keyboard focus).
      skipTarget('listing-card', 'Skip to listing');
      var node = cardFor(l, true);
      if (node.parentNode && node.parentNode.parentNode === list) return;
      setChildren(list, [el('li', {}, node)]);
      return;
    }

    var shared = sharedListIds();
    if (shared.length) {
      restoring = false;
      hideShowMore();
      renderClear(false);
      skipTarget('result-status', 'Skip to shared list');
      var picked = shared.map(findListing).filter(Boolean);
      // A domestic violence listing named by its real id: switch the address
      // to the neutral ones, as a single listing link does.
      var neutralList = picked.map(linkId).join(',');
      if (picked.some(sensitiveListing) && neutralList !== shared.join(',')) {
        history.replaceState(null, '', '/?list=' + neutralList);
      }
      $('finder').hidden = true;
      showBackLink();
      $('plan-note').hidden = true;
      $('page-title').textContent = 'Shared list';
      document.title = 'Shared list: ' + SITE_NAME;
      // A list with a domestic violence listing gets the quick exit too.
      toggleQuickExit(isSensitive());
      $('result-status').textContent = picked.length
        ? 'Someone shared ' + picked.length + (picked.length === 1 ? ' resource' : ' resources') + ' with you.'
          + (picked.length < shared.length ? ' Some on the list are no longer listed.' : '')
        : 'These resources are no longer listed. Search all resources, or call 211.';
      setChildren(list, picked.map(function (x) { return el('li', {}, cardFor(x, false)); }));
      return;
    }

    skipTarget('q', 'Skip to search');
    $('finder').hidden = false;
    $('back-link').hidden = true;
    rememberList(filterUrl());
    var items = results();
    // Label each run in place. Regrouping here would move closed listings
    // above open ones and undo the search engine's safety ordering.
    relatedMatches = lastSearch.related && lastSearch.related.length ? new Set(lastSearch.related) : null;
    if (relatedMatches && !items.some(function (x) { return relatedMatches.has(x); })) relatedMatches = null;
    var total = data.listings.length;
    var active = Object.keys(state).some(function (k) { return k === 'q' ? state.q.trim() : state[k]; });
    var mode = lastSearch.mode;
    var blocked = !items.length && (filtersActive() || state.category) && countWith(clearFilters({ category: '' })) > 0;
    $('result-status').textContent = !items.length
      ? (blocked ? 'No matches with the filters you chose. Clear filters below, or ' + HELP_LINE + '.' : 'No matches. Try different words or pick a category below, or ' + HELP_LINE + '.')
      : mode === 'unsure'
        ? 'We\'re not sure what you meant by "' + state.q.trim() + '". These are guesses. Try a category below, or ' + HELP_LINE + '.'
        : (mode === 'partial'
          ? (lastSearch.corrected ? 'Showing results for "' + lastSearch.corrected + '": ' : 'Showing ') + items.length + ' resources that match some of your words.'
          : lastSearch.corrected
            ? 'Showing results for "' + lastSearch.corrected + '": ' + items.length + ' of ' + total + ' resources.'
            : 'Showing ' + items.length + ' of ' + total + ' resources' + (active ? ' that match' : '') + '.')
          + wishesLine();
    if (lastSearch.intersection && items.length) $('result-status').textContent += ' Call to confirm your plan. Related matches may not take it.';
    var moreCount = MORE_FILTER_KEYS.filter(function (k) { return state[k]; }).length;
    $('filter-count').textContent = moreCount ? moreCount + ' on' : '';
    renderSearchHelp(items.length);
    renderClear(active);
    renderPlanNote();
    // Start again from the first page (the count above reports every match),
    // or from as many cards as were drawn before, when coming Back to this
    // same search.
    setChildren(list, []);
    $('list-live').textContent = '';
    pageItems = items;
    shown = 0;
    autoAppends = 0;
    var place = restoring ? loadDrawn() : { shown: 0, y: 0 };
    appendPage('auto', place.shown > PAGE ? Math.min(place.shown, pageItems.length) : PAGE);
    if (restoring) {
      restoring = false;
      if (place.y) window.scrollTo(0, place.y);
    }
  }

  // What the search understood as wishes rather than needs: a place, or free
  // and low-cost help. Those come first; nothing else is hidden.
  function wishesLine() {
    if (!state.q.trim()) return '';
    var place = lastSearch.places && lastSearch.places.length;
    return (place ? ' Places in or serving ' + lastSearch.places.join(' and ') + ' come first.' : '')
      + (lastSearch.lowCost ? ' Free and low-cost places come ' + (place ? 'next.' : 'first.') : '');
  }

  // Filters (and the category) whose removal would bring results back.
  function blockingFilters() {
    return FILTER_KEYS.concat(['category']).filter(function (k) {
      if (!state[k]) return false;
      var patch = {};
      patch[k] = '';
      return countWith(patch) > 0;
    });
  }

  // How many results there would be with one filter (or the category) taken off.
  var FILTER_LABELS = { walkIn: 'Ways to get help', phoneOnline: 'Ways to get help', accepting: 'Availability', late: 'Hours', start: 'Topic', county: 'County', plan: 'Insurance', cost: 'Cost', age: 'Age group', category: 'Category' };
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
  function filterValueLabel(k, v) {
    if (k === 'start') {
      var startBtn = document.querySelector('[data-start="' + v + '"]');
      return startBtn ? startBtn.textContent.trim() : v;
    }
    if (k === 'walkIn' || k === 'phoneOnline' || k === 'accepting') {
      var accessBtn = document.querySelector('[data-access="' + k + '"]');
      return accessBtn ? accessBtn.textContent.trim() : k;
    }
    if (k === 'late') return 'Evening or 24-hour help';
    if (k === 'category' && v === DV) return 'Local help';
    return k === 'county' ? v + ' County' : k === 'cost' ? COST_LABELS[v] || v : k === 'plan' && v === UNSPECIFIED_PLAN ? PLAN_UNLISTED_LABEL : v;
  }

  // The insurance filter shows only places known to take that plan. Many
  // others take Medicaid but haven't said which plans: one tap shows those.
  function renderPlanNote() {
    var note = $('plan-note');
    note.hidden = !state.plan;
    if (!state.plan) { setChildren(note, []); return; }
    if (state.plan === UNSPECIFIED_PLAN) {
      setChildren(note, ['Showing places that take Medicaid but haven\'t said which plans. Call to check that they take yours.']);
      return;
    }
    var medicaidPlan = !/medicare/i.test(state.plan) && data.medicaid_plans.indexOf(UNSPECIFIED_PLAN) !== -1;
    setChildren(note, ['Showing places known to take ' + state.plan + '. Always call to confirm. ',
      medicaidPlan ? el('button', { type: 'button', class: 'linklike', onclick: function () { setState({ plan: UNSPECIFIED_PLAN }); $('result-status').focus(); } },
        'Instead, show places that take Medicaid but haven\'t listed plans') : null]);
  }

  // Plain explainers ("DSS = your county's Department of Social Services") and,
  // when the search wasn't understood, category suggestions to tap.
  // Categories where people choose among many providers: point to the full
  // official list too, so this directory never looks like the only choice.
  var CARE_COMPARE = ['Home Care', 'Senior Living and Nursing Homes', 'Hospice and Caregiver Support'];
  function careCompareNote() {
    return el('p', {}, 'Choosing a nursing home, home health agency or hospice? Medicare\u2019s ',
      el('a', { href: 'https://www.medicare.gov/care-compare/', rel: 'noopener noreferrer' }, 'Care Compare'),
      ' lists every Medicare-approved option near you, with ratings. This directory lists only some of them.');
  }

  function showNotes(text, result) {
    var fallback = detect(text);
    var urgent = (result.urgentNotes || []).slice();
    fallback.urgentNotes.forEach(function (n) {
      if (!urgent.some(function (u) { return u.kind === n.kind; })) urgent.push(n);
    });
    var other = (result.noteDetails || result.notes || []).filter(function (n) {
      return !urgent.some(function (u) { return u.text === (n.text || n); });
    });
    var linked = new Set();
    function guideLink(id, lang) {
      if (!id || linked.has(id)) return null;
      linked.add(id);
      var label = lang === 'es' ? 'Leer la guía en inglés' : 'Read the guide on ' + id.replace(/-/g, ' ');
      return el('a', { href: '/learn#' + encodeURIComponent(id) }, label);
    }
    var nodes = urgent.concat(other).map(function (n) {
      var message = n.text || n;
      if (n.related_learn) message = message.replace(/ Search Learn for “[^”]+”\.$/, '');
      var link = guideLink(n.related_learn, n.lang);
      return el('p', { lang: n.lang || null }, withPhoneLinks(message), link ? [' ', link] : null);
    });
    (result.related_learn || []).forEach(function (id) {
      var link = guideLink(id);
      if (link) nodes.push(el('p', {}, link));
    });
    setChildren($('search-note'), nodes);
    $('search-note').hidden = !nodes.length;
    return fallback.safety;
  }

  function renderSearchHelp(count) {
    showNotes(state.q, lastSearch);
    // Not a live region, and only rebuilt when it changes, so screen readers don't repeat it.
    var wantCare = CARE_COMPARE.indexOf(state.category) !== -1;
    var catNote = $('category-note');
    if (catNote && catNote.hidden === wantCare) {
      setChildren(catNote, wantCare ? [careCompareNote()] : []);
      catNote.hidden = !wantCare;
    }
    var suggest = (lastSearch.mode === 'unsure' || !count) && state.q.trim()
      ? (lastSearch.suggestions.length ? lastSearch.suggestions : ['Food', 'Rent, Utility and Emergency Help', 'Housing and Shelter', 'Medical'])
          .filter(function (c) { return data.categories.indexOf(c) !== -1; })
      : [];
    // No matches because of the filters: one button per filter, with how many
    // results taking it off would give.
    // (Only filters whose removal brings results back; "Clear all" is always there.)
    var blocking = !count ? blockingFilters() : [];
    var nodes = [];
    if (blocking.length) {
      nodes.push(el('p', {}, 'Or remove a filter:'), el('div', { class: 'suggest-buttons' }, blocking.map(function (k) {
        var patch = {};
        patch[k] = '';
        var n = countWith(patch);
        return el('button', { type: 'button', class: 'secondary', onclick: function () { setState(patch); $('result-status').focus(); } },
          'Clear ' + FILTER_LABELS[k].toLowerCase() + ' filter · ' + filterValueLabel(k, state[k]) + ' (' + n + (n === 1 ? ' result)' : ' results)'));
      })));
    }
    if (!count && (state.category || filtersActive())) {
      var reset = clearFilters({});
      if (state.category) reset.q = '';
      if (countWith(reset)) nodes.push(el('button', { type: 'button', class: 'secondary', onclick: function () {
        setState(reset);
        $('result-status').focus();
      } }, state.category ? 'Show all in category' : 'Clear all filters'));
    }
    // A guessed spelling can always be undone: search the words exactly as typed.
    if (lastSearch.corrected && state.q.trim()) {
      var typed = state.q.trim();
      nodes.push(el('p', {}, el('button', { type: 'button', class: 'linklike', onclick: function () { setState({ q: '"' + typed + '"' }); $('result-status').focus(); } },
        'Search for "' + typed + '" exactly as typed')));
    }
    if (suggest.length) {
      nodes.push(el('p', {}, lastSearch.mode === 'unsure' ? 'Did you mean:' : 'Or try a category:'), el('div', { class: 'suggest-buttons' }, suggest.map(function (c) {
        // Keep the filters if the category has matches with them; otherwise drop them.
        var keep = countWith({ q: '', category: c, start: '' }) > 0;
        return el('button', { type: 'button', class: 'secondary', onclick: function () {
          setState(keep ? { q: '', category: c, start: '' } : clearFilters({ q: '', category: c }));
          $('result-status').focus();
        } }, c, keep || !filtersActive() ? '' : ' (all filters off)');
      })));
    }
    setChildren($('search-suggest'), nodes);
    $('search-suggest').hidden = !nodes.length;
    toggleQuickExit(isSensitive());
  }

  // Keep the keyword and short code together as one tap-to-text action.
  function withPhoneLinks(text) {
    var parts = String(text).split(/(\b(?:text\s+[a-z]+\s+to|env[ií][ae]\s+(?:la palabra\s+)?[a-z]+\s+(?:por texto\s+)?al)\s+\d{3,6}\b|\btext\s+\d{3,6}\b(?![ .-]\d)|(?:\+?1[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]?\d{3}[ .-]?\d{4}\b|\b988\b|\b911\b|\b211\b)/i);
    return parts.map(function (part, i) {
      if (i % 2 === 0) return part ? document.createTextNode(part) : null;
      var keyword = part.match(/^(?:text|env[ií][ae])\s+(?:la palabra\s+)?([a-z]+)\s/i);
      var sms = keyword || /^text /i.test(part) || /\btext\s*$/i.test(parts[i - 1]);
      var href = (sms ? 'sms:' : 'tel:') + part.replace(/[^\d]/g, '');
      return el('a', { href: href + (keyword ? '?body=' + encodeURIComponent(keyword[1]) : '') }, part);
    });
  }

  function toggleQuickExit(on) {
    if (window.SADKSafety) window.SADKSafety.show(on);
  }

  function renderFilterControls() {
    var selects = document.querySelectorAll('#finder select[data-key]');
    for (var i = 0; i < selects.length; i++) selects[i].value = state[selects[i].getAttribute('data-key')] || '';
    if ($('q').value !== state.q) $('q').value = state.q;
    var moreCount = MORE_FILTER_KEYS.filter(function (k) { return state[k]; }).length;
    $('filter-count').textContent = moreCount ? moreCount + ' on' : '';
    $('browse-current').textContent = state.category ? 'Showing: ' + state.category : '';
    Array.prototype.forEach.call(document.querySelectorAll('[data-start]'), function (btn) {
      btn.setAttribute('aria-pressed', String(state.start === btn.dataset.start));
    });
    var accessGroup = document.querySelector('.access-filters');
    var today = window.SADKSearch ? window.SADKSearch.todayLocal() : '';
    var anyAccess = false;
    Array.prototype.forEach.call(document.querySelectorAll('[data-access]'), function (btn) {
      var key = btn.dataset.access;
      var active = !!state[key];
      var filter = {};
      filter[key] = true;
      var hasAny = active || !!(data && window.SADKSearch && allInOrder.some(function (l) {
        return window.SADKSearch.matchesAccess(l, filter, today);
      }));
      btn.hidden = !hasAny;
      btn.setAttribute('aria-pressed', String(active));
      if (hasAny) anyAccess = true;
    });
    if (accessGroup) accessGroup.hidden = !anyAccess;
    $('after-hours').setAttribute('aria-pressed', String(!!state.late));
    $('late-note').hidden = !state.late;
  }

  function render() {
    if (!$('q')) return; // page already emptied by "Leave this site"
    if (!data) return; // still loading: the search is kept and drawn when the list arrives
    renderFilterControls();
    updateCategories();
    renderList();
    renderHandoutBar();
  }

  function setState(patch) {
    Object.keys(patch).forEach(function (k) { state[k] = patch[k]; });
    writeUrl();
    render();
  }

  // ---------- copy and text ----------
  var copyRev = 0;
  async function copy(text, statusId, message) {
    var status = $(statusId);
    var revision = status.dataset.copyRevision = String(++copyRev);
    status.textContent = 'Copying…';
    try {
      await navigator.clipboard.writeText(text);
      if (status.dataset.copyRevision === revision) status.textContent = message;
    } catch (err) {
      if (status.dataset.copyRevision !== revision) return;
      var previous = document.activeElement;
      var ta = el('textarea', { readonly: true, 'aria-label': 'Text to copy' });
      ta.value = text;
      setChildren(status, ['Could not copy automatically. Select and copy this text.', ta]);
      ta.focus();
      ta.select();
      try {
        if (document.execCommand('copy')) {
          status.textContent = message;
          if (previous) previous.focus();
        }
      } catch (ignored) { /* Leave the selected text available for manual copy. */ }
    }
  }

  function textListing(l) {
    location.href = 'sms:?&body=' + encodeURIComponent(textMessage(l));
  }

  // ---------- handout ----------
  function loadHandout() {
    try { return new Set(JSON.parse(sessionStorage.getItem(HANDOUT_KEY) || '[]').slice(0, MAX_HANDOUT)); } catch (e) { return new Set(); }
  }

  function saveHandout() {
    // During early rendering we can't yet tell which legacy IDs need replacing.
    if (!data) return;
    try { sessionStorage.setItem(HANDOUT_KEY, JSON.stringify(Array.from(handout).filter(Boolean))); } catch (e) { /* private mode: keep in memory */ }
  }

  function selected() {
    return Array.from(handout).map(findListing).filter(Boolean);
  }

  function toggleHandout(id, on) {
    if (on && handout.size >= MAX_HANDOUT) {
      $('h-' + id).checked = false;
      var warning = 'Limit of 30. Remove a resource before adding another.';
      $('handout-live').textContent = warning;
      $('copied-' + id).textContent = warning;
      return;
    }
    $('copied-' + id).textContent = '';
    invalidateReview();
    if (on) handout.add(id); else handout.delete(id);
    saveHandout();
    renderHandoutBar();
    $('handout-live').textContent = $('handout-count').textContent + (handout.size ? '. Review handout at the bottom of the screen.' : '');
  }

  function renderHandoutBar() {
    var n = handout.size;
    $('handout-bar').hidden = $('jump-handout').hidden = !n || !data;
    $('handout-count').textContent = n + ' of 30 on your handout';
    $('handout-review').textContent = narrow.matches ? 'Review handout (' + n + ')' : 'Review handout';
  }

  var reviewRev = 0;
  function invalidateReview() {
    reviewRev++;
    $('review-live').removeAttribute('data-copy-revision');
    $('review-live').textContent = '';
  }

  function closeReview() {
    invalidateReview();
    var dialog = $('review');
    if (!dialog.hasAttribute('open')) return;
    if (dialog.showModal) dialog.close();
    else dialog.removeAttribute('open');
    $('preview').textContent = '';
    $('handout-review').focus();
  }

  function reviewKeys(e) {
    var dialog = $('review');
    if (!dialog || dialog.showModal || !dialog.hasAttribute('open')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeReview();
    } else if (e.key === 'Tab') {
      var controls = dialog.querySelectorAll('button:not([disabled]):not([hidden]), select, textarea, a[href]');
      var first = controls[0];
      var last = controls[controls.length - 1];
      if (!dialog.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  }

  function preview() {
    var chosen = selected();
    $('review-exit').hidden = !window.SADKSafety || !(isSensitive() || chosen.some(sensitiveListing));
    buildHandout(chosen, $('preview'));
  }

  function editEntry(index, move) {
    invalidateReview();
    var ids = Array.from(handout);
    var id = ids.splice(index, 1)[0];
    if (move) ids.splice(index + move, 0, id);
    else if ($('h-' + id)) $('h-' + id).checked = false;
    handout = new Set(ids);
    saveHandout();
    renderHandoutBar();
    if (!ids.length) {
      closeReview();
      $('result-status').focus();
      $('handout-live').textContent = 'Handout cleared.';
      return;
    }
    preview();
    var position = Math.min(index + move, ids.length - 1);
    var item = $('preview').querySelectorAll('li')[position];
    item.querySelector('h2').focus();
    $('review-live').textContent = move ? 'Moved to position ' + (position + 1) + '.' : 'Removed. ' + ids.length + ' left.';
  }

  function entryControls(index, count) {
    function action(label, move, disabled) {
      return el('button', { type: 'button', class: 'secondary', disabled: disabled,
        onclick: function () { editEntry(index, move); } }, label, hidden(' item ' + (index + 1)));
    }
    return el('div', { class: 'review-actions' }, action('Move up', -1, index === 0),
      action('Move down', 1, index === count - 1), action('Remove', 0, false));
  }

  // The QR code maker (/js/qr.js) is only needed for printing, so it is
  // fetched the first time someone prints, not on every visit.
  var qrLoading = null;
  function loadQr() {
    if (window.QR) return Promise.resolve();
    if (qrLoading) return qrLoading;
    qrLoading = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/js/qr.js';
      s.async = true;
      s.onload = resolve;
      s.onerror = function () { qrLoading = null; reject(new Error('load')); };
      document.head.appendChild(s);
    });
    return qrLoading;
  }

  // A small QR code (print only, so hidden from screen readers). Made by
  // /js/qr.js; if that didn't load, the handout simply has none.
  function qrCode(url, cls) {
    if (!window.QR) return null;
    try {
      var svg = window.QR.svg(url, { label: '' });
      svg.setAttribute('class', cls);
      return svg;
    } catch (e) { return null; }
  }

  function verification(l) {
    if (l.last_verified) return 'Verified ' + formatDate(l.last_verified);
    return checkedLine(l);
  }

  // In Discreet mode no free text, service names, sites or IDs leave the page.
  function entryLines(l, index, discreet) {
    if (discreet || sensitiveListing(l)) {
      var cost = l.cost.length ? 'Cost: ' + l.cost.join(', ') + '. Call to check eligibility.' : 'Call for cost and eligibility.';
      return ['Contact ' + (index + 1), l.phone || 'Call 211 for a number', verification(l), cost];
    }
    return [
      l.name + (l.status !== 'Active' ? ' (' + l.status + ')' : ''),
      l.phone && 'Phone: ' + l.phone,
      l.address && 'Address: ' + l.address,
      l.hours && 'Hours: ' + l.hours,
      'Cost: ' + (l.cost.join(', ') || 'Call to check'),
      'Who can get help: ' + (l.eligibility || 'Call to check'),
      verification(l),
      safeWebsite(l.website) && websiteLabel(l.website),
    ].filter(Boolean);
  }

  async function shareHandout() {
    var chosen = selected();
    if (!chosen.length) return;
    var discreet = $('handout-layout').value === 'discreet';
    invalidateReview();
    var shareRev = reviewRev;
    var neutral = discreet || chosen.some(sensitiveListing);
    var title = neutral ? 'Contacts' : 'Local resources';
    var text = chosen.map(function (l, index) {
      return entryLines(l, index, discreet).join('\n');
    }).join('\n\n');
    var payload = { title: title, text: text };
    if (!neutral) payload.url = location.origin + '/?list=' + chosen.map(linkId).join(',');
    if (navigator.share) {
      try { await navigator.share(payload); return; }
      catch (err) { if (err.name === 'AbortError') return; }
    }
    if (shareRev !== reviewRev || !$('review') || !$('review').hasAttribute('open')) return;
    await copy(text + (payload.url ? '\n' + payload.url : ''), 'review-live', 'Handout copied. Paste it into a text or email.');
    if (shareRev === reviewRev && $('review-live')) $('review-live').scrollIntoView({ block: 'nearest' });
  }

  var titleBeforePrint = null;
  async function printHandout() {
    if (!handout.size) return;
    var printRev = reviewRev;
    try { await loadQr(); } catch (err) { /* Print text if the QR script is unavailable. */ }
    if (printRev !== reviewRev || !$('review')) return;
    buildHandout(selected());
    closeReview();
    document.body.classList.add('print-handout');
    window.print();
  }

  function buildHandout(chosen, target) {
    var review = !!target;
    target = target || $('handout');
    var layout = $('handout-layout').value;
    var discreet = layout === 'discreet';
    var neutral = discreet || chosen.some(sensitiveListing) || isSensitive();
    if (!review && neutral && titleBeforePrint === null) {
      titleBeforePrint = document.title;
      document.title = 'Contacts';
    }
    var today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    target.dataset.layout = layout;
    setChildren(target, [
      el('h1', {}, discreet ? 'Contacts' : 'Local resources'),
      neutral ? null : el('p', { class: 'sub' }, 'From ' + SITE_NAME + ' · ' + today),
      el('ol', {}, chosen.map(function (l, index) {
        var lines = entryLines(l, index, discreet);
        return el('li', {},
          neutral || review || layout === 'compact' ? null : qrCode(listingUrl(l), 'hq'),
          el('h2', { tabindex: review ? '-1' : null }, lines.shift()),
          lines.map(function (line) { return el('p', {}, line); }),
          review ? entryControls(index, chosen.length) : null);
      })),
      neutral || layout === 'compact' ? null : el('div', { class: 'foot-qr' }, review ? null : qrCode(location.origin + '/', 'hq-site'),
        el('p', {}, SITE.domain || location.host)),
      neutral ? null : el('p', { class: 'foot' }, 'Call ahead to confirm. For more help, ' + HELP_LINE + '. In crisis, call or text 988. In danger, call 911.'),
    ]);
  }

  window.addEventListener('afterprint', function () {
    if (titleBeforePrint !== null && document.title === 'Contacts') document.title = titleBeforePrint;
    titleBeforePrint = null;
    document.body.classList.remove('print-handout');
    if ($('handout')) setChildren($('handout'), []);
  });

  // The public API returns only approved, published events. Check expiry
  // again for offline copies and pages that stay open across an event.
  var eventsDismissed = false;
  var expiryTimer;
  function eventItem(event) {
    var start = new Date(event.starts_at * 1000);
    var end = new Date(event.ends_at * 1000);
    var time = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
    var when = start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
      + ' · ' + start.toLocaleTimeString('en-US', time);
    if (event.ends_at > event.starts_at) {
      when += ' – ' + (end.toDateString() === start.toDateString() ? '' : end.toLocaleDateString('en-US') + ' ')
        + end.toLocaleTimeString('en-US', time);
    }
    var href = /^https:\/\/[^/\s]/i.test(event.url) && !/[\s\\]/.test(event.url) && safeWebsite(event.url);
    var link = href
      ? el('a', { href: href, rel: 'noopener noreferrer nofollow' }, websiteLabel(href), hidden(' for ' + event.title)) : null;
    return el('li', {}, el('strong', {}, event.title), el('br'),
      el('time', { datetime: start.toISOString() }, when),
      event.county ? ' · ' + event.county : '', event.location_text ? ' · ' + event.location_text : '',
      link ? [' · ', link] : null,
      typeof event.summary === 'string' && event.summary.trim() ? el('p', {}, event.summary.trim()) : null);
  }

  function renderEvents() {
    var box = $('local-events');
    clearTimeout(expiryTimer);
    if (!box || !data || eventsDismissed || location.pathname !== '/' || sharedListIds().length) return;
    var now = Date.now();
    var expiry = Infinity;
    var events = (Array.isArray(data.events) ? data.events : []).filter(function (event) {
      if (!event || !event.title || !Number.isSafeInteger(event.starts_at) || !Number.isSafeInteger(event.ends_at)
          || !Number.isSafeInteger(event.expires_at) || event.starts_at < 0 || event.ends_at < event.starts_at
          || Math.max(event.ends_at, event.expires_at) > 253402300799) return false;
      var until = Math.min(event.ends_at, event.expires_at) * 1000;
      if (until <= now) return false;
      expiry = Math.min(expiry, until);
      return true;
    });
    box.hidden = !events.length;
    if (!events.length) { setChildren(box, []); return; }
    var dismiss = el('button', { type: 'button', class: 'linklike', 'aria-label': 'Dismiss upcoming local events' }, 'Dismiss');
    dismiss.addEventListener('click', function () {
      eventsDismissed = true;
      clearTimeout(expiryTimer);
      box.hidden = true;
      $('q').focus();
    });
    setChildren(box, [
      el('div', { class: 'events-head' }, el('h2', { id: 'events-title' }, 'Upcoming local events'), dismiss),
      el('ul', {}, events.slice(0, 2).map(eventItem)),
      events.length > 2 ? el('details', {}, el('summary', {}, 'More events (' + (events.length - 2) + ')'),
        el('ul', {}, events.slice(2).map(eventItem))) : null,
    ]);
    expiryTimer = setTimeout(renderEvents, Math.min(expiry - now, 2147483647));
  }

  function refreshAvailability() {
    if (!accessDay || document.hidden || !$('q')) return;
    var today = window.SADKSearch.todayLocal();
    if (today === accessDay) return;
    accessDay = today;
    // Remove expired labels from cached cards without losing open reports.
    Object.keys(cardNodes).forEach(function (key) {
      var badge = cardNodes[key].querySelector('.availability');
      if (!badge) return;
      var listing = data ? findListing(key.split('|')[0]) : earlyCard && earlyCard.listing;
      if (!listing || window.SADKSearch.acceptingStatus(listing, today) === 'unknown') badge.remove();
    });
    if (state.accepting) render();
    else renderFilterControls();
  }

  // ---------- setup ----------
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
    var selects = document.querySelectorAll('#finder select[data-key]');
    Array.prototype.forEach.call(selects, function (sel) {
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
    $('handout-review').addEventListener('click', function () {
      preview();
      var dialog = $('review');
      if (dialog.showModal) dialog.showModal();
      else {
        dialog.classList.add('fallback-dialog');
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('open', '');
        $('review-close').focus();
      }
      $('review').scrollTop = 0;
      if (!selected().some(sensitiveListing)) loadQr().catch(function () { /* text still prints */ });
    });
    $('review-exit').addEventListener('click', function () { window.SADKSafety.leave(); });
    $('review-close').addEventListener('click', closeReview);
    $('review').addEventListener('cancel', function (e) { e.preventDefault(); closeReview(); });
    document.addEventListener('keydown', reviewKeys);
    $('handout-layout').addEventListener('change', function () {
      invalidateReview();
      preview();
    });
    $('handout-print').addEventListener('click', printHandout);
    $('handout-share').addEventListener('click', shareHandout);
    $('handout-clear').addEventListener('click', function () {
      closeReview();
      handout = new Set();
      $('handout-live').textContent = 'Handout cleared.';
      $('result-status').focus();
      saveHandout();
      var boxes = document.querySelectorAll('.actions input[type="checkbox"]');
      for (var i = 0; i < boxes.length; i++) boxes[i].checked = false;
      renderHandoutBar();
    });
    function reset(e) {
      clearTimeout(timer);
      if (!$('q')) return;
      var sensitive = isSensitive() || (e.detail && e.detail.sensitive);
      $('q').value = state.q = '';
      searchCache = { q: null, result: null };
      showNotes('', {});
      closeReview();
      if (e.type === 'sadk-forget') handout.clear();
      else handout = loadHandout();
      if (sensitive) {
        state.category = '';
        listingState = null;
        document.title = SITE_NAME;
        $('page-title').textContent = 'Find help';
        history.replaceState(null, '', '/');
        setChildren($('results'), []);
        $('finder').hidden = false;
        $('back-link').hidden = true;
      }
      setChildren($('handout'), []);
      toggleQuickExit(false);
      render();
    }
    window.addEventListener('sadk-reset', reset);
    window.addEventListener('sadk-forget', reset);
    window.addEventListener('popstate', function () { readUrl(); render(); });
  }

  // A listing's own page carries that listing (see src/routes/pages.js), so
  // its card is drawn at once; the full directory still loads for search.
  var earlyCard = null;
  var listingState = null;
  var offline = false;
  function drawEarlyListing() {
    var node = $('listing-data');
    var id = singleListingId();
    if (!node || !id) return;
    var l;
    try { l = JSON.parse(node.textContent); } catch (e) { return; }
    if (!l || l.id !== id || sensitiveListing(l) || (listingState && listingState.is_sensitive)) return;
    $('finder').hidden = true;
    showBackLink();
    document.title = l.name + ': ' + SITE_NAME;
    $('page-title').textContent = l.name;
    $('result-status').textContent = '';
    skipTarget('listing-card', 'Skip to listing');
    earlyCard = { listing: l, json: JSON.stringify(l), node: cardFor(l, true) };
    setChildren($('results'), [el('li', {}, earlyCard.node)]);
  }

  function start() {
    purgeLegacySearch();
    wireControls();
    readUrl();
    if (state.age || state.late) $('filters').open = true;
    var marker = $('listing-state');
    if (marker && singleListingId()) {
      listingState = JSON.parse(marker.textContent);
      if (listingState.state === 'missing') {
        // A confirmed removal always wins, even when the API cache is older.
        $('finder').hidden = true;
        showBackLink();
        showMissing();
        return;
      }
      var canonical = listingState.public_id || listingState.id;
      if (canonical && canonical !== singleListingId()) history.replaceState(null, '', '/listing/' + canonical);
    }
    if (!$('q').value) $('q').value = state.q;
    else state.q = $('q').value;
    showNotes(state.q, {});
    toggleQuickExit(isSensitive() || /^h-/.test(singleListingId() || ''));
    drawEarlyListing();
    window.setInterval(refreshAvailability, 60000);
    window.addEventListener('focus', refreshAvailability);
    window.addEventListener('pageshow', function (event) {
      if (event.persisted) { refreshAvailability(); renderEvents(); }
    });
    // The everyday-words list is optional: search still works without it.
    var words = fetch('/content/words.json', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
    // A stuck words list must never hold the listings back.
    words = Promise.race([words, new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 6000); })]);
    fetch('/api/listings', { headers: { Accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        offline = !!res.headers.get('X-From-Offline-Copy') || !!res.headers.get('X-Saved-At');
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
        // Migrate old handouts before any new selection is written.
        if (handout.size) {
          handout = new Set(Array.from(handout).map(findListing).filter(Boolean).map(linkId).filter(Boolean));
          saveHandout();
        }
        // Fresh data means fresh cards and a fresh search. The card drawn early
        // stays (with any focus or open "Did something not work?") if unchanged.
        cardNodes = {};
        if (earlyCard) {
          var same = json.listings.filter(function (x) { return JSON.stringify(x) === earlyCard.json; })[0];
          if (same) cardNodes[same.id + '|single'] = earlyCard.node;
        }
        searchCache = { q: null, result: null };
        fillSelect('f-county', data.counties.filter(function (c) { return c !== 'Regional'; }), function (c) { return c + ' County'; });
        fillSelect('f-plan', data.medicaid_plans.filter(function (p) { return p !== UNSPECIFIED_PLAN; }));
        // Last, and in plain words: places that take Medicaid but haven't said which plans.
        if (data.medicaid_plans.indexOf(UNSPECIFIED_PLAN) !== -1) $('f-plan').appendChild(el('option', { value: UNSPECIFIED_PLAN }, PLAN_UNLISTED_LABEL));
        fillSelect('f-cost', data.costs, function (c) { return COST_LABELS[c] || c; });
        fillSelect('f-age', data.age_groups);
        engine = window.SADKSearch ? window.SADKSearch.create(data.listings, dictionary, { towns: data.towns, counties: data.counties }) : null;
        allInOrder = defaultOrder(data.listings);
        searchCache = { q: null, result: null };
        buildCategories();
        renderEvents();
        render();
      })
      .catch(function () {
        if (!$('q') || earlyCard) return; // the listing is already showing; only search is missing
        $('result-status').textContent = FALLBACK;
        // One clear way to try again (a weak signal often comes back).
        setChildren($('result-clear'), [el('button', { type: 'button', class: 'secondary', onclick: function () { location.reload(); } }, 'Try again')]);
        $('result-clear').hidden = false;
      });
  }

  try {
    start();
  } catch (e) {
    $('result-status').textContent = FALLBACK;
  }
})();
