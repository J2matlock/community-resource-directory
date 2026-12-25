import { REGION } from '../../../src/region.js';
import { isHttpUrl } from '../../../src/lib/listing-rules.js';
import { parseCsvLine } from '../../mco-match.mjs';
import { candidate, countyFor, safeRecord } from '../dedup-and-score.mjs';
import { publicText, sha256, visibleText } from '../safe-fetch.mjs';
import { extractJsonLd } from '../structured-data.mjs';

export const localSources = [
  { url: 'https://www.washingtoncountyny.gov/RSSFeed.aspx?CID=Social-Services-5&ModID=1', county: 'Washington' },
  { url: 'https://www.washingtoncountyny.gov/RSSFeed.aspx?CID=Social-Services-44&ModID=58', county: 'Washington' },
  { url: 'https://regionalfoodbank.net/food-distributions/', category: 'Food' },
];

// Interpret floating calendar times in the feed's timezone, independent of
// the runner's timezone. Explicit UTC and numeric offsets take precedence.
export function epoch(value, zone = REGION.timezone) {
  if (!value) return NaN;
  const iso = value.trim().replace(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d))?(Z?)$/,
    (_, y, m, d, h, min, s, z) => y + '-' + m + '-' + d + 'T' + (h || '00') + ':' + (min || '00') + ':' + (s || '00') + z);
  const date = iso.match(/^\d{4}-\d\d-\d\d/)?.[0];
  if (/T24:/i.test(iso)) return NaN;
  if (date) {
    const midnight = Date.parse(date + 'T00:00:00Z');
    if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(date)) return NaN;
  }
  if (/Z$|[+-]\d\d:?\d\d$| GMT$/i.test(iso)) return Math.floor(Date.parse(iso) / 1000);
  const wall = Date.parse(iso + 'Z');
  if (!Number.isFinite(wall)) return NaN;
  const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' });
  let time = wall;
  for (let i = 0; i < 3; i++) {
    const delta = wall - Date.parse(clock.format(time).replace(' ', 'T') + 'Z');
    if (!delta) return Math.floor(time / 1000);
    time += delta;
  }
  return NaN;
}

