// On the "paused" page: remove this site's offline copy from the device, so an
// old saved directory doesn't keep showing while the site is paused.
(function () {
  'use strict';
  if (window.caches) {
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf('sadk-') === 0 || k.indexOf('adk-help-') === 0; })
        .map(function (k) { return caches.delete(k); }));
    }).catch(function () { /* browser storage unavailable */ });
  }
  if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
    navigator.serviceWorker.getRegistrations().then(function (regs) {
      return Promise.all(regs.map(function (r) {
        var worker = r.installing || r.waiting || r.active;
        if (r.scope === location.origin + '/' && worker && worker.scriptURL === location.origin + '/sw.js') return r.unregister();
      }));
    }).catch(function () { /* browser storage unavailable */ });
  }
})();
