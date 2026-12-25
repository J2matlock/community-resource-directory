// Read-only, zero-auth official Federal/State API verifier for /refresh-info facts and learn.json.
// Never writes to public/content/*; proposes verification results and writes optional --json report.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { REGION } from '../src/region.js';
import { privateTextHits } from '../src/lib/listing-rules.js';
import { isDvListing, unsafeStoredText } from '../src/validate.js';
import { safeRecord } from './monitor/dedup-and-score.mjs';
import { HPSA_LAYERS, hrsaShortageAreas } from './monitor/connectors/hrsa-health-centers.mjs';
import { publicText, sha256 } from './monitor/safe-fetch.mjs';

const FR_COLA_URL = 'https://www.federalregister.gov/api/v1/documents.json?conditions%5Bagencies%5D%5B%5D=social-security-administration&conditions%5Bterm%5D=%22cost-of-living%22+%22substantial+gainful+activity%22&per_page=5';
const FR_DOC_BASE = 'https://www.federalregister.gov/api/v1/documents/';
const ECFR_VERSION_BASE = 'https://www.ecfr.gov/api/versioner/v1/versions/';
const USAC_LIFELINE_URL = 'https://opendata.usac.org/resource/kjtb-4uf7.json';

const FR_ALLOWED_ORIGINS = ['https://www.federalregister.gov', 'https://www.govinfo.gov'];
const ECFR_ALLOWED_ORIGINS = ['https://www.ecfr.gov'];
const USAC_ALLOWED_ORIGINS = ['https://opendata.usac.org'];
const HRSA_ALLOWED_ORIGINS = ['https://gisportal.hrsa.gov'];
const GENERIC_API_ERROR = 'Official API check could not be completed.';

const NY_SAMPLE_ZIPS = {
  12801: 'Warren',
  12839: 'Washington',
  12020: 'Saratoga',
};

function nyDate(date = new Date(), timeZone = REGION.timezone || 'America/New_York') {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

function isSafeExternalText(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return false;
  const s = String(value);
  return !isDvListing({ description: s })
    && !/\b(?:shelters?|safe[ -]?(?:home|house))\b/i.test(s)
    && !unsafeStoredText(s, { anyShelter: true })
    && !privateTextHits(s).length
    && safeRecord({ text: s });
}

function safeExternalStr(value, max = 300) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return '';
  const s = String(value).trim().slice(0, max);
  return isSafeExternalText(s) ? s : '';
}

function withOriginAllow(origins, options = {}) {
  const allowed = new Set(origins);
  const allowUrl = url => url.protocol === 'https:'
    && allowed.has(url.origin)
    && (!options.allowUrl || options.allowUrl(url));
  return { ...options, allowUrl };
}

function isAllowedUrl(rawUrl, origins) {
  if (typeof rawUrl !== 'string' || !URL.canParse(rawUrl)) return false;
  const u = new URL(rawUrl);
  return u.protocol === 'https:' && origins.includes(u.origin);
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/gi, '"')
    .replace(/&rsquo;|&#8217;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDollar(value) {
  if (!value) return '';
  const digits = String(value).replace(/[^0-9.]/g, '');
  if (!digits) return '';
  const num = Number(digits);
  return Number.isFinite(num) ? '$' + num.toLocaleString('en-US') : '';
}

function normalizePercent(value) {
  if (!value) return '';
  const m = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*%?$/);
  return m ? `${m[1]}%` : '';
}

function escapeRe(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractBenefitYear(plainText, title = '') {
  const titleYear = String(title || '').match(/\bfor\s+(20\d{2})\b/i)?.[1];
  if (titleYear) return titleYear;

  const candidates = [];
  for (const re of [
    /SSI\)?\s*monthly\s+payment\s+amounts\s+for\s+(20\d{2})\b/gi,
    /\bpayable\s+in\s+January\s+(20\d{2})\b/gi,
    /monthly\s+SGA\s+amount\s+for\s+(?:statutorily\s+blind|non-?blind)\s+(?:individuals|people)[^.]{0,120}?\b(?:for|in)\s+(20\d{2})\b/gi,
  ]) {
    for (const m of plainText.matchAll(re)) candidates.push(Number(m[1]));
  }
  for (const m of plainText.matchAll(/effective\s+December\s+(20\d{2})\b/gi)) {
    candidates.push(Number(m[1]) + 1);
  }
  if (!candidates.length) return '';
  return String(Math.max(...candidates));
}

