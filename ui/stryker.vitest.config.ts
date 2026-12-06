/**
 * Vitest config for Stryker mutation testing: `vitest.stryker.config.ts` plus the tests that
 * cannot run in the mutation sandbox. Kept as a separate file so adding to it is not a change
 * to a vitest root config (which forces the full suites on pre-push).
 *
 * 1. Guards that read `src/**` as text (no-raw-text, toastGuard, eventStreamGuard,
 *    updateOperationGuard, used-keys-exist). Stryker instruments the mutated slice, so every
 *    string literal in it becomes a mutant switch and the guards see a different file than the
 *    one they allowlist ("allowlist entries are all still needed" fails, the toast outcome-key
 *    scan misses). They police source text, not behaviour, so a mutant cannot be killed by
 *    them either.
 *
 * 2. tests/coverage-contract.spec.ts, which spawns a nested `vitest --coverage` run in a temp
 *    directory. It is the coverage gate's own contract test and cannot work inside the sandbox.
 *
 * All of these are infrastructure validation, not application behaviour, so excluding them
 * here does not hide any mutants. They still run in the normal suite.
 */

import { mergeConfig } from 'vitest/config';
import strykerVitestConfig from './vitest.stryker.config';

export default mergeConfig(strykerVitestConfig, {
  test: {
    exclude: [
      'tests/coverage-contract.spec.ts',
      'tests/i18n/no-raw-text.spec.ts',
      'tests/i18n/used-keys-exist.spec.ts',
      'tests/architecture/toastGuard.spec.ts',
      'tests/architecture/eventStreamGuard.spec.ts',
      'tests/architecture/updateOperationGuard.spec.ts',
    ],
  },
});
