// Modular standalone Playwright E2E runner.
// Guardrails:
// - Launches ONE shared headless Chromium instance closed in finally.
// - NEVER runs two Wrangler servers concurrently: Phase A (LOCAL_DEV_ADMIN=false)
//   shuts down completely before Phase B (LOCAL_DEV_ADMIN=true) starts.
// - Zero live database bindings, zero live form submissions, zero external network
//   calls, zero client information, and zero DV shelter addresses.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { findChromium } from '../../scripts/page-text.mjs';
import { DEFAULT_ADMIN_EMAIL, startServer } from './helpers.mjs';
import { runPublicCoreTests } from './public-core.mjs';
import { runDvSafetyTests } from './dv-safety.mjs';
import { runServiceWorkerTests, runPauseWinsTest } from './service-worker.mjs';
import { runAdminWorkflowTests } from './admin-workflows.mjs';
import { runPublicMobileA11yTests, runAdminMobileA11yTests } from './mobile-a11y.mjs';

const executablePath = findChromium();
assert.ok(executablePath, 'No cached Playwright Chromium headless shell found');

// Phase A seed: public listings including one fictional sensitive DV hotline (NO address)
// plus one Internal listing that must never reach the public API or pages.
const PUBLIC_SEED_SQL = [
  `INSERT INTO categories (name, slug, behavior_flags) VALUES
    ('Food', 'food', '["fast_recheck"]'),
    ('Dental', 'dental', '[]'),
    ('Crisis Help', 'crisis-help', '["crisis","fast_recheck"]'),
    ('Domestic Violence', 'domestic-violence', '["sensitive","fast_recheck"]');`,
  `INSERT INTO listings (id, name, category, phone, address, hours, serves_counties, cost, eligibility, website, last_verified, description, intake_method, service_modes, accepting_status, accepting_as_of, is_sensitive, public_id, visibility) VALUES
    ('pantry', 'Sample Pantry', 'Food', '(518) 555-0101', '101 Sample St, Glens Falls, NY 12801', 'Mon-Fri 9 AM-3 PM', '["Regional"]', '["Free"]', 'Open to local residents', 'https://example.org/pantry', '2026-10-15', 'Community pantry offering weekly groceries.', '["walk_in"]', '[]', 'unknown', '', 0, NULL, 'Public'),
    ('dental', 'Sample Dental', 'Dental', '(518) 555-0102', '202 Sample Ave, Hudson Falls, NY 12839', 'Tue-Thu 8 AM-4 PM', '["Regional"]', '["Sliding scale"]', 'Uninsured and Medicaid patients', 'https://example.org/dental', '2026-10-16', 'Community dental clinic.', '[]', '["telehealth"]', 'unknown', '', 0, NULL, 'Public'),
    ('crisis', 'Sample 988 Hotline', 'Crisis Help', '988', '', '24 hours', '["Regional"]', '["Free"]', 'Anyone in crisis', 'https://example.org/crisis', '2026-10-17', '24-hour crisis support.', '[]', '[]', 'accepting', date('now', '-1 day'), 0, NULL, 'Public'),
    ('sample-dv-hotline', 'Sample Safe Support Line', 'Domestic Violence', '(518) 555-0199', '', '24 hours, 7 days', '["Regional"]', '["Free"]', 'Anyone needing confidential support', 'https://example.org/safe-support', '2026-10-18', 'Confidential 24-hour hotline and advocacy.', '[]', '[]', 'unknown', '', 1, 'h-dvtest1', 'Public'),
    ('hidden', 'Internal fixture', 'Food', '', '', '', '["Regional"]', '[]', '', '', '', '', '[]', '[]', 'unknown', '', 0, NULL, 'Internal');`,
].join('\n');

