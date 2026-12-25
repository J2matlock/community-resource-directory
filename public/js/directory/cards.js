// Listing card builder, problem reports, card DOM cache and result paging.

import { $, copyText, el, hidden, setChildren } from './dom.js';
import {
  COST_LABELS, INTAKE_LABELS, MODE_LABELS, accessLabels, checkedLine,
  formatDate, linkId, listingUrl, mapsHref, safeWebsite, sensitiveListing,
  shareText, telHref, textMessage, websiteLabel, withPhoneLinks,
} from './format.js';

export var PAGE = 24;
// Scrolling draws at most this many extra pages per list; after that only
// the button does, so the page can't run away from the 211 line below it.
export var AUTO_PAGES = 2;

// One-tap "This didn't work" reports: anonymous and tap-only. The visitor
// picks one reason; Cloudflare's "are you human" check loads only then.
export var REPORT_REASONS = [
  ['phone', 'The phone number didn\u2019t work'],
  ['closed', 'Closed or moved'],
  ['full', 'Not taking new people'],
  ['hours_wrong', 'Hours are wrong'],
  ['appointment_required', 'I needed an appointment'],
  ['insurance_wrong', 'Insurance information is wrong'],
  ['cost_wrong', 'Cost information is wrong'],
  ['website_broken', 'Website link is broken'],
];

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

function hasItem(list, v) {
  return Array.isArray(list) && list.indexOf(v) !== -1;
}

function detail(label, value, cls) {
  if (!value || (Array.isArray(value) && !value.length)) return [];
  return [el('dt', {}, label), el('dd', cls ? { class: cls } : {}, value)];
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
        if (first) text += '/' + (first.length > 20 ? first.slice(0, 20) + '\u2026' : first);
      } catch (e) { /* keep host */ }
    }
    var d = s.seen ? new Date(s.seen + 'T12:00:00') : null;
    var when = d && !isNaN(d.getTime()) ? ' (' + d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' }) + ')' : '';
    return el('li', {}, el('a', { href: href, rel: 'noopener noreferrer nofollow' }, text, hidden(forWho)), when);
  });
  return el('div', { class: 'card-sources' }, el('p', {}, 'Info from:'), el('ul', {}, items));
}

function textListing(l) {
  location.href = 'sms:?&body=' + encodeURIComponent(textMessage(l));
}

