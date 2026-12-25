# One-person operations guide

## When something could hurt someone

Use **Pause** in the owner panel and confirm the second step. If you cannot sign in, set the Worker variable `SITE_PAUSED` to `true` and activate the change. Check the public home page signed out. The directory should show crisis contacts and forms should stop accepting reports. The static emergency page and downloaded or printed copies need separate attention. Fix unsafe static information directly and redeploy. Check the fix on a second device before clearing both pause settings. Follow [Security](SECURITY.md) if information escaped.

## Each week

1. Check Health for the daily job at 06:00 UTC, Monday backup at 11:00 UTC, failed mail and failing sources. Check the actual backup attachment. Missing email deserves investigation even when the dashboard looks healthy.
2. Read reports, corrections, callbacks and overdue listings. Prioritize a broken crisis number, a closed service or an imminent deadline. Use a short site notice with an end date for temporary changes.
3. In **Call Session Mode**, open the listing and related questions. Ask the program about hours, intake, availability and eligibility. Record the outcome, correct the fields, answer the questions and select only the reports the call resolved. Save once. Schedule a callback after an unanswered call. A web check has its own date. Reserve direct confirmation for contact with the program.
4. Check the public result and history. Never enter caller details, client stories or shelter locations in notes.

## Each month

Run a link check with your own domain. Inspect timeouts manually. A broken website alone cannot establish that a service closed.

```sh
npm run link-check -- --base https://your-domain.org
npm run monitor:run -- --public-url https://your-domain.org/api/listings --connectors website --out data/bundle.json --digest data/digest.md
```

**Tiered autonomy** keeps the monitor separate from owner credentials. Review the digest and source before importing. Use only public snapshots. Never supply an Access token or a backup. Enable additional connectors only after checking their jurisdiction and terms.

Sign in through the usual browser, open **Automation**, choose **Import monitor bundle**, and select the generated JSON parts or a trusted monitor ZIP. A qualifying Tier 1 HTTPS upgrade may apply during import. Inspect the automatic changes and use Undo if necessary. Tier 2 suggestions need review. Compare old and new values, check protected fields and reject stale proposals. Check discoveries for duplicates and confirm new services or events before approval. A rejected or failing source should be investigated before another import.

Run `npm run backup` on the trusted owner computer before major changes and at least monthly. This reads the hosted database and saves SQL in `backups/`. Keep encrypted, access-controlled copies on two separate devices. The weekly JSON includes private notes too. Check file dates and sizes. A spreadsheet export alone cannot restore the site.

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

Review each fact in `public/content/facts.json` against its primary source. Honor shorter review cycles throughout the year. Update values, dates, related Learn answers and eligibility wording together. Check regional links, service boundaries, hotline coverage and inclusion rules. Run `npm run check`, review the printed and mobile pages, and note the next review date.
