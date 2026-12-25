// CLI entry point for deterministic offline refresh triage.
// Refuses --remote, --owner-approved, and --as-owner.
import { pathToFileURL } from 'node:url';
import { runTriage, TRIAGE_MODES, TRIAGE_PAGES } from './lib/refresh-triage.mjs';

const USAGE = `Usage: node scripts/refresh-triage.mjs [--backup FILE.sql | --local [FILE.sqlite]]
  [--mode ${TRIAGE_MODES.join('|')}] [--category NAME] [--page ${TRIAGE_PAGES.join('|')}]
  [--as-of YYYY-MM-DD] [--days 30] [--links FILE] [--monitor FILE]...
  [--mco FILE] [--questions FILE] [--public-root DIR] [--out DIR]`;

const REFUSED_FLAGS = new Set(['--remote', '--owner-approved', '--as-owner']);

export function parseTriageCliArgs(argv) {
  const opts = { monitorFiles: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.split('=', 1)[0];
    if (REFUSED_FLAGS.has(flag)) {
      throw new Error(`Refusing ${flag}: refresh-triage is strictly read-only and offline.`);
    }
    const eq = a.indexOf('=');
    const val = () => {
      if (eq !== -1) return a.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}.\n${USAGE}`);
      return argv[++i];
    };
    if (flag === '--backup') opts.backup = val();
    else if (flag === '--local') {
      if (eq !== -1) opts.local = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.local = argv[++i];
      else opts.local = true;
    } else if (flag === '--mode') opts.mode = val();
    else if (flag === '--urgent') opts.mode = 'urgent';
    else if (flag === '--category') opts.category = val();
    else if (flag === '--page') opts.page = val();
    else if (flag === '--as-of') opts.asOf = val();
    else if (flag === '--days') opts.days = Number(val());
    else if (flag === '--links') opts.linksFile = val();
    else if (flag === '--monitor') opts.monitorFiles.push(val());
    else if (flag === '--mco') opts.mcoFile = val();
    else if (flag === '--questions') opts.questionsFile = val();
    else if (flag === '--public-root') opts.publicRoot = val();
    else if (flag === '--out') opts.outDir = val();
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}\n${USAGE}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseTriageCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const { markdown } = await runTriage(opts);
    process.stdout.write(markdown);
    if (opts.outDir) console.log(`\nWrote triage files to ${opts.outDir} (0o700 dir, 0o600 files).`);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
