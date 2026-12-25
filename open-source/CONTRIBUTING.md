# Contributing safely

Read the [eight safety rules](SECURITY.md) first. Bring a small reproducible example. Use fictional organizations, reserved example domains and fictional phone numbers. Never share client information, real listing exports, shelter locations, live service IDs, staff contacts, login cookies or credentials. Use private disclosure for security issues.

## Code and tests

1. Start a branch in a clean copy and run `npm ci`. Use the local practice setup in the [README](README.md).
2. Keep changes small. Add a test for the behavior and a failure case. Keep public queries separate from owner queries. Preserve stable category slugs, sensitivity flags and history when names change.
3. Run `npm run check`. Use `npm run test:node` for offline tools, `npm test` for Worker routes and `npm run test:e2e` for the local browser smoke test with Chromium installed. Check keyboard navigation, narrow screens, print and missing JavaScript when pages change.
4. Review the staged diff and file names. Include why the change helps, how to test it and any migration or rollback considerations. Share only fictional screenshots. Leave deployments to the site owner.

## Connectors

Use public sources whose terms permit the intended use. Document the jurisdiction, update schedule and limitations. Follow the existing safe-fetch controls for destinations, redirects, timeouts and response sizes. Keep source credentials and private snapshots out of tests. Mock the network and cover malformed rows, duplicate services, timeouts, protected fields and sensitive listings. Submit evidence for review through the bundle format. A connector must never write directly to a live directory.

## Regional adaptations

Use `npm run init-region` in a working copy, then `npm run apply-region` and `npm run validate-region`. Add fictional cases for local boundaries and timezone changes. Review translations, assistance programs, phone links, safety notes and printed material with a local steward. Keep examples separate from production settings. Check `npm run publish:public -- --dry-run` before sharing a sanitized export.
