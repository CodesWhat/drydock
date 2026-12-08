/**
 * Vitest config used exclusively by Stryker mutation testing.
 *
 * Stryker's vitest runner forces `pool: 'threads'`, and Node refuses to set the umask from a
 * worker thread ("Setting process.umask() is not supported in workers"). Several tests drive
 * code that sets an owner-only umask (store init, the `totp` and `scan` bootstraps), so the
 * setup file below swaps in a tracking stub when running off the main thread. The real
 * `vitest.config.ts` (used by `npm test`) is unchanged and uses the real process.umask().
 */

import { mergeConfig } from 'vitest/config';
import vitestConfig from './vitest.config.js';

export default mergeConfig(vitestConfig, {
  test: {
    setupFiles: ['./vitest.stryker-setup.ts'],
  },
});