export function parseSsaColaText(plainText, title = '') {
  const text = String(plainText || '');
  const year = extractBenefitYear(text, title);
  if (!year) {
    return {
      year: '',
      cola_percent: '',
      ssi_individual: '',
      ssi_couple: '',
      sga_nonblind: '',
      sga_blind: '',
    };
  }

  const y = escapeRe(year);
  const decYear = escapeRe(String(Number(year) - 1));
  const sentences = text.split(/(?<=[.!?])\s+/);

  let colaRaw = '';
  const colaMatches = [
    new RegExp(`(\\d+(?:\\.\\d+)?)\\s*percent\\s+cost-of-living\\s+increase[^.]{0,160}?(?:effective\\s+December\\s+${decYear}|payable\\s+in\\s+January\\s+${y}|for\\s+${y})\\b`, 'i'),
    new RegExp(`increase\\s+by\\s+(\\d+(?:\\.\\d+)?)\\s*percent[^.]{0,160}?(?:December\\s+${decYear}|January\\s+${y}|for\\s+${y})\\b`, 'i'),
    new RegExp(`(?:effective\\s+December\\s+${decYear}|payable\\s+in\\s+January\\s+${y}|for\\s+${y})[^.]{0,160}?(\\d+(?:\\.\\d+)?)\\s*percent\\s+cost-of-living\\s+increase`, 'i'),
  ];
  for (const re of colaMatches) {
    const m = text.match(re);
    if (m?.[1]) { colaRaw = m[1]; break; }
  }
  if (!colaRaw) {
    for (const sentence of sentences) {
      if (!/cost-of-living|COLA/i.test(sentence)) continue;
      const years = [...sentence.matchAll(/\b(20\d{2})\b/g)].map(m => m[1]);
      const targetsYear = years.includes(year) || new RegExp(`December\\s+${decYear}\\b`, 'i').test(sentence);
      const hasOtherYear = years.some(yr => yr !== year && !(yr === String(Number(year) - 1) && new RegExp(`December\\s+${decYear}\\b`, 'i').test(sentence)));
      if (hasOtherYear && !targetsYear) continue;
      if (years.length && !targetsYear) continue;
      const m = sentence.match(/(\d+(?:\.\d+)?)\s*percent\s+cost-of-living\s+increase/i)
        || sentence.match(/(?:cost-of-living|COLA)\s+increase\s+(?:is|will\s+be|of)\s+(\d+(?:\.\d+)?)\s*percent/i)
        || sentence.match(/increase\s+by\s+(\d+(?:\.\d+)?)\s*percent/i);
      if (m?.[1]) { colaRaw = m[1]; break; }
    }
  }

  const ssiMatch = text.match(
    new RegExp(`SSI\\)?\\s*monthly\\s+payment\\s+amounts\\s+for\\s+${y}[^.]{0,160}?(?:will\\s+be|are|is)\\s+(\\$[\\d,]+)\\s+for\\s+an\\s+eligible\\s+individual[;,]\\s*(\\$[\\d,]+)\\s+for\\s+an\\s+eligible\\s+individual\\s+with\\s+an\\s+eligible\\s+spouse`, 'i'),
  ) || text.match(
    new RegExp(`maximum\\s+Federal\\s+SSI\\s+monthly\\s+payment\\s+amounts[^.]{0,160}?for\\s+${y}[^.]{0,160}?(\\$[\\d,]+)\\s+for\\s+an\\s+eligible\\s+individual[;,]\\s*(\\$[\\d,]+)\\s+for\\s+an\\s+eligible\\s+individual\\s+with\\s+an\\s+eligible\\s+spouse`, 'i'),
  );

  const sgaBlind = text.match(
    new RegExp(`monthly\\s+SGA\\s+amount\\s+for\\s+statutorily\\s+blind\\s+(?:individuals|people)[^.$]{0,80}?\\b(?:is|will\\s+be)\\s+(\\$[\\d,]+)\\s+(?:for|in)\\s+${y}\\b`, 'i'),
  )?.[1] || text.match(
    new RegExp(`substantial\\s+gainful\\s+activity\\s+\\(SGA\\)\\s+for\\s+statutorily\\s+blind\\s+(?:individuals|people)[^.$]{0,100}?\\b(?:is|will\\s+be)\\s+(\\$[\\d,]+)\\s+(?:for|in)\\s+${y}\\b`, 'i'),
  )?.[1] || '';

  const sgaNonblind = text.match(
    new RegExp(`monthly\\s+SGA\\s+amount\\s+for\\s+non-?blind\\s+(?:individuals|people)[^.$]{0,100}?\\b(?:is|will\\s+be)\\s+(\\$[\\d,]+)\\s+(?:for|in)\\s+${y}\\b`, 'i'),
  )?.[1] || text.match(
    new RegExp(`substantial\\s+gainful\\s+activity\\s+\\(SGA\\)\\s+for\\s+non-?blind\\s+(?:individuals|people)[^.$]{0,100}?\\b(?:is|will\\s+be)\\s+(\\$[\\d,]+)\\s+(?:for|in)\\s+${y}\\b`, 'i'),
  )?.[1] || '';

  return {
    year,
    cola_percent: colaRaw ? colaRaw + '%' : '',
    ssi_individual: normalizeDollar(ssiMatch?.[1]),
    ssi_couple: normalizeDollar(ssiMatch?.[2]),
    sga_nonblind: normalizeDollar(sgaNonblind),
    sga_blind: normalizeDollar(sgaBlind),
  };
}

