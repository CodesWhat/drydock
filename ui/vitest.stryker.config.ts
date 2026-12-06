/**
 * Vitest config used exclusively by Stryker mutation testing.
 *
 * Stryker copies `ui/` source files into a sandbox directory (under
 * `.stryker-tmp/`) and sets the worker-process cwd to that sandbox.
 * Two test files cannot run in that environment:
 *
 * 1. tests/vitest.coverage-provider.spec.ts — imports the custom coverage
 *    provider (`../vitest.coverage-provider.js`) which in turn does a
 *    cross-workspace import (`../app/vitest.coverage-provider.shared.js`).
 *    The sandbox only contains `ui/` files, so `../app/` does not exist
 *    relative to the sandbox root, causing "Failed to resolve import".
 *
 * 2. tests/boot/crowdin-config.spec.ts — resolves the repo root via
 *    `resolve(import.meta.dirname, '../../..')` and reads `crowdin.yml` /
 *    `.github/workflows/i18n-crowdin.yml`.  Inside the sandbox that path
 *    lands at `.stryker-tmp/`, not the actual repo root, so the files are
 *    missing.
 *
 * 3. Guards that read `src/**` as text (no-raw-text, toastGuard, eventStreamGuard,
 *    updateOperationGuard, used-keys-exist). Stryker instruments the mutated slice,
 *    so every string literal in it becomes a mutant switch and the guards see a
 *    different file than the one they allowlist ("allowlist entries are all still
 *    needed" fails, the toast outcome-key scan misses). They police source text, not
 *    behaviour, so a mutant cannot be killed by them either.
 *
 * 4. tests/coverage-contract.spec.ts — spawns a nested `vitest --coverage` run in a
 *    temp directory, which is the coverage gate's own contract test and cannot work
 *    inside the sandbox.
 *
 * All of these are purely infrastructure/config validation — they do not exercise
 * application behaviour, so excluding them here does not hide any mutants.
 * The real `vitest.config.ts` (used by `npm run test:unit`) is unchanged.
 */

import { mergeConfig } from 'vitest/config';
import vitestConfig from './vitest.config';

export default mergeConfig(vitestConfig, {
  test: {
    exclude: [
      'tests/vitest.coverage-provider.spec.ts',
      'tests/boot/crowdin-config.spec.ts',
      'tests/coverage-contract.spec.ts',
      'tests/i18n/no-raw-text.spec.ts',
      'tests/i18n/used-keys-exist.spec.ts',
      'tests/architecture/toastGuard.spec.ts',
      'tests/architecture/eventStreamGuard.spec.ts',
      'tests/architecture/updateOperationGuard.spec.ts',
    ],
  },
});
