/**
 * Debounce `fn` by `delay` ms. In-repo replacement for the abandoned
 * `just-debounce` package, with the same semantics:
 *
 * - default (trailing): each call restarts the timer and `fn` runs once with
 *   the latest arguments after `delay` ms of quiet;
 * - `atStart` (leading): `fn` runs immediately, further calls are ignored
 *   until `delay` ms have passed;
 * - `guarantee` (trailing, no restart): calls made while a timer is pending
 *   don't restart it, so `fn` runs at most `delay` ms after the first call,
 *   with the arguments of the latest call.
 *
 * Like the original, the returned function exposes no cancel.
 */
export default function debounce<T extends (...args: any[]) => void>(
  fn: T,
  delay: number,
  atStart?: boolean,
  guarantee?: boolean,
): (...args: Parameters<T>) => void {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let args: Parameters<T>;
  let self: unknown;

  function clear(): void {
    if (timeout) {
      clearTimeout(timeout);
    }
    timeout = null;
  }

  function run(): void {
    clear();
    fn.apply(self, args);
  }

  return function debounced(this: unknown, ...callArgs: Parameters<T>): void {
    self = this;
    args = callArgs;

    if (timeout && (atStart || guarantee)) {
      return;
    }
    if (!atStart) {
      clear();
      timeout = setTimeout(run, delay);
      return;
    }

    timeout = setTimeout(clear, delay);
    fn.apply(self, args);
  };
}
