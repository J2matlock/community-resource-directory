import { REGION } from '../../src/region.js';
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const denied = new BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '3ffe::/16', '3fff::/20', '2620:4f:8000::/48',
]) {
  const [ip, bits] = cidr.split('/');
  denied.addSubnet(ip, Number(bits), ip.includes(':') ? 'ipv6' : 'ipv4');
}

export function isBlockedIp(ip) {
  const family = isIP(ip);
  // Only global unicast IPv6. This also rejects mapped IPv4, NAT64 and scoped addresses.
  if (family === 6) return !/^[23][0-9a-f]{3}:/i.test(ip) || ip.includes('%') || denied.check(ip, 'ipv6');
  return family !== 4 || denied.check(ip);
}

function blocked() {
  throw Object.assign(new Error('Blocked unsafe URL or IP address'), { code: 'UNSAFE_URL' });
}

export async function assertSafeUrl(input, { lookupImpl = lookup } = {}) {
  let url;
  try { url = new URL(input); } catch { blocked(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) blocked();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)(localhost|local|internal)\.?$/i.test(host)) blocked();
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await lookupImpl(host, { all: true });
  if (!addresses.length || addresses.some(({ address }) => isBlockedIp(address))) blocked();
  return { url, addresses };
}

export function visibleText(html) {
  return html.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^<>]*>/g, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

const volatileTimestamp = /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?/gi;
const volatileToken = /\b(?:csrf(?:[_-]?token)?|nonce|timestamp)\b["'\s:=]+[\w+/=-]+/gi;
export function normalizeTextForHash(html) {
  return visibleText(html.replace(/<time\b[^>]*>[\s\S]*?<\/time>/gi, ' '))
    .replace(volatileToken, '').replace(volatileTimestamp, '')
    .replace(/\s+/g, ' ').trim();
}

// Keep visible <time> values (even ISO dates) while still ignoring generated
// timestamps outside that markup. The legacy comparison stays unchanged.
const timeOrStamp = new RegExp(/<time\b[^>]*>[\s\S]*?<\/time\s*>/.source + '|' + volatileTimestamp.source, 'gi');
export function normalizeSemanticText(html) {
  const text = html.replace(timeOrStamp, match => match.startsWith('<') ? match : '');
  return visibleText(text).replace(volatileToken, '').replace(/\s+/g, ' ').trim();
}

export const sha256 = text => createHash('sha256').update(text).digest('hex');

// Pin the actual socket to the answers checked above, retaining Host, SNI and
// certificate checks. A second DNS lookup here would permit DNS rebinding.
function request(url, { method, headers, signal }, addresses) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method, headers, signal, agent: false, rejectUnauthorized: true,
      lookup(_host, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, res => resolve({
      status: res.statusCode, headers: new Headers(res.headers), body: res,
    }));
    req.on('error', reject);
    req.end();
  });
}

const queues = new Map();
async function polite(host, interval, task) {
  const previous = queues.get(host);
  let release;
  const next = new Promise(resolve => { release = resolve; });
  queues.set(host, next);
  await previous;
  try { return await task(); }
  finally {
    sleep(interval).then(() => {
      if (queues.get(host) === next) queues.delete(host);
      release();
    });
  }
}

async function readBody(response, maxBytes, preview) {
  const { body, headers, status } = response;
  if (!body) return Buffer.alloc(0);
  const chunks = [];
  let bytes = 0;
  try {
    if (status === 304 || (preview && status < 400)) return Buffer.alloc(0);
    if (!preview && Number(headers.get('content-length')) > maxBytes) throw new Error('Body exceeds byte limit');
    for await (const chunk of body) {
      if (preview && chunk.length + bytes >= maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - bytes));
        break;
      }
      bytes += chunk.length;
      if (bytes > maxBytes) throw new Error('Body exceeds byte limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } finally {
    body.destroy?.();
    body.cancel?.().catch(() => {});
  }
}

