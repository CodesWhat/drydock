/**
 * A volume browser failure that maps to an HTTP answer. `reason` is a stable
 * machine-readable code; `message` is safe to show to the caller.
 */
export class VolumeBrowserError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = 'VolumeBrowserError';
  }
}
