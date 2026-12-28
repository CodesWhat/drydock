import { createHash, getFips } from 'node:crypto';
import { createSecureContext } from 'node:tls';

export function checkFipsRuntime(): boolean {
  try {
    if (getFips() !== 1) return false;
    const digest = createHash('sha256').update('abc').digest('hex');
    if (digest !== 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') {
      return false;
    }
    createSecureContext({ minVersion: 'TLSv1.2' });
    return true;
  } catch {
    return false;
  }
}
