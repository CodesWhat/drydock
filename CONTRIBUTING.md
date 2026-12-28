# Contributing to Drydock

Thanks for your interest in contributing! Whether it's a bug fix, new feature, documentation improvement, or something else — all contributions are welcome.

Questions or ideas? Start a [GitHub Discussion](https://github.com/CodesWhat/drydock/discussions) or open an [issue](https://github.com/CodesWhat/drydock/issues).

## How contributions work

Drydock maintains strict quality gates (100% configured TypeScript coverage, measured Vue SFC coverage floors, multi-stage CI pipeline, mutation testing). **You don't need to worry about any of that.** Here's how it works:

1. **You write the code** — focus on the feature or fix itself
2. **Open a PR** — even if it's rough, incomplete, or has no tests
3. **The maintainer handles the rest** — testing, coverage, lint fixes, docs updates, and final polish

Your commits keep your Git author attribution. If the maintainer needs to restructure your work, they'll use `Co-Authored-By` to preserve credit.

**The goal is zero friction for contributors.** Don't let the CI pipeline scare you — it runs on PRs for visibility, but passing everything is the maintainer's job, not yours.

## Where to help

Drydock moves fast — open issues tend to get fixed quickly. The best way to find work:

- **Open a [Discussion](https://github.com/CodesWhat/drydock/discussions)** and say what you're interested in. We'll scope something that fits your experience level.
- **Browse the [Ideas category](https://github.com/CodesWhat/drydock/discussions/categories/ideas)** — feature requests from users that haven't been built yet.
- **Add a new trigger provider** — the `app/triggers/providers/` directory has many examples to follow. Adding support for a new notification service (Pushbullet, Zulip, Signal, etc.) is self-contained and well-patterned.
- **Documentation** — improvements to `content/docs/` are always welcome and need zero backend knowledge.
- **Check for [`good first issue`](https://github.com/CodesWhat/drydock/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22)** labels when they exist, but don't wait for them.

## Getting started

1. **Fork** the repository and clone your fork
2. **Use Node.js 24+**:

   ```bash
   nvm use || nvm install
   ```

3. **Install dependencies** — each workspace manages its own:

   ```bash
   cd app && npm install
   cd ../ui && npm install
   ```

4. **Create a branch from the active release branch, `dev/vX.Y`** — not from `main`.

   `main` is the released branch. It's what tags are cut and signed from, and it only ever moves by merging the release branch into it right before a release. Everything else, bug fixes included, goes to `dev/vX.Y` first. A branch cut from `main` will be behind and its PR will target the wrong base.

   There's one open at a time, and it moves with each release — find the current one rather than copying a version from these docs:

   ```bash
   git fetch origin
   git branch -r --list 'origin/dev/v*'      # the active release branch
   git checkout -b my-fix origin/dev/vX.Y    # use the one you just found
   ```

## Quick development loop

### Backend (`app/`)

```bash
npm run build                           # TypeScript compilation
npx vitest run path/to/file.test.ts     # Run a single test file (fast)
npx vitest run --reporter=verbose       # Run all tests (no coverage)
npm run lint:fix                        # Auto-fix formatting
```

### Frontend (`ui/`)

```bash
npm run serve                           # Dev server on port 8080
npm run typecheck                       # TypeScript and Vue SFC scripts/templates
npx vitest run tests/path/to/file.spec.ts   # Single test file
npm run lint:fix                        # Auto-fix formatting
```

### Docker QA environment

```bash
docker build -t drydock:dev .
eval "$(node scripts/qa-credentials.mjs)"   # random admin password, printed as DD_QA_ADMIN_PASSWORD
docker compose -f test/qa-compose.yml up -d   # Starts on 127.0.0.1:3333 (DD_PLAYWRIGHT_BIND widens it)
```

You don't need to run the full test suite, coverage gates, or e2e tests locally. Just make sure your code builds (`npm run build`), UI changes pass `npm run typecheck`, and your specific tests pass. The UI build bundles code without type-checking it. The maintainer handles the rest.

## Architecture overview

Drydock is a Docker container update manager with a dynamic component registry:

```text
app/                        # Backend (TypeScript, Express, SQLite)
├── watchers/providers/     # Monitor containers (Docker socket)
├── registries/providers/   # Query image registries
├── triggers/providers/     # Send notifications / actions
├── api/                    # REST API + SSE
├── store/                  # SQLite persistence
├── model/                  # TypeScript interfaces
└── agent/                  # Distributed controller-agent architecture

ui/                         # Frontend (Vue 3, Tailwind CSS 4, Vite)
├── src/views/              # Page components
├── src/components/         # Shared components (AppButton, AppBadge, etc.)
├── src/composables/        # Vue composables
├── src/services/           # API client layer
└── src/utils/              # Helpers and mappers

content/docs/               # Documentation (MDX, versioned)
e2e/                        # Cucumber API/stream contracts + Playwright browser tests
```

On the v1.8 development line, the store persists to `dd.sqlite` (default path `/store/dd.sqlite`), with a one-time import of the legacy `dd.json` used by v1.7 and earlier. See the [storage documentation](content/docs/current/configuration/storage/index.mdx) for migration and backup details.

**Component registry pattern:** Components are loaded dynamically from environment variables:

```text
DD_REGISTRY_GHCR_PRIVATE_TOKEN=xxx       →  loads registries/providers/ghcr/Ghcr.ts
DD_NOTIFICATION_SLACK_MYSLACK_TOKEN=xxx  →  loads triggers/providers/slack/Slack.ts
DD_WATCHER_LOCAL_SOCKET=xxx              →  loads watchers/providers/docker/Docker.ts
```

Each component type extends a base class with `init()`, `deregister()`, and type-specific methods.

## Code style

- **Language:** TypeScript (ESM, `NodeNext` module resolution)
- **Linter/formatter:** [Biome](https://biomejs.dev/) — run `npm run lint:fix` to auto-fix
- **Line width:** 100, single quotes
- **No transpiler:** compiles with `tsc` directly

## Commit convention

We use **Conventional Commits**. No emoji — plain format:

```text
<type>(<scope>): <description>
```

| Type | Use |
|---|---|
| `feat` | New feature |
| `fix` | Bug fix |
| `docs` | Documentation |
| `style` | UI/cosmetic changes |
| `refactor` | Code refactor (no feature/fix), including code removal |
| `perf` | Performance improvement |
| `test` | Adding/updating tests |
| `build` | Build system or dependency changes |
| `ci` | CI/CD configuration changes |
| `chore` | Tooling, config, misc |
| `revert` | Intentional revert |

Scope is optional. Subject line: imperative, lowercase, no trailing period.

Breaking changes: add `!` before the colon (`feat(api)!: drop v1 tokens`), or a `BREAKING CHANGE:` footer.

```text
feat(docker): add health check endpoint
fix: resolve socket EACCES (#38)
```

Don't stress about getting the format perfect — the commit-msg hook will tell you if something's off, and the maintainer can fix it during merge.

## Testing (optional for contributors)

Tests are welcome but **not required** in your PR. The maintainer will add or update tests to meet the configured coverage thresholds.

If you do want to write tests:

- **Framework:** [Vitest](https://vitest.dev/) with globals — no need to import `describe`, `test`, `expect`, or `vi`
- **Run your test:** `npx vitest run path/to/your.test.ts`
- **Logger mock** (backend tests usually need this):

  ```ts
  vi.mock('../../log/index.js', () => ({
    default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
  }));
  ```

- **Gotcha:** `vi.mock()` factories are hoisted above imports — you can't use imported helpers inside them. Use `vi.hoisted()` for values needed in mock factories.

## Translations

UI translations are managed in [Crowdin](https://crowdin.com/project/drydock), and you can also send a pull request that edits the locale files under `ui/src/locales/<locale>/`. Key-parity and placeholder tests (`npx vitest run tests/i18n --coverage.enabled=false` from `ui/`) and the Crowdin sync caveat are covered in the [Translating Drydock guide](https://getdrydock.com/docs/guides/translations).

## Pull requests

- **Target:** the active release branch, `dev/vX.Y` — never `main`. GitHub preselects `main` because it's the default branch, so change the base when you open the PR. If you get it wrong it's a one-click fix, not a reason to redo the branch.
- **Size:** Smaller is better — one concern per PR when possible
- **Tests/coverage:** Nice to have, not required. The maintainer handles it.
- **Docs:** If your change affects user-facing behavior, a docs update in the same PR is appreciated but not mandatory.
- **CI failures:** Don't worry about them. CI runs the full pipeline for visibility, but passing is the maintainer's responsibility.

Draft PRs are welcome if you want early feedback before finishing.

## Reporting bugs

Open a [GitHub Issue](https://github.com/CodesWhat/drydock/issues) with steps to reproduce.

## Security vulnerabilities

**Do not open a public issue.** See [SECURITY.md](SECURITY.md) for responsible disclosure instructions.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).

---

## Maintainer reference

<details>
<summary>Full quality pipeline (maintainers only)</summary>

### Pre-push checks

[Lefthook](https://github.com/evilmartians/lefthook) runs a piped (sequential, fail-fast) pipeline on every `git push`:

| Priority | Step | What it does | On Failure |
|---|---|---|---|
| 1 | `clean-tree` | Rejects uncommitted changes | Fail |
| 2 | `ts-nocheck` | Checks for `@ts-nocheck` directives | Fail |
| 3 | `biome` | Linting and formatting via `biome check` | Fail |
| 4 | `knip` | Dead-code and unused-dependency checks across app and ui | Fail |
| 5 | `qlty` | Static analysis (medium+ severity gate) | Fail |
| 6 | `qlty-smells` | Code smell scan (advisory here; CI enforces the `scripts/qlty-smells-baseline.json` ratchet) | Advisory |
| 7 | `scripts-test` | Repository maintenance script tests | Fail |
| 8 | `workflow-tests` | GitHub Actions workflow invariant tests | Fail |
| 9 | `typecheck-ui` | TypeScript and Vue SFC script/template checks via `vue-tsc` | Fail |
| 10 | `web-scripts-test` | Marketing/docs site script tests when site files change | Fail |
| 11 | `tests` | `vitest related` on the files changed since the push target's merge base, in the workspaces the branch touched, no coverage (CI runs the full suites with the thresholds on PRs to `main` and `dev/**`) | Fail |
| 12 | `build` | Sharded app+ui parallel tsc/vite (no tests) | Fail |
| 13 | `docker-build` | Optional Docker image build when `DD_LOCAL_DOCKER=1` | Fail |
| 14 | `zizmor` | GitHub Actions security scanning when `.github/workflows/*.yml` changes; installation required | Fail |

The `pre-commit` hook only runs `biome check --fix` and `biome format --write` on staged files — no tests. Coverage enforcement happens in CI (`Quality: Test & Coverage`), not in the pre-push `tests` step. To check coverage locally, run `./scripts/pre-push-coverage.sh [app|ui|all]`; on failure it writes `.coverage-gaps.json` with per-file metrics plus uncovered line numbers and branch ids parsed from `lcov.info`. This is an uncovered-source inventory; Vitest's configured aggregate thresholds determine failure, not the presence of an individual SFC in that report.

E2E Cucumber API/stream contracts and the dedicated Playwright browser tests are intentionally not part of the local pre-push hook; they run in CI on the same commit. Browser navigation and rendering assertions belong in Playwright, not Cucumber.

### Coverage policy

100% line/branch/function/statement coverage remains enforced for configured backend sources and UI `src/**/*.ts`. Every UI `src/**/*.vue`, including unimported components, is also measured, with separate aggregate floors of 98.84% statements, 97.42% branches, 98.86% functions and 98.92% lines. These floors come from the measured full-suite baseline and should increase as coverage improves; they are not per-file thresholds. Existing exclusions for typecheck fixtures, declarations, types directories and dependencies remain unchanged.

SFC instrumentation includes script and generated-template mappings, not a claim of complete behavioral assertions. Component tests exercise SFC behavior; `npm run typecheck` separately uses `vue-tsc` to check scripts and templates. Runtime coverage, type checking and mutation testing answer different questions. External contributors are not expected to meet the coverage thresholds.

### Mutation testing

Stryker runs monthly (`.github/workflows/quality-mutation-monthly.yml`), advisory only. Use it as a quality signal, not a score target. To run one file or a few against the workspace's full suite, dispatch it: `gh workflow run quality-mutation-monthly.yml --ref <branch> -f workspace=ui -f mutate=src/views/containers/useContainerActions.ts` (comma-separated globs or `file:start-end` ranges, relative to the workspace).

### Dependency & container scanning

Grype runs via `.github/workflows/security-grype.yml`: the dependency scan (every `package-lock.json`) on pull requests touching dependency/Dockerfile surfaces, plus a weekly cron and manual dispatch; the container-image scan runs on the scheduled/manual runs. Both fail on HIGH/CRITICAL and upload SARIF to the Security tab. SAST is CodeQL and new-dependency CVEs are flagged by `dependency-review` (both in `ci-verify.yml`); OpenSSF Scorecard runs in `security-scorecard.yml`.

</details>
