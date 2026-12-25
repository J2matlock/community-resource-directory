# Contributing safely

Read the [eight safety rules](SECURITY.md) first. Bring a small reproducible example. Use fictional organizations, reserved example domains and fictional phone numbers. Never share client information, real listing exports, shelter locations, live service IDs, staff contacts, login cookies or credentials. Use private disclosure for security issues.

## Code and layout

1. Start a branch in a clean copy and run `npm ci`. Use the local practice setup in the [README](README.md).
2. Keep changes small and stick to plain HTML, CSS and zero-build vanilla JavaScript (no front-end frameworks, bundlers or CDN scripts).
   - Public directory browser modules live in `public/js/directory/` (`dom.js`, `format.js`, `url-state.js`, `search-ui.js`, `cards.js`, `handout.js`, `events.js`), coordinated by `public/js/directory.js`, with unit tests in `test-node/directory-modules.test.mjs`.
   - Owner-panel browser modules live in `public/admin/modules/` (`state.js`, `ui.js`, `listings.js`, `editor.js`, `drafts.js`, `history.js`, `recheck.js`, `calls.js`, `review.js`, `reports.js`, `requests.js`, `notice.js`, `lists.js`, `barriers.js`, `health.js`, `automation.js`), coordinated by `public/admin/admin.js`, with unit tests in `test-node/admin-modules.test.mjs`.
   - Avoid circular imports, pass explicit callbacks/state objects between modules, guard browser-only globals in pure helpers imported by Node tests, and never mention private field names in public files (even in comments).
3. Add a test for the behavior and a failure case. Keep public queries separate from owner queries. Preserve stable category slugs, sensitivity flags and history when names change.
4. Review the staged diff and file names. Include why the change helps, how to test it and any migration or rollback considerations. Share only fictional screenshots. Leave deployments to the site owner.

## Running tests and CI

- Run `npm run check` before opening a pull request. It runs region validation, Workers tests (`npm test`), offline Node tests (`npm run test:node`), `content:check` and `privacy-check`.
- Run `npm run test:e2e` with Chromium installed to execute the expanded Playwright suite against disposable local D1 databases (external origins blocked, one browser instance). `test/e2e/smoke.mjs` orchestrates shared `helpers.mjs` plus:
  - `public-core.mjs` — search, crisis alerts, keyboard focus, filters, handout dialog and Learn hash navigation
  - `dv-safety.mjs` — neutral links, quick exit, URL/storage scrubbing, discreet copy/share/print and clearing saved device data
  - `service-worker.mjs` — cache upgrades, offline search, `500`/`429`/stall fallbacks, `404` invalidation and pause-wins cleanup
  - `admin-workflows.mjs` — edit conflicts, draft recovery and safety pause, Call Session Mode, review items, automation bundle import and discovery pre-fill, site notice and pause toggle
  - `mobile-a11y.mjs` — 320px and 390px overflow checks, tap targets and non-overlapping floating controls
- Check keyboard navigation, narrow screens, print and missing JavaScript when pages change.

The neutral GitHub Actions CI workflow at `.github/workflows/ci.yml` runs on pushes to `main` and pull requests. It uses `permissions: { contents: read }`, pinned action commit SHAs, `persist-credentials: false`, `package-manager-cache: false`, Node.js 22, `npm ci` and `npm run check`, with zero secrets and zero deploy steps. Keep any workflow updates just as locked down.

## Connectors

Use public sources whose terms permit the intended use. Document the jurisdiction, update schedule and limitations. Follow the existing safe-fetch controls for destinations, redirects, timeouts and response sizes. Request only explicit public organization columns when datasets also contain personal contact fields. Keep source credentials and private snapshots out of tests. Mock the network and cover malformed rows, duplicate services, timeouts, protected fields and sensitive listings. Submit evidence for review through the bundle format. A connector must never write directly to a live directory.

## Regional adaptations

Use `npm run init-region` in a working copy, add `zips` (and `countyFips` if needed) manually in `src/region.js` when working outside New York, then run `npm run apply-region` and `npm run validate-region`. Add fictional cases for local boundaries and timezone changes. Review translations, assistance programs, phone links, safety notes and printed material with a local steward. Keep examples separate from production settings. Check `npm run publish:public -- --dry-run` before sharing a sanitized export.