export function createCardsController(ctx) {
  // Each card is built once and kept, so a new search or filter only moves
  // cards around instead of rebuilding them.
  var cardNodes = Object.create(null);
  var pageItems = [];
  var relatedMatches = null;
  var shown = 0;
  var autoAppends = 0;
  var showMoreButton = null;
  var moreWatcher = null;

  function alternatives(l) {
    var data = ctx.getData();
    var state = ctx.getState();
    var counties = state.county ? [state.county] : l.serves_counties;
    var matches = data ? data.listings.filter(function (other) {
      return other.status === 'Active' && other.category === l.category && other.id !== l.id
        && (hasItem(counties, 'Regional') || other.serves_counties.some(function (c) {
          return c === 'Regional' || hasItem(counties, c);
        }));
    }).sort(function (a, b) {
      // Prefer a direct county match over a region-wide option.
      return Number(hasItem(a.serves_counties, 'Regional')) - Number(hasItem(b.serves_counties, 'Regional'));
    }).slice(0, 3) : [];
    return el('div', { class: 'help-links' }, matches.map(function (other) {
      return el('a', { href: '/listing/' + linkId(other) }, other.name);
    }), matches.length < 2 ? el('a', { href: 'tel:211' }, 'Call 211 for other options') : null);
  }

  function reportBlock(l, who) {
    var keyEl = $('turnstile-key');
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
      Array.prototype.forEach.call(buttons.querySelectorAll('button'), function (b) {
        if (on) b.setAttribute('aria-disabled', 'true');
        else b.removeAttribute('aria-disabled');
      });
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
        setChildren(check, []);
        widgetId = window.turnstile.render(check, {
          sitekey: sitekey, action: 'report', size: check.clientWidth < 300 ? 'compact' : 'flexible',
          callback: function (token) {
            status.textContent = 'Sending\u2026';
            fetch('/api/listing-reports', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ listing_id: linkId(l), reason: reason, nickname: '', turnstile_token: token }),
            })
              .then(function (res) {
                if (res.ok) {
                  status.textContent = 'Thanks. We\u2019ll check this listing.';
                  status.focus();
                  setChildren(buttons, []);
                  setChildren(check, []);
                  hint.hidden = true;
                  function suggest() {
                    setChildren(suggestions, [el('strong', {}, 'Other places to try'), alternatives(l)]);
                  }
                  suggest();
                  // The single card may have been served before the full list.
                  if (!ctx.getData()) window.addEventListener('directory-ready', suggest, { once: true });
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

  function availability(l) {
    var day = ctx.getAccessDay();
    if (!day || !window.SADKSearch) return null;
    var status = window.SADKSearch.acceptingStatus(l, day);
    var text = status === 'accepting' ? 'Taking new people'
      : status === 'waitlist' ? 'Waitlist'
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
    var fallbackId = 'copy-fallback-' + id;
    var who = ' for ' + l.name;

    var phoneValue = tel ? el('a', { href: tel }, hidden('Call ' + l.name + ' at '), l.phone) : l.phone;
    var websiteValue = web ? el('a', { href: web, rel: 'noopener noreferrer' }, websiteLabel(web), hidden(' (website' + who + ')')) : null;
    var addressValue = !sensitiveListing(l) && l.address ? (map ? el('a', { href: map, rel: 'noopener noreferrer' }, l.address, hidden(' (opens map)')) : l.address) : null;
    var emailValue = l.email ? el('a', { href: 'mailto:' + l.email }, l.email) : null;
    var medicaid = [l.medicaid_plans.join(', '), l.medicaid_notes].filter(Boolean).join('. ');
    var costs = l.cost.map(function (c) { return Object.prototype.hasOwnProperty.call(COST_LABELS, c) ? COST_LABELS[c] : c; }).join(', ');
    var title = single ? l.name : el('a', { href: '/listing/' + id, onclick: ctx.onRememberFromList }, l.name);

    var box = el('input', {
      type: 'checkbox',
      id: 'h-' + id,
      checked: ctx.handoutHas(id),
      onchange: function (e) { ctx.onToggleHandout(id, e.target.checked); },
    });

    return el('article', {
      id: single ? 'listing-card' : null,
      tabindex: single ? '-1' : null,
      class: 'card' + (closed ? ' is-closed' : ''),
      'aria-labelledby': 't-' + id,
    },
    el('h2', { id: 't-' + id }, title),
    el('p', { class: 'meta' }, [l.category, l.town].filter(Boolean).join(' \u00b7 ')),
    closed ? el('span', { class: 'badge closed' }, 'Temporarily closed') : null,
    l.status === 'Seasonal' ? el('span', { class: 'badge seasonal' }, 'Seasonal') : null,
    availability(l),
    l.description ? el('p', { class: 'desc' }, withPhoneLinks(l.description)) : null,
    el('dl', { class: 'details' },
      detail('Phone', phoneValue, 'phone'),
      detail('Fax', l.fax),
      detail('Address', addressValue),
      detail('Hours', l.hours),
      detail('How to start', accessLabels(l.intake_method, INTAKE_LABELS)),
      detail('Services', accessLabels(l.service_modes, MODE_LABELS)),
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
    el('p', { class: 'verified' }, checkedLine(l), el('span', { class: 'sep', 'aria-hidden': 'true' }, ' \u00b7 '),
      el('a', { href: '/request?type=correction&listing=' + encodeURIComponent(sensitiveListing(l) ? 'Local help' : l.name) + '&id=' + encodeURIComponent(id) }, 'Report a correction', hidden(who))),
    sourcesBlock(l, single),
    reportBlock(l, who),
    el('div', { class: 'actions' },
      el('button', { type: 'button', onclick: function () { copyText(shareText(l), copiedId, 'Copied the details', fallbackId); } }, 'Copy details', hidden(who)),
      el('button', { type: 'button', onclick: function () { textListing(l); } }, 'Text', hidden(' details' + who)),
      el('button', { type: 'button', onclick: function () { copyText(listingUrl(l), copiedId, 'Copied the link', fallbackId); } }, 'Copy link', hidden(who)),
      el('label', { for: 'h-' + id }, box, 'Add to handout', hidden(': ' + l.name)),
      el('span', { id: copiedId, class: 'copied', role: 'status', 'aria-live': 'polite' }),
      el('div', { id: fallbackId, class: 'copy-fallback' })
    ));
  }

  function cardFor(l, single) {
    var key = linkId(l) + (single ? '|single' : '');
    var node = cardNodes[key];
    if (!node) {
      node = card(l, single);
      cardNodes[key] = node;
    }
    var box = node.querySelector('.actions input[type="checkbox"]');
    if (box) {
      box.checked = ctx.handoutHas(linkId(l));
      box.disabled = !ctx.getData();
    }
    return node;
  }

  function resetCache(earlyCard, listings) {
    cardNodes = Object.create(null);
    if (earlyCard && Array.isArray(listings)) {
      var same = listings.filter(function (x) { return JSON.stringify(x) === earlyCard.json; })[0];
      if (same) cardNodes[linkId(same) + '|single'] = earlyCard.node;
    }
  }

  function refreshAvailability(today, earlyCard) {
    Object.keys(cardNodes).forEach(function (key) {
      var badge = cardNodes[key].querySelector('.availability');
      if (!badge) return;
      var listing = ctx.getData() ? ctx.findListing(key.split('|')[0]) : earlyCard && earlyCard.listing;
      if (!listing || !window.SADKSearch || window.SADKSearch.acceptingStatus(listing, today) === 'unknown') {
        if (badge.parentNode) badge.parentNode.removeChild(badge);
      }
    });
  }

  function unwatchShowMore() {
    if (moreWatcher && $('show-more')) moreWatcher.unobserve($('show-more'));
  }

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

  function renderShowMore() {
    var box = $('show-more');
    var left = pageItems.length - shown;
    if (!showMoreButton) {
      showMoreButton = el('button', {
        type: 'button',
        class: 'secondary',
        onclick: function () {
          appendPage('new');
          // Say the new count too, since focus alone only reads out one link.
          $('list-live').textContent = 'Showing ' + shown + ' of ' + pageItems.length;
        },
      });
      box.appendChild(showMoreButton);
    }
    showMoreButton.textContent = 'Show more (' + left + ' left)';
    box.hidden = left <= 0;
    if (left > 0 && autoAppends < AUTO_PAGES) watchShowMore();
    else unwatchShowMore();
  }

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

  function startPages(items, related, initialCount) {
    pageItems = items;
    relatedMatches = related;
    shown = 0;
    autoAppends = 0;
    appendPage('auto', initialCount || PAGE);
  }

  function hideShowMore() {
    pageItems = [];
    relatedMatches = null;
    shown = 0;
    if ($('show-more')) $('show-more').hidden = true;
    unwatchShowMore();
  }

  function getPageItems() { return pageItems; }
  function getShown() { return shown; }

  return {
    cardFor: cardFor,
    resetCache: resetCache,
    refreshAvailability: refreshAvailability,
    startPages: startPages,
    appendPage: appendPage,
    hideShowMore: hideShowMore,
    getPageItems: getPageItems,
    getShown: getShown,
  };
}
