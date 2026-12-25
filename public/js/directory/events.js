// Upcoming local events banner with expiry re-checks.

import { $, el, hidden, setChildren } from './dom.js';
import { safeWebsite, websiteLabel } from './format.js';
import { sharedListIds } from './url-state.js';

export function eventItem(event) {
  var start = new Date(event.starts_at * 1000);
  var end = new Date(event.ends_at * 1000);
  var time = { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  var when = start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
    + ' \u00b7 ' + start.toLocaleTimeString('en-US', time);
  if (event.ends_at > event.starts_at) {
    when += ' \u2013 ' + (end.toDateString() === start.toDateString() ? '' : end.toLocaleDateString('en-US') + ' ')
      + end.toLocaleTimeString('en-US', time);
  }
  var href = /^https:\/\/[^/\s]/i.test(event.url) && !/[\s\\]/.test(event.url) && safeWebsite(event.url);
  var link = href
    ? el('a', { href: href, rel: 'noopener noreferrer nofollow' }, websiteLabel(href), hidden(' for ' + event.title))
    : null;
  return el('li', {}, el('strong', {}, event.title), el('br'),
    el('time', { datetime: start.toISOString() }, when),
    event.county ? ' \u00b7 ' + event.county : '', event.location_text ? ' \u00b7 ' + event.location_text : '',
    link ? [' \u00b7 ', link] : null,
    typeof event.summary === 'string' && event.summary.trim() ? el('p', {}, event.summary.trim()) : null);
}

// The public API returns only approved, published events. Check expiry
// again for offline copies and pages that stay open across an event.
export function createEventsController(ctx) {
  var eventsDismissed = false;
  var expiryTimer;

  function renderEvents() {
    var box = $('local-events');
    var data = ctx.getData();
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
      $('result-status').focus();
    });
    setChildren(box, [
      el('div', { class: 'events-head' }, el('h2', { id: 'events-title' }, 'Upcoming local events'), dismiss),
      el('ul', {}, events.slice(0, 2).map(eventItem)),
      events.length > 2 ? el('details', {}, el('summary', {}, 'More events (' + (events.length - 2) + ')'),
        el('ul', {}, events.slice(2).map(eventItem))) : null,
    ]);
    expiryTimer = setTimeout(renderEvents, Math.min(expiry - now, 2147483647));
  }

  return { renderEvents: renderEvents };
}
