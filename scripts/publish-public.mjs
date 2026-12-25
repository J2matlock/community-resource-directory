// Make (or refresh) the public, open-source copy of this project in a separate
// folder, with only an allow-list of code, neutral settings, and none of the
// owner's planning docs, data or secrets. Then scan it for anything private.
//   node scripts/publish-public.mjs --out <folder>    build + scan only
//   node scripts/publish-public.mjs [targetFolder] --commit   also git-commit there
// Pushing to GitHub is a separate step the owner approves (it publishes).

import { parseArgs } from 'node:util';
import { tmpdir } from 'node:os';
import { INTERNAL_TERMS } from '../src/local/internal-terms.js';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, lstatSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  out: { type: 'string' }, 'dry-run': { type: 'boolean' }, commit: { type: 'boolean' },
} });
const { commit, 'dry-run': dryRun } = values;
if (positionals.length > 1 || (values.out && positionals.length) || (commit && dryRun)) {
  throw new Error('Use one destination and choose either --commit or --dry-run.');
}
const destination = resolve(values.out ?? positionals[0] ?? '../resource-directory-public');

// Never recursively copy a directory. A scratch export beside a test or
// connector must not become public just because of where it was saved.
const under = (dir, files) => files.trim().split(/\s+/).map(name => dir + '/' + name);
const templates = ['README.md', 'LICENSE', 'SETUP.md', 'OPERATIONS.md', 'SECURITY.md', 'CONTRIBUTING.md', 'wrangler.jsonc'];
const EXTRA_TEMPLATES = { 'open-source/ci.yml': '.github/workflows/ci.yml' };
const COPY = [
  'package.json', 'package-lock.json', 'vitest.config.js', '.gitignore',
  ...templates.map(name => 'open-source/' + name),
  ...Object.keys(EXTRA_TEMPLATES),
  ...under('migrations', `
    0001_initial.sql 0002_request_rate.sql 0003_barrier_reports.sql 0004_help_suggestions.sql
    0005_site_notice.sql 0006_checked_online.sql 0007_sources.sql 0008_review_items.sql
    0009_site_pause.sql 0010_listing_reports.sql 0011_review_applied.sql 0012_safety_integrity.sql
    0013_verification_events_and_indexes.sql 0014_access_fields_and_automation.sql
    0015_stable_category_ids.sql`),
  ...under('public', `
    _headers about.html emergency.html favicon.svg flyer.html help.html index.html learn.html
    manifest.webmanifest needs.html og-image.png request-thanks.html request.html sw.js terms.html`),
  ...under('public/admin', `
    admin.css admin.js index.html`),
  ...under('public/admin/modules', `
    automation.js barriers.js calls.js drafts.js editor.js health.js history.js listings.js lists.js
    notice.js recheck.js reports.js requests.js review.js state.js ui.js`),
  ...under('public/content', `
    facts.json help.json learn.json needs.json words.json`),
  ...under('public/css', `
    flyer.css site.css`),
  ...under('public/icons', `
    hills.svg icon-192.png icon-512.png icon-maskable-512.png`),
  ...under('public/js', `
    directory.js flyer.js help.js learn.js nav.js needs.js paused.js qr.js request.js safety.js
    search.js turnstile.js`),
  ...under('public/js/directory', `
    cards.js dom.js events.js format.js handout.js search-ui.js url-state.js`),
  ...under('scripts', `
    add-live.mjs apply-region.mjs backup-to-sql.mjs backup.mjs content-check.mjs facts-api-check.mjs
    init-region.mjs link-check.mjs live-check.mjs local-db-drift.mjs mco-evidence-lib.mjs
    mco-history-lib.mjs mco-match.mjs medicaid-providers.mjs npi-lib.mjs owner-edits-lib.mjs
    owner-edits.mjs page-text.mjs pnds-lib.mjs prepare-additions.mjs privacy-check.mjs
    publish-public.mjs read-xlsx.mjs refresh-triage.mjs refresh-wrap.mjs review-answers.mjs
    search-check.mjs seed-local.mjs seed-mco-review.mjs seed-review.mjs sync-local.mjs
    update-live.mjs validate-region.mjs verify-refresh-batch.mjs`),
  ...under('scripts/lib', `
    refresh-snapshot.mjs refresh-triage.mjs refresh-verify.mjs`),
  ...under('scripts/monitor/connectors', `
    cms-provider-data.mjs hrsa-health-centers.mjs hud-housing.mjs local-feeds.mjs npi-expanded.mjs
    nys-socrata.mjs oasas-export.mjs`),
  ...under('scripts/monitor', `
    classify-page.mjs content-inventory.mjs content-monitor.mjs dedup-and-score.mjs digest.mjs
    reconcile-records.mjs run.mjs safe-fetch.mjs stage-proposals.mjs structured-data.mjs web-monitor.mjs`),
  ...under('src', `
    auth.js backup.js email.js http.js index.js region.js validate.js xlsx.js`),
  ...under('src/db', `
    admin.js automation.js notice.js public.js review.js`),
  ...under('src/lib', `
    backup-tables.js category-registry.js crisis-bar.js form-guard.js listing-rules.js neutral-id.js
    site-names.js`),
  ...under('src/routes', `
    admin-api.js barriers.js error-pages.js listing-reports.js pages.js paused.js provider-form.js`),
  ...under('test-node', `
    admin-modules.test.mjs backup-restore-roundtrip.test.mjs content-integrity.test.mjs
    directory-modules.test.mjs fictional-region.test.mjs migration-upgrade.test.mjs
    monitor-upgrade.test.mjs monitor.test.mjs open-data-apis.test.mjs publish-public.test.mjs
    refresh-workflow.test.mjs scripts-integration.test.mjs`),
  ...under('test', `
    admin-saves.test.js automation.test.js backup.test.js barriers.test.js error-pages.test.js
    helpers.js listing-reports.test.js listings-cache.test.js mco-evidence-lib.test.js
    mco-history.test.js mco-match.test.js needs-page.test.js npi-lib.test.js owner-edits.test.js
    pages.test.js pause.test.js pnds-lib.test.js qr.test.js recheck-due.test.js review-items.test.js
    rule1-no-client-info.test.js rule2-no-dv-shelter-location.test.js rule3-only-owner-can-edit.test.js
    rule4-private-data-never-public.test.js rule5-untrusted-input.test.js search.test.js setup.js
    shared-rules.test.js sources.test.js suggestions.test.js verification-events.test.js`),
  ...under('test/e2e', `
    admin-workflows.mjs dv-safety.mjs helpers.mjs mobile-a11y.mjs public-core.mjs
    service-worker.mjs smoke.mjs`),
  ...under('test/fixtures', `
    sample-listings.js`),
];
const FROM_TEMPLATE = {
  ...Object.fromEntries(templates.map(name => ['open-source/' + name, name])),
  ...EXTRA_TEMPLATES,
};

