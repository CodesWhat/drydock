# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| Latest v1.9 release candidate (v1.9.0-rc.14, opt-in testing) | :white_check_mark: |
| Latest stable release (v1.8.1, GA 2026-12-14) | :white_check_mark: |
| Previous stable release (v1.7.1, GA 2026-11-11, supported until v1.8.2 GA) | :white_check_mark: |
| Older stable or prerelease versions | :x: |

The v1.8 stable line and the v1.9 candidate train are both supported during the overlap. An RC does not replace the stable release. Support for the v1.7 line ends when v1.8.2 ships. Run the latest stable release in production.

When published on GitHub and in the registries, v1.8.2 replaces v1.8.1 as the supported stable release. It remains the latest stable release until v1.9.0 is available on both. After that, v1.8.2 remains supported as the previous stable release.

Security fixes for an active prerelease train are delivered in its next release candidate and carried into the next stable release. Older release candidates are not patched; upgrade to the newest candidate before reporting or validating a fix. Release candidates are pre-GA test builds and are not recommended as a substitute for the latest stable release in production.

## Reporting a Vulnerability

If you discover a security vulnerability in drydock, please report it responsibly.

**Do not open a public GitHub issue for security vulnerabilities.**

Instead, please email **<security@getdrydock.com>** or use [GitHub's private vulnerability reporting](https://github.com/CodesWhat/drydock/security/advisories/new).

You can expect:

- **Acknowledgement** within 48 hours
- **Status update** within 7 days
- **Fix or mitigation** as soon as feasible, depending on severity

We appreciate responsible disclosure and will credit reporters in the release notes (unless you prefer to remain anonymous).
