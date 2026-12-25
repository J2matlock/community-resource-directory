import { visibleText } from './safe-fetch.mjs';

// These phrases describe an interstitial. Merely loading a CAPTCHA widget on
// an otherwise readable contact form does not mean the whole page is blocked.
const challenge = /\b(?:just a moment|checking (?:your |the )?browser|checking if the site connection is secure|(?:verif(?:y|ying)|confirm|checking) (?:(?:that|whether|if) )?you(?: are|['’]re) (?:a )?(?:human|not a (?:robot|bot))|are you a (?:robot|human)|human verification|robot check|attention required|access denied|request (?:unsuccessful|blocked)|ddos protection|bot (?:detection|verification)|press (?:and|&) hold|security (?:check|verification) (?:required|in progress)|enable javascript and cookies to continue|captcha|rate limit exceeded)\b/i;
const challengeMarkup = /(?:\/cdn-cgi\/challenge-platform\/|_cf_chl_|cf-browser-verification|id=["']challenge-(?:form|running)["']|captcha-delivery\.com\/captcha\/|_Incapsula_Resource\?SWJIYLWA)/i;
const missing = /\b(?:404|410 gone|not found|broken link)\b|^(?:error|oops|sorry)\b/i;
const missingBody = /\b(?:(?:page|resource|file|url|link|content|document|site)\b.{0,90}?\b(?:(?:not|cannot|can't|couldn't) (?:be )?found|does(?:n't| not) exist|is(?:n't| not) (?:available|here)|no longer (?:exists?|available|here)|(?:been |was |is )?(?:removed|deleted|moved)|is broken|missing|unavailable)|(?:can(?:not|'t)|could(?:n't| not)|unable to) (?:seem to )?(?:find|locate) (?:that|this|the|your|what)|nothing (?:was )?found|not found on this server|there(?:'s| is) nothing here)\b/i;
const parking = /\b(?:(?:this |the )?domain(?: name)? (?:is |has been |may be |could be |might be )?(?:available (?:for (?:sale|purchase)|to buy)|for sale|parked|expired|has expired)|(?:buy|purchase|acquire) (?:this|the) domain|(?:parked|parking) (?:domain|page|courtesy of|provided by)|domain parking|this (?:web ?site|page) is (?:parked|for sale)|[a-z0-9.-]{1,253}\.[a-z]{2,63} (?:is|may be) for sale)\b/i;

function getHeader(headers, key) {
  if (typeof headers?.get === 'function') return headers.get(key);
  return Object.entries(headers || {}).find(([name]) => name.toLowerCase() === key)?.[1];
}

export function looksLikeChallenge(title = '', text = '', headers) {
  return /challenge/i.test(getHeader(headers, 'cf-mitigated'))
    || ['x-datadome', 'x-sucuri-block', 'x-captcha', 'x-akamai-challenge', 'x-bot-challenge']
      .some(key => Boolean(getHeader(headers, key)))
    || challenge.test(title) || challenge.test(text);
}

const host = url => url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
const path = url => url.pathname.replace(/\/index\.(?:html?|php|aspx?)$/i, '/').replace(/\/+$/, '');
const home = url => /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?(?:\/(?:home|homepage|index)(?:\.(?:html?|php|aspx?))?)?$/i.test(path(url));

function redirectKind(originalUrl, finalUrl, chain) {
  if (!originalUrl || !finalUrl || !URL.canParse(originalUrl) || !URL.canParse(finalUrl)) return;
  const start = new URL(originalUrl), end = new URL(finalUrl);
  if (host(start) !== host(end) || chain.some(hop => {
    const to = hop?.to ?? hop;
    return URL.canParse(to, start) && host(new URL(to, start)) !== host(start);
  })) return 'domain_change';
  if (start.href === end.href) return;
  if (!home(start) && home(end)) return 'redirect_to_home';
  if (path(start) !== path(end) || start.search !== end.search || start.port !== end.port ||
      (start.protocol === 'https:' && end.protocol !== 'https:')) return 'moved_page';
}

// No network or state. A 2xx is necessary but not sufficient for extraction.
// Titles and headings need corroborating copy to avoid classifying an article
// about missing pages as a missing page itself.
export function classifyPage({ status, finalUrl, originalUrl, chain = [], contentType, body = '',
  text, title, headers } = {}) {
  if ([401, 403, 429].includes(status) || looksLikeChallenge(title, text, headers)) return { kind: 'blocked' };
  if (status === 304) return { kind: 'not_modified' };
  if ([404, 410].includes(status)) return { kind: 'dead_link' };
  const type = String(contentType || getHeader(headers, 'content-type') || '').split(';')[0].trim().toLowerCase();
  const readable = !type || /^(?:text\/(?:html|plain)|application\/xhtml\+xml)$/.test(type);
  // A download endpoint may return an HTML error under its usual MIME type.
  const html = readable || /^\s*<(?:!doctype html|html|head|title|body|h1|p)\b/i.test(body) ? String(body) : '';
  const titleTag = /<title\b[^>]*>([\s\S]{0,4096}?)<\/title\s*>/i;
  const heading = title || visibleText(html.match(titleTag)?.[1] || '');
  const copy = String(text ?? visibleText(html.replace(titleTag, ' ')))
    .replace(/[’]|&(?:rsquo|#39|apos);/gi, "'").replace(/\s+/g, ' ').trim();
  if (looksLikeChallenge(heading, copy) || challengeMarkup.test(html)) return { kind: 'blocked' };
  if (!(status >= 200 && status < 300)) return { kind: 'http_error' };
  if (parking.test(heading) || parking.test(copy) || /\bis parked (?:free|with|by|at)\b/i.test(copy) ||
      /(?:sedoparking\.com|parkingcrew\.net|parked-content\.godaddy\.com|domainmarket\.com\/buy|afternic\.com\/forsale)/i.test(html) ||
      (/\brelated searches\b/i.test(copy) && /\b(?:sponsored listings|advertis(?:ing|ements)|sponsored links|domain owner)\b/i.test(copy))) {
    return { kind: 'parked_domain' };
  }
  if (missingBody.test(copy)) {
    const errorLabel = label => missing.test(label) || missingBody.test(label.replace(/’/g, "'"));
    if (errorLabel(heading)) return { kind: 'soft_404' };
    for (const [, label] of html.matchAll(/<h[1-3]\b[^>]*>([\s\S]{0,2048}?)<\/h[1-3]\s*>/gi)) {
      if (errorLabel(visibleText(label))) return { kind: 'soft_404' };
    }
  }
  const redirected = redirectKind(originalUrl, finalUrl, chain);
  if (redirected) return { kind: redirected };
  if (!readable || /^%PDF-/.test(html)) return { kind: 'unsupported_content' };
  if (!copy || /^(?:(?:please |you (?:must|need to) )?enable javascript(?:\b.*)?|javascript (?:is )?(?:required|disabled)\b.*|loading[ .…]*)$/i.test(copy)) {
    return { kind: 'empty_or_js_only' };
  }
  return { kind: 'healthy' };
}
