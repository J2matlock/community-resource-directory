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

## How the parts fit

- `public/` holds HTML, CSS, browser JavaScript, the service worker and educational content. The static emergency page bypasses the Worker.
- `src/index.js` routes requests. Public and owner queries live separately in `src/db/`. D1 stores listings, history, feedback and review queues. Numbered SQL migrations build the database.
- `src/region.js` defines places, timezone and crisis links. The setup commands generate and verify the shared page sections.
- The owner signs in through Cloudflare Access. Call sessions record direct checks. Optional local monitors prepare proposals for import through that signed-in browser. Scheduled jobs maintain the database and send recovery backups.

Start with [Setup](SETUP.md). Keep [Operations](OPERATIONS.md) handy for the first week. Read [Security](SECURITY.md) and [Contributing](CONTRIBUTING.md) before sharing changes. The [MIT license](LICENSE) covers the software. Each community maintains its own listing data privately.
