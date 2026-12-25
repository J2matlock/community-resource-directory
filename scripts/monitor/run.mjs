// node scripts/monitor/run.mjs --input listings.json --connectors website,npi --content help,facts
//   --previous prior.json --previous prior.part2.json --out monitor-out/bundle.json --digest monitor-out/digest.md
// Dry runs still check public URLs but never write files. No admin requests.
import { readdirSync, unlinkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { REGION } from '../../src/region.js';
import { publicText, sha256 } from './safe-fetch.mjs';
import { monitorWebsites } from './web-monitor.mjs';
import { activeListing, contentInventory } from './content-inventory.mjs';
import { monitorContent } from './content-monitor.mjs';
import { nysSocrata } from './connectors/nys-socrata.mjs';
import { endpoint as hrsaEndpoint, hrsaHealthCenters } from './connectors/hrsa-health-centers.mjs';
import { directory as oasasDirectory, oasasExport } from './connectors/oasas-export.mjs';
import { npiExpanded } from './connectors/npi-expanded.mjs';
import { localFeeds } from './connectors/local-feeds.mjs';
import { CMS_BASE, cmsProviderData } from './connectors/cms-provider-data.mjs';
import { HUD_BASE, hudHousing } from './connectors/hud-housing.mjs';
import { stageProposals, splitBundle } from './stage-proposals.mjs';
import { digest } from './digest.mjs';

const connectors = { nys_socrata: nysSocrata, oasas: oasasExport, hrsa: hrsaHealthCenters,
  npi: npiExpanded, local_feed: localFeeds, cms: cmsProviderData, hud: hudHousing };
const aliases = { 'nys-socrata': 'nys_socrata', 'oasas-export': 'oasas', 'hrsa-health-centers': 'hrsa',
  'npi-expanded': 'npi', 'local-feeds': 'local_feed', 'cms-provider-data': 'cms', 'hud-housing': 'hud',
  web: 'website' };
const endpoints = { nys_socrata: 'https://data.ny.gov', oasas: oasasDirectory, hrsa: hrsaEndpoint,
  npi: 'https://npiregistry.cms.hhs.gov/api/', local_feed: 'https://www.washingtoncountyny.gov',
  cms: CMS_BASE, hud: HUD_BASE };
// D1 monitor_sources.kind is constrained to migrations/0014 values; keep source_key distinct per connector.
const observationMeta = {
  cms: { source_kind: 'npi', source_name: 'CMS Provider Data Catalog' },
  hud: { source_kind: 'local_feed', source_name: 'HUD & USDA Housing Open Data' },
};

export async function run(args, options = {}) {
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const { values } = parseArgs({ args, options: { input: string, 'public-url': string, connectors: string,
    content: string, previous: { type: 'string', multiple: true },
    'allow-cdta-gtfs': flag, 'expanded-nys': flag, 'government-only': flag, out: string, digest: string, 'dry-run': flag } });
  const content = new Set(values.content?.split(',').map(s => s.trim()));
  for (const name of content) if (!['help', 'facts'].includes(name)) throw new Error('Unknown content type');
  const contentOnly = !values.input && !values['public-url'] && content.size && !values.connectors;
  if (!contentOnly && !!values.input === !!values['public-url']) throw new Error('Specify either --input or --public-url.');
  const started_at = new Date().toISOString();
  const requested = contentOnly ? [] : (values.connectors || 'website').split(',').map(s => s.trim());
  const selected = new Set(requested.map(name => Object.hasOwn(aliases, name) ? aliases[name] : name));
  if (selected.delete('all')) for (const name of ['website', ...Object.keys(connectors)]) selected.add(name);
  if (values['expanded-nys'] === true && !contentOnly) selected.add('nys_socrata');
  for (const name of selected) {
    if (name !== 'website' && !Object.hasOwn(connectors, name)) throw new Error('Unknown connector');
  }
  const origin = values['public-url'] && new URL(values['public-url']).origin;
  const source = contentOnly ? '[]' : values.input ? readFileSync(values.input, 'utf8')
    : await publicText(values['public-url'], { ...options, maxBytes: 16 * 1024 * 1024,
      allowUrl: url => url.protocol === 'https:' && url.origin === origin && url.pathname === '/api/listings' &&
        (!options.allowUrl || options.allowUrl(url)) });
  const snapshot = JSON.parse(source);
  const rows = snapshot.listings ?? snapshot;
  if (!Array.isArray(rows)) throw new Error('Expected a public listings array');
  const listings = rows.filter(activeListing);
  const previous = (values.previous || []).map(file => JSON.parse(readFileSync(file, 'utf8')));
  const checks = { ...options, previous };
  const { observations, proposals } = selected.has('website')
    ? await monitorWebsites(listings, checks) : { observations: [], proposals: [] };
  if (content.size) {
    const files = {};
    for (const name of content) {
      files[name] = options.content?.[name] ?? JSON.parse(readFileSync(new URL('../../public/content/' + name + '.json', import.meta.url), 'utf8'));
    }
    const result = await monitorContent(contentInventory({ ...files, listings }), checks);
    observations.push(...result.observations);
  }
  const candidates = [], events = [];
  for (const [kind, connect] of Object.entries(connectors)) {
    if (!selected.has(kind)) continue;
    // Hash the full dataset URL to distinguish feeds on the same origin without saving query strings.
    function observe(url, ok) {
      const source = new URL(URL.canParse(url) ? url : endpoints[kind]);
      const meta = observationMeta[kind];
      observations.push({ kind: ok ? 'connector_success' : 'connector_failure',
        source_kind: meta?.source_kind || kind,
        ...(meta?.source_name && { source_name: meta.source_name }),
        source_key: kind + ':' + sha256(source.href), url: source.origin,
        http_status: ok ? 200 : 0, verified_live: ok,
        ...(!ok && { error_note: 'Public data check could not be completed.' }) });
    }
    const onError = url => observe(url, false);
    const onSuccess = url => observe(url, true);
    try {
      // This applies only to discovery sources. Listed websites include nonprofits.
      const allowUrl = values['government-only']
        ? url => url.protocol === 'https:' && url.hostname.endsWith('.gov')
        : options.allowUrl;
      const result = await connect({ region: REGION, ...options, listings, onError, onSuccess, allowUrl, includeInactive: true,
        allowCdtaGtfs: values['allow-cdta-gtfs'] === true,
        includeExpanded: values['expanded-nys'] === true });
      candidates.push(...(result.candidates || result));
      events.push(...(result.events || []));
    } catch { onError(kind === 'oasas' ? options.url : undefined); }
  }
  const bundle = stageProposals({ started_at, finished_at: new Date().toISOString(), listings,
    observations, proposals, candidates, events, region: options.region });
  const report = digest(bundle);
  const parts = splitBundle(bundle);
  if (!values['dry-run']) {
    const save = (file, text) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    };
    const out = values.out || 'monitor-out/bundle.json';
    const dir = dirname(out), stem = basename(out).replace(/\.json$/i, '');
    mkdirSync(dir, { recursive: true });
    for (const name of readdirSync(dir)) {
      if (stem && name.startsWith(stem) && /^(?:\.part[-.]?\d+|-(?:[2-9]|\d{2,}))\.json$/i.test(name.slice(stem.length))) {
        unlinkSync(join(dir, name));
      }
    }
    for (const [index, part] of parts.entries()) {
      const file = index ? out.replace(/\.json$/i, '') + '.part' + (index + 1) + '.json' : out;
      save(file, JSON.stringify(part));
    }
    if (values.digest) save(values.digest, report.markdown + (parts.length === 1
      ? '\nImport the JSON file through Admin.\n' : '\nImport all ' + parts.length + ' JSON files through Admin.\n'));
  }
  return report.text;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(text => process.stdout.write(text)).catch(() => {
    console.error('Monitor failed. Check public input, connector names and output paths.');
    process.exitCode = 1;
  });
}
