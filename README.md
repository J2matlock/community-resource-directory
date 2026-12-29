# Community Resource Directory

Help neighbors find food, housing, health care, transportation and other local support. One volunteer can maintain the directory. Visitors can search without an account, print a handout, share a listing, report a problem or save a public copy for offline use. The emergency page works without JavaScript or a database query.

The project aims for **zero tracking and zero recurring software cost**. There are no ads, analytics tags or third-party search services. Search and QR codes run on the device. Cloudflare handles hosting, owner login and spam prevention. A small site can start on the [Workers Free plan](https://developers.cloudflare.com/workers/platform/pricing/). Check usage and limits as traffic grows. A domain and any paid upgrades are separate costs.

## Five-minute local tour

Install Node.js 22.22 or newer, open a terminal in a fresh copy and run `npm ci`. Create a text file named `.dev.vars` alongside `package.json` with these local-only settings.

```text
ADMIN_EMAIL=maintainer@your-community.example
LOCAL_DEV_ADMIN=true
SITE_PUBLIC=true
IP_SALT=practice-only-replace-before-use
TURNSTILE_SITE_KEY=1x00000000000000000000AA
TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA
```

```sh
npm run validate-region
npm run seed:sample
npm run dev
```

Seeding replaces local practice listings. Use a fresh folder. Open [the directory](http://localhost:8787/) and [the owner panel](http://localhost:8787/admin/). Search for “pantry”, edit its hours and see what changes. Press Ctrl+C to stop. These listings are fictional. The example site includes regional public information that needs a full local review before launch.

## What visitors can use

- **Search and filters**: a plain-language search bar, six guided starting choices (“What would help today?”), a main filter row for county, cost and insurance, and an expandable “More filters” section for age group and evening/24-hour hours.
- **Collapsible browse panels**: **All categories** and **More filters** (age group and evening or 24-hour help) stay tucked away until opened. Active filter chips make it easy to remove one filter or start over.
- **Local pop-up events**: approved short-term clinics, food distributions and outreach events can appear right above the results until they expire.
- **Printable handouts**: visitors can save listings into a temporary handout in four layouts. **Standard**, **Compact** (no QR codes), and **Large Print** share program name, phone, address, and hours; **Discreet** shows contact numbers only, without names, addresses, hours, links, or QR codes.
- **Offline public copy**: a service worker saves the public directory for poor reception and drops it automatically if the site is paused.

## How the parts fit

- `public/` holds plain HTML, CSS, zero-build browser JavaScript (ES modules with no bundler, framework or CDN), the service worker and educational content. The static emergency page bypasses the Worker.
- `public/js/directory/` holds focused public-directory modules (`dom.js`, `format.js`, `url-state.js`, `search-ui.js`, `cards.js`, `handout.js`, `events.js`) coordinated by `public/js/directory.js`.
- `public/admin/modules/` holds the owner panel's modular scripts (`state.js`, `ui.js`, `listings.js`, `editor.js`, `drafts.js`, `history.js`, `recheck.js`, `calls.js`, `review.js`, `reports.js`, `requests.js`, `notice.js`, `lists.js`, `barriers.js`, `health.js`, `automation.js`) coordinated by `public/admin/admin.js`.
- `src/index.js` routes requests. Public and owner queries live separately in `src/db/`. D1 stores listings, history, feedback, review queues, verification events, monitoring tables, field protections and local events.
- `migrations/` builds the database with 15 numbered SQL files (`0001`–`0015`), including structured access fields and tiered-autonomy monitoring tables (`0014`) plus stable category slugs and behavior flags (`0015`).
- `src/region.js` defines places, timezone and crisis links. Setup commands generate and verify the shared page sections.
- `.github/workflows/ci.yml` runs `npm ci` and `npm run check` with read-only permissions and zero secrets on pushes and pull requests.

## Verification and upkeep tools

- **Owner panel and Automation**: the owner signs in through Cloudflare Access. **Call Session Mode** records direct checks. In **Automation**, pending discovery cards preview all structured details found (counties served, age groups, cost, insurance, hours, eligibility, description, intake and service modes, availability, and verified HTTPS sources) and pre-fill allowlisted values into the new listing on approval.
- **Official facts check**: `npm run facts:check` is a read-only, zero-auth check against public federal APIs (SSA COLA/SSI/SGA, eCFR citations, USAC Lifeline carriers and HRSA shortage areas).
- **Public data monitors**: `npm run monitor:run` checks public websites and optional open-data connectors (`cms`, `hud`, `hrsa`, `npi`, `local_feed`, `nys_socrata`, `oasas`, plus `--expanded-nys` for seven additional state feeds) into review-only JSON bundles summarized by `npm run monitor:digest`.
- **Offline refresh and review tools**: `npm run refresh:triage`, `npm run refresh:verify` and `npm run refresh:wrap` prepare, check and log update batches offline without touching the live database. `npm run search-check`, `npm run review:answers`, `npm run review:seed` and `npm run link-check` support routine quality checks.
- Scheduled Cloudflare jobs run daily maintenance and send weekly recovery backups.

Start with [Setup](SETUP.md). Keep [Operations](OPERATIONS.md) handy for the first week. Read [Security](SECURITY.md) and [Contributing](CONTRIBUTING.md) before sharing changes. The [MIT license](LICENSE) covers the software. Each community maintains its own listing data privately.
