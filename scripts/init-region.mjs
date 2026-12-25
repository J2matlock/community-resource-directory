// Accept either an inline JSON object or a path to a JSON file.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { validateRegion } from './validate-region.mjs';

async function prompt() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answers = rl[Symbol.asyncIterator]();
  const ask = async label => {
    process.stdout.write(label + ' ');
    const line = await answers.next();
    if (line.done) throw new Error('Incomplete setup. No changes written.');
    return line.value.trim();
  };
  const names = async label => (await ask(label)).split(',').map(s => s.trim()).filter(Boolean);
  function dial(s) {
    if (!/^\+?[\d ().-]+$/.test(s)) throw new Error('Invalid phone number. Use digits with optional formatting.');
    return s.replace(/[^\d+]/g, '');
  }
  try {
    const siteName = await ask('Directory name?');
    const siteUrl = await ask('HTTPS address of your site?');
    const timezone = await ask('IANA timezone (for example America/Chicago)?');
    const stateCode = await ask('State or region code?');
    const countyLabel = await ask('Local term (County, Parish, Borough)?');
    const counties = await names('Area names, separated by commas?');
    const townCounty = Object.create(null);
    for (const c of counties) {
      for (const town of await names('Towns in ' + c + ', separated by commas?')) {
        if (Object.hasOwn(townCounty, town)) throw new Error('Give each town only once.');
        townCounty[town] = c;
      }
    }
    const label = await ask('Crisis service name?');
    const number = await ask('Crisis phone (optional leading +)?');
    const mobile = await ask('Mobile crisis phone?');
    const phone = await ask('24-hour referral phone?');
    const url = await ask('HTTPS referral website?');
    return { siteName, siteUrl, timezone, stateCode, countyLabel, counties, townCounty,
      crisis: [{ title: 'In crisis?', items: [{ label, number, href: 'tel:' + dial(number) }] }],
      mobileCrisis: { number: mobile, href: 'tel:' + dial(mobile) },
      fallback24h: { phone: dial(phone), url, label: new URL(url).hostname } };
  } finally { rl.close(); }
}

function starter(c) {
  const { siteName, siteUrl, timezone, stateCode, counties, countyLabel = 'County', mobileCrisis, crisis } = c;
  const townCounty = c.townCounty ?? Object.fromEntries((c.towns ?? []).map(t => [t, counties[0]]));
  const towns = c.towns ?? Object.keys(townCounty);
  const f = c.fallback24h ?? c.fallback;
  const fallback24h = { label: f?.label ?? f?.webLabel, url: f?.url ?? f?.webUrl, phone: f?.phone };
  const area = new Intl.ListFormat('en').format(counties);
  const region = {
    siteName, siteUrl, shortName: c.shortName ?? siteName.slice(0, 12), timezone, stateCode, stateName: c.stateName ?? stateCode, countyLabel,
    tagline: c.tagline ?? ('Free and low-cost help in ' + area + ', ' + stateCode),
    counties, townCounty, outOfAreaTowns: c.outOfAreaTowns ?? [],
    outOfAreaNote: c.outOfAreaNote ?? ('Outside ' + area), fallback24h, mobileCrisis,
    crisis: Array.isArray(crisis) && crisis[0]?.href ? [{ title: 'In crisis?', items: crisis }] : crisis,
    emergencyResources: c.emergencyResources ?? [],
  };
  validateRegion({ ...region, towns, domain: new URL(siteUrl).hostname,
    fallback: { phone: fallback24h.phone, webLabel: fallback24h.label, webUrl: fallback24h.url } });
  // Keep compatibility fields derived so future edits have one source of truth.
  return 'export const REGION = ' + JSON.stringify(region, null, 2) + `;
REGION.domain = new URL(REGION.siteUrl).hostname;
REGION.towns = Object.keys(REGION.townCounty);
const { phone, label, url } = REGION.fallback24h;
REGION.fallback = { phone, webLabel: label, webUrl: url };
`;
}

try {
  const { values } = parseArgs({ options: { config: { type: 'string' }, 'out-dir': { type: 'string' } } });
  const arg = values.config;
  const config = arg === undefined ? await prompt() : JSON.parse(arg.trimStart().startsWith('{') ? arg : readFileSync(arg, 'utf8'));
  const source = starter(config);
  const root = resolve(values['out-dir'] ?? '.');
  const template = readFileSync(new URL('../open-source/wrangler.jsonc', import.meta.url), 'utf8');
  const wrangler = join(root, 'wrangler.jsonc');
  const create = !existsSync(wrangler) || readFileSync(wrangler, 'utf8') === template;
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src/region.js'), source);
  if (create) writeFileSync(wrangler, template.replaceAll('your-domain.org', new URL(config.siteUrl).hostname));
  else console.log('Kept your existing wrangler.jsonc. Check the domain and bindings.');
  console.log('Created src/region.js. Review all phone numbers, then run npm run apply-region and npm run validate-region.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
