import { isDonationUrl, isHttpUrl, isRestrictedListing } from '../../src/lib/listing-rules.js';
import { classifyPage } from './classify-page.mjs';
import { activeListing } from './content-inventory.mjs';
import { changedSignals, conditionalHeaders, pageFingerprint, previousBaselines } from './content-monitor.mjs';
import { normalizeName, normalizePhone, safeRecord } from './dedup-and-score.mjs';
import { safeFetch, normalizeTextForHash, visibleText } from './safe-fetch.mjs';
import { extractOrganizationClaims, sameHours, schedulePrefix } from './structured-data.mjs';

function upgradeTarget(raw) {
  if (!/^http:\/\/[^/]/.test(raw) || raw.length >= 500 || /[\s\\]/.test(raw) || isDonationUrl(raw)) return;
  if (new URL(raw).port || /^http:\/\/(?:\[[^\]]+\]|[^/?#:]+):/i.test(raw)) return;
  return raw.replace(/^http:/, 'https:');
}

const phonePattern = /(?:tel:)?(?<!\d)(?:\+?1[ .-]?)?\(?[2-9]\d\d\)?[ .-]?\d{3}[ .-]?\d{4}\b/gi;
const nonPublic = /\b(?:fax|facsimile|tty|tdd|text only|direct(?:[ -](?:line|dial|contact|phone))?|cell(?:ular)?|mobile phone|staff|director|coordinator|manager|supervisor|president|counselor|specialist|employee|physician|dr|mr|mrs|ms|personal|extension|ext)\b/i;
const mainLabel = /\b(?:main(?: (?:office|phone|line|number))?|switchboard|reception|front desk|general (?:inquiries|information)|appointments?|admissions?|intake)\b/i;
const phoneLabel = /\b(?:phone|tel(?:ephone)?|call|contact us|office|hotline|help ?line)\b/i;
const person = /\b[A-Z][a-z]{1,24}\s+[A-Z][a-z]{1,24}(?:,\s*[A-Z.]+)?\s*[:–—-]?\s*$/;
// A trailing label belongs to this number only if it ends the phrase. In
// "Phone: ..., Fax: ..." the fax label belongs to the next number.
const privateSuffix = /^\s*(?:\(\s*|[-–—,]\s*|for )?(?:fax|facsimile|tty|tdd|direct(?: line)?|staff|director|cell)(?: only)?\b\s*(?:\)|(?=$|[.,;!?]))/i;

const stripped = html => html.replace(/<!--[\s\S]*?-->|<(script|style|noscript|template|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
const blocks = html => visibleText(html.replace(/<\/?(?:p|address|h[1-6]|div|tr|li|section|br|hr|dt|dd)\b[^>]*>|\r?\n/gi, ' | '))
  .replace(/(?:\s*\|\s*)+/g, ' | ').replace(/&(?:ndash|#8211);/gi, '–').replace(/&(?:mdash|#8212);/gi, '—')
  .replace(/&(?:rsquo|apos|#39);|’/gi, "'").trim();
const href = tag => tag.match(/(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i)?.slice(1).find(Boolean)?.replace(/&amp;/gi, '&');

function contactPhone(html, structured, listing) {
  const candidates = new Map(), excluded = new Set([normalizePhone(listing.fax)]);
  const orgNames = [listing.name, listing.organization].map(normalizeName).filter(Boolean);
  const namedContact = label => {
    const name = label.replace(/\b(?:contact|telephone|phone|tel|call|number|office)\b[ :.-]*/gi, '').trim();
    return person.test(name) && !orgNames.includes(normalizeName(name)) && !mainLabel.test(name);
  };
  // Keep the surrounding labels on tel links. An unlabeled "call" link
  // inside a staff or fax block must not become an organization telephone.
  const text = blocks(html.replace(/<a\b([^<>]*)>([\s\S]*?)<\/a\s*>/gi, (raw, tag, inner) => {
    const url = href(tag);
    if (!/^tel:/i.test(url)) return raw;
    const phone = normalizePhone(url.split(/[;?]/)[0]);
    if (!phone) return raw;
    const label = tag.match(/\b(?:aria-label|title)\s*=\s*["']([^"']+)["']/i)?.[1] || '';
    const caption = label + ' ' + visibleText(inner);
    const numbers = [...caption.matchAll(phonePattern)].map(m => normalizePhone(m[0]));
    if (numbers.some(n => n !== phone)) {
      for (const n of [phone, ...numbers]) excluded.add(n);
      return ' ';
    }
    return ' ' + caption.replace(phonePattern, '') + ' tel:' + phone + ' ';
  }));
  const lines = text.split(/\s*\|\s*/);
  for (const [i, line] of lines.entries()) {
    let last = 0;
    for (const match of line.matchAll(phonePattern)) {
      const value = normalizePhone(match[0]);
      const before = line.slice(Math.max(last, match.index - 96), match.index).split(/[;!?]|\.\s+(?=[A-Z])/).at(-1).trim();
      last = match.index + match[0].length;
      const suffix = line.slice(last, last + 65).match(privateSuffix)?.[0];
      if (suffix) last += suffix.length;
      const prior = lines[i - 1]?.slice(-70).trim() || '';
      const label = before || prior;
      const main = mainLabel.test(label);
      const publicPhone = main || phoneLabel.test(label);
      if (nonPublic.test(label) || (!main && namedContact(label)) ||
          (!main && !/\d{3}/.test(prior) && (nonPublic.test(prior) || namedContact(prior))) ||
          suffix ||
          !safeRecord({ context: label })) {
        excluded.add(value);
        continue;
      }
      if (!value || (!publicPhone && !/^tel:/i.test(match[0]) && !/^\s*$/.test(before))) continue;
      candidates.set(value, Math.max(candidates.get(value) || 0, main ? 3 : publicPhone || /^tel:/i.test(match[0]) ? 2 : 1));
    }
  }
  if (structured) candidates.set(structured, Math.max(candidates.get(structured) || 0, 3));
  for (const phone of excluded) candidates.delete(phone);
  let best = 0;
  for (const rank of candidates.values()) best = Math.max(best, rank);
  const winners = [...candidates.keys()].filter(k => candidates.get(k) === best);
  if (winners.length === 1) return winners[0];
}

function visibleHours(text, hoursPage) {
  const label = /\b(?:opening |office |business |service )?hours(?: of operation)?\s*(?:[:–—|-]\s*)*/gi;
  const schedules = [];
  for (const match of text.matchAll(label)) {
    const start = match.index + match[0].length;
    const parsed = schedulePrefix(text.slice(start, start + 1024));
    if (!parsed || !/^(?:$|\s*[|;.!?]|\s+(?:phone|contact|walk[ -]?ins?|wait[ -]?list|call|fax)\b)/i.test(parsed.rest)) continue;
    if (/^[\s;|,.]*(?:by appointment|except|excluding|hours vary|holidays?|closed for)\b/i.test(parsed.rest) ||
        !safeRecord({ context: text.slice(match.index, start + parsed.hours.length + 80) })) continue;
    schedules.push(parsed.hours);
  }
  if (schedules.length && schedules.every(s => sameHours(s, schedules[0]))) return schedules[0];
  if (!schedules.length && hoursPage) {
    const parsed = schedulePrefix(text.replace(/^[\s|]*/, ''));
    if (parsed && /^[\s|.;]*$/.test(parsed.rest) && safeRecord({ context: text })) return parsed.hours;
  }
}

function contacts(listing, body, url) {
  const html = stripped(body), text = blocks(html);
  const claims = extractOrganizationClaims(body, listing);
  const hours = visibleHours(text, /\bhours\b/i.test(new URL(url).pathname));
  return { text, phone: contactPhone(html, claims.phone, listing),
    hours: hours && claims.hours && !sameHours(hours, claims.hours) ? undefined : hours || claims.hours };
}

function accessChanges(listing, text) {
  const fields = {};
  const intake = Array.isArray(listing.intake_method) ? listing.intake_method : [];
  const appointment = /\b(?:by appointment only|appointments? (?:are )?(?:required|only))\b/i.test(text);
  const denied = /\b(?:no (?:longer (?:accepting )?)?walk[ -]?ins?|(?:not accepting|do not accept) walk[ -]?ins?|walk[ -]?ins? (?:are )?(?:not|no longer) (?:accepted|allowed|available|welcome))\b/i.test(text);
  const walk = /\bwalk[ -]?ins? (?:are )?(?:welcome|accepted|available|only)\b/i.test(text);
  if ((appointment || denied) && intake.includes('walk_in')) {
    fields.intake_method = intake.filter(x => x !== 'walk_in');
  } else if (walk && !appointment && !denied && !intake.includes('walk_in')) {
    fields.intake_method = [...intake.filter(x => x !== 'appointment_only'), 'walk_in'];
  }

  const sentences = text.split(/[|;.!\n]/).map(s => s.slice(s.lastIndexOf('?') + 1).trim()).filter(Boolean);
  const negative = /\b(?:(?:no longer|not|isn't|aren't|cannot|can't|unable to|stopped|no longer able to) (?:currently |now |able to )?(?:accept(?:ing)?|tak(?:e|ing)) (?:any )?new (?:patients|clients)|(?:closed to|no) new (?:patients|clients)|new (?:patients|clients) (?:are )?(?:not|no longer) (?:being )?accepted)\b/i;
  const waiting = /\bwait(?:ing)?[ -]?list\b/i;
  const noList = /\b(?:no(?: current)?|without|no longer|not (?:have|on)|don't have|isn't) (?:a |an |the )?wait(?:ing)?[ -]?list\b|\bwait(?:ing)?[ -]?list (?:is )?(?:closed|not available)\b/i;
  const wait = sentences.some(s => waiting.test(s) && !noList.test(s) &&
    (/^(?:(?:we (?:currently )?have|there is|currently on|now on) (?:a |the )?|current(?:ly)? )?wait(?:ing)?[ -]?list(?: only|: (?:yes|open))?$/i.test(s) ||
     /\b(?:new (?:patients|clients)|intake|appointments?|join (?:our|the) wait(?:ing)?[ -]?list)\b/i.test(s)));
  const positive = sentences.some(s => {
    const claim = s.replace(noList, '');
    return /\b(?:accepting|taking) new (?:patients|clients)\b/i.test(claim) && !waiting.test(claim) &&
      !/\b(?:if|whether|only|except|unless|limited|select|when|soon|may|might|will|begin|resume|check|ask|not|no longer|isn't|aren't|paused|stopped|previously|subject to|by referral|temporarily closed)\b/i.test(claim);
  });
  const status = sentences.some(s => negative.test(s)) ? 'not_accepting' : wait ? 'waitlist' : positive ? 'accepting' : '';
  if (status && status !== listing.accepting_status) fields.accepting_status = status;
  return fields;
}

function serviceInterruption(text) {
  const signal = /\b(?:permanently closed|temporarily closed|no longer operating|(?:program|service|clinic) (?:has |was |is )?(?:ended|closed|discontinued|suspended)|(?:services|operations) (?:are |were |have been )?(?:temporarily )?(?:discontinued|suspended)|ceased operations|discontinued)\b/gi;
  const days = /(?:mon|tue(?:s)?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:days?)?|weekends?|holidays?/i;
  for (const match of text.matchAll(signal)) {
    const before = text.slice(Math.max(0, match.index - 65), match.index);
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 65);
    if (/\b(?:not|never|isn't|aren't|wasn't|no longer|hasn't|haven't|not been|not yet|not being|not be|not currently)\s*$/i.test(before)) continue;
    if (/\b(?:parking|road|traffic|restriction|entrance|lane|lot|registration|website|menu|newsletter|bulletin|publication|mailing list|podcast|blog|phone(?: number)?|telephone|fax|number|line|extension|ext)\b[^.;|]*$/i.test(before)) continue;
    if (/^\s*(?:of\s+|for\s+|the\s+|this\s+|our\s+|old\s+|previous\s+)?(?:newsletter|bulletin|publication|mailing list|podcast|blog|phone(?: number)?|telephone|fax|number|line|extension|disconnected)\b/i.test(after)) continue;
    if (/\bclosed\b/i.test(match[0]) && !/\bpermanently closed\b/i.test(match[0]) &&
        (new RegExp(`^\\s*(?:on\\s+|every\\s+|for\\s+|during\\s+|the\\s+)?(?:${days.source})\\b`, 'i').test(after) ||
         new RegExp(`(?:^|[.;|]\\s*)(?:${days.source})\\s*[:–—-]?\\s*(?:(?:program|service|clinic)\\s+(?:is\\s+|are\\s+)?)?$`, 'i').test(before))) {
      continue;
    }
    return match[0].toLowerCase();
  }
}

function relatedLinks(body, base) {
  const urls = new Set();
  const origin = new URL(base).origin;
  const contactPage = /\b(?:contact(?: us)?|hours|locations?|appointments?)\b/i;
  for (const [, tag, inner] of stripped(body).matchAll(/<a\b([^<>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const raw = href(tag);
    if (!raw || raw.length > 500 || raw.startsWith('#') || (!contactPage.test(raw) && !contactPage.test(visibleText(inner))) ||
        !URL.canParse(raw, base)) continue;
    const url = new URL(raw, base);
    url.hash = '';
    if (url.origin !== origin || url.href === base || url.href.length > 500 ||
        !isHttpUrl(url.href) || !safeRecord({ url: url.href }) || isDonationUrl(url.href)) continue;
    urls.add(url.href);
    if (urls.size === 2) break;
  }
  return urls;
}

async function check(listing, page, load, previous) {
  const { id, website } = listing;
  const restricted = isRestrictedListing(listing);
  const original = new URL(website);
  const observed_at = new Date().toISOString();
  const observation = { source_kind: 'website', url: restricted ? original.origin : website, http_status: 0,
    final_url: '', verified_live: false, content_hash: '' };
  if (!restricted) observation.listing_id = id;
  const proposals = [];
  const result = { observation, proposals };
  if (!page) {
    observation.error_note = 'Website could not be checked.';
    return result;
  }
  const { status, finalUrl, contentHash, chain } = page;
  const { kind } = classifyPage({ ...page, originalUrl: website });
  const fingerprint = kind === 'blocked' ? undefined : pageFingerprint(page, previous);
  const healthy = kind === 'healthy';
  Object.assign(observation, { http_status: status, final_url: restricted ? new URL(finalUrl).origin : finalUrl.length <= 500 ? finalUrl : '',
    content_hash: fingerprint?.content_hash || '', verified_live: healthy || (kind === 'not_modified' && Boolean(fingerprint)) });
  if (restricted) return result;
  const signals = healthy ? changedSignals(fingerprint, previous) : [];
  Object.assign(observation, fingerprint, { kind: signals.length ? 'content_changed' : kind, page_kind: kind,
    evidence_json: JSON.stringify({ observed_at, page_kind: kind, signals }) });
  function propose(proposal_type, summary, fields, evidence) {
    proposals.push({ listing_id: id, proposal_type, summary, fields,
      evidence_json: JSON.stringify({ observed_at, http_status: status, final_url: observation.final_url,
        content_hash: contentHash, ...evidence }) });
  }
  if (['domain_change', 'moved_page'].includes(kind) && observation.final_url && finalUrl !== original.href &&
      !isDonationUrl(finalUrl) && !isDonationUrl(website)) {
    propose('field_change', 'The page moved. Confirm the destination.', { website: finalUrl }, { signal: kind });
  }
  if (['dead_link', 'soft_404', 'parked_domain', 'redirect_to_home'].includes(kind)) {
    propose('closure_signal', 'The page may be gone. Check the link and service.', {}, { signal: kind });
  }
  // Redirect and link evidence above can prompt review. Only a healthy page
  // is a source of claims about a service or a candidate for an HTTPS probe.
  if (!healthy) return result;
  const landing = contacts(listing, page.body, finalUrl);
  landing.text = landing.text.replace(/\b(no longer|not|never|only|unable to|currently)\s*\|\s*/gi, '$1 ');
  const closure = serviceInterruption(landing.text);
  if (closure) {
    propose('closure_signal', 'Possible service interruption. Confirm with the organization.', {}, { signal: closure });
  }
  const claims = { phone: new Set(), hours: new Set() };
  const sources = [];
  if (!landing.phone || !landing.hours) {
    for (const url of relatedLinks(page.body, finalUrl)) {
      const subpage = await load(url, new URL(finalUrl).origin);
      if (!subpage || classifyPage({ ...subpage, originalUrl: url }).kind !== 'healthy') continue;
      const sub = contacts(listing, subpage.body, subpage.finalUrl);
      for (const key of Object.keys(claims)) {
        if (!landing[key] && sub[key]) {
          claims[key].add(sub[key]);
          if (!sources.includes(url)) sources.push(url);
        }
      }
    }
  }
  const fields = accessChanges(listing, landing.text);
  const phone = landing.phone || (claims.phone.size === 1 && [...claims.phone][0]);
  const hours = landing.hours || (claims.hours.size === 1 && [...claims.hours][0]);
  if (phone && phone !== normalizePhone(listing.phone)) fields.phone = phone;
  if (hours && !sameHours(hours, listing.hours)) fields.hours = hours;
  if (Object.keys(fields).length) {
    propose('field_change', 'Public contact or access information may have changed.', fields,
      { signals: Object.keys(fields), sources });
  }
  const target = upgradeTarget(website);
  if (target && normalizeTextForHash(page.body)) {
    const exact = new URL(target).href;
    if (chain.some(h => h.to !== exact)) return result;
    const secure = await load(exact);
    if (secure && !secure.chain.length && secure.finalUrl === exact && secure.contentHash === contentHash &&
        secure.semanticHash === page.semanticHash && classifyPage({ ...secure, originalUrl: exact }).kind === 'healthy') {
      propose('https_upgrade', 'The same page is available over HTTPS.',
        { website: { old_value: website, new_value: exact } },
        { http_status: secure.status, final_url: exact, content_hash: secure.contentHash, tls_verified: true, content_matched: true });
    }
  }
  return result;
}

export async function monitorWebsites(listings, options = {}) {
  const pending = listings.filter(l => activeListing(l) && isHttpUrl(l.website) && l.website.length <= 500);
  const baseline = previousBaselines(options.previous);
  const results = [];
  // Group siblings before scheduling, so a shared listing page is checked
  // once even if it would otherwise drop out of the bounded request cache.
  const groups = new Map();
  for (const [i, listing] of pending.entries()) {
    const key = new URL(listing.website).href.split('#')[0];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  // Share in-flight probes and common contact pages across workers. A page
  // fetched as a listing may have left the origin, so enforce the stricter
  // contact-page rule on cache hits as well as every new network hop.
  const cache = new Map();
  async function load(target, origin, prior) {
    const key = new URL(target).href.split('#')[0];
    const allowed = u => (!origin || u.origin === origin) && (!options.allowUrl || options.allowUrl(u));
    let request = cache.get(key);
    if (!request) {
      request = safeFetch(target, { ...options, ...conditionalHeaders(prior), allowUrl: allowed }).catch(error => {
        if (origin && error.code === 'UNSAFE_URL' && cache.get(key) === request) cache.delete(key);
        return null;
      });
    }
    cache.delete(key);
    cache.set(key, request);
    if (cache.size > 16) cache.delete(cache.keys().next().value);
    const page = await request;
    if (page && origin && (!allowed(new URL(page.finalUrl)) || page.chain.some(h => !allowed(new URL(h.to))))) return null;
    return page;
  }
  const queue = groups.values();
  async function worker() {
    for (const indices of queue) {
      const url = pending[indices[0]].website;
      const previous = indices.some(i => !isRestrictedListing(pending[i])) ? baseline(url) : undefined;
      const page = await load(url, undefined, previous);
      for (const i of indices) results[i] = await check(pending[i], page, load, previous);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return { observations: results.map(r => r.observation).filter(safeRecord),
    proposals: results.flatMap(r => r.proposals).filter(safeRecord) };
}
