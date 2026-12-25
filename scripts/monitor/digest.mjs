import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export function digest(bundle) {
  const { observations = [], proposals = [], discoveries = [], events = [] } = bundle;
  const upgrades = proposals.filter(p => p.proposal_type === 'https_upgrade').length;
  const failing = new Set();
  for (const observation of observations) {
    if (observation.verified_live) continue;
    try { failing.add(new URL(observation.url).hostname); } catch { /* No hostname to count. */ }
  }
  // Counts only. Even a hostname can contain a person's name.
  const count = (n, label) => n + ' ' + label + (n === 1 ? '' : 's');
  const lines = [
    count(observations.filter(o => o.source_kind === 'website' && !o.content_kind).length, 'site') + ' checked',
    count(upgrades, 'potential Tier 1 HTTPS upgrade') + ', subject to server checks',
    count(proposals.length - upgrades, 'Tier 2 change') + ' for review',
    count(discoveries.length, 'new discovery candidate'),
    count(failing.size, 'failing domain'),
    count(events.length, 'draft pop-up event'),
  ];
  const content = observations.filter(o => o.content_kind).length;
  const changed = observations.filter(o => o.kind === 'content_changed').length;
  const issues = observations.filter(o => o.kind === 'content_issue').length ||
    (Array.isArray(bundle.content_issues) ? bundle.content_issues.length : 0);
  if (content) lines.push(count(content, 'content link') + ' checked');
  if (changed) lines.push(count(changed, 'content change') + ' for review');
  if (issues) lines.push(count(issues, 'content issue') + ' for review');
  const missing = observations.filter(o => o.kind === 'connector_failure').length;
  if (missing) lines.push(count(missing, 'public data check') + ' failed. Discovery may be incomplete.');
  const heading = 'Monitoring summary';
  return { text: [heading, '', ...lines, ''].join('\n'),
    markdown: ['# ' + heading, '', ...lines.map(line => '- ' + line), ''].join('\n') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    input: { type: 'string' }, out: { type: 'string' }, markdown: { type: 'boolean' },
  } });
  const files = values.input ? [values.input, ...positionals] : positionals;
  if (!files.length) throw new Error('Usage: monitor:digest -- --input bundle.json [--out digest.md]');
  const parts = files.map(file => JSON.parse(readFileSync(file, 'utf8')));
  const report = digest(Object.fromEntries(['observations', 'proposals', 'discoveries', 'events', 'content_issues']
    .map(key => [key, parts.flatMap(part => part[key] || [])])));
  if (values.out) writeFileSync(values.out, report.markdown);
  process.stdout.write(values.markdown ? report.markdown : report.text);
}
