// Shared protections for the public forms (rule 5): Turnstile check and a
// per-sender hourly limit keyed by a salted hash of the IP address (the
// address itself is never stored).

import { json, readLimited, isJson } from '../http.js';

export async function rateHashes(salt, formName, ip, now = Date.now()) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Promise.all([now, now - 86_400_000].map(async (time) => {
    const day = new Date(time).toISOString().slice(0, 10);
    const data = encoder.encode(`${formName}:${day}:${ip}`);
    const hash = await crypto.subtle.sign('HMAC', key, data);
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  }));
}

// Cloudflare's documented test secrets ("1x000…", "2x000…", "3x000…") don't
// report the real hostname; they're only ever used on this computer.
function isTestSecret(secret) {
  return /^[123]x0{20,}/.test(secret);
}

// `action` names the form (set as data-action on its widget), so a pass
// earned on one form can't be spent on another.
export async function verifyTurnstile(env, token, ip, hostname, action) {
  if (!env.TURNSTILE_SECRET_KEY) {
    console.error('ERR_INTERNAL');
    return false;
  }
  if (typeof token !== 'string' || !token || token.length > 2048) return false;
  const body = new FormData();
  body.append('secret', env.TURNSTILE_SECRET_KEY);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body, signal: AbortSignal.timeout(8000) });
    const out = await res.json();
    if (out.success !== true) return false;
    return isTestSecret(env.TURNSTILE_SECRET_KEY) || (out.hostname === hostname && out.action === action);
  } catch {
    console.error('ERR_INTERNAL');
    return false;
  }
}

// Checks and records one use in the same step, so requests sent at the same
// moment can't slip past the limit. `table` is a fixed table name from this
// code, never user input. Returns true if this request is allowed.
export async function takeHourlySlot(db, table, [ipHash, previousHash], perSender, overall) {
  if (!/^[a-z_]+$/.test(table)) throw new Error('bad table name');
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
  const [slot] = await db.batch([
    db.prepare(`INSERT INTO ${table} (ip_hash) SELECT ?
      WHERE (SELECT COUNT(*) FROM ${table} WHERE ip_hash IN (?, ?) AND created_at > ?) < ?
        AND (SELECT COUNT(*) FROM ${table} WHERE created_at > ?) < ?`)
      .bind(ipHash, ipHash, previousHash, hourAgo, perSender, hourAgo, overall),
    db.prepare(`DELETE FROM ${table} WHERE created_at < ?`).bind(dayAgo),
  ]);
  return slot.meta.changes === 1;
}

// The opening steps shared by the anonymous forms: JSON only, size limit,
// trap field, settings present, Turnstile. Returns { input, hashes } to carry on,
// or { response } to send back straight away.
export async function readAnonymousForm(request, env, url, maxBytes, action) {
  if (!isJson(request)) return { response: json({ error: 'Send JSON.' }, 415) };
  if (Number(request.headers.get('Content-Length') || 0) > maxBytes) return { response: json({ error: 'That is too long.' }, 413) };
  const text = await readLimited(request, maxBytes);
  if (text === null) return { response: json({ error: 'That is too long.' }, 413) };
  let input;
  try { input = JSON.parse(text); } catch { return { response: json({ error: 'Could not read the form.' }, 400) }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { response: json({ error: 'Could not read the form.' }, 400) };
  if (typeof input.nickname === 'string' && input.nickname.trim() !== '') return { response: json({ ok: true }, 200) };
  if (!env.IP_SALT) {
    console.error('ERR_INTERNAL');
    return { response: json({ error: 'The form is not available right now. Please try again later.' }, 503) };
  }
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!(await verifyTurnstile(env, input.turnstile_token, ip, url.hostname, action))) {
    return { response: json({ error: 'The "are you human" check didn\'t work. Please try again.' }, 403) };
  }
  return { input, hashes: await rateHashes(env.IP_SALT, action, ip) };
}
