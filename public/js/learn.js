// Learn page: plain-language answers with sources, loaded from
// /content/learn.json. Search filters as you type; a link like
// /learn#medicare opens that answer. All text is set with textContent.

(function () {
  'use strict';

  var list = document.getElementById('learn-list');
  var toc = document.getElementById('learn-toc');
  var search = document.getElementById('learn-search');
  var count = document.getElementById('learn-count');
  var entries = [];
  var sections = [];
  var note = null;
  var selfForgetting = false;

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
    try { var url = new URL(u); return url.protocol === 'https:' && !url.username && !url.password ? url.href : null; } catch (e) { return null; }
  }

  function isSafetyDetails(node) {
    if (!node) return false;
    return typeof node.hasAttribute === 'function'
      ? node.hasAttribute('data-safety')
      : Object.prototype.hasOwnProperty.call(node, 'data-safety');
  }

  function clearHash() {
    if (location && location.hash && typeof history !== 'undefined' && history && typeof history.replaceState === 'function') {
      history.replaceState(null, '', (location.pathname || '/learn') + (location.search || ''));
    }
  }

  // Safety answers (domestic violence, orders of protection, using the site
  // safely) show the "Leave this site" button while one is open or searched.
  function updateQuickExit() {
    if (!window.SADKSafety) return;
    var openSafety = Boolean(list.querySelector('details.qa[data-safety][open]:not([hidden])'));
    var searchSafety = Boolean(search && search.value && window.SADKSafety.detectInput && window.SADKSafety.detectInput(search.value).safety);
    window.SADKSafety.show(openSafety || searchSafety);
  }

  function forgetButton() {
    var status = el('p', { class: 'note', role: 'status' });
    var b = el('button', { type: 'button', class: 'secondary' }, 'Remove saved directory data');
    b.addEventListener('click', function () {
      if (b.getAttribute('aria-disabled') === 'true') return;
      b.setAttribute('aria-disabled', 'true');
      var advice = ' This does not erase browser history. Only change your browser history if doing so is safe for you. Close other directory tabs if safe.';
      function report(result) {
        status.textContent = (result && result.ok && !result.partial && !result.errors.length
          ? 'Finished removing saved directory data in this browser.'
          : result && result.partial ? 'Only some data was removed. Some saved information may remain.'
            : 'Removal could not be confirmed. Saved information may remain.') + advice;
        b.removeAttribute('aria-disabled');
      }
      if (!window.SADKSafety) { report(null); return; }
      selfForgetting = true;
      var job;
      try {
        job = window.SADKSafety.forgetThisDevice();
      } finally {
        selfForgetting = false;
      }
      Promise.resolve(job).then(report).catch(function () { report(null); });
    });
    return el('div', { class: 'forget-device' }, b, status);
  }

  // Only domains already approved as Learn sources. Leave other prose as text.
  function paragraph(text, approved) {
    var p = el('p');
    var pattern = /\b(?:https:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/gi;
    var start = 0;
    var match;
    while ((match = pattern.exec(text))) {
      if (match.index && !/[\s(\[]/.test(text[match.index - 1])) continue;
      var label = match[0].replace(/[.,!?:;)\]]+$/, '');
      var href = safeUrl(/^https:/i.test(label) ? label : 'https://' + label);
      if (!href || !approved.has(new URL(href).hostname.replace(/^www\./, ''))) continue;
      p.appendChild(document.createTextNode(text.slice(start, match.index)));
      p.appendChild(el('a', { href: href, rel: 'noopener noreferrer' }, label));
      start = match.index + label.length;
    }
    p.appendChild(document.createTextNode(text.slice(start)));
    return p;
  }

  function related(body, entry, answers) {
    var links = el('div', { class: 'help-links' });
    (entry.related_categories || []).forEach(function (category) {
      links.appendChild(el('a', { href: category === 'Domestic Violence' ? '/#local-help' : '/?cat=' + encodeURIComponent(category) }, category));
    });
    if (links.firstChild) body.appendChild(el('div', {}, el('strong', {}, 'Find local help'), links));
    var more = el('ul', { class: 'related-answers' });
    (entry.related_answers || []).forEach(function (id) {
      if (answers.has(id) && id !== entry.id) {
        more.appendChild(el('li', {}, el('a', { href: '#' + encodeURIComponent(id) }, answers.get(id))));
      }
    });
    if (more.firstChild) body.appendChild(el('div', {}, el('strong', {}, 'Related answers'), more));
  }

  function quickSteps(steps) {
    var bullets = el('ul');
    steps.forEach(function (step) {
      bullets.appendChild(el('li', {}, String(step)));
    });
    return el('div', { class: 'gap quick-steps' }, el('h3', {}, 'Quick steps'), bullets);
  }

  function render(data) {
    while (list.firstChild) list.removeChild(list.firstChild);
    var tocList = el('ul');
    var answers = new Map();
    var approved = new Set();
    data.sections.forEach(function (section) {
      section.entries.forEach(function (entry) {
        answers.set(entry.id, entry.q);
        (entry.sources || []).forEach(function (source) {
          var href = safeUrl(source.url);
          if (href) approved.add(new URL(href).hostname.replace(/^www\./, ''));
        });
      });
    });
    data.sections.forEach(function (section, si) {
      var sid = section.id || 'topic-' + si;
      var link = el('li', {}, el('a', { href: '#' + sid }, section.title));
      if (sid === 'life-situation-guides') tocList.insertBefore(link, tocList.firstChild);
      else tocList.appendChild(link);
      // Keep both historical fragment formats on the heading, even after a search.
      var headingId = 'section-' + si + '-h';
      var heading = el('h2', { id: headingId, tabindex: '-1' },
        el('span', { id: 'section-' + si }, el('span', { id: 'sec-' + si }, section.title)));
      var wrap = el('section', { class: 'learn-section', id: sid, 'aria-labelledby': headingId }, heading);
      section.entries.forEach(function (e) {
        var body = el('div', { class: 'qa-body' });
        var steps = Array.isArray(e.quick_steps) ? e.quick_steps : [];
        if (steps.length) body.appendChild(quickSteps(steps));
        (e.a || []).forEach(function (p) { body.appendChild(paragraph(p, approved)); });
        if (e.action === 'forget-device') body.appendChild(forgetButton());
        related(body, e, answers);
        var srcs = (e.sources || []).map(function (s) {
          var href = safeUrl(s.url);
          return href ? el('li', {}, el('a', { href: href, rel: 'noopener noreferrer' }, s.label || href)) : null;
        }).filter(Boolean);
        if (srcs.length) {
          var ul = el('ul');
          srcs.forEach(function (li) { ul.appendChild(li); });
          body.appendChild(el('div', { class: 'sources' }, el('p', {}, 'Sources:'), ul));
        }
        if (e.review) {
          var label = e.review.granularity === 'item' ? 'Individual review' : 'Group review';
          body.appendChild(el('p', { class: 'note' }, label + ' · ' + e.review.as_of));
        }
        var details = el('details', { class: 'qa', id: e.id }, el('summary', {}, e.q), body);
        if (e.safety) { details.setAttribute('data-safety', ''); details.addEventListener('toggle', updateQuickExit); }
        wrap.appendChild(details);
        var text = [e.q, steps.join(' '), (e.a || []).join(' '), e.keywords || '', section.title].join(' ');
        entries.push({ node: details, section: wrap, order: entries.length, q: (e.q || '').toLowerCase(), kw: String(e.keywords || '').toLowerCase(), text: text.toLowerCase() });
      });
      sections.push({ node: wrap, order: sections.length });
      list.appendChild(wrap);
    });
    toc.appendChild(tocList);
    if (data.updated) { note = el('p', { class: 'note' }, 'Page updated ' + data.updated + '. Rules and amounts change. Check the sources in each answer.'); list.appendChild(note); }
    // Sort first: reorder() re-attaches every answer, which would drop the
    // keyboard focus openFromHash() puts on the linked question.
    filter();
    openFromHash();
    updateQuickExit();
  }

  // While searching, sort answers (and their sections) by how well they match;
  // with no search, put everything back in its usual order.
  var lastOrder = '';
  function reorder(byScore) {
    var key = function (a, b) { return byScore ? (b.score - a.score) || (a.order - b.order) : a.order - b.order; };
    // Moving 100+ answers around is slow on a phone: skip it when nothing moves.
    var order = byScore ? entries.slice().sort(key).map(function (e) { return e.order + (e.node.hidden ? 'h' : ''); }).join(',') : 'usual';
    if (order === lastOrder) return;
    lastOrder = order;
    sections.forEach(function (s) {
      var mine = entries.filter(function (e) { return e.section === s.node; }).sort(key);
      s.score = mine.reduce(function (m, e) { return e.node.hidden ? m : Math.max(m, e.score); }, 0);
      mine.forEach(function (e) { s.node.appendChild(e.node); });
    });
    sections.slice().sort(key).forEach(function (s) { list.appendChild(s.node); });
    if (note) list.appendChild(note);
  }

  function openFromHash() {
    var id;
    try { id = decodeURIComponent((location.hash || '').slice(1)); } catch (err) { return; }
    if (!id) return;
    var target = document.getElementById(id);
    if (target && target.tagName === 'DETAILS') {
      if (target.hidden) { search.value = ''; filter(); }
      target.open = true;
      if (isSafetyDetails(target)) clearHash();
      var summary = target.querySelector('summary');
      target.scrollIntoView();
      if (summary) summary.focus();
      updateQuickExit();
    } else if (target && target.closest('.learn-section')) {
      // The browser may have tried to scroll before the JSON finished loading.
      if (search.value) { search.value = ''; filter(); }
      var section = target.closest('.learn-section');
      section.scrollIntoView();
      var heading = section.querySelector('h2');
      if (heading && heading.focus) heading.focus();
    }
  }

  function filter() {
    var words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    var shown = 0;
    entries.forEach(function (e) {
      var match = words.every(function (w) { return e.text.indexOf(w) !== -1; });
      e.node.hidden = !match;
      if (match) shown++;
      if (words.length) e.node.open = false;
      // Best matches first: words in the question count most, then search words.
      e.score = 0;
      words.forEach(function (w) { e.score += (e.q.indexOf(w) !== -1 ? 4 : 0) + (e.kw.indexOf(w) !== -1 ? 2 : 0) + 1; });
      // Break ties in favor of a guide when its keywords match the whole query.
      if (match && words.length && e.section.id === 'life-situation-guides'
          && words.every(function (w) { return e.kw.indexOf(w) !== -1; })) e.score += 0.5;
    });
    reorder(words.length > 0);
    // Open the best few answers only: opening every match of a one-letter
    // search lays out the whole page and freezes a phone for a second.
    if (words.join('').length >= 3) {
      // The first three on screen (best sections first, best answers first in each).
      Array.prototype.slice.call(list.querySelectorAll('details.qa:not([hidden])'), 0, 3).forEach(function (d) { d.open = true; });
    }
    Array.prototype.forEach.call(list.querySelectorAll('.learn-section'), function (s) {
      s.hidden = !s.querySelector('details.qa:not([hidden])');
    });
    toc.hidden = words.length > 0;
    while (count.firstChild) count.removeChild(count.firstChild);
    if (!entries.length) {
      count.textContent = 'Answers are being added. Please check back soon.';
      toc.hidden = true;
    } else if (words.length && !shown) {
      count.appendChild(document.createTextNode('No answers match. Try another word, or call '));
      count.appendChild(el('a', { href: 'tel:211' }, '211'));
      count.appendChild(document.createTextNode('.'));
    } else {
      count.textContent = words.length ? shown + (shown === 1 ? ' answer matches.' : ' answers match.') : entries.length + ' answers. Tap a question to open it.';
    }
    updateQuickExit();
  }

  function resetPage(e) {
    if (e && e.type === 'sadk-forget' && selfForgetting) {
      var active = typeof document !== 'undefined' ? document.activeElement : null;
      search.value = '';
      entries.forEach(function (entry) {
        if (entry.node.id !== 'use-this-site-safely') entry.node.open = false;
        entry.node.hidden = false;
      });
      clearHash();
      if (entries.length) {
        reorder(false);
        Array.prototype.forEach.call(list.querySelectorAll('.learn-section'), function (s) { s.hidden = false; });
        toc.hidden = false;
        count.textContent = entries.length + ' answers. Tap a question to open it.';
      }
      if (active && active !== document.activeElement && active.focus) active.focus();
      updateQuickExit();
      return;
    }
    search.value = '';
    entries.forEach(function (entry) { entry.node.open = false; });
    clearHash();
    filter();
  }

  window.addEventListener('sadk-reset', resetPage);
  window.addEventListener('sadk-forget', resetPage);

  // Search once typing pauses, not on every letter.
  var typing;
  search.addEventListener('input', function () { clearTimeout(typing); typing = setTimeout(filter, 250); });
  document.getElementById('learn-search-form').addEventListener('submit', function (e) { e.preventDefault(); clearTimeout(typing); filter(); });
  window.addEventListener('hashchange', openFromHash);

  fetch('/content/learn.json', { headers: { Accept: 'application/json' } })
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(render)
    .catch(function () { list.textContent = 'Sorry, the answers could not be loaded. Please try again later, or call 211.'; });
})();
