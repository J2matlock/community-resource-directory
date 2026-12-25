// "Leave this site" quick exit, shown on domestic-violence searches, listings
// and safety answers. Pressing the button, or Esc twice, swaps this page for a
// weather page in the same tab and replaces it in the tab's history, so Back
// doesn't come straight here. It can't erase history from earlier pages; the
// Learn answer "How can I use this site safely?" explains that honestly.
// Removal is limited to public directory storage in this browser.

(function () {
  'use strict';

  // The regional template supplies the referral anchor on both pages.
  // The HTML referrer policy also protects this link without JavaScript.
  var referral = window.document && document.querySelector('.fallback a[href^="https://"]');
  if (referral) referral.rel = 'noopener noreferrer';

  var EXIT_TO = 'https://www.weather.gov/';
  var button = null;
  var lastEsc = 0;
  var shownAt = 0; // Esc twice keeps working briefly after the button hides (the first Esc may clear a search)

  // Kept local so neither a missing dictionary nor a stalled listings request
  // can prevent urgent guidance. Kinds match the richer notes in words.json.
  function detectInput(text) {
    var q = String(text || '').toLowerCase().replace(/['’]/g, '');
    if (q.normalize) q = q.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    q = q.replace(/[^a-z0-9]+/g, ' ');
    var notes = [];
    function add(kind, message, lang) { notes.push({ kind: kind, text: message, lang: lang || 'en' }); }
    if (/\b(overdos(e[ds]?|ing)|od|narcan|narcon|naloxone|naloxbox|too many pills|took too many|swallowed pills)\b/.test(q)) {
      add('overdose', 'For a suspected overdose, call 911 now.');
    }
    if (/\b(quiero morir|no quiero vivir|suicidio)\b/.test(q)) {
      add('crisis', 'Hay ayuda para ti. Llama al 988 y oprime 2 para hablar en español, o envía AYUDA al 741741. Si estás en peligro inmediato, llama al 911.', 'es');
    } else if (/\b(suicid(e|al)|crisis|self ?harm(ing)?|(kill(ing)?|hurt(ing)?|harm(ing)?|cut(ting)?) my ?self|end my life|want to die|(dont|do not) want to live|no reason to live)\b/.test(q)) {
      add('crisis', 'Call 988 or text 988 any time. You can also text HOME to 741741. In immediate danger, call 911.');
    }
    var child = /\b(child (abuse|neglect|protective|exploitation)|(abused|neglected) child|cps|report neglect|maltreatment|(hurts?|hurting|hits?|hitting) (my |our |the |a |their |his |her )?(child|kids?))\b/g;
    var elder = /\b((elder|adult) (abuse|neglect|exploitation|protective)|abuse of an adult|vulnerable adult|aps|financial exploitation|self neglect)\b/g;
    if (q.match(child)) add('child-abuse', 'To report child abuse or neglect in New York, call 1-800-342-3720. In immediate danger, call 911.');
    if (q.match(elder)) add('elder-abuse', 'Call your county Adult Protective Services office for help. In immediate danger, call 911.');
    // Do not count "child abuse" alone as partner abuse.
    var rest = q.replace(child, ' ').replace(elder, ' ');
    if (/\b(me (pega|golpea|maltrata|amenaza)|tengo miedo|controla mi telefono|violencia)\b/.test(rest)) {
      add('dv', 'No es tu culpa. Si estás en peligro ahora, llama al 911. Si es seguro, llama a cualquier hora al (518) 793-9496 en Warren y Washington o al (518) 584-8188 en Saratoga, o envía START al 88788.', 'es');
    } else if (/\b(safety plan(ning)?|abus(e[dr]?|ive|ing)|domestic|dv|ipv|intimate partner|violen(ce|t)|stalk(er|ing)|rape[ds]?|sexual (assault|exploitation)|batter(ed|er)|traffick(ed|ing)|strangled|choked|threat(en(ed|s)?)?|restraining order|order of protection|protective order|wellspring|safe house|not safe|unsafe|afraid (of|to go home)|scared of|leave my (partner|wife|husband)|jealous partner|controlling|coercion|coercive control|keeps hitting)\b/.test(rest)
      || /\b((beats?|hits?|hitting|hurts?|slapped|slaps|chokes|pushed|punched|kicks|kicked) me|(checks?|tracks?|controls?|monitors?) (my |the |our |his |her |their )?(phone|money))\b/.test(rest)) {
      add('dv', 'Not safe at home? Call a 24-hour domestic violence hotline: Warren & Washington (518) 793-9496, Saratoga (518) 584-8188. You don\'t have to give your name. In danger right now, call 911.');
    }
    var isSafety = notes.some(function (n) {
      return n.kind === 'dv' || n.kind === 'child-abuse' || n.kind === 'elder-abuse';
    });
    return { safety: isSafety, urgentNotes: notes };
  }

  var leaving = false;
  function leave() {
    if (leaving) return;
    leaving = true;
    try {
      for (var i = sessionStorage.length - 1; i >= 0; i--) {
        var k = sessionStorage.key(i);
        if (publicKey(k)) sessionStorage.removeItem(k);
      }
    } catch (err) { /* private mode or blocked storage */ }
    document.title = 'Weather';
    document.body.textContent = '';
    document.body.className = '';
    var cover = document.createElement('div');
    cover.className = 'quick-exit-cover';
    document.body.appendChild(cover);
    window.location.replace(EXIT_TO);
  }

  function ensureButton() {
    if (button) return button;
    button = document.createElement('a');
    button.href = EXIT_TO;
    button.rel = 'noopener noreferrer';
    button.id = 'quick-exit';
    button.className = 'quick-exit';
    button.textContent = 'Leave this site';
    var hint = document.createElement('span');
    hint.className = 'visually-hidden';
    hint.textContent = ' (opens a weather page; or press Escape twice)';
    button.appendChild(hint);
    button.hidden = true;
    button.addEventListener('click', function (e) { e.preventDefault(); leave(); });
    // First in keyboard order, so it is one Tab away; it is drawn fixed on screen.
    document.body.insertBefore(button, document.body.firstChild);
    return button;
  }

  function show(on) {
    if (leaving) return;
    ensureButton().hidden = !on;
    if (on) shownAt = Date.now();
    document.body.classList.toggle('has-quick-exit', !!on);
  }

  window.addEventListener('keydown', function (e) {
    if (e.repeat) return;
    if (e.key !== 'Escape') return;
    var now = Date.now();
    // Capture before Escape dismisses Review, even if the page itself is neutral.
    if (document.querySelector('#review[open] #review-exit:not([hidden])') || (button && !button.hidden)) shownAt = now;
    if (!shownAt || now - shownAt > 10000) return;
    if (lastEsc && now - lastEsc < 1500) leave();
    lastEsc = now;
  }, true);

  window.addEventListener('pageshow', function (e) {
    if (!e.persisted || leaving) return;
    lastEsc = shownAt = 0;
    var sensitive = button && !button.hidden;
    if (button) show(false);
    window.dispatchEvent(new CustomEvent('sadk-reset', { detail: { sensitive: sensitive } }));
  });

  function publicKey(k) {
    return /^(handout-ids|last-list|from-list)$|^scroll:|^sadk-(?!(admin|draft)([-:]|$))/.test(k);
  }

  var channel;
  var channelError;
  try {
    if (window.BroadcastChannel) {
      channel = new BroadcastChannel('sadk-safety');
      channel.onmessage = function (e) { if (e.data === 'forget') clean(true); };
    }
  } catch (err) { channelError = err; }

  function clean(remote) {
    var cleared = [];
    var errors = [];
    function failure(label, err) { errors.push(label + ': ' + ((err && err.message) || String(err))); }
    function attempt(label, fn) {
      return Promise.resolve().then(fn).catch(function (err) { failure(label, err); });
    }
    window.sadkOfflineDisabled = true;
    ['sessionStorage', 'localStorage'].forEach(function (name) {
      try {
        var store = window[name];
        for (var i = store.length - 1; i >= 0; i--) {
          var k = store.key(i);
          if (!publicKey(k)) continue;
          try { store.removeItem(k); cleared.push(name); } catch (err) { failure(name, err); }
        }
      } catch (err) { failure(name, err); }
    });
    try { sessionStorage.setItem('sadk-skip-sw', '1'); } catch (err) { failure('Offline setting', err); }
    window.dispatchEvent(new CustomEvent('sadk-forget'));
    var jobs = [];
    if (!remote) {
      if (!channel) failure('Other tabs', channelError || 'unavailable');
      else try { channel.postMessage('forget'); } catch (err) { failure('Other tabs', err); }
      jobs.push(attempt('Offline worker', function () {
        var sw = navigator.serviceWorker;
        if (!sw) return;
        return sw.getRegistrations().then(function (regs) {
          return Promise.all(regs.map(function (r) {
            if (r.scope !== location.origin + '/') return;
            var workers = [r.active, r.waiting, r.installing].filter(Boolean);
            if (!workers.length || !workers.every(function (w) { return w.scriptURL === location.origin + '/sw.js'; })) return;
            workers.forEach(function (w) {
              try { w.postMessage('sadk-forget'); } catch (err) { failure('Open tabs', err); }
            });
            return r.unregister().then(function (ok) {
              if (!ok) throw new Error('Could not unregister');
              cleared.push('Offline worker');
            });
          }));
        });
      }));
      jobs.push(attempt('Offline copies', function () {
        if (!window.caches) return;
        return caches.keys().then(function (keys) {
          return Promise.all(keys.filter(function (k) { return k.indexOf('sadk-') === 0 || k.indexOf('adk-help-') === 0; }).map(function (k) {
            return attempt('Offline copy', function () {
              return caches.delete(k).then(function (ok) { if (ok) cleared.push('Offline copy'); });
            });
          }));
        });
      }));
    }
    return Promise.all(jobs).then(function () {
      return { ok: !errors.length, partial: !!errors.length && !!cleared.length, cleared: cleared, errors: errors };
    });
  }

  function forgetThisDevice() { return clean(false); }
  window.SADKSafety = { detectInput: detectInput, show: show, leave: leave, forgetThisDevice: forgetThisDevice };

  if (window.document && typeof location !== 'undefined' && document.body) {
    try {
      var path = location.pathname || '';
      if (/^\/emergency(?:\.html)?$/.test(path)) {
        show(true);
      } else if (/^\/request(?:\.html)?$/.test(path)) {
        var reqId = new URLSearchParams(location.search || '').get('id') || '';
        if (/^h-/.test(reqId)) show(true);
      }
    } catch (err) { /* ignore malformed URL */ }
  }
})();