function* entries(raw) {
  const text = raw.replace(/\r?\n[ \t]/g, '');
  for (const [, block] of text.matchAll(/BEGIN:VEVENT([\s\S]*?)END:VEVENT/gi)) {
    // Include duplicate properties and parameters when screening the unfolded event.
    if (!safeRecord({ block })) continue;
    const props = Object.create(null), zones = Object.create(null);
    for (const line of block.split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i <= 0) continue;
      const key = line.slice(0, i).split(';')[0].toUpperCase();
      props[key] = line.slice(i + 1).replace(/\\,/g, ',');
      zones[key] = line.slice(0, i).match(/;TZID="?([^";]+)/i)?.[1];
    }
    if (!safeRecord(props) || /^STATUS(?:;[^:\r\n]*)?:\s*CANCELLED\s*$/im.test(block)) continue;
    yield { external_id: props.UID, title: props.SUMMARY, start: props.DTSTART, end: props.DTEND,
      duration: props.DURATION, location: props.LOCATION, url: props.URL, zone: zones.DTSTART, endZone: zones.DTEND };
  }
  for (const item of extractJsonLd(raw)) {
    if ([item['@type']].flat().includes('Event') && !/Cancelled/i.test(item.eventStatus)) {
      yield { external_id: item['@id'], title: item.name, start: item.startDate, end: item.endDate,
        duration: item.duration, url: item.url,
        location: [item.location?.name, item.location?.address?.addressLocality].filter(Boolean).join(', ') };
    }
  }
  for (const [, , block] of raw.matchAll(/<(item|entry|article)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    if (!safeRecord({ block, text: visibleText(block) })) continue;
    const tag = name => visibleText((block.match(new RegExp('<(?:' + name + ')\\b[^>]*>([\\s\\S]*?)</(?:' + name + ')>', 'i'))?.[1] || '')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'));
    const times = [...block.matchAll(/<time\b[^>]*datetime=["']([^"']+)/gi)].map(m => m[1]);
    yield { external_id: tag('guid|id'), title: tag('title|h[1-4]'), url: tag('link') || block.match(/<(?:a|link)\b[^>]*href=["']([^"']+)/i)?.[1],
      location: tag('location|ev:location|address'), county: tag('county'),
      start: tag('dtstart|ev:startdate|startdate|start') || times[0],
      end: tag('dtend|ev:enddate|enddate|end') || times[1], description: tag('description|summary') };
  }
}

// Add calendar days before clock units. Local midnight to local midnight can
// be 23 or 25 hours on a daylight-saving transition.
function durationEnd(start, duration, zone, allDay) {
  const parts = String(duration).trim().match(/^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i);
  if (!parts || /T$/i.test(duration) || (allDay && /T/i.test(duration))) return NaN;
  const [, weeks, days, hours, minutes, seconds] = parts.map(v => Number(v || 0));
  const extra = hours * 3600 + minutes * 60 + seconds;
  const count = days + weeks * 7;
  if (count + extra <= 0) return NaN;
  if (!count) return epoch(start, zone) + extra;
  const date = start.match(/^(\d{4})-?(\d{2})-?(\d{2})(.*)$/);
  if (!date) return NaN;
  const shifted = new Date(Date.UTC(+date[1], +date[2] - 1, +date[3] + count)).toISOString().slice(0, 10);
  const next = start.includes('-') ? shifted : shifted.replaceAll('-', '');
  return epoch(next + date[4], zone) + extra;
}

function area(entry, feed, region) {
  if (entry.county || feed.county) return countyFor(entry.county || feed.county, region);
  const text = [entry.title, entry.location, entry.description].join(' ').toLowerCase();
  const explicit = region.counties.find(c => text.includes(c.toLowerCase() + ' county'));
  if (explicit || /\bcounty\b/.test(text)) return explicit;
  const town = Object.keys(region.townCounty || {}).sort((a, b) => b.length - a.length)
    .find(t => new RegExp('\\b' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i').test(entry.location || ''));
  return countyFor(region.townCounty?.[town], region);
}

export function parseFeed(text, feed, region = REGION, now = Math.floor(Date.now() / 1000)) {
  const events = [], candidates = [];
  for (const entry of entries(text)) {
    if (typeof entry.title !== 'string' || !entry.title || !safeRecord(entry)) continue;
    const county = area(entry, feed, region);
    if (!county) continue;
    const title = visibleText(entry.title);
    const subject = title + ' ' + (entry.description || '');
    const category = feed.category || (/pantr|food|meal|snap|wic/i.test(subject) ? 'Food' : 'Social Services');
    if (!feed.category && !/pantr|food|meal|snap|wic|clinic|social services|assistance|benefits|housing|outreach|pop.up|distribution/i.test(subject)) continue;
    let url;
    try { url = new URL(entry.url || feed.url, feed.url).href; } catch { continue; }
    if (!isHttpUrl(url)) continue;
    if (!entry.start) {
      // Publication dates are not service dates.
      const item = candidate({ source_kind: 'local_feed', external_id: entry.external_id, name: title, county, website: url,
        address: entry.location, category }, region);
      if (item) candidates.push(item);
      continue;
    }
    const zone = feed.timezone || region.timezone || REGION.timezone;
    let starts_at, ends_at;
    const allDay = /^\d{4}-?\d\d-?\d\d$/.test(entry.start);
    const duration = entry.duration || (allDay ? 'P1D' : 'PT1H');
    try {
      starts_at = epoch(entry.start, entry.zone || zone);
      ends_at = entry.end ? epoch(entry.end, entry.endZone || entry.zone || zone)
        : durationEnd(entry.start, duration, entry.zone || zone, allDay);
    } catch { continue; } // Ignore an invalid timezone without discarding the whole feed.
    if (!(ends_at > now && ends_at >= starts_at)) continue;
    const external_id = typeof entry.external_id === 'string' && entry.external_id.trim() && entry.external_id.length <= 500
      ? entry.external_id.trim() : sha256(JSON.stringify([feed.url, title, county, entry.location, starts_at]));
    events.push({ external_id, title, county, location_text: entry.location || '', url, starts_at, ends_at, expires_at: ends_at,
      summary: entry.end || entry.duration || allDay ? '' : 'Confirm the end time. The source gave only a start time.' });
  }
  return { candidates, events };
}

const transitUrl = url => /(?:^|\.)cdta\.org$/i.test(url.hostname.replace(/\.$/, '')) || /gtfs|stops\.txt/i.test(url.href);

export async function localFeeds({ feeds = localSources, region = REGION, allowCdtaGtfs = false,
  gtfsUrl, now, onError, onSuccess, ...options } = {}) {
  const candidates = [], events = [];
  const enabled = allowCdtaGtfs === true;
  const stops = new Map();
  // Optional owner-specified public GTFS stops.txt. Match explicit stop IDs only.
  if (enabled && gtfsUrl) {
    try {
      const [header, ...rows] = (await publicText(gtfsUrl, options)).split(/\r?\n/).map(parseCsvLine);
      for (const row of rows) {
        const id = row[header.indexOf('stop_id')];
        const name = row[header.indexOf('stop_name')];
        if (id && name && safeRecord(row)) stops.set(id, name);
      }
      onSuccess?.(gtfsUrl);
    } catch (err) {
      if (!onError) throw err;
      onError(gtfsUrl);
    }
  }
  for (const feed of feeds) {
    if (options.allowUrl && !options.allowUrl(new URL(feed.url))) continue;
    if (!enabled && (feed.gtfs || transitUrl(new URL(feed.url)))) continue;
    try {
      const source = await publicText(feed.url, { ...options, allowUrl: url =>
        (!options.allowUrl || options.allowUrl(url)) && (enabled || !transitUrl(url)) });
      const parsed = parseFeed(source, feed, region, now);
      for (const item of parsed.candidates) {
        if (enabled && stops.has(feed.stopId)) item.payload.transit_access = stops.get(feed.stopId);
        candidates.push(item);
      }
      events.push(...parsed.events);
      onSuccess?.(feed.url);
    } catch (err) {
      if (!onError) throw err;
      onError(feed.url);
    }
  }
  return { candidates, events };
}
