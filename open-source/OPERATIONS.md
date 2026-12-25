# One-person operations guide

## When something could hurt someone

Use **Pause** in the owner panel and confirm the second step. If you cannot sign in, set the Worker variable `SITE_PAUSED` to `true` and activate the change. Check the public home page signed out. The directory should show crisis contacts and forms should stop accepting reports. The static emergency page and downloaded or printed copies need separate attention. Fix unsafe static information directly and redeploy. Check the fix on a second device before clearing both pause settings. Follow [Security](SECURITY.md) if information escaped.

## Each week

1. Check Health for the daily job at 06:00 UTC, Monday backup at 11:00 UTC, failed mail and failing sources. Check the actual backup attachment. Missing email deserves investigation even when the dashboard looks healthy.
2. Read reports, corrections, callbacks and overdue listings. Prioritize a broken crisis number, a closed service or an imminent deadline. Use a short site notice with an end date for temporary changes.
3. In **Call Session Mode**, open the listing and related questions. Ask the program about hours, intake, availability and eligibility. Record the outcome, correct the fields, answer the questions and select only the reports the call resolved. Save once. Schedule a callback after an unanswered call. A web check has its own date. Reserve direct confirmation for contact with the program.
4. Check the public result and history. Never enter caller details, client stories or shelter locations in notes.

## Each month

Run a link check with your own domain, inspect timeouts manually, and run the read-only public monitor. A broken website alone cannot establish that a service closed.

```sh
npm run link-check -- --base https://your-domain.org
npm run monitor:run -- --public-url https://your-domain.org/api/listings --connectors website --out data/bundle.json --digest data/digest.md
```

### Link check options

`npm run link-check` reads only public pages and JSON, writes a plain-language report to `data/` (local only), and supports:

- `--base https://your-domain.org` — site address to check
- `--out <file.md>` / `--json <file.json>` — custom report paths
- `--only listings|content` — check only listing links or only Learn / Needs / Ways to help / Facts links
- `--allow-browser` — give blocked, slow or error links a second look in headless Chromium (never retries HTTP 429 and never bypasses logins or bot checks)
- `--with-me` — open a visible browser window so you can complete any human check yourself
- `--from-report data/link-check-YYYY-MM-DD.md` — re-check only the Broken, Moved and Check by hand rows from a previous report

### Public monitor connectors and flags

`npm run monitor:run` keeps monitoring separate from owner credentials. Pass `--input <file.json>` (a public listings snapshot) or `--public-url https://your-domain.org/api/listings`. Available `--connectors` values (comma-separated, or `all` for every connector):

- `website` — checks active public listing websites for broken links, redirects and qualifying Tier 1 HTTPS upgrades
- `nys_socrata` — New York State Open Data feeds (returns empty outside NY)
- `oasas` — New York State OASAS addiction-services directory (returns empty outside NY)
- `hrsa` — HRSA primary health care facilities (federal, filtered by state and county)
- `npi` — CMS NPPES NPI Registry organization lookup (uses `region.zips` plus public listing ZIPs)
- `local_feed` — configured RSS, iCal/ICS and JSON-LD local outreach/event feeds
- `cms` — CMS Provider Data Catalog (nursing homes, hospitals, home health, hospice)
- `hud` — HUD & USDA Housing Open Data (assisted multifamily, rural housing, LIHTC and public housing authorities; fetches only explicit public organization columns)
- `all` — runs `website` plus every connector listed above

Useful flags:

- `--expanded-nys` — adds seven expanded New York State Open Data feeds (also enables `nys_socrata` automatically when not running content-only)
- `--government-only` — restricts discovery connector requests to `.gov` HTTPS hosts (listed websites still include nonprofits)
- `--content help,facts` — checks links and references inside `public/content/help.json` and `public/content/facts.json` (can also run by itself without `--input` or `--public-url`)
- `--previous <file.json>` — repeat to compare against prior bundle part(s)
- `--dry-run` — checks public sources without writing bundle or digest files
- `--out <file.json>` / `--digest <file.md>` — output paths (bundles larger than 100 KB split into `.part2.json`, `.part3.json`, …)
- `--allow-cdta-gtfs` — opt-in flag passed to connectors that support regional transit feeds

Summarize one or more saved bundle files at any time with:

```sh
npm run monitor:digest -- --input data/bundle.json data/bundle.part2.json --out data/digest.md
```

