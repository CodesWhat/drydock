# Versioned docs content

- `current/`: active/default v1.10 RC docs, served as `v1.10`
- `v1.9/`: archive of the v1.9 line, bound to the `v1.9.0` GA source on `main` by `v1.9-provenance.json`, served as `v1.9`
- `v1.8/`: archive of the v1.8 line, bound to the published `v1.8.0` GA tag by `v1.8-provenance.json`, served as `v1.8`
- `v1.7/`: retained docs for the v1.7 line, updated for v1.7.1 GA on 2026-11-11; the line first went GA as v1.7.0 on 2026-10-19
- `v1.6/`: frozen 1.6 documentation, initialized from the published v1.6.0 docs and corrected only for version-compatible errata; final release is v1.6.1
- `v1.5/`, `v1.4/`, `v1.3/`: archived documentation

v1.10.0-rc.3 is an opt-in test candidate, not a GA release. v1.9.0 went GA on 2026-12-27. Its SQLite migration guidance does not describe v1.7 storage. Keeping an archived docs directory is separate from promising security support; see the root SECURITY.md. The v1.8 line went GA as v1.8.0 on 2026-12-07, and v1.8.1 followed on 2026-12-14.

Each directory contains `meta.json` files that define navigation titles and page ordering.

## Versioned-doc correction policy

Versioned docs preserve the behavior and release identity of their source version, but they are not a byte-for-byte museum. Known-bad commands, unsafe credential examples, and incorrect behavior claims are corrected when the affected version remains publicly served. Corrections must stay compatible with that version's implementation and be mirrored into `current/` when the same defect remains there.

The v1.5 tree differs from the published v1.5.2 source only for its generated changelog and reviewed documentation errata: sanitized ACR, GAR, Telegram, Gotify, and Rocket.Chat credential examples; corrected API/action/authentication/SBOM/self-update behavior; fixed IMGSET regex and Compose Argon2 escaping; corrected deprecation, security, verification, quickstart, and illustrative timestamp copy. These are documentation-only corrections and do not change the archived product behavior.

The v1.7 tree is bound to the published `v1.7.1-rc.7` tag, promoted unchanged to `v1.7.1`, by `v1.7-provenance.json`. `v1.7-errata.json` records the reviewed source-bound security-example and release-metadata corrections. The archive contract reconstructs those exact corrections and verifies the generated GA changelog hash.

The v1.8 tree is bound to the published `v1.8.0` tag by `v1.8-provenance.json`. `v1.8-errata.json` records the corrected install pins, release status claims and `config migrate` commands, and the archive contract reconstructs them.

The v1.9 tree is bound to the `main` commit after the v1.9.0 GA by `v1.9-provenance.json`, because the `v1.9.0` tag still carries release-candidate wording. `v1.9-errata.json` records the examples that now keep `/store` in a named volume, the volume declarations some Compose examples lacked, plus the quickstart note about host folders, and the archive contract reconstructs them.

The v1.6 tree is initialized from the `v1.6.0` release commit on `main`, whose source tree records the GA identity while the promoted `v1.6.0` image tag retains the exact `v1.6.0-rc.13` candidate tree. Its generated changelog and any reviewed documentation corrections follow the same policy.

## Sync pipeline

`apps/web/scripts/sync-docs.mjs` (run via `npm run sync:docs` and on `postinstall`) copies
these source directories into the gitignored `apps/web/content/docs/`:

- `content/docs/current` → `apps/web/content/docs/v1.10`
- `content/docs/v1.9`    → `apps/web/content/docs/v1.9`
- `content/docs/v1.8`    → `apps/web/content/docs/v1.8`
- `content/docs/v1.7`    → `apps/web/content/docs/v1.7`
- `content/docs/v1.6`    → `apps/web/content/docs/v1.6`
- `content/docs/v1.5`    → `apps/web/content/docs/v1.5`
- `content/docs/v1.4`    → `apps/web/content/docs/v1.4`
- `content/docs/v1.3`    → `apps/web/content/docs/v1.3`

The script also generates the active version's changelog page from the root `CHANGELOG.md`
(or `$DD_CHANGELOG_PATH` if set). A missing changelog file is non-fatal: the script logs a
warning and skips generation. Generated docs links are scoped to each version slug so archived
versions do not jump back into current docs. The build output is staged in a `docs.tmp`
directory and renamed into place atomically so a mid-run crash cannot leave an empty docs tree.