const agent = REGION.siteName.replace(/[^a-z0-9]/gi, '') || 'Directory';
export const MAX_REDIRECTS = 5;
export async function safeFetch(input, {
  fetchImpl, lookupImpl, timeoutMs = 12000, maxBytes = 2 * 1024 * 1024,
  intervalMs = 600, method = 'GET', headers = {}, preview = false,
  allowUrl = () => true, hashContent = true, ifNoneMatch, ifModifiedSince,
} = {}) {
  const chain = [];
  let current = String(input);
  const requestHeaders = headers instanceof Headers ? Object.fromEntries(headers) : { ...headers };
  for (const [name, value] of [['If-None-Match', ifNoneMatch], ['If-Modified-Since', ifModifiedSince]]) {
    if (typeof value !== 'string' || !value || value.length > 500 || /[^\x20-\x7e]/.test(value)) continue;
    for (const key of Object.keys(requestHeaders)) if (key.toLowerCase() === name.toLowerCase()) delete requestHeaders[key];
    requestHeaders[name] = value;
  }
  try {
    while (true) {
      const parsed = new URL(current);
      if (!allowUrl(parsed)) blocked();
      const host = parsed.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
      const result = await polite(host, intervalMs, async () => {
        const controller = new AbortController();
        const { signal } = controller;
        const timeout = new Promise((_, reject) => {
          signal.onabort = () => reject(signal.reason);
        });
        const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
        async function hop() {
          const { url, addresses } = await assertSafeUrl(current, { lookupImpl });
          signal.throwIfAborted();
          const options = { method, signal, redirect: 'manual', headers: {
            'User-Agent': agent + '-Monitor/1.0 (+' + new URL('/about', REGION.siteUrl).href + ')',
            'Accept-Encoding': 'identity', ...requestHeaders,
          } };
          const response = fetchImpl ? await fetchImpl(url.href, options) : await request(url, options, addresses);
          const { status, headers: received } = response;
          const location = received.get('location');
          if (status >= 300 && status < 400 && status !== 304 && location) {
            response.body?.destroy?.();
            response.body?.cancel?.().catch(() => {});
            return { status, to: new URL(location, url).href };
          }
          const bytes = await readBody(response, maxBytes, preview);
          const body = bytes.toString('utf8');
          const hash = hashContent && status !== 304;
          const contentHash = hash ? sha256(normalizeTextForHash(body)) : '';
          return { status, headers: received, body, chain, finalUrl: url.href,
            ok: status >= 200 && status < 300, notModified: status === 304,
            etag: received.get('etag') || '', lastModified: received.get('last-modified') || '',
            contentType: received.get('content-type') || '',
            rawSha256: hash ? sha256(bytes) : '',
            contentHash, semanticHash: hash && /<time\b/i.test(body) ? sha256(normalizeSemanticText(body)) : contentHash };
        }
        try { return await Promise.race([hop(), timeout]); }
        finally { clearTimeout(timer); }
      });
      if (!result.to) return result;
      if (chain.length >= MAX_REDIRECTS) throw Object.assign(new Error('Too many redirects'), { code: 'REDIRECT_LIMIT' });
      // Once a redirect crosses an origin, never restore the original
      // validators, even if a later hop comes back to the starting origin.
      if (new URL(result.to).origin !== parsed.origin) {
        for (const key of Object.keys(requestHeaders)) {
          if (/^(?:if-none-match|if-modified-since|authorization|cookie)$/i.test(key)) delete requestHeaders[key];
        }
      }
      chain.push(result);
      current = result.to;
    }
  } catch (err) {
    throw Object.assign(err, { chain, finalUrl: current });
  }
}

export async function publicText(url, options) {
  const response = await safeFetch(url, { ...options, hashContent: false });
  if (!response.ok) throw new Error('Public source returned HTTP ' + response.status);
  return response.body;
}
