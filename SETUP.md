# Set up your directory

Choose one person to own the directory and a private inbox they control. Gather verified public agency phone numbers, the service area for each line, and a local referral service that answers around the clock. Have a second person compare the numbers with the agencies’ published information before launch.

## 1. Try a local copy

Install [Node.js](https://nodejs.org/) 22.22 or newer and Git. Download the project, open a terminal in the folder containing `package.json`, and follow the [local tour](README.md#five-minute-local-tour). Use `maintainer@your-community.example` as the local practice email. Run `npm run check` before adapting the example. Keep this original copy for comparison. Make changes in a separate working copy.

## 2. Describe your community

Run `npm run init-region`. It replaces `src/region.js`. Save any earlier work first. Supply an HTTPS site address without a path, an IANA timezone such as `America/Chicago`, a state code, the local word for County and the areas and towns served. You can use spaces, parentheses and hyphens in phone numbers, with an optional leading plus sign. It creates a starter Wrangler configuration or preserves one you already customized.

Open the generated file in a text editor. Add all relevant emergency, text, chat and domestic violence services to the crisis groups. Use `kind` set to `dv` on a domestic violence group. Each link needs a label, displayed number and matching `tel:`, `sms:` or HTTPS address. Check the mobile team and 24-hour referral line separately. A general switchboard cannot substitute for a specialist hotline.

For repeatable setup, pass a JSON file using the fields in the [fictional example](test-node/fictional-region.test.mjs). Use a town-to-area object called `townCounty` for multiple areas. A plain list of towns defaults to the first area. The output folder receives settings only.

```sh
npm run init-region -- --config community.json --out-dir ../practice
npm run validate-region -- --file ../practice/src/region.js
```

### Sample ZIP codes and optional connector settings

`npm run init-region` does **not** write a `zips` map into `src/region.js`. If you plan to run `npm run facts:check` (for USAC Lifeline sample ZIP checks) or the `npi` discovery connector outside New York, add one representative 5-digit ZIP code per county by hand inside `REGION`:

```js
zips: { "12345": "CountyName" },
```

Use your exact county names from `counties` as the values. For HRSA shortage-area checks outside New York, you can also add a `countyFips` object mapping each county name to its 5-digit county FIPS code.

In your working site, run the following after every settings change.

```sh
npm run apply-region
npm run validate-region
```

Open the home page, emergency page, printed flyer, and pause screen. Compare tap targets and printed digits. The validator checks format and page agreement. Only a person can confirm service area, opening hours and accuracy.

## 3. Replace the example content and review connector defaults

Review every page, sharing image, icon, mail link, privacy statement, help topic, safety note, donation link and source in `public/content/` (`facts.json`, `help.json`, `learn.json`, `needs.json`, `words.json`). Replace state-specific eligibility, benefits, numbers, insurance descriptions and search terms. The interface uses zero-build vanilla JavaScript modules in `public/js/directory/` and `public/admin/modules/`, so edits take effect without a build step.

Check browser labels and local examples in tests too. Several bundled open-data connectors (`nys_socrata`, `oasas`, `hrsa`, `npi`, `cms`, `hud`) and `facts:check` default to `NY` / US federal datasets when `stateCode` is omitted or set to `NY`. The New York-specific connectors (`nys_socrata` and `oasas`) return empty outside `NY`. Outside New York, set `stateCode` in `src/region.js`, add `zips` (and optionally `countyFips`), and replace the sample feed URLs in `scripts/monitor/connectors/local-feeds.mjs` before enabling local discovery feeds. Adapt jurisdiction-specific test expectations to verified local facts while keeping all privacy assertions intact. Run `npm run check` and resolve failures. Keep all real listings out of Git.

## 4. Connect the hosting account

1. Create a [Cloudflare account](https://dash.cloudflare.com/sign-up), start with Free, enable multi-factor login and connect a domain you control. Check DNS and existing mail service before enabling routing.
2. Run `npx wrangler login` and approve the browser prompt for your account. Create an empty [D1 database](https://developers.cloudflare.com/d1/get-started/) with `npx wrangler d1 create resource-directory`. In your private working copy of `wrangler.jsonc`, replace the zero database ID with the returned ID. Keep one binding called `DB`. Confirm the route, sender and support domain.
3. In Zero Trust, create a [self-hosted Access application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) with one Allow policy for just the owner's email. Protect the whole hostname during setup. Use the same application for both admin paths at launch. Copy the HTTPS team domain into `TEAM_DOMAIN` and the application audience tag into `POLICY_AUD`. Leave preview URLs and workers.dev disabled.
4. Create a Turnstile widget for the hostname. Put the public key in `TURNSTILE_SITE_KEY`. Keep the secret key private. Configure Email Routing, verify the receiving inbox and route the public support alias there. Keep the owner address out of public settings.

## 5. Build the database and make a private first deployment

Confirm the account, empty database and domain again. The project includes **15 numbered SQL [migrations](https://developers.cloudflare.com/d1/reference/migrations/) (`0001`–`0015`)** under `migrations/`: core tables and safety integrity (`0001`–`0012`), verification events, report dispositions, review history and daily barrier totals (`0013`), structured access fields, field protections, local events and tiered-autonomy monitoring tables (`0014`), and stable category slugs with behavior flags (`0015`). Leave `SITE_PUBLIC` set to `"false"`. Static files can be served independently of the Worker, so keep the whole-host Access rule in place.

```sh
npx wrangler d1 migrations apply DB --remote
npm run deploy
npx wrangler secret put ADMIN_EMAIL
npx wrangler secret put FORWARD_TO
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put IP_SALT
```

Enter each value only at its prompt. Use the Access email, verified backup inbox, widget secret and a long random value from a password manager, respectively. Each [secret update](https://developers.cloudflare.com/workers/configuration/secrets/) can activate a new version. Keep the local bypass and test keys on your own machine.

Sign in at `/admin/`. Add categories and plans first, then verified listings. Check the public preview, a private entry, a correction and the Pause switch. Confirm the owner inbox receives notifications.

## 6. Continuous checks (CI)

If you host your repository on GitHub, the included workflow at `.github/workflows/ci.yml` runs automatically on pushes to `main` and pull requests. It installs dependencies with `npm ci` and runs `npm run check` (region validation, Worker tests, Node tests, content checks and privacy checks) using Node.js 22, pinned action versions, `permissions: { contents: read }`, and zero secrets or deployment steps.

## 7. Launch and verify

Set `SITE_PUBLIC` to `"true"`, run `npm run check`, then `npm run deploy`. Narrow the Access application to `/admin`, `/admin/*`, `/api/admin` and `/api/admin/*`. Confirm both paths use the expected audience. In a signed-out browser check the home page and both emergency paths. Admin pages and API data must still be denied. Run `npm run live-check -- https://your-domain.org --launched` with your hostname. Review any failure before announcing the site. The example probe expects 988 on public pages.

Schedule your first [backup and review](OPERATIONS.md).
