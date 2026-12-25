// CLI entry point for offline pre-apply batch verification (Gates A-G).
// Exit codes: 0 = READY, 1 = BLOCKED, 2 = HOLD, 3 = INPUT_ERROR.
import { pathToFileURL } from 'node:url';
import {
  EXIT_INPUT_ERROR, verifyRefreshBatch,
} from './lib/refresh-verify.mjs';

const USAGE = `Usage: node scripts/verify-refresh-batch.mjs [--backup FILE.sql | --local [FILE.sqlite]]
  --batch updates.json [--queue queue.json] [--as-of YYYY-MM-DD]
  [--out DIR] [--conflicts-out FILE.json] [--as-owner]`;

export function parseVerifyCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf('=');
    const flag = eq === -1 ? a : a.slice(0, eq);
    const val = () => {
      if (eq !== -1) return a.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}.\n${USAGE}`);
      return argv[++i];
    };
    if (flag === '--remote') {
      throw new Error('Refusing --remote: verify-refresh-batch operates strictly offline.');
    } else if (flag === '--backup') opts.backup = val();
    else if (flag === '--local') {
      if (eq !== -1) opts.local = a.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) opts.local = argv[++i];
      else opts.local = true;
    } else if (flag === '--batch') opts.batchPath = val();
    else if (flag === '--queue') opts.queuePath = val();
    else if (flag === '--as-of') opts.asOf = val();
    else if (flag === '--out') opts.outDir = val();
    else if (flag === '--conflicts-out') opts.conflictsOut = val();
    else if (flag === '--as-owner') opts.asOwner = true;
    else if (flag === '--help' || flag === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}\n${USAGE}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseVerifyCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
      process.exit(0);
    }
    const { report, markdown } = await verifyRefreshBatch(opts);
    process.stdout.write(markdown);
    if (opts.outDir) console.log(`\nWrote verification report to ${opts.outDir} (0o700 dir, 0o600 files).`);
    if (opts.conflictsOut) console.log(`Wrote conflicts file to ${opts.conflictsOut} (${report.summary.conflicts_exported} item(s)).`);
    process.exit(report.exit_code);
  } catch (err) {
    console.error(err.message);
    process.exit(err.exitCode || EXIT_INPUT_ERROR);
  }
}
