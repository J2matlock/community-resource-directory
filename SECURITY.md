# Security and privacy

A person looking for help may share a device with someone who monitors them. An anonymous report can contain harmful text. A public feed may be stale or malicious. A stolen owner session or backup could expose internal notes. The following rules apply to code, content, logs, support and recovery.

## Rules 1–8

1. **Keep client information out.** Never collect case histories, identifying details, dates of birth or personal identifiers. Use fictional organizations in examples and tests.
2. **Protect domestic violence shelters.** Never store a shelter location, directions, coordinates or map links, even in private notes, imports or history. Use a hotline or a separately confirmed public office. Sensitive listings use neutral links and previews. A rename must retain these protections.
3. **Only the owner can edit.** Cover both admin paths with Cloudflare Access. The Worker [validates the Access token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/) against the team issuer, signature, audience and expiry, then checks the owner's email. A forwarded email header alone proves nothing. Keep local test login off hosted systems.
4. **Filter on the server.** Public SQL selects public columns and excludes internal and retired rows. Check HTML, JSON, caches, link previews and exports for accidental disclosure.
5. **Treat submissions as untrusted.** Limit size and frequency, check origin and input, use spam controls and show text safely. Review reports before changing listings. Treat feeds, redirects and monitor bundles as untrusted too.
6. **Close alternate entrances.** Disable preview and workers.dev URLs or protect them with Access. Test signed out after every release. Static assets, including emergency numbers, must always be safe for public access.
7. **Use zero tracking.** No advertising, analytics, tracking pixels or outside scripts beyond Turnstile. Search runs locally. Hosting and spam prevention still process requests. Rate limits use temporary identifiers. Offline copies, browser history and printed sheets may remain on a device. Avoid promises of anonymity.
8. **Keep real records and secrets out of Git.** Protect local settings, database exports, monitor bundles and the backup inbox. Use Worker secrets, a password manager and multi-factor authentication. Rotate exposed credentials promptly.

## Responsible disclosure

Use the affected site's published support address to request a private channel or use the repository's private vulnerability reporting feature if enabled. Share the affected version, route and a minimal reproduction using fictional data. Omit real records, credentials, shelter locations and unredacted screenshots. Avoid public issues and testing on live services.

Owners should pause unsafe output, restrict access, revoke affected sessions, rotate exposed keys and check for cached copies. Preserve only necessary non-identifying evidence. Reproduce locally, add a regression test, verify the fix signed out and coordinate disclosure with the reporter.
