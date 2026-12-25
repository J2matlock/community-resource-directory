// Logged-out GETs only. Test writes and submission defenses in the Workers pool.
const base = process.argv[2]?.replace(/\/+$/, '');
const launched = process.argv.includes('--launched');
if (!base || !URL.canParse(base) || new URL(base).origin !== base || !base.startsWith('https://')) {
  console.error('Usage: node scripts/live-check.mjs https://address [--launched]');
  process.exit(1);
}

async function check(path) {
  const restricted = !launched || path === '/admin/' || path.startsWith('/api/admin/');
  const res = await fetch(base + path, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const header = name => res.headers.get(name) || '';
  const errors = [];
  const expect = (ok, message) => { if (!ok) errors.push(message); };
  const cache = header('cache-control');
  const login = res.status >= 300 && res.status < 400 &&
    /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\//i.test(header('location'));
  if (restricted) {
    expect([401, 403].includes(res.status) || login, 'expected access denial');
    if (!login) expect(/\bno-store\b/i.test(cache), 'missing no-store');
    await res.body?.cancel();
  } else {
    expect(res.status === 200, 'expected 200');
    expect(header('x-content-type-options') === 'nosniff', 'missing nosniff');
    expect(header('x-frame-options') === 'DENY', 'framing allowed');
    expect(header('content-security-policy').includes("frame-ancestors 'none'"), 'missing CSP frame restriction');
    expect(/max-age=[1-9]/i.test(header('strict-transport-security')), 'missing HSTS');
    expect(['no-referrer', 'strict-origin-when-cross-origin'].includes(header('referrer-policy')), 'unsafe referrer policy');
    if (path !== '/emergency') expect(/\bno-cache\b/i.test(cache), 'missing no-cache');
    const body = await res.text();
    expect(!/private_notes|privateNotes|"(?:visibility|retired)"\s*:/.test(body), 'private field');
    if (path === '/api/listings') {
      expect(header('etag'), 'missing ETag');
      expect(Array.isArray(JSON.parse(body).listings), 'missing listings array');
    } else {
      expect(header('content-type').includes('text/html') && body.includes('988'), 'missing crisis page content');
    }
  }
  if (errors.length) process.exitCode = 1;
  console.log(`${errors.length ? 'FAIL' : 'PASS'} GET ${path} → ${res.status} ${errors.join(', ')}`);
}

for (const path of ['/', '/learn', '/needs', '/help', '/flyer', '/about', '/request', '/emergency',
  '/api/listings', '/admin/', '/api/admin/listings', '/api/admin/health', '/api/admin/automation/overview']) {
  try {
    await check(path);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL GET ${path} (${error.name})`);
  }
}
