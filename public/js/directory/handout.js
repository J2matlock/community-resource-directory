// Handout packet state, review dialog, print layout and sharing.

import { $, clearCopyFallback, copyText, el, hidden, setChildren } from './dom.js';
import { MAX_HANDOUT, entryLines, linkId, listingUrl, sensitiveListing } from './format.js';

export var HANDOUT_KEY = 'handout-ids';

export function loadHandout() {
  try {
    var raw = JSON.parse(sessionStorage.getItem(HANDOUT_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.slice(0, MAX_HANDOUT) : []);
  } catch (e) {
    return new Set();
  }
}

export function saveHandout(handout, hasData) {
  // During early rendering we can't yet tell which legacy IDs need replacing.
  if (!hasData || (typeof window !== 'undefined' && window.sadkOfflineDisabled)) return;
  try {
    sessionStorage.setItem(HANDOUT_KEY, JSON.stringify(Array.from(handout).filter(Boolean)));
  } catch (e) { /* private mode: keep in memory */ }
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
  } catch (e) {
    return null;
  }
}

export function createHandoutController(ctx) {
  var handout = loadHandout();
  var reviewRev = 0;
  var titleBeforePrint = null;

  function has(id) {
    return handout.has(id);
  }

  function size() {
    return handout.size;
  }

  function selected() {
    return Array.from(handout).map(ctx.findListing).filter(Boolean);
  }

  function needsQr(chosen, layout) {
    return layout !== 'discreet' && layout !== 'compact' && !chosen.some(sensitiveListing) && !ctx.isSensitive();
  }

  function persist() {
    saveHandout(handout, Boolean(ctx.getData()));
  }

  function migrate() {
    if (!handout.size) return;
    handout = new Set(Array.from(handout).map(ctx.findListing).filter(Boolean).map(linkId).filter(Boolean));
    persist();
  }

  function invalidateReview() {
    reviewRev++;
    var live = $('review-live');
    if (live) {
      live.removeAttribute('data-copy-revision');
      live.textContent = '';
    }
    clearCopyFallback($('review-copy-fallback'));
  }

  function renderHandoutBar() {
    var n = handout.size;
    var show = Boolean(n && ctx.getData());
    $('handout-bar').hidden = $('jump-handout').hidden = !show;
    document.body.classList.toggle('has-handout-bar', show);
    $('handout-count').textContent = n + ' of 30 on your handout';
    $('handout-review').textContent = ctx.narrow.matches ? 'Review handout (' + n + ')' : 'Review handout';
  }

  function closeReview(opts) {
    opts = opts || {};
    var restoreFocus = opts.restoreFocus !== false;
    invalidateReview();
    var dialog = $('review');
    if (!dialog || !dialog.hasAttribute('open')) return;
    if (dialog.showModal) dialog.close();
    else dialog.removeAttribute('open');
    $('preview').textContent = '';
    var reviewBtn = $('handout-review');
    if (restoreFocus && $('handout-bar') && !$('handout-bar').hidden && reviewBtn && !reviewBtn.hidden) {
      reviewBtn.focus();
    }
  }

  function toggleHandout(id, on) {
    if (on && handout.size >= MAX_HANDOUT) {
      if ($('h-' + id)) $('h-' + id).checked = false;
      var warning = 'Limit of 30. Remove a resource before adding another.';
      $('handout-live').textContent = warning;
      if ($('copied-' + id)) $('copied-' + id).textContent = warning;
      return;
    }
    if ($('copied-' + id)) $('copied-' + id).textContent = '';
    clearCopyFallback($('copy-fallback-' + id));
    invalidateReview();
    if (on) handout.add(id);
    else handout.delete(id);
    persist();
    renderHandoutBar();
    $('handout-live').textContent = $('handout-count').textContent + (handout.size ? '. Review handout at the bottom of the screen.' : '');
  }

  function entryControls(index, count) {
    function action(label, move, disabled) {
      return el('button', {
        type: 'button',
        class: 'secondary',
        disabled: disabled,
        onclick: function () { editEntry(index, move); },
      }, label, hidden(' item ' + (index + 1)));
    }
    return el('div', { class: 'review-actions' },
      action('Move up', -1, index === 0),
      action('Move down', 1, index === count - 1),
      action('Remove', 0, false));
  }

  function buildHandout(chosen, target, forceDiscreet) {
    var review = Boolean(target);
    target = target || $('handout');
    var layout = $('handout-layout').value;
    var discreet = Boolean(forceDiscreet) || layout === 'discreet';
    var neutral = discreet || chosen.some(sensitiveListing) || ctx.isSensitive();
    if (!review && neutral && titleBeforePrint === null) {
      titleBeforePrint = document.title;
      document.title = 'Contacts';
    }
    var today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
    target.dataset.layout = layout;
    setChildren(target, [
      el('h1', {}, neutral ? 'Contacts' : 'Local resources'),
      neutral ? null : el('p', { class: 'sub' }, 'From ' + ctx.siteName + ' \u00b7 ' + today),
      el('ol', {}, chosen.map(function (l, index) {
        var lines = entryLines(l, index, discreet);
        return el('li', {},
          neutral || review || layout === 'compact' ? null : qrCode(listingUrl(l), 'hq'),
          el('h2', { tabindex: review ? '-1' : null }, lines.shift()),
          lines.map(function (line) { return el('p', {}, line); }),
          review ? entryControls(index, chosen.length) : null);
      })),
      neutral || layout === 'compact' ? null : el('div', { class: 'foot-qr' }, review ? null : qrCode(location.origin + '/', 'hq-site'),
        el('p', {}, ctx.siteDomain || location.host)),
      neutral ? null : el('p', { class: 'foot' }, 'Call ahead to confirm. For more help, ' + ctx.helpLine + '. In crisis, call or text 988. In danger, call 911.'),
    ]);
  }

  function preview() {
    var chosen = selected();
    $('review-exit').hidden = !window.SADKSafety || !(ctx.isSensitive() || chosen.some(sensitiveListing));
    buildHandout(chosen, $('preview'));
  }

  function editEntry(index, move) {
    invalidateReview();
    var ids = Array.from(handout);
    var id = ids.splice(index, 1)[0];
    if (move) ids.splice(index + move, 0, id);
    else if ($('h-' + id)) $('h-' + id).checked = false;
    handout = new Set(ids);
    persist();
    renderHandoutBar();
    if (!ids.length) {
      closeReview({ restoreFocus: false });
      $('result-status').focus();
      $('handout-live').textContent = 'Handout cleared.';
      return;
    }
    preview();
    var position = Math.min(index + move, ids.length - 1);
    var item = $('preview').querySelectorAll('li')[position];
    if (item && item.querySelector('h2')) item.querySelector('h2').focus();
    $('review-live').textContent = move ? 'Moved to position ' + (position + 1) + '.' : 'Removed. ' + ids.length + ' left.';
  }

  function openReview() {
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
    if (needsQr(selected(), $('handout-layout').value)) loadQr().catch(function () { /* text still prints */ });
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
      if (!first || !last) return;
      if (!dialog.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  }

  async function shareHandout() {
    var chosen = selected();
    if (!chosen.length) return;
    var discreet = $('handout-layout').value === 'discreet';
    invalidateReview();
    var shareRev = reviewRev;
    var neutral = discreet || chosen.some(sensitiveListing) || ctx.isSensitive();
    var title = neutral ? 'Contacts' : 'Local resources';
    var text = chosen.map(function (l, index) {
      return entryLines(l, index, discreet).join('\n');
    }).join('\n\n');
    var payload = { title: title, text: text };
    if (!neutral) payload.url = location.origin + '/?list=' + chosen.map(linkId).join(',');
    if (navigator.share) {
      try { await navigator.share(payload); return; }
      catch (err) { if (err && err.name === 'AbortError') return; }
    }
    if (shareRev !== reviewRev || !$('review') || !$('review').hasAttribute('open')) return;
    await copyText(
      text + (payload.url ? '\n' + payload.url : ''),
      'review-live',
      'Handout copied. Paste it into a text or email.',
      'review-copy-fallback'
    );
    if (shareRev === reviewRev && $('review-live')) $('review-live').scrollIntoView({ block: 'nearest' });
  }

  async function printHandout() {
    var chosen = selected();
    if (!chosen.length) return;
    var layout = $('handout-layout').value;
    var printRev = reviewRev;
    if (needsQr(chosen, layout)) {
      try { await loadQr(); } catch (err) { /* Print text if the QR script is unavailable. */ }
    }
    if (printRev !== reviewRev || !$('review')) return;
    buildHandout(chosen);
    closeReview({ restoreFocus: false });
    document.body.classList.add('print-handout');
    window.print();
  }

  function clearHandout() {
    closeReview({ restoreFocus: false });
    handout = new Set();
    $('handout-live').textContent = 'Handout cleared.';
    $('result-status').focus();
    persist();
    var boxes = document.querySelectorAll('.actions input[type="checkbox"]');
    for (var i = 0; i < boxes.length; i++) boxes[i].checked = false;
    renderHandoutBar();
  }

  function onReset(isForget) {
    closeReview({ restoreFocus: false });
    titleBeforePrint = null;
    document.body.classList.remove('print-handout');
    if (isForget) handout.clear();
    else handout = loadHandout();
    setChildren($('handout'), []);
    renderHandoutBar();
  }

  function wireEvents(getPrintItems, appendRest) {
    $('handout-review').addEventListener('click', openReview);
    $('review-exit').addEventListener('click', function () {
      if (window.SADKSafety) window.SADKSafety.leave();
    });
    $('review-close').addEventListener('click', function () { closeReview(); });
    $('review').addEventListener('cancel', function (e) { e.preventDefault(); closeReview(); });
    document.addEventListener('keydown', reviewKeys);
    $('handout-layout').addEventListener('change', function () {
      invalidateReview();
      preview();
      if (needsQr(selected(), $('handout-layout').value)) loadQr().catch(function () { /* text still prints */ });
    });
    $('handout-print').addEventListener('click', printHandout);
    $('handout-share').addEventListener('click', shareHandout);
    $('handout-clear').addEventListener('click', clearHandout);

    // The browser's own Print (not the handout) should print every match, not
    // just the cards drawn so far.
    window.addEventListener('beforeprint', function () {
      if (document.body.classList.contains('print-handout')) return;
      if (!$('handout')) return;
      if ($('review') && $('review').hasAttribute('open')) {
        var chosen = selected();
        buildHandout(chosen, null, ctx.isSensitive() || chosen.some(sensitiveListing));
        document.body.classList.add('print-handout');
        return;
      }
      var items = getPrintItems();
      if (ctx.isSensitive() || items.some(sensitiveListing)) {
        // Use a separate print tree. Notes, suggestions and the page heading can
        // also identify a program even when the card itself is hidden.
        buildHandout(items, null, true);
        document.body.classList.add('print-handout');
        return;
      }
      appendRest();
    });

    window.addEventListener('afterprint', function () {
      if (titleBeforePrint !== null && document.title === 'Contacts') document.title = titleBeforePrint;
      titleBeforePrint = null;
      document.body.classList.remove('print-handout');
      if ($('handout')) setChildren($('handout'), []);
    });
  }

  return {
    has: has,
    size: size,
    selected: selected,
    migrate: migrate,
    toggleHandout: toggleHandout,
    renderHandoutBar: renderHandoutBar,
    invalidateReview: invalidateReview,
    closeReview: closeReview,
    buildHandout: buildHandout,
    onReset: onReset,
    wireEvents: wireEvents,
  };
}
