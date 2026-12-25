// Ways to help: links straight to each organization's own donation and
// volunteer pages, loaded from /content/help.json. This site never collects
// money. All text is set with textContent.

(function () {
  'use strict';

  var list = document.getElementById('help-list');
  var filterBox = document.getElementById('help-filter');
  var cards = [];
  var county = document.getElementById('help-county');
  var topic = document.getElementById('help-topic');
  var local = document.getElementById('help-local');

  function el(tag, attrs) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    for (var i = 2; i < arguments.length; i++) {
      var c = arguments[i];
      if (c == null) continue;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }

  function safeUrl(u) {
    try {
      var url = new URL(u);
      if (url.username || url.password) return null;
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
    } catch (e) { return null; }
  }

  function link(u, label, cls, who) {
    var href = safeUrl(u);
    if (!href) return null;
    var a = el('a', { href: href, rel: 'noopener noreferrer' }, label);
    if (cls) a.className = cls;
    a.appendChild(el('span', { class: 'visually-hidden' }, ': ' + who));
    return a;
  }

  function render(data) {
    while (list.firstChild) list.removeChild(list.firstChild);
    var counties = new Set();
    var topics = new Set();
    (data.orgs || []).concat(data.no_online_page || []).sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (o) {
      var id = o.public_id || o.listing_id;
      if (id && (o.is_sensitive || o.category === 'Domestic Violence' || /wellspring|domestic[- ](violence|abuse)|intimate[- ]partner|\b(dv|ipv)\b/i.test(id))) {
        id = /^h-[a-z0-9]+$/.test(id) ? id : window.SADKNeutralId && window.SADKNeutralId(id);
      }
      var links = el('div', { class: 'help-links' },
        link(o.donate_url, 'Donate', 'primary', o.name),
        link(o.volunteer_url, 'Volunteer', '', o.name),
        link(o.wishlist_url, 'Items they need', '', o.name),
        id ? el('a', { href: '/listing/' + encodeURIComponent(id) }, 'Their listing', el('span', { class: 'visually-hidden' }, ': ' + o.name)) : null);
      if (o.related_learn) {
        links.appendChild(el('a', { href: '/learn#' + encodeURIComponent(o.related_learn) },
          'Learn about ' + o.related_learn.replace(/-/g, ' ')));
      }
      var areas = o.county || [];
      var tags = o.topics || [];
      areas.forEach(function (c) { if (c !== 'Regional') counties.add(c); });
      tags.forEach(function (t) { topics.add(t); });
      var place = (o.towns || []).concat(areas).join(' · ');
      var card = el('article', { class: 'help-org', id: o.id || id }, el('h2', {}, o.name),
        el('p', { class: 'note' }, place),
        o.how ? el('strong', {}, 'Local help · No online giving page') : null,
        el('p', {}, o.how || o.what_it_funds), links.firstChild ? links : null);
      cards.push({ node: card, counties: areas, topics: tags, offline: !!o.how,
        text: [card.textContent, place, tags.join(' '), o.how ? 'offline in person' : ''].join(' ').toLowerCase() });
      list.appendChild(card);
    });
    Array.from(counties).sort().forEach(function (c) { county.appendChild(el('option', {}, c)); });
    Array.from(topics).sort().forEach(function (t) { topic.appendChild(el('option', {}, t)); });
    if (!cards.length) list.appendChild(el('p', {}, 'The list of organizations is being put together. Please check back soon.'));
    applyFilter();
  }

  var countLine = document.getElementById('help-count');
  function applyFilter() {
    var words = filterBox.value.toLowerCase().split(/\s+/).filter(Boolean);
    var shown = 0;
    cards.forEach(function (c) {
      var ok = (!local.checked || c.offline)
        && (!county.value || c.counties.includes(county.value) || c.counties.includes('Regional'))
        && (!topic.value || c.topics.includes(topic.value))
        && words.every(function (w) { return c.text.indexOf(w) !== -1; });
      c.node.hidden = !ok;
      if (ok) shown++;
    });
    countLine.textContent = !cards.length ? '' : shown ? 'Showing ' + shown + ' of ' + cards.length + ' organizations.' : 'No organizations match. Try another word or clear a filter.';
  }
  [county, topic, local].forEach(function (control) { control.addEventListener('change', applyFilter); });
  filterBox.addEventListener('input', applyFilter);

  fetch('/content/help.json', { headers: { Accept: 'application/json' } })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(render)
    .catch(function () { list.textContent = 'Sorry, the list could not be loaded. Please try again later.'; });
})();
