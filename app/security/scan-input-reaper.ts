import { getSecurityConfiguration } from '../configuration/index.js';
import log from '../log/index.js';
import { sanitizeLogParam } from '../log/sanitize.js';
import { getErrorMessage } from '../util/error.js';
import { resolveProviderExecution } from './backend-resolution.js';
import { getDefaultScannerRuntime } from './scanner-runtime.js';

const logReaper = log.child({ component: 'security.scan-input-reaper' });

/** Added to the age limit, so a worker left just before a restart is over it. */
const FOLLOW_UP_MARGIN_MS = 60_000;
/** The longest delay a Node timer takes; a longer one fires at once. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

let followUpTimer: NodeJS.Timeout | undefined;

/** Drop the pass `reapStaleScanInputs` scheduled, if it has not run. */
export function cancelStaleScanInputFollowUp(): void {
  clearTimeout(followUpTimer);
}

function scheduleFollowUp(staleInputAgeMs: number): void {
  followUpTimer = setTimeout(
    () => void reapStaleScanInputs(),
    Math.min(staleInputAgeMs + FOLLOW_UP_MARGIN_MS, MAX_TIMER_DELAY_MS),
  );
  followUpTimer.unref();
}

/**
 * Remove the scanner workers, stager containers and `dd.scan-input` volumes that an earlier run
 * left behind (a crash, a kill, a lost Docker connection mid-scan). A scan removes its own in a
 * `finally`, so this only finds what that could not. Runs at startup and at the start of each
 * scheduled scan cycle. It never throws: a Docker engine that can't be reached or a proxy that
 * denies the calls is logged and the next pass tries again.
 *
 * Startup sets `onceMoreWhenAged`: what was left just before a restart is too young to remove,
 * and without a scan schedule no other pass would come, so one more runs once it is old enough.
 */
export async function reapStaleScanInputs({
  onceMoreWhenAged = false,
}: {
  onceMoreWhenAged?: boolean;
} = {}): Promise<void> {
  try {
    const configuration = getSecurityConfiguration();
    const usesWorker =
      (['trivy', 'grype', 'syft'] as const).some(
        (provider) => resolveProviderExecution(provider, configuration) === 'worker',
      ) ||
      (configuration.signature?.verify === true &&
        resolveProviderExecution('cosign', configuration) === 'worker');
    if (!configuration.enabled || !usesWorker) {
      return;
    }
    const runtime = getDefaultScannerRuntime();
    // Scheduled before the pass, so a Docker engine that is not up yet still gets the second.
    if (onceMoreWhenAged) {
      scheduleFollowUp(runtime.staleInputAgeMs());
    }
    const { containers, volumes } = await runtime.reapStaleInputs();
    if (containers + volumes > 0) {
      logReaper.info(
        `Removed ${volumes} leftover scan-input volume(s) and ${containers} leftover scanner worker container(s)`,
      );
    }
  } catch (error: unknown) {
    logReaper.warn(
      `Could not clean up leftover scanner workers and volumes (${sanitizeLogParam(getErrorMessage(error))})`,
    );
  }
}