const marker = '.public-export-marker';
const source = realpathSync('.');
if (source !== realpathSync(join(import.meta.dirname, '..'))) throw new Error('Run the publisher from the project root.');

function contains(parent, child) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

function rejectLinks(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`Refusing symlink: ${path}`);
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) rejectLinks(join(path, child));
  } else if (!stat.isFile()) throw new Error(`Unexpected file type: ${path}`);
}

// Resolve the closest existing parent even when creating nested directories.
function checkedPath(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error(`Refusing symlink: ${path}`);
  if (dirname(path) === path) return realpathSync(path);
  const parent = checkedPath(dirname(path));
  return stat ? realpathSync(path) : join(parent, basename(path));
}

function checkDestination() {
  const dest = checkedPath(destination);
  if (contains(source, dest) || contains(dest, source)) throw new Error('Export and source directories must not overlap.');
  if (!existsSync(dest)) return;
  if (!lstatSync(dest).isDirectory()) throw new Error('Target must be a directory.');
  if (readdirSync(dest).length && !lstatSync(join(dest, marker), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Refusing to refresh a non-empty target without ${marker}.`);
  }
  rejectLinks(dest);
  if (existsSync(join(dest, '.git')) && !lstatSync(join(dest, '.git')).isDirectory()) throw new Error('Refusing linked git worktree.');
}

function collectSecrets(jsonc, secrets) {
  // Match complete quoted strings first so URLs, escapes and literal ',}' survive.
  const stripped = jsonc.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('/') ? ' ' : token);
  const json = stripped.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token);
  let config;
  try { config = JSON.parse(json); }
  catch { throw new Error('Cannot scan invalid wrangler.jsonc. Check the JSON and comments.'); }
  const setting = /(?:^|_)(?:ACCOUNT_ID|DATABASE_ID|DB_ID|AUD|AUDIENCE|TEAM_DOMAIN|TURNSTILE_SITE_KEY|ADMIN_EMAIL|FORWARD_TO|IP_SALT|SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)(?:_|$)/i;
  function visit(value, sensitive = false) {
    if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        const bindingValue = key === 'value' && setting.test(value.binding || value.name);
        visit(item, sensitive || bindingValue || setting.test(key));
      }
    } else if (sensitive && typeof value === 'string' && value.trim()
        && !/^(?:0{8}-0{4}-0{4}-0{4}-0{12}|https:\/\/your-team\.cloudflareaccess\.com|1x0+AA)$/.test(value)) {
      secrets.push(value.trim());
    }
  }
  visit(config);
}

function build(target) {
  for (const [from, to] of [...COPY.map((path) => [path, path]), ...Object.entries(FROM_TEMPLATE)]) {
    const path = checkedPath(resolve(from));
    if (!contains(source, path) || !existsSync(path)) throw new Error(`Missing or unsafe allowlisted path: ${from}`);
    if (!lstatSync(path).isFile()) throw new Error('Expected allowlisted file: ' + from);
    mkdirSync(dirname(join(target, to)), { recursive: true });
    cpSync(path, join(target, to));
  }
  writeFileSync(join(target, marker), 'Generated public export. Refresh replaces all content except .git.\n');

  mkdirSync(join(target, 'src/local'), { recursive: true });
  // Neutral versions of local-only pieces.
  writeFileSync(join(target, 'src/local/internal-terms.js'), `// Words that mark something as internal to a partner organization (for
// example a hospital's unit names or staff shorthand). Public listing fields
// containing them get a warning. Add your own, e.g. [/\\bABC Hospital unit\\b/i].
export const INTERNAL_TERMS = [];
`);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  pkg.name = 'community-resource-directory';
  // Keep public scripts aligned with the source package.
  for (const [name, command] of Object.entries(pkg.scripts)) {
    const file = command.match(/^node (scripts\/[^ ]+)/)?.[1];
    if ((file && !COPY.includes(file)) || ['seed:real', 'seed:draft'].includes(name)) delete pkg.scripts[name];
  }
  writeFileSync(join(target, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

  // npm deprecation messages can include an individual maintainer's email.
  // Retain the warning and every dependency version and integrity hash.
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  lock.name = 'community-resource-directory';
  if (lock.packages?.['']) lock.packages[''].name = 'community-resource-directory';
  for (const dep of Object.values(lock.packages)) {
    if (dep.deprecated?.includes('@')) dep.deprecated = dep.deprecated.replace(/[\w.+-]+@[\w.-]+/g, '[contact removed]');
  }
  writeFileSync(join(target, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');

  // The draft-only loader relies on private data modules. Export only the
  // practice path, including its local-only migration and insert statements.
  const seed = readFileSync('scripts/seed-local.mjs', 'utf8');
  const sample = seed.replace(/const real = [\s\S]*?const q =/, `const categories = SAMPLE_CATEGORIES;
const plans = SAMPLE_PLANS;
const listings = SAMPLE_LISTINGS;

const q =`).replace(/const kind = real .+;/, "const kind = 'practice listings';")
    .replace(/^\/\/ .*--(?:real|draft).*\n/gm, '');
  if (sample.includes('../data/')) throw new Error('Unexpected private sample loader dependency.');
  writeFileSync(join(target, 'scripts/seed-local.mjs'), sample);

  // Scan everything that will be published.
  const secrets = [];
  if (existsSync('.dev.vars')) {
    for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?(ADMIN_EMAIL|FORWARD_TO|IP_SALT|TURNSTILE_SECRET_KEY)\s*=\s*["']?([^"'#\s]+)/);
      if (m && !['maintainer@your-community.example', 'practice-only-replace-before-use'].includes(m[2].trim()) && !/^1x0+AA$/.test(m[2].trim())) secrets.push(m[2].trim());
    }
  }
  collectSecrets(readFileSync('wrangler.jsonc', 'utf8'), secrets);
  const BANNED = [...INTERNAL_TERMS, /case[ ]?worker at/i];
  // The reference guide's public department mailbox and a synthetic test address.
  const publicAddresses = new Set(['hfal@health.ny.gov', 'name@agency.gov']);
  const problems = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') throw new Error('Unexpected nested repository or dependencies.');
      const p = join(dir, name);
      if (lstatSync(p).isDirectory()) { walk(p); continue; }
      const rel = p.slice(target.length + 1);
      if (/(^|\/)(data|backups|\.claude|\.env[^/]*|\.dev\.vars[^/]*)(\/|$)|LIVE-REMEDIATION-PLAYBOOK\.md/.test(rel)) problems.push(`${rel}: private folder or file`);
      if (/\.(png|jpe?g|gif|webp|ico|woff2?|xlsx|zip|pdf)$/i.test(rel)) continue;
      const text = readFileSync(p, 'utf8');
      for (const s of secrets) if (text.toLowerCase().includes(s.toLowerCase())) problems.push(`${rel}: contains a private setting or secret`);
      for (const re of BANNED) if (re.test(text)) problems.push(`${rel}: contains private terminology`);
      for (const [address, domain] of text.matchAll(/[\w.+-]+@([\w.-]+\.[a-z]{2,})/gi)) {
        if (!publicAddresses.has(address.toLowerCase()) && !/(^|\.)(example\.(org|com|net)|example|test|invalid|your-domain\.org)$/i.test(domain)) {
          problems.push(`${rel}: review unexpected email address`);
        }
      }
    }
  }
  walk(target);
  if (problems.length) {
    console.error(`NOT SAFE TO PUBLISH (${problems.length}):`);
    for (const p of [...new Set(problems)]) console.error(`  - ${p}`);
    throw new Error('Public export failed privacy scan.');
  }
}

if (dryRun) {
  const scratch = mkdtempSync(join(tmpdir(), 'public-check-'));
  try { build(scratch); } finally { rmSync(scratch, { recursive: true, force: true }); }
  console.log('Public staging scan passed. Destination left unchanged.');
  process.exit(0);
}

checkDestination();
const target = checkedPath(destination);
mkdirSync(dirname(target), { recursive: true });
const staging = mkdtempSync(join(dirname(target), '.public-stage-'));
const next = join(staging, 'next');
const previous = join(staging, 'previous');
let safeToClean = true;
try {
  build(next);
  checkDestination();
  if (existsSync(target)) {
    renameSync(target, previous);
    safeToClean = false;
  }
  try {
    if (existsSync(join(previous, '.git'))) renameSync(join(previous, '.git'), join(next, '.git'));
    renameSync(next, target);
    safeToClean = true;
  } catch (err) {
    if (existsSync(join(next, '.git'))) renameSync(join(next, '.git'), join(previous, '.git'));
    if (existsSync(previous)) renameSync(previous, target);
    safeToClean = true;
    throw err;
  }
} finally {
  if (safeToClean) rmSync(staging, { recursive: true, force: true });
  else console.error(`Refresh failed. Original export retained in ${previous}.`);
}
console.log(`Public copy built in ${target} and scanned: nothing private found.`);

if (commit) {
  const git = (...a) => execFileSync('git', a, { cwd: target, encoding: 'utf8' });
  if (!existsSync(join(target, '.git'))) git('init', '-b', 'main');
  git('add', '-A');
  const status = git('status', '--porcelain');
  if (!status.trim()) { console.log('No changes to commit.'); process.exit(0); }
  const source = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  git('commit', '-q', '-m', `Sync from main project (${source})`);
  console.log('Committed in the public copy. Push it only after the owner approves.');
}
