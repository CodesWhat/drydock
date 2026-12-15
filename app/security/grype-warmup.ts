type GrypeWarmupResult = 'ready' | 'failed';

export interface GrypeDatabaseWarmupOptions {
  /** Updates the Grype database once, as a local command or through the scanner worker. */
  run: () => Promise<void>;
  /** How long a successful update keeps later callers from updating again. */
  freshnessMs: number;
  /** How long a failed update keeps later callers from retrying it. */
  failureCooldownMs: number;
  onFailure?: (error: unknown) => void;
  now?: () => number;
}

export type GrypeDatabaseWarmup = () => Promise<GrypeWarmupResult>;

/**
 * Grype does not lock its database directory, so parallel scans that each find it empty or stale
 * each download and unpack their own copy. Every scan awaits this instead: concurrent callers
 * share one in-flight update, and a recent success or failure answers without running another.
 * A failure resolves to 'failed' rather than rejecting, so a scan proceeds exactly as it would
 * have without the warm-up.
 */
export function createGrypeDatabaseWarmup(
  options: GrypeDatabaseWarmupOptions,
): GrypeDatabaseWarmup {
  const now = options.now ?? Date.now;
  let lastSuccessAt: number | undefined;
  let lastFailureAt: number | undefined;
  let inFlight: Promise<GrypeWarmupResult> | undefined;

  return (): Promise<GrypeWarmupResult> => {
    if (inFlight) {
      return inFlight;
    }
    // Stryker disable next-line ConditionalExpression: with no success recorded, `now() - undefined` is NaN and `NaN < freshnessMs` is false, so the undefined check is only there for the type
    if (lastSuccessAt !== undefined && now() - lastSuccessAt < options.freshnessMs) {
      return Promise.resolve('ready');
    }
    // Stryker disable next-line ConditionalExpression: with no failure recorded, `now() - undefined` is NaN and `NaN < failureCooldownMs` is false, so the undefined check is only there for the type
    if (lastFailureAt !== undefined && now() - lastFailureAt < options.failureCooldownMs) {
      return Promise.resolve('failed');
    }

    const attempt = (async (): Promise<GrypeWarmupResult> => {
      try {
        await options.run();
        lastSuccessAt = now();
        lastFailureAt = undefined;
        return 'ready';
      } catch (error: unknown) {
        lastFailureAt = now();
        try {
          // Stryker disable next-line OptionalChaining: calling an absent onFailure throws a TypeError, which the surrounding catch swallows exactly like the observer failing, so the outcome is the same
          options.onFailure?.(error);
        } catch {
          // A best-effort warm-up must not fail because its observer failed.
        }
        return 'failed';
      }
    })();

    inFlight = attempt;
    // Only one attempt exists at a time, so the one finishing is always the one stored.
    void attempt.then(() => {
      inFlight = undefined;
    });
    return attempt;
  };
}
