// Pure formatting helpers and shared constants for the public directory.
// Safe to import in Node tests (no top-level browser globals).

import { el } from './dom.js';

export var DV = 'Domestic Violence';
export var UNSPECIFIED_PLAN = 'Medicaid (call to check plan)';
export var PLAN_UNLISTED_LABEL = 'Medicaid, plan not listed (call to check)';
export var COST_LABELS = {
  'Sliding scale': 'Price based on income (sliding scale)',
  'Uninsured OK': 'No insurance needed',
};
export var CARE_COMPARE = [
  'Home Care',
  'Senior Living and Nursing Homes',
  'Hospice and Caregiver Support',
];
export var FALLBACK_SUGGESTIONS = [
  'Food',
  'Rent, Utility and Emergency Help',
  'Housing and Shelter',
  'Medical',
];
export var INTAKE_LABELS = {
  walk_in: 'Walk-in',
  drop_in: 'Drop-in',
  phone: 'Phone',
  online: 'Online',
  referral_required: 'Referral required',
  appointment_only: 'Appointment only',
};
export var MODE_LABELS = {
  in_person: 'In person',
  telehealth: 'Telehealth',
  mobile: 'Mobile',
  home_visit: 'Home visits',
  phone_only: 'Phone only',
};
export var MAX_HANDOUT = 30;

export function sensitiveListing(l) {
  return Boolean(l && (l.is_sensitive || l.category === DV));
}

export function linkId(l) {
  if (!l) return '';
  if (!sensitiveListing(l)) return l.id;
  if (/^h-[a-z0-9]+$/.test(l.public_id)) return l.public_id;
  if (/^h-[a-z0-9]+$/.test(l.id)) return l.id;
  return typeof window !== 'undefined' && window.SADKNeutralId ? window.SADKNeutralId(l.id) : '';
}

export function listingUrl(l, origin) {
  var base = origin !== undefined ? origin : (typeof location !== 'undefined' ? location.origin : '');
  return base + '/listing/' + linkId(l);
}

export function telHref(phone) {
  if (!phone) return null;
  if (/^\d{3}$/.test(phone)) return 'tel:' + phone;
  var m = String(phone).match(/^\((\d{3})\) (\d{3})-(\d{4})(?: x(\d+))?$/);
  if (!m) return null;
  return 'tel:+1' + m[1] + m[2] + m[3] + (m[4] ? ',' + m[4] : '');
}

export function safeWebsite(url) {
  if (!url) return null;
  try {
    var u = new URL(url);
    if (u.username || u.password) return null;
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch (e) {
    return null;
  }
}

export function websiteLabel(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return url; }
}

export function mapsHref(address) {
  if (!address || /^p\.?\s*o\.?\s*box/i.test(address)) return null;
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(address);
}

export function formatDate(iso) {
  if (!iso) return '';
  var d = new Date(iso + 'T12:00:00');
  return isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Two honest stamps: confirmed with the program itself, or checked online
// against its own website or an official source.
export function checkedLine(l) {
  if (l.last_verified) return 'Confirmed with the program: ' + formatDate(l.last_verified);
  if (l.last_checked_online) return 'Checked online: ' + formatDate(l.last_checked_online);
  return 'Not yet checked';
}

export function verification(l) {
  if (l.last_verified) return 'Verified ' + formatDate(l.last_verified);
  return checkedLine(l);
}

export function accessLabels(values, labels) {
  return (values || []).map(function (v) {
    return Object.prototype.hasOwnProperty.call(labels, v) ? labels[v] : '';
  }).filter(Boolean).join(' \u00b7 ');
}

// Simplify punctuation for SMS but preserve names, including accented letters.
export function plainText(s) {
  return String(s)
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .replace(/\u00B7/g, '-')
    .replace(/[\x00-\x09\x0B-\x1F\x7F]/g, '');
}

export function safeContact(l) {
  return (l && l.phone) || '211';
}

export function textMessage(l) {
  var lines = sensitiveListing(l) ? ['Number to call: ' + safeContact(l)] : [l.name];
  if (l.status && l.status !== 'Active') lines.push(l.status);
  if (sensitiveListing(l)) return plainText(lines.join('\n'));
  if (l.phone) lines.push(l.phone);
  if (l.address) lines.push(l.address);
  if (l.hours) lines.push(l.hours);
  var site = safeWebsite(l.website);
  if (site) lines.push(site.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, ''));
  return plainText(lines.join('\n'));
}

export function shareText(l) {
  if (sensitiveListing(l)) return textMessage(l);
  var lines = [l.name];
  if (l.status !== 'Active') lines.push('(' + l.status + ')');
  if (l.phone) lines.push('Phone: ' + l.phone);
  if (l.address) lines.push('Address: ' + l.address);
  if (l.hours) lines.push('Hours: ' + l.hours);
  var site = safeWebsite(l.website);
  if (site) lines.push(site);
  return lines.join('\n');
}

// In Discreet mode no free text, service names, sites or IDs leave the page.
export function entryLines(l, index, discreet) {
  var costs = Array.isArray(l.cost) ? l.cost : [];
  if (discreet || sensitiveListing(l)) {
    var cost = costs.length ? 'Cost: ' + costs.join(', ') + '. Call to check eligibility.' : 'Call for cost and eligibility.';
    return ['Contact ' + (index + 1), l.phone || 'Call 211 for a number', verification(l), cost];
  }
  return [
    l.name + (l.status !== 'Active' ? ' (' + l.status + ')' : ''),
    l.phone && 'Phone: ' + l.phone,
    l.address && 'Address: ' + l.address,
    l.hours && 'Hours: ' + l.hours,
    'Cost: ' + (costs.join(', ') || 'Call to check'),
    'Who can get help: ' + (l.eligibility || 'Call to check'),
    verification(l),
    safeWebsite(l.website) && websiteLabel(l.website),
  ].filter(Boolean);
}

// With no search, the full list is A to Z, with names that start with a
// number ("1115 Waiver...") after the letters, so it opens on plain names.
export function defaultOrder(list) {
  return list.filter(function (l) { return !/^\d/.test(l.name); })
    .concat(list.filter(function (l) { return /^\d/.test(l.name); }));
}

// Keep the keyword and short code together as one tap-to-text action.
export function withPhoneLinks(text) {
  var parts = String(text).split(/(\b(?:text\s+[a-z]+\s+to|env[ií][ae]\s+(?:la palabra\s+)?[a-z]+\s+(?:por texto\s+)?al)\s+\d{3,6}\b|\btext\s+\d{3,6}\b(?![ .-]\d)|(?:\+?1[ .-]?)?(?:\(\d{3}\)|\b\d{3})[ .-]?\d{3}[ .-]?\d{4}\b|\b988\b|\b911\b|\b211\b)/i);
  return parts.map(function (part, i) {
    if (i % 2 === 0) return part ? document.createTextNode(part) : null;
    var keyword = part.match(/^(?:text|env[ií][ae])\s+(?:la palabra\s+)?([a-z]+)\s/i);
    var sms = keyword || /^text /i.test(part) || /\btext\s*$/i.test(parts[i - 1]);
    var href = (sms ? 'sms:' : 'tel:') + part.replace(/[^\d]/g, '');
    return el('a', { href: href + (keyword ? '?body=' + encodeURIComponent(keyword[1]) : '') }, part);
  });
}
