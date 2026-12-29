import { getAbortReason } from './abort.js';

/**
 * Resolves DD_SECURITY_SCAN_CONCURRENCY to a usable worker count. It is the process-wide limit
 * on running image scans, and also how many digests a scheduled or bulk run works on at once.
 */
export function normalizeScanConcurrency(concurrency: unknown): number {
  return Math.max(1, Math.floor(Number(concurrency) || 1));
}

export interface ScanSlotRequest {
  /** How many operations may run at once. */
  limit: number;
  /** Cancels the wait; a running operation handles its own cancellation. */
  signal?: AbortSignal;
  /** Read each time a slot frees up, so a waiter can become urgent while it waits. */
  isUrgent: () => boolean;
}

interface ScanSlotWaiter {
  isUrgent: () => boolean;
  start: () => void;
}

/**
 * A queue that runs at most `limit` operations at once. Urgent waiters start before the
 * others, and each of the two groups is first come, first served.
 */
export function createScanLimiter() {
  const waiting: ScanSlotWaiter[] = [];
  let running = 0;
  let limit = 1;

  function admit(): void {
    while (running < limit && waiting.length > 0) {
      const urgent = waiting.findIndex((waiter) => waiter.isUrgent());
      const [next] = waiting.splice(Math.max(urgent, 0), 1);
      running += 1;
      next.start();
    }
  }

  function waitForSlot({ signal, isUrgent }: ScanSlotRequest): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(getAbortReason(signal, 'Security scan aborted'));
        return;
      }
      const leave = () => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(getAbortReason(signal as AbortSignal, 'Security scan aborted'));
      };
      const waiter: ScanSlotWaiter = {
        isUrgent,
        start: () => {
          signal?.removeEventListener('abort', leave);
          resolve();
        },
      };
      signal?.addEventListener('abort', leave, { once: true });
      waiting.push(waiter);
    });
  }

  /** Run `operation` once a slot is free, and free the slot however it ends. */
  return async function runInSlot<T>(
    operation: () => Promise<T>,
    request: ScanSlotRequest,
  ): Promise<T> {
    limit = request.limit;
    // A free slot is taken at once, without listening to the signal.
    if (running < limit) {
      running += 1;
    } else {
      await waitForSlot(request);
    }
    try {
      // Aborted before this started, possibly after the slot was granted.
      if (request.signal?.aborted) {
        throw getAbortReason(request.signal, 'Security scan aborted');
      }
      return await operation();
    } finally {
      running -= 1;
      admit();
    }
  };
}
