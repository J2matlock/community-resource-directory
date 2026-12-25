// List the fields the owner set last, per listing, from a SQL backup or local D1 SQLite.
// /refresh-info reads this before researching: these fields are never changed
// by research; a disagreeing source becomes a call-list question instead.
//   node scripts/owner-edits.mjs backups/<file>.sql [--json <out>.json]
//   node scripts/owner-edits.mjs --local [file.sqlite] [--json <out>.json]
// Reads the snapshot read-only (no network, no remote DB). Private note text is
// not printed.

import { writeFileSync } from 'node:fs';
import { loadOwnerProtections, openSnapshot } from './lib/refresh-snapshot.mjs';

const args = process.argv.slice(2);
if (args.includes('--remote')) {
  console.error('Refusing --remote: owner-edits only inspects local snapshots or backup files.');
  process.exit(1);
}

let backup;
let local;
let out = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') {
    out = args[++i];
    if (!out) { console.error('Missing path after --json.'); process.exit(1); }
  } else if (a === '--local') {
    if (args[i + 1] && !args[i + 1].startsWith('-')) local = args[++i];
    else local = true;
  } else if (a.startsWith('--local=')) {
    local = a.slice('--local='.length) || true;
  } else if (!a.startsWith('-')) {
    if (backup) { console.error(`Unexpected extra argument: ${a}`); process.exit(1); }
    backup = a;
  } else {
    console.error(`Unknown option: ${a}`);
    process.exit(1);
  }
}

if (Boolean(backup) === Boolean(local) || (backup && !backup.endsWith('.sql'))) {
  console.error('Usage: node scripts/owner-edits.mjs (backups/<file>.sql | --local [file.sqlite]) [--json <out>.json]');
  process.exit(1);
}

const snap = openSnapshot({ backup, local }, { allowLegacySchema: true });
try {
  if (snap.schemaWarnings.length) {
    console.warn(`Legacy backup schema note: ${snap.schemaWarnings.join('; ')}.`);
  }
  const owned = loadOwnerProtections(snap.db);
  const shown = (f, v) => (f === 'private_notes' ? '(private)' : v);

  const result = Object.fromEntries([...owned].sort(([a], [b]) => a.localeCompare(b)).map(([id, fields]) =>
    [id, Object.fromEntries([...fields].map(([f, { value, at }]) => [f, { value: shown(f, value), at: String(at || '').slice(0, 10) }]))]));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  const count = Object.values(result).reduce((n, f) => n + Object.keys(f).length, 0);
  console.log(`${Object.keys(result).length} listings have ${count} field(s) the owner set last. Research leaves these alone.`);
  if (!out) for (const [id, fields] of Object.entries(result)) console.log(`  ${id}: ${Object.keys(fields).join(', ')}`);
} finally {
  snap.close();
}
