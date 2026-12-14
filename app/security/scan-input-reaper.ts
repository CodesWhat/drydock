import { getSecurityConfiguration } from '../configuration/index.js';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getErrorMessage } from '../util/error.js';
import { resolveProviderExecution } from './backend-resolution.js';
import { getDefaultScannerRuntime } from './scanner-runtime.js';

const logReaper = log.child({ component: 'security.scan-input-reaper' });

/**
 * Remove the `dd.scan-input` volumes, stager containers and workers that an earlier run left
 * behind (a crash, a kill, a lost Docker connection mid-scan). A scan removes its own volume in
 * a `finally`, so this only finds what that could not. Runs at startup and at the start of each
 * scheduled scan cycle. It never throws: a Docker engine that can't be reached or a proxy that
 * denies the calls is logged and the next pass tries again.
 */
export async function reapStaleScanInputs(): Promise<void> {
  try {
    const configuration = getSecurityConfiguration();
    const usesWorker = (['trivy', 'grype', 'syft'] as const).some(
      (provider) => resolveProviderExecution(provider, configuration) === 'worker',
    );
    if (!configuration.enabled || !usesWorker) {
      return;
    }
    const { containers, volumes } = await getDefaultScannerRuntime().reapStaleInputs();
    if (containers + volumes > 0) {
      logReaper.info(
        `Removed ${volumes} leftover scan-input volume(s) and ${containers} leftover scan-input container(s)`,
      );
    }
  } catch (error: unknown) {
    logReaper.warn(
      `Could not clean up leftover scan-input volumes (${sanitizeLogParam(getErrorMessage(error))})`,
    );
  }
}
