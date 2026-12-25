// Legacy public aliases for older sensitive links. Prefer the API public_id.
window.SADKNeutralId = function (id) {
  if (/^h-[a-z0-9]+$/.test(id)) return id;
  var h = 0x811c9dc5;
  for (var i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 'h-' + h.toString(36);
};

// On phones the main menu is one row you can swipe. Show the current page's
// item without making the whole page jump.
(function () {
  var cur = document.querySelector('.site-nav [aria-current="page"]');
  var row = cur && cur.closest('ul');
  if (row && row.scrollWidth > row.clientWidth) {
    row.scrollLeft = cur.offsetLeft - (row.clientWidth - cur.offsetWidth) / 2;
  }
})();

// Save a copy of the public directory on this device, so it opens and searches
// with a weak or no signal (see /sw.js; never the admin panel). Started a few
// seconds after the page has loaded, so saving the copy never slows the first
// visit down on a weak signal.
(function () {
  // Other pages may still have a delayed registration pending during cleanup.
  try {
    if (window.BroadcastChannel) {
      var channel = new BroadcastChannel('sadk-safety');
      channel.onmessage = function (e) {
        if (e.data !== 'forget') return;
        if (window.SADKSafety) return; // its listener also resets the open page
        window.sadkOfflineDisabled = true;
        // A tab may have left the directory for About or another public page.
        try {
          for (var i = sessionStorage.length - 1; i >= 0; i--) {
            var key = sessionStorage.key(i);
            if (/^(handout-ids|last-list|from-list)$|^scroll:|^sadk-(?!(admin|draft)([-:]|$))/.test(key)) sessionStorage.removeItem(key);
          }
          sessionStorage.setItem('sadk-skip-sw', '1');
        } catch (err) { /* in-memory flag remains */ }
      };
    }
  } catch (err) { /* storage may be disabled */ }
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) return;
  function registerOffline() {
    setTimeout(function () {
      if (window.sadkOfflineDisabled) return;
      try { if (sessionStorage.getItem('sadk-skip-sw')) return; } catch (err) { return; }
      navigator.serviceWorker.register('/sw.js').catch(function () { /* optional; the site works without it */ });
    }, navigator.serviceWorker.controller ? 0 : 3000);
  }
  if (document.readyState === 'complete') registerOffline();
  else window.addEventListener('load', registerOffline);
})();
