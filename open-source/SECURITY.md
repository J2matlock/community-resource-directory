# Security and privacy

A person looking for help may share a device with someone who monitors them. An anonymous report can contain harmful text. A public feed may be stale or malicious. A stolen owner session or backup could expose internal notes. The following rules apply to code, content, logs, support and recovery.

## Rules 1–8

1. **Keep client information out.** Never collect case histories, identifying details, dates of birth or personal identifiers. Use fictional organizations in examples and tests.
2. **Protect domestic violence shelters.** Never store a shelter location, directions, coordinates or map links, even in private notes, imports or history. Use a hotline or a separately confirmed public office. Sensitive listings use neutral links and previews. A rename must retain these protections.
3. **Only the owner can edit.** Cover both admin paths with Cloudflare Access. The Worker [validates the Access token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) against the team issuer, signature, audience and expiry, then checks the owner's email. A forwarded email header alone proves nothing. Keep local test login off hosted systems.
4. **Filter on the server.** Public SQL selects public columns and excludes internal and retired rows. Check HTML, JSON, caches, link previews and exports for accidental disclosure.
5. **Treat submissions as untrusted.** Limit size and frequency, check origin and input, use spam controls and show text safely. Review reports before changing listings. Treat feeds, redirects and monitor bundles as untrusted too. The `hud` housing connector requests only explicit public organization columns (never personal contact names or emails), and `monitor:digest` outputs aggregate counts only.
6. **Close alternate entrances.** Disable preview and workers.dev URLs or protect them with Access. Test signed out after every release. Static assets, including emergency numbers, must always be safe for public access.
7. **Use zero tracking.** No advertising, analytics, tracking pixels or outside scripts beyond Turnstile. Search runs locally. Hosting and spam prevention still process requests. Rate limits use temporary identifiers. Offline copies, browser history and printed sheets may remain on a device. Avoid promises of anonymity.
8. **Keep real records and secrets out of Git.** Protect local settings, database exports, monitor bundles and the backup inbox. Use Worker secrets, a password manager and multi-factor authentication. Rotate exposed credentials promptly.

## Verification, triage and bookkeeping guardrails

Local helper scripts enforce read-only access, offline isolation and output masking so routine fact-checking cannot accidentally touch live records or expose sensitive listings:

- **`npm run facts:check` (read-only, zero-auth)**: queries only allowlisted public HTTPS API origins (`federalregister.gov`, `govinfo.gov`, `ecfr.gov`, `opendata.usac.org`, `gisportal.hrsa.gov`) with no authentication tokens. Returned text passes domestic violence, shelter, private-wording and safety checks before display. The script never writes to `public/content/*`, and `--json` refuses paths inside `public/` or matching input files.
- **`npm run refresh:triage` (strictly offline)**: refuses `--remote`, `--owner-approved` and `--as-owner`. It reads only local SQLite/SQL snapshots and writes output directories with mode `0o700` and files with mode `0o600`.
- **`npm run refresh:verify` (Gates A–G, strictly offline)**: refuses `--remote` and validates every proposed update batch against seven deterministic gates before anything is applied:
  - **Gate A** — duplicate JSON keys and top-level schema integrity.
  - **Gate B** — owner protections: holds changes or retirements touching fields the owner set last (unless `--as-owner`), exporting conflicts for review.
  - **Gate C** — evidence and sources: requires 1–3 HTTPS sources with neutral descriptive labels and non-future `seen` dates, enforces the domestic violence source allowlist, and holds Tier A changes to phone, address, status or retirements without a `verbatim_quote` and HTTPS `source_url`.
  - **Gate D** — full `validateListing()` check, warning confirmation rules, and paired `accepting_as_of` date checks when setting a new availability status.
  - **Gate E** — sibling consistency: holds phone or address changes that diverge from sibling listings sharing the same value unless updated together or explained with `_sibling_reason`.
  - **Gate F** — Rules 1–2 safety screening (`unsafeStoredText`) across every string value, preserving domestic violence and shelter-location protections.
  - **Gate G** — private-text screening (`privateTextHits`) on public fields.
- **`npm run refresh:wrap` (restricted-ID masking)**: screens names, notes, source labels/URLs, changelog lines and progress lines before writing anything. It strips `private_notes` and restricted address, town and organization-key fields, masks sensitive or restricted listing IDs to neutral `h-...` identifiers or `[restricted listing]` (never exposing raw sensitive slugs in logs or source records), and writes outputs with mode `0o600`.

## Responsible disclosure

Use the affected site's published support address to request a private channel or use the repository's private vulnerability reporting feature if enabled. Share the affected version, route and a minimal reproduction using fictional data. Omit real records, credentials, shelter locations and unredacted screenshots. Avoid public issues and testing on live services.

Owners should pause unsafe output, restrict access, revoke affected sessions, rotate exposed keys and check for cached copies. Preserve only necessary non-identifying evidence. Reproduce locally, add a regression test, verify the fix signed out and coordinate disclosure with the reporter.
