import { isMainThread } from 'node:worker_threads';

if (!isMainThread) {
  // Reads work in a worker, writes throw. Track the mask in memory so code that sets 0o077 and
  // a test that reads it back both observe the contract.
  let currentUmask = process.umask();
  process.umask = ((mask?: string | number) => {
    const previous = currentUmask;
    if (mask !== undefined) {
      currentUmask = typeof mask === 'string' ? Number.parseInt(mask, 8) : mask;
    }
    return previous;
  }) as typeof process.umask;
}