export function parseEcfrUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (!/(?:^|\.)ecfr\.gov$/i.test(url.hostname)) return null;
  const unsupported = (title = '', part = '') => ({
    key: `unsupported:${rawUrl}`,
    title,
    part,
    section: '',
    cite: String(rawUrl),
    url: rawUrl,
    unsupported: true,
  });
  if (url.protocol !== 'https:' || !/^\/current\//i.test(url.pathname)) return unsupported();
  const path = url.pathname;
  const title = path.match(/\/title-(\d+)(?:\/|$)/i)?.[1] || '';
  if (!title) return unsupported();
  let part = path.match(/\/part-([^/?#]+)(?:\/|$)/i)?.[1] || '';
  let section = path.match(/\/section-([^/?#]+)(?:\/|$)/i)?.[1] || '';
  const frag = url.hash ? decodeURIComponent(url.hash.slice(1)).trim() : '';
  if (!section && frag) {
    const fm = frag.match(/^(?:p-|section-)?(\d+\.\d+[a-z0-9-]*)(?:[(].*)?$/i);
    if (!fm) return unsupported(title, part);
    if (part && fm[1].split('.')[0].toLowerCase() !== part.toLowerCase()) return unsupported(title, part);
    section = fm[1];
  }
  if (!part && section) part = section.split('.')[0];
  if (!part) return unsupported(title);
  const cite = section ? `${title} CFR ${section}` : `${title} CFR Part ${part}`;
  return {
    key: `${title}:${part}:${section}`,
    title,
    part,
    section,
    cite,
    url: rawUrl,
  };
}

function collectEcfrCitations(factsData, learnData) {
  const byKey = new Map();
  const addRef = (url, where) => {
    const parsed = parseEcfrUrl(url);
    if (!parsed) return;
    if (!byKey.has(parsed.key)) byKey.set(parsed.key, { ...parsed, refs: [] });
    const entry = byKey.get(parsed.key);
    if (!entry.refs.some(r => r.file === where.file && r.id === where.id)) entry.refs.push(where);
  };

  for (const fact of factsData?.facts || []) {
    if (typeof fact?.source_url === 'string') {
      addRef(fact.source_url, { file: 'facts.json', id: fact.id || 'unknown', label: fact.label || '' });
    }
  }

  for (const section of learnData?.sections || []) {
    for (const item of section?.entries || []) {
      const ref = { file: 'learn.json', id: item.id || 'unknown', label: item.q || '' };
      for (const src of item?.sources || []) {
        if (typeof src?.url === 'string') addRef(src.url, ref);
      }
      JSON.stringify(item, (k, v) => {
        if (k === 'url' && typeof v === 'string' && v.includes('ecfr.gov')) addRef(v, ref);
        return v;
      });
    }
  }

  for (const [file, data] of [['facts.json', factsData], ['learn.json', learnData]]) {
    JSON.stringify(data, (k, v) => {
      if (typeof v === 'string' && /ecfr\.gov/i.test(v)) {
        const parsed = parseEcfrUrl(v);
        if (parsed && !byKey.get(parsed.key)?.refs.some(r => r.file === file)) {
          addRef(v, { file, id: k || 'root', label: '' });
        }
      }
      return v;
    });
  }

  return [...byKey.values()];
}

function findSsaFact(facts, spec, year) {
  const exact = facts.find(f => f?.id === `${spec.baseId}-${year}`);
  if (exact) return exact;
  const yearRe = new RegExp(`\\b${escapeRe(year)}\\b`);
  const unsuffixed = facts.find(f => f?.id === spec.baseId && yearRe.test(String(f.label || '')));
  if (unsuffixed) return unsuffixed;
  if (spec.isCola) {
    return facts.find(f => /^(?:ssa-)?cola(?:-\d{4})?$/i.test(String(f?.id || ''))
      && yearRe.test(`${f.id} ${f.label || ''}`)) || null;
  }
  return null;
}

async function checkSsaFederalRegister(factsData, options) {
  const frOpts = withOriginAllow(FR_ALLOWED_ORIGINS, options);
  const listRaw = await publicText(FR_COLA_URL, frOpts);
  const list = JSON.parse(listRaw);
  const results = Array.isArray(list?.results) ? [...list.results] : [];
  const candidates = results.filter(r => /cost-of-living/i.test(String(r?.title || '')));
  candidates.sort((a, b) => {
    const ya = String(a?.title || '').match(/\bfor\s+(20\d{2})\b/i)?.[1] || '';
    const yb = String(b?.title || '').match(/\bfor\s+(20\d{2})\b/i)?.[1] || '';
    return yb.localeCompare(ya) || String(b?.publication_date || '').localeCompare(String(a?.publication_date || ''));
  });
  const notice = candidates.find(r => /other determinations/i.test(String(r?.title || ''))) || candidates[0];
  if (!notice?.document_number || typeof notice.document_number !== 'string') {
    throw new Error(GENERIC_API_ERROR);
  }

  const detail = JSON.parse(await publicText(FR_DOC_BASE + encodeURIComponent(notice.document_number) + '.json', frOpts));
  let bodyHtml = typeof detail?.body_html === 'string' ? detail.body_html : '';
  if (!bodyHtml && detail?.body_html_url) {
    if (!isAllowedUrl(detail.body_html_url, FR_ALLOWED_ORIGINS)) {
      throw new Error(GENERIC_API_ERROR);
    }
    bodyHtml = await publicText(detail.body_html_url, frOpts);
  }
  if (!bodyHtml) throw new Error(GENERIC_API_ERROR);

  const rawTitle = String(detail.title || notice.title || '').trim();
  const rawDocNum = String(detail.document_number || notice.document_number || '').trim();
  const rawPubDate = String(detail.publication_date || notice.publication_date || '').trim();
  const rawHtmlUrl = String(detail.html_url || notice.html_url || '').trim();
  if (!isSafeExternalText(rawTitle) || !isSafeExternalText(rawDocNum) || !isSafeExternalText(rawPubDate)
    || (rawHtmlUrl && (!isSafeExternalText(rawHtmlUrl) || !isAllowedUrl(rawHtmlUrl, FR_ALLOWED_ORIGINS)))) {
    throw new Error(GENERIC_API_ERROR);
  }

  const extracted = parseSsaColaText(htmlToPlainText(bodyHtml), rawTitle);
  const facts = Array.isArray(factsData?.facts) ? factsData.facts : [];

  if (!extracted.year) {
    return {
      status: 'inconclusive',
      document_number: rawDocNum,
      title: rawTitle,
      publication_date: rawPubDate,
      html_url: rawHtmlUrl,
      year: '',
      cola_percent: '',
      extracted,
      comparisons: [],
    };
  }

  const year = extracted.year;
  const targets = [
    { baseId: 'ssi-single', field: 'ssi_individual', label: `${year} SSI individual`, norm: normalizeDollar },
    { baseId: 'ssi-couple', field: 'ssi_couple', label: `${year} SSI couple`, norm: normalizeDollar },
    { baseId: 'ssdi-sga', field: 'sga_nonblind', label: `${year} SSDI SGA (non-blind)`, norm: normalizeDollar },
    { baseId: 'ssdi-blind', field: 'sga_blind', label: `${year} SSDI SGA (blind)`, norm: normalizeDollar },
  ];

  const colaFact = findSsaFact(facts, { baseId: 'ssa-cola', isCola: true }, year);
  if (colaFact) {
    targets.push({ baseId: 'ssa-cola', isCola: true, field: 'cola_percent', label: `${year} SSA COLA`, norm: normalizePercent });
  }

  const comparisons = targets.map(t => {
    const fact = findSsaFact(facts, t, year);
    const officialValue = extracted[t.field];
    const factValue = fact?.value ?? null;
    let status = 'missing';
    if (!officialValue) status = 'unparsed';
    else if (!fact) status = 'missing';
    else if (t.norm(factValue) && t.norm(factValue) === t.norm(officialValue)) status = 'match';
    else status = 'mismatch';
    return {
      id: fact?.id || `${t.baseId}-${year}`,
      label: t.label,
      fact_value: factValue,
      official_value: officialValue || null,
      as_of: fact?.as_of || null,
      status,
    };
  });

  const hasMismatch = comparisons.some(c => c.status === 'mismatch');
  const hasIncomplete = !extracted.cola_percent || comparisons.some(c => c.status === 'unparsed' || c.status === 'missing');
  const hasAnyMatch = comparisons.some(c => c.status === 'match');
  let status = 'match';
  if (hasMismatch) status = 'mismatch';
  else if (hasIncomplete) status = hasAnyMatch ? 'partial' : 'inconclusive';

  return {
    status,
    document_number: rawDocNum,
    title: rawTitle,
    publication_date: rawPubDate,
    html_url: rawHtmlUrl,
    year: extracted.year,
    cola_percent: extracted.cola_percent,
    extracted,
    comparisons,
  };
}

function latestVersionsBySection(contentVersions) {
  const map = new Map();
  (contentVersions || []).forEach((v, idx) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return;
    const id = typeof v.identifier === 'string' && v.identifier.trim() ? v.identifier.trim() : '';
    if (!id) return;
    const stamp = `${v.date || ''}|${v.issue_date || ''}|${String(idx).padStart(6, '0')}`;
    const prev = map.get(id);
    if (!prev || stamp >= prev.stamp) map.set(id, { stamp, version: v });
  });
  return [...map.values()].map(x => x.version);
}

async function checkEcfrCitations(citations, options) {
  const ecfrOpts = withOriginAllow(ECFR_ALLOWED_ORIGINS, options);
  const items = [];
  for (const cite of citations) {
    if (cite.unsupported) {
      items.push({
        ...cite,
        status: 'unsupported',
        flagged: true,
        reason: 'Unsupported eCFR citation format',
      });
      continue;
    }
    const params = new URLSearchParams({ part: cite.part });
    if (cite.section) params.set('section', cite.section);
    const apiUrl = `${ECFR_VERSION_BASE}title-${cite.title}.json?${params}`;
    try {
      const data = JSON.parse(await publicText(apiUrl, ecfrOpts));
      if (!data || typeof data !== 'object' || !Array.isArray(data.content_versions)) {
        items.push({
          ...cite,
          api_url: apiUrl,
          status: 'inconclusive',
          flagged: true,
          reason: 'Malformed eCFR version response',
        });
        continue;
      }
      const latestAll = latestVersionsBySection(data.content_versions);
      if (!latestAll.length) {
        items.push({ ...cite, api_url: apiUrl, status: 'inconclusive', flagged: true, reason: '0 versions returned' });
        continue;
      }
      if (cite.section) {
        const match = latestAll.find(v => String(v.identifier).trim().toLowerCase() === cite.section.toLowerCase());
        if (!match) {
          items.push({
            ...cite,
            api_url: apiUrl,
            status: 'inconclusive',
            flagged: true,
            reason: 'Exact eCFR section not found in response',
          });
          continue;
        }
        if (typeof match.removed !== 'boolean' || !isSafeExternalText(match.identifier)) {
          items.push({
            ...cite,
            api_url: apiUrl,
            status: 'inconclusive',
            flagged: true,
            reason: 'Missing or invalid eCFR removal state',
          });
          continue;
        }
        const removed = match.removed === true;
        items.push({
          ...cite,
          api_url: apiUrl,
          status: removed ? 'removed' : 'active',
          flagged: removed,
          latest_date: safeExternalStr(match.date || match.issue_date, 40),
          heading: safeExternalStr(match.name, 200),
          reason: removed ? 'Latest eCFR version marked removed: true' : '',
        });
      } else {
        if (latestAll.some(v => typeof v.removed !== 'boolean')) {
          items.push({
            ...cite,
            api_url: apiUrl,
            status: 'inconclusive',
            flagged: true,
            reason: 'Missing or invalid eCFR removal state',
          });
          continue;
        }
        const active = latestAll.filter(v => v.removed === false);
        const flagged = active.length === 0;
        const latestDate = latestAll.map(v => safeExternalStr(v.date || v.issue_date, 40)).sort().at(-1) || '';
        items.push({
          ...cite,
          api_url: apiUrl,
          status: flagged ? 'removed' : 'active',
          flagged,
          active_sections: active.length,
          total_sections: latestAll.length,
          latest_date: latestDate,
          reason: flagged ? 'All sections in part marked removed: true' : '',
        });
      }
    } catch {
      items.push({ ...cite, api_url: apiUrl, status: 'error', flagged: true, reason: GENERIC_API_ERROR });
    }
  }
  const flagged = items.filter(i => i.flagged);
  const hasRemoved = flagged.some(i => i.status === 'removed');
  const status = hasRemoved ? 'flagged' : (flagged.length ? 'inconclusive' : 'ok');
  return {
    status,
    checked_count: items.length,
    flagged_count: flagged.length,
    flagged,
    items,
  };
}

function sampleZipsForRegion(region) {
  const state = (region.stateCode || region.state || 'NY').toUpperCase();
  const pool = region.zips && Object.keys(region.zips).length
    ? region.zips
    : (state === 'NY' ? NY_SAMPLE_ZIPS : {});
  const byCounty = new Map();
  for (const [zip, county] of Object.entries(pool)) {
    if (!/^\d{5}$/.test(zip)) continue;
    if ((region.counties || []).includes(county) && !byCounty.has(county)) {
      byCounty.set(county, { zip, county });
    }
  }
  const samples = [...byCounty.values()];
  const unchecked_counties = (region.counties || []).filter(c => !byCounty.has(c));
  return { samples, unchecked_counties };
}

async function checkUsacLifeline(region, options) {
  const { samples, unchecked_counties } = sampleZipsForRegion(region);
  if (!samples.length) {
    return {
      status: 'not_configured',
      reason: 'No sample ZIP codes configured for region counties.',
      checked_zips: [],
      unchecked_counties,
      unique_provider_count: 0,
      providers: [],
    };
  }
  const usacOpts = withOriginAllow(USAC_ALLOWED_ORIGINS, options);
  const pageSize = 1000;
  const maxPages = Math.max(1, Math.min(20, Number(options.maxPages) || 10));
  const byZip = [];
  const allCarriers = new Map();
  for (const { zip, county } of samples) {
    const zipCarriers = new Map();
    const types = new Set();
    const seenPages = new Set();
    let totalRows = 0;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const offset = pageIndex * pageSize;
      const url = `${USAC_LIFELINE_URL}?zip_code=${encodeURIComponent(zip)}&$limit=${pageSize}&$offset=${offset}&$order=:id`;
      const rows = JSON.parse(await publicText(url, usacOpts));
      if (!Array.isArray(rows)) throw new Error(GENERIC_API_ERROR);
      const pageKey = sha256(JSON.stringify(rows));
      if (seenPages.has(pageKey)) throw new Error(GENERIC_API_ERROR);
      seenPages.add(pageKey);
      totalRows += rows.length;
      for (const r of rows) {
        if (!r || typeof r !== 'object' || Array.isArray(r) || !safeRecord(r)) continue;
        const company = safeExternalStr(r.company, 200);
        const type = safeExternalStr(r.carrier_type, 80);
        if (!company || (r.carrier_type && !type)) continue;
        if (type) types.add(type);
        if (!zipCarriers.has(company)) zipCarriers.set(company, { company, carrier_types: new Set() });
        if (type) zipCarriers.get(company).carrier_types.add(type);
        if (!allCarriers.has(company)) {
          allCarriers.set(company, {
            company,
            carrier_types: new Set(),
            zips: new Set(),
          });
        }
        if (type) allCarriers.get(company).carrier_types.add(type);
        allCarriers.get(company).zips.add(zip);
      }
      if (rows.length < pageSize) break;
      if (pageIndex + 1 >= maxPages) throw new Error(GENERIC_API_ERROR);
    }
    byZip.push({
      zip,
      county,
      row_count: totalRows,
      provider_count: zipCarriers.size,
      carrier_types: [...types].sort(),
    });
  }
  const providers = [...allCarriers.values()]
    .map(p => ({ company: p.company, carrier_types: [...p.carrier_types].sort(), zips: [...p.zips].sort() }))
    .sort((a, b) => a.company.localeCompare(b.company));
  let status = 'ok';
  if (!providers.length) status = 'warning';
  else if (unchecked_counties.length) status = 'partial';
  return {
    status,
    checked_zips: byZip,
    unchecked_counties,
    unique_provider_count: providers.length,
    providers,
  };
}

async function checkHrsaHpsa(region, options) {
  const hrsaOpts = withOriginAllow(HRSA_ALLOWED_ORIGINS, options);
  const layerErrors = [];
  const rawRows = await hrsaShortageAreas({
    region,
    includeWithdrawn: false,
    maxPages: options.maxPages ?? 10,
    ...hrsaOpts,
    onError: (_url, layer) => {
      layerErrors.push({
        layer: layer?.id ?? null,
        discipline: layer?.discipline || '',
        message: GENERIC_API_ERROR,
      });
    },
  });

  const byKey = new Map();
  for (const row of rawRows) {
    if (!row || typeof row !== 'object' || !safeRecord(row)) continue;
    const hpsaId = safeExternalStr(row.hpsa_id, 60);
    const name = safeExternalStr(row.name, 200);
    const discipline = safeExternalStr(row.discipline, 60);
    const status = safeExternalStr(row.status, 60);
    const type = safeExternalStr(row.type, 80);
    const lastUpdated = safeExternalStr(row.updated, 40);
    const county = safeExternalStr(row.county, 80);
    const city = safeExternalStr(row.city, 80);
    if (!hpsaId || !name || !county) continue;
    if ((row.status && !status) || (row.type && !type) || (row.city && !city) || (row.discipline && !discipline)) continue;
    const key = `${discipline}:${hpsaId}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        hpsa_id: hpsaId,
        name,
        discipline,
        layer: row.layer ?? null,
        status,
        type,
        score: typeof row.score === 'number' && Number.isFinite(row.score) ? row.score : null,
        last_updated: lastUpdated,
        counties: new Set([county]),
        ...(city ? { city } : {}),
      });
    } else {
      byKey.get(key).counties.add(county);
    }
  }

  const items = [...byKey.values()]
    .map(item => ({ ...item, counties: [...item.counties].sort() }))
    .sort((a, b) => a.discipline.localeCompare(b.discipline) || (b.score ?? 0) - (a.score ?? 0) || a.name.localeCompare(b.name));

  const counts = {
    dental: items.filter(i => /dental/i.test(i.discipline)).length,
    mental_health: items.filter(i => /mental/i.test(i.discipline)).length,
    primary_care: items.filter(i => /primary/i.test(i.discipline)).length,
  };

  let status = 'ok';
  if (layerErrors.length >= HPSA_LAYERS.length) status = 'error';
  else if (layerErrors.length > 0) status = 'incomplete';

  return {
    status,
    total: items.length,
    counts,
    items,
    ...(layerErrors.length ? { errors: layerErrors } : {}),
  };
}

export function formatFactsReport(report) {
  const lines = [`# Facts & Official API Check (${report.checked_date})`, ''];
  if (report.offline) lines.push('_Offline mode: local inventory only; no live API requests were made._', '');

  lines.push('## 1. SSA COLA / SSI / SGA (Federal Register)');
  if (report.ssa.status === 'skipped_offline') {
    lines.push('- Skipped (offline). Local facts inventoried: ' + report.ssa.local_facts.map(f => `${f.id}=${f.value}`).join(', '));
  } else if (report.ssa.status === 'error') {
    lines.push(`- Error: ${GENERIC_API_ERROR}`);
  } else {
    const s = report.ssa;
    const title = safeExternalStr(s.title, 300);
    const docNum = safeExternalStr(s.document_number, 60);
    const pubDate = safeExternalStr(s.publication_date, 40);
    const url = safeExternalStr(s.html_url, 300);
    lines.push(`- Status: **${s.status}** — Notice: **${title}** (${docNum}, published ${pubDate})${url ? ` — ${url}` : ''}`);
    lines.push(`- Extracted (${s.year || '?'}): COLA ${s.cola_percent || '?'}, SSI single ${s.extracted.ssi_individual || '?'}, SSI couple ${s.extracted.ssi_couple || '?'}, SGA non-blind ${s.extracted.sga_nonblind || '?'}, SGA blind ${s.extracted.sga_blind || '?'}`);
    for (const c of s.comparisons) {
      lines.push(`  - \`${c.id}\`: **${c.status}** (facts.json: ${c.fact_value ?? 'missing'} vs. official: ${c.official_value ?? 'missing'})`);
    }
  }
  lines.push('');

  lines.push('## 2. eCFR Cited Regulations (learn.json & facts.json)');
  if (report.ecfr.status === 'skipped_offline') {
    lines.push(`- Skipped (offline). Found ${report.ecfr.citations.length} unique eCFR citations to verify.`);
  } else {
    lines.push(`- Status: **${report.ecfr.status}** — Checked ${report.ecfr.checked_count} unique eCFR citations (${report.ecfr.flagged_count} flagged).`);
    if (report.ecfr.flagged.length) {
      for (const f of report.ecfr.flagged) {
        const used = f.refs.map(r => `${r.file}:${r.id}`).join(', ');
        const safeCite = safeExternalStr(f.cite, 200) || 'eCFR citation';
        lines.push(`  - **FLAGGED (${f.status})** ${safeCite} — ${f.reason || GENERIC_API_ERROR} (used in: ${used})`);
      }
    } else {
      lines.push('  - All cited regulations are active (`removed: false`).');
    }
  }
  lines.push('');

  lines.push('## 3. Lifeline Providers (USAC Open Data)');
  if (report.lifeline.status === 'skipped_offline') {
    lines.push('- Skipped (offline). Representative ZIPs: ' + (report.lifeline.sample_zips.map(z => `${z.zip} (${z.county})`).join(', ') || 'none configured'));
  } else if (report.lifeline.status === 'not_configured') {
    lines.push(`- Skipped (not configured): no sample ZIP codes configured for ${report.region.counties.join(', ')}.`);
  } else if (report.lifeline.status === 'error') {
    lines.push(`- Error: ${GENERIC_API_ERROR}`);
  } else {
    lines.push(`- Active Lifeline ETC carriers across sample ZIPs: **${report.lifeline.unique_provider_count}** unique providers.`);
    for (const z of report.lifeline.checked_zips) {
      lines.push(`  - ZIP ${z.zip} (${z.county}): ${z.provider_count} carriers (${z.carrier_types.join(', ') || 'none'})`);
    }
    if (report.lifeline.unchecked_counties?.length) {
      lines.push(`  - Unchecked counties (no sample ZIP configured): ${report.lifeline.unchecked_counties.join(', ')}`);
    }
  }
  lines.push('');

  lines.push('## 4. Health Professional Shortage Areas (HRSA HPSA)');
  const layerIds = HPSA_LAYERS.map(l => l.id).join(', ');
  if (report.hpsa.status === 'skipped_offline') {
    lines.push(`- Skipped (offline). Would query HRSA HPSA layers ${layerIds} for ${report.region.counties.join(', ')}.`);
  } else if (report.hpsa.status === 'error') {
    lines.push(`- Error: ${GENERIC_API_ERROR}`);
  } else {
    const c = report.hpsa.counts;
    const prefix = report.hpsa.status === 'incomplete' ? 'Incomplete HRSA HPSA check' : 'Active/non-withdrawn HPSAs';
    lines.push(`- ${prefix} (${report.hpsa.total} total: ${c.dental} Dental, ${c.mental_health} Mental Health, ${c.primary_care} Primary Care):`);
    for (const item of report.hpsa.items) {
      const name = safeExternalStr(item.name, 200);
      const discipline = safeExternalStr(item.discipline, 60);
      const status = safeExternalStr(item.status, 60);
      const type = safeExternalStr(item.type, 80);
      const updated = safeExternalStr(item.last_updated, 40);
      if (!name) continue;
      lines.push(`  - [${discipline}] ${name} (${item.counties.join('/')}) — ${status}, ${type}, Score ${item.score ?? '?'}, updated ${updated || '?'}`);
    }
  }
  return lines.join('\n') + '\n';
}

export async function checkFederalFacts({
  factsPath = 'public/content/facts.json',
  learnPath = 'public/content/learn.json',
  region = REGION,
  offline = false,
  ...options
} = {}) {
  const factsData = JSON.parse(readFileSync(factsPath, 'utf8'));
  const learnData = JSON.parse(readFileSync(learnPath, 'utf8'));
  const citations = collectEcfrCitations(factsData, learnData);
  const checked_date = nyDate(new Date(), region.timezone || REGION.timezone);

  if (offline) {
    const localFacts = (factsData?.facts || [])
      .filter(f => /^(?:ssi|ssdi)-/.test(String(f.id || '')))
      .map(f => ({ id: f.id, value: f.value, as_of: f.as_of }));
    const { samples, unchecked_counties } = sampleZipsForRegion(region);
    return {
      checked_date,
      offline: true,
      region: { stateCode: region.stateCode || 'NY', counties: region.counties },
      ssa: { status: 'skipped_offline', local_facts: localFacts },
      ecfr: { status: 'skipped_offline', citations },
      lifeline: { status: 'skipped_offline', sample_zips: samples, unchecked_counties },
      hpsa: { status: 'skipped_offline', layers: HPSA_LAYERS.map(l => l.id) },
    };
  }

  let ssa;
  try { ssa = await checkSsaFederalRegister(factsData, options); }
  catch { ssa = { status: 'error', error: GENERIC_API_ERROR, comparisons: [] }; }

  const ecfr = await checkEcfrCitations(citations, options);

  let lifeline;
  try { lifeline = await checkUsacLifeline(region, options); }
  catch { lifeline = { status: 'error', error: GENERIC_API_ERROR, checked_zips: [], unchecked_counties: [], unique_provider_count: 0, providers: [] }; }

  let hpsa;
  try { hpsa = await checkHrsaHpsa(region, options); }
  catch { hpsa = { status: 'error', error: GENERIC_API_ERROR, total: 0, counts: { dental: 0, mental_health: 0, primary_care: 0 }, items: [] }; }

  return {
    checked_date,
    offline: false,
    region: { stateCode: region.stateCode || 'NY', counties: region.counties },
    ssa,
    ecfr,
    lifeline,
    hpsa,
  };
}

function checkSafeJsonOut(outPath, factsPath, learnPath) {
  const cwd = process.cwd();
  const resolvedOut = resolve(cwd, outPath);
  const resolvedFacts = resolve(cwd, factsPath);
  const resolvedLearn = resolve(cwd, learnPath);
  const resolvedPublic = resolve(cwd, 'public');
  const inside = (parent, child) => {
    const rel = relative(parent, child);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
  };
  if (resolvedOut === resolvedFacts || resolvedOut === resolvedLearn || inside(resolvedPublic, resolvedOut)) {
    throw Object.assign(new Error('Refusing --json output path inside protected content or source inputs.'), {
      code: 'UNSAFE_OUTPUT_PATH',
    });
  }
  const realPublic = existsSync(resolvedPublic) ? realpathSync(resolvedPublic) : resolvedPublic;
  let checkDir = dirname(resolvedOut);
  while (!existsSync(checkDir) && dirname(checkDir) !== checkDir) checkDir = dirname(checkDir);
  if (existsSync(checkDir)) {
    const realOut = join(realpathSync(checkDir), relative(checkDir, resolvedOut));
    if (inside(realPublic, realOut)) {
      throw Object.assign(new Error('Refusing --json output path inside protected content or source inputs.'), {
        code: 'UNSAFE_OUTPUT_PATH',
      });
    }
  }
  return resolvedOut;
}

export async function runFactsCheck(args = [], options = {}) {
  const { values } = parseArgs({
    args,
    options: {
      json: { type: 'string' },
      offline: { type: 'boolean' },
      facts: { type: 'string' },
      learn: { type: 'string' },
    },
  });
  const factsPath = values.facts || 'public/content/facts.json';
  const learnPath = values.learn || 'public/content/learn.json';
  const safeJsonPath = values.json ? checkSafeJsonOut(values.json, factsPath, learnPath) : '';
  const report = await checkFederalFacts({
    factsPath,
    learnPath,
    offline: values.offline === true,
    ...options,
  });
  if (safeJsonPath) {
    mkdirSync(dirname(safeJsonPath), { recursive: true });
    writeFileSync(safeJsonPath, JSON.stringify(report, null, 2) + '\n');
  }
  return { report, text: formatFactsReport(report) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFactsCheck(process.argv.slice(2))
    .then(({ text }) => process.stdout.write(text))
    .catch(err => {
      console.error(err?.code === 'UNSAFE_OUTPUT_PATH' ? err.message : GENERIC_API_ERROR);
      process.exitCode = 1;
    });
}