The digest prints counts only (never listing names or hostnames that could carry a person's name).

**Tiered autonomy** keeps the monitor separate from owner credentials. Review the digest and source before importing. Use only public snapshots. Never supply an Access token or a backup. Enable additional connectors only after checking their jurisdiction and terms.

### Importing bundles in Admin Automation

Sign in through the usual browser, open **Automation**, choose **Import monitor bundle**, and select the generated JSON parts or a trusted monitor ZIP.

- **Tier 1 automatic changes**: a qualifying same-host HTTPS upgrade may apply during import. Inspect the automatic changes list and use **Undo** if necessary.
- **Tier 2 proposals**: compare old and new values, select the fields you want to approve, check owner-protected conflict warnings (approving over your earlier edit requires ticking **Override my earlier edit** explicitly), and reject stale proposals.
- **Discovery preview and automatic pre-fill**: each pending discovery card displays a structured preview of allowlisted details from the bundle — counties served, age groups, cost, insurance, hours, eligibility, description, intake methods and service modes, availability status and date, and verified HTTPS sources. When you click **Approve**, those allowlisted fields copy into the new listing automatically (defaulting to **Internal** visibility unless you switch it to Public). Confirm there are no duplicates and review events before publishing. Investigate failing sources before another import.

## Offline refresh, search and review tools

These command-line tools keep routine audits organized and separate from the live database:

- **`npm run facts:check`** — read-only, zero-auth check comparing `public/content/facts.json` and `public/content/learn.json` against the Federal Register (SSA COLA/SSI/SGA), eCFR (active vs. removed citations), USAC Lifeline carriers (using `region.zips`) and all six HRSA HPSA shortage-area layers. Pass `--offline` for a local inventory with zero network calls, or `--json data/facts-report.json` to save a structured report outside `public/` (optional `--facts` and `--learn` overrides). It never edits `public/content/*`.
- **`npm run refresh:triage`** — reads a local SQL backup (`--backup backups/<file>.sql`) or local database (`--local [file.sqlite]`) and writes prioritized due, urgent and seasonal review queues (`--mode`, `--category`, `--page`, `--as-of`, `--days`, `--links`, `--monitor`, `--mco`, `--questions`, `--public-root`, `--out`). Strictly offline.
- **`npm run refresh:verify`** — checks a proposed update batch (`--batch updates.json`) offline against `--backup` or `--local` using Gates A–G (see [Security](SECURITY.md)). Supports `--queue`, `--as-of`, `--out`, `--conflicts-out` and `--as-owner`. Exit codes: `0` READY, `1` BLOCKED, `2` HOLD, `3` INPUT_ERROR.
- **`npm run refresh:wrap`** — after an approved update batch is applied, builds screened `listing-sources-<date>.json` and masked private `change-log-<date>.md` (mode `0o600`), plus an optional one-line progress note (`--date`, `--scope`, `--updates`, `--owner-updates`, `--additions`, `--apply-report`, `--questions`, `--sources-out`, `--changelog-out`, `--progress-line`).
- **`npm run search-check`** — runs real-life search ranking checks against a running local site, a live URL (`--base https://your-domain.org`), or offline (`--backup <file.sql>` / `--local [file.sqlite]`). Run after changing search logic or `public/content/words.json`.
- **`npm run review:answers`** (`node scripts/review-answers.mjs`) — reads newly answered review questions (`--local`, or `--remote --owner-approved` only with explicit owner approval). Supports `--include-deferred`, `--include-applied`, `--all`, `--json`, `--mark-applied id,id`, `--mark-applied-before YYYY-MM-DD`, `--resolve-file <file.json>` (requires `expected_version` per entry) and `--dry-run`.
- **`npm run review:seed`** (`node scripts/seed-review.mjs`) — syncs structured open questions (`--from <questions.json>` or `--questions <call-list.md>`) into `review_items` safely without resetting existing answers (`--local`, or `--remote --owner-approved`, plus `--dry-run`).

## Backups

Run `npm run backup` on the trusted owner computer before major changes and at least monthly. This reads the hosted database and saves SQL in `backups/` with owner-only file permissions. Keep encrypted, access-controlled copies on two separate devices. The weekly JSON includes private notes too. Check file dates and sizes. A spreadsheet export alone cannot restore the site.

## Each quarter

Recheck basic needs and crisis categories every three months. Most others have a twelve-month interval. Honor earlier review dates. Test the emergency page, print a flyer, check all admin entry points signed out, review account recovery and check quotas.

**Practice a restore** in a fresh disposable local checkout with dependencies installed. Keep the live site untouched.

1. Select a trusted SQL backup. Run `npm run sync:local -- /absolute/path/to/export.sql`. This overwrites the local database. Compare total, public, internal and retired counts with the backup date.
2. For a separate weekly JSON drill, use a second empty checkout at the matching schema. Run the commands below with private paths on encrypted storage.
3. Run `npm run dev` locally with the local settings in the README. Check history, callbacks, sensitive links, pause state and private notes in the owner view. Confirm private entries are absent from public responses. Record the date, counts and any failures. Remove the disposable copies securely.

```sh
npx wrangler d1 migrations apply DB --local
node scripts/backup-to-sql.mjs /private/weekly.json > /private/recovery.sql
npx wrangler d1 execute DB --local --file /private/recovery.sql
npx wrangler d1 execute DB --local --command "PRAGMA foreign_key_check"
```

A clean foreign key check returns no rows. If a drill fails, keep the original files, pause risky edits and troubleshoot locally before attempting live recovery.

## Annually and when rules change

Run `npm run facts:check` and review each fact in `public/content/facts.json` against its primary source. Honor shorter review cycles throughout the year. Update values, dates, related Learn answers and eligibility wording together. Check regional links, service boundaries, hotline coverage and inclusion rules. Run `npm run check`, review the printed and mobile pages, and note the next review date.
