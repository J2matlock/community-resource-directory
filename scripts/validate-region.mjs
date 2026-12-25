// --file names a trusted local JavaScript module. For outside input, use
// init-region --config with JSON, which is never evaluated as JavaScript.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { crisisBarHtml, escapeAttrText as esc } from '../src/lib/crisis-bar.js';

function requireValue(ok, field) {
  if (!ok) throw new Error('Missing or invalid ' + field);
}

function text(value, field) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= 500, field);
}

function list(value, field) {
  requireValue(Array.isArray(value) && value.length, field);
  return value;
}

function https(value, field) {
  text(value, field);
  requireValue(/^https:\/\/[a-z0-9]/i.test(value) && !/[\s\\"<>]|%(?![a-f0-9]{2})|%0[ad]/i.test(value), field);
  const url = new URL(value);
  requireValue(!url.username && !url.password && url.hostname.includes('.') &&
    url.hostname.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(part)), field);
  return url;
}

function link(href, field, number, label = '') {
  text(href, field);
  if (href.startsWith('https://')) return https(href, field);
  requireValue(/^(?:tel:\+?\d{3,15}|sms:\+?\d{3,15}(?:\?body=(?:[a-z0-9._~-]|%[a-f\d]{2})+)?)$/i.test(href) && !/%0[ad]/i.test(href), field);
  const target = href.split('?')[0].replace(/\D/g, '');
  function checkDigits(display) {
    const digits = display.replace(/\D/g, '');
    requireValue(digits === target || (digits.length === 10 && '1' + digits === target), field + ' phone mismatch');
  }
  // A label may also include hours or other short numeric annotations.
  for (const [phone] of label.matchAll(/\+?\d(?:[\d ().-]*\d)?/g)) {
    if (phone.replace(/\D/g, '').length >= 3) checkDigits(phone);
  }
  if (number != null) {
    requireValue(/^\+?[\d .()-]+$/.test(number), field + ' displayed phone');
    checkDigits(number);
  }
}

export function validateRegion(r) {
  requireValue(r && typeof r === 'object', 'REGION');
  JSON.stringify(r, (key, value) => {
    for (const s of [key, value]) {
      if (typeof s === 'string') requireValue(!/[<>\x00-\x1f`]|\$\{|YOUR_|EXAMPLE_|^__proto__$/i.test(s), 'text or placeholder in ' + key);
    }
    return value;
  });
  for (const k of ['siteName', 'tagline', 'countyLabel', 'stateCode', 'timezone']) text(r[k], k);
  const url = https(r.siteUrl, 'siteUrl');
  requireValue(/^https:\/\/[a-z0-9.-]+\/?$/i.test(r.siteUrl) && r.domain === url.hostname, 'siteUrl or domain');
  requireValue(/^[\p{L} -]{1,40}$/u.test(r.countyLabel), 'countyLabel');
  for (const key of ['stateName', 'shortName', 'outOfAreaNote']) if (r[key] !== undefined) text(r[key], key);
  requireValue(/^[A-Za-z][A-Za-z -]{0,39}$/.test(r.stateCode), 'stateCode');
  requireValue(/^(?:UTC|[A-Za-z_]+\/[A-Za-z0-9_+/-]+)$/.test(r.timezone), 'timezone');
  new Intl.DateTimeFormat('en', { timeZone: r.timezone });
  for (const key of ['counties', 'towns', 'outOfAreaTowns']) {
    const names = key === 'outOfAreaTowns' ? r[key] : list(r[key], key);
    requireValue(Array.isArray(names), key);
    for (const name of names) text(name, key);
    requireValue(names.every(name => name === name.trim()) &&
      new Set(names.map(n => n.toLowerCase())).size === names.length, 'duplicate or padded ' + key);
  }
  requireValue(!r.counties.some(n => /^(regional|other or prefer not to say)$/i.test(n)), 'reserved county');
  requireValue(r.townCounty && typeof r.townCounty === 'object' && !Array.isArray(r.townCounty) &&
    Object.keys(r.townCounty).length === r.towns.length &&
    r.towns.every(t => r.counties.includes(r.townCounty[t])), 'townCounty');
  const f = r.fallback24h;
  text(f?.label, 'fallback24h.label');
  text(f.phone, 'fallback24h.phone');
  link('tel:' + f.phone, 'fallback24h.phone');
  https(f.url, 'fallback24h.url');
  requireValue(r.fallback?.webUrl === f.url && r.fallback.webLabel === f.label && r.fallback.phone === f.phone, 'fallback');
  text(r.mobileCrisis?.number, 'mobileCrisis.number');
  requireValue(r.mobileCrisis.href?.startsWith('tel:'), 'mobileCrisis.href');
  link(r.mobileCrisis.href, 'mobileCrisis.href', r.mobileCrisis.number);
  if (r.mobileCrisis.hoursNote !== undefined) text(r.mobileCrisis.hoursNote, 'mobileCrisis.hoursNote');
  let visible = false;
  for (const group of list(r.crisis, 'crisis')) {
    text(group.title, 'crisis.title');
    for (const item of list(group.items, 'crisis.items')) {
      if (item.wide !== undefined) requireValue(typeof item.wide === 'boolean', 'wide');
      if (item.note !== undefined) {
        text(item.note, 'note');
        requireValue(!item.href, 'note link');
        continue;
      }
      for (const key of ['number', 'label']) text(item[key], 'crisis.' + key);
      for (const key of ['srPrefix', 'flyerLabel']) if (item[key] !== undefined) text(item[key], key);
      link(item.href, 'crisis.href', item.number, item.label);
      if (!item.wide) visible = true;
    }
  }
  requireValue(visible, 'visible crisis link');
  requireValue(Array.isArray(r.emergencyResources ?? []), 'emergencyResources');
  for (const card of r.emergencyResources ?? []) {
    text(card.title, 'emergency title');
    if (card.note !== undefined) text(card.note, 'emergency note');
    for (const item of list(card.links, 'emergency links')) {
      text(item.label, 'emergency label');
      link(item.href, 'emergency href', item.number, item.label);
    }
  }
  return r;
}

export async function loadRegion(file) {
  return validateRegion((await import(pathToFileURL(resolve(file)).href)).REGION);
}

const PUBLIC_PAGES = [
  'index.html', 'about.html', 'emergency.html', 'flyer.html', 'help.html',
  'learn.html', 'needs.html', 'request.html', 'request-thanks.html', 'terms.html',
];

export async function validatePages(region, root) {
  const { renderPage, flyerList } = await import('./apply-region.mjs');
  for (const name of PUBLIC_PAGES) {
    const page = readFileSync(join(root, 'public', name), 'utf8');
    const expected = renderPage(page, name, region);
    requireValue(page === expected && page.includes(crisisBarHtml(region)) &&
      page.includes('data-site-name="' + esc(region.siteName) + '"') &&
      page.includes(': ' + esc(region.siteName) + '</title>') && !/YOUR_|EXAMPLE_/.test(page),
      'public/' + name + ' region settings. Run npm run apply-region.');
    if (name === 'index.html') {
      requireValue(page.includes('data-region="tagline">' + esc(region.tagline)) &&
        page.includes('href="' + esc(region.fallback24h.url) + '"'), 'home page tagline or referral link');
    }
    if (name === 'emergency.html') {
      requireValue(page.includes('data-region="mobileCrisis"><a href="' + esc(region.mobileCrisis.href) + '"') &&
        page.includes('data-region="countyNames"'), 'mobile crisis link or service area');
      if (region.mobileCrisis.hoursNote) {
        requireValue(page.includes(esc(region.mobileCrisis.hoursNote)), 'mobile crisis hours');
      }
    }
    if (name === 'flyer.html') {
      const box = page.match(/<section class="flyer-crisis"[\s\S]*?<\/section>/)?.[0];
      requireValue(box?.includes(flyerList(region)) && page.includes('class="flyer-url">' + esc(region.domain)), 'flyer crisis box or address');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { file: { type: 'string' } } });
    const file = resolve(values.file ?? 'src/region.js');
    const region = await loadRegion(file);
    const root = dirname(dirname(file));
    if (!values.file || existsSync(join(root, 'public'))) await validatePages(region, root);
    else console.log('Standalone configuration. No public templates alongside it.');
    console.log('Region validation passed.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
