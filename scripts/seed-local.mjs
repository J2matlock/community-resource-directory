// Fill the LOCAL database (your computer only) with listings.
//   node scripts/seed-local.mjs            made-up practice listings
// Never touches the live database. The live import is a separate, owner-approved step.

import { defaultBehaviorFlags, slugifyCategory } from '../src/lib/category-registry.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { RESTORE_DELETE_ORDER } from '../src/lib/backup-tables.js';
import { JSON_COLUMNS } from '../src/lib/listing-rules.js';
import { SAMPLE_CATEGORIES, SAMPLE_PLANS, SAMPLE_LISTINGS } from '../test/fixtures/sample-listings.js';

const categories = SAMPLE_CATEGORIES;
const plans = SAMPLE_PLANS;
const listings = SAMPLE_LISTINGS;

const q = (v) => `'${String(v ?? '').replace(/'/g, "''")}'`;
const COLS = ['id', 'name', 'organization', 'category', ...JSON_COLUMNS, 'phone', 'fax', 'email', 'website', 'address', 'town',
  'hours', 'eligibility', 'medicaid_notes', 'description', 'private_notes', 'status', 'review_by', 'visibility', 'last_verified', 'retired'];

const sql = [
  ...RESTORE_DELETE_ORDER.map(table => 'DELETE FROM ' + table + ';'),
  'INSERT INTO site_notice (id) VALUES (1);',
  ...categories.map((c) => `INSERT INTO categories (name, slug, behavior_flags) VALUES (${q(c)}, ${q(slugifyCategory(c))}, ${q(JSON.stringify(defaultBehaviorFlags(c)))});`),
  ...plans.map((p) => `INSERT INTO medicaid_plans (name) VALUES (${q(p)});`),
  ...listings.map((l) => `INSERT INTO listings (${COLS.join(', ')}) VALUES (${COLS.map((c) =>
    JSON_COLUMNS.includes(c) ? q(JSON.stringify(l[c] ?? [])) : c === 'retired' ? (l.retired ? 1 : 0) : q(l[c])).join(', ')});`),
];

mkdirSync('.wrangler', { recursive: true });
writeFileSync('.wrangler/seed.sql', sql.join('\n') + '\n');
const run = (args) => execFileSync('npx', ['wrangler', ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
run(['d1', 'migrations', 'apply', 'DB', '--local']);
run(['d1', 'execute', 'DB', '--local', '--file', '.wrangler/seed.sql']);
const kind = 'practice listings';
console.log(`Local database filled with ${listings.length} ${kind}.`);