// Phase B seed: admin workflows + pause-wins + admin mobile/a11y.
const ADMIN_SEED_SQL = [
  `INSERT INTO categories (name, slug, behavior_flags) VALUES
    ('Food', 'food', '["fast_recheck"]'),
    ('Dental', 'dental', '[]'),
    ('Domestic Violence', 'domestic-violence', '["sensitive","fast_recheck"]');`,
  `INSERT INTO medicaid_plans (name) VALUES ('Fidelis Care'), ('CDPHP');`,
  `INSERT INTO listings (id, name, organization, category, phone, hours, website, serves_counties, cost, medicaid_plans, description, review_by, visibility) VALUES
    ('pantry', 'Sample Pantry', 'Shared Org', 'Food', '(518) 555-0101', 'Mon-Fri 9 AM-3 PM', 'https://example.org/pantry', '["Regional"]', '["Free"]', '[]', 'Initial pantry description.', date('now', '-5 days'), 'Public'),
    ('pantry-b', 'Sample Pantry Annex', 'Shared Org', 'Food', '(518) 555-0101', 'Sat 10 AM-1 PM', 'https://example.org/pantry-annex', '["Regional"]', '["Free"]', '[]', 'Weekend annex program.', date('now', '-4 days'), 'Public'),
    ('dental', 'Sample Dental Clinic', 'Independent Dental', 'Dental', '(518) 555-0102', 'Tue-Thu 8 AM-4 PM', 'https://example.org/dental', '["Regional"]', '["Sliding scale"]', '["Fidelis Care"]', 'Community dental services.', date('now', '-3 days'), 'Public');`,
  `INSERT INTO listing_reports (listing_id, reason, disposition) VALUES ('pantry', 'hours_wrong', 'open');`,
  `INSERT INTO review_items (key, kind, grp, title, detail, listing_id, source, status, owner_note, workflow_state, sort) VALUES
    ('e2e-call-pantry', 'call', 'Food calls', 'Confirm pantry evening hours', 'Ask whether Tuesday evening hours are open.', 'pantry', 'e2e', 'open', '', 'open', 10),
    ('e2e-decision-unlinked', 'decision', 'General decisions', 'Add seasonal market guide?', 'Decide whether to feature summer markets.', '', 'e2e', 'open', '', 'open', 20),
    ('e2e-check-answered', 'check', 'Dental checks', 'Confirm sliding scale fee', 'Check income tiers.', 'dental', 'e2e', 'done', 'Confirmed on call.', 'answered', 30);`,
  `INSERT INTO field_protections (listing_id, field, protected_by, reason) VALUES
    ('pantry', 'hours', '${DEFAULT_ADMIN_EMAIL}', 'owner_edit');`,
].join('\n');

let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath });

  // Phase A: Public directory, DV safety, SW offline/5xx/429/stall/404/v13->v14, and public mobile/a11y.
  const publicServer = await startServer({
    localDevAdmin: false,
    seedSql: PUBLIC_SEED_SQL,
    expectedPublicIds: ['crisis', 'dental', 'h-dvtest1', 'pantry'],
  });
  try {
    await runPublicCoreTests(browser, publicServer.base);
    console.log('[e2e] public-core passed.');
    await runDvSafetyTests(browser, publicServer.base);
    console.log('[e2e] dv-safety passed.');
    await runServiceWorkerTests(browser, publicServer.base);
    console.log('[e2e] service-worker passed.');
    await runPublicMobileA11yTests(browser, publicServer.base);
    console.log('[e2e] mobile-a11y (public) passed.');
  } finally {
    await publicServer.stop();
  }

  // Phase B: Serial admin-enabled server (only started after Phase A server completely stopped).
  const adminServer = await startServer({
    localDevAdmin: true,
    adminEmail: DEFAULT_ADMIN_EMAIL,
    seedSql: ADMIN_SEED_SQL,
    expectedPublicIds: ['dental', 'pantry', 'pantry-b'],
  });
  try {
    await runAdminWorkflowTests(browser, adminServer.base);
    console.log('[e2e] admin-workflows passed.');
    await runPauseWinsTest(browser, adminServer.base);
    console.log('[e2e] service-worker (pause-wins) passed.');
    await runAdminMobileA11yTests(browser, adminServer.base);
    console.log('[e2e] mobile-a11y (admin) passed.');
  } finally {
    await adminServer.stop();
  }

  console.log('Browser smoke checks passed.');
} finally {
  await browser?.close();
}
