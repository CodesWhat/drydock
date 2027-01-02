import type { Server } from 'node:net';
import { getErrorMessage } from './error.js';
import { exitAfterLog } from './exit-after-log.js';

interface ListenContext {
  log: { info: (message: string) => void; error: (message: string) => void };
  label: string;
  port: number;
  protocol: 'HTTP' | 'HTTPS';
}

/**
 * Binds a server and settles `listening` once the port is bound. A port that can't be bound is
 * fatal: nothing may keep watching and updating containers with no server in front of it.
 */
export function listenOrExit<T>(
  { log, label, port, protocol }: ListenContext,
  listen: (done: (error?: Error) => void) => T,
): { server: T; listening: Promise<void> } {
  let resolve: () => void;
  const listening = new Promise<void>((done) => {
    resolve = done;
  });
  const server = listen((error) => {
    if (error) {
      log.error(`${label} cannot listen on port ${port} (${protocol}): ${getErrorMessage(error)}`);
      void exitAfterLog(1);
    } else {
      log.info(`${label} listening on port ${port} (${protocol})`);
      resolve();
    }
  });
  return { server, listening };
}

/** `server.listen()` calls back only on success, so take its 'error' event too. */
export function listenWithErrors<T extends Server>(
  server: T,
  port: number,
  done: (error?: Error) => void,
): T {
  server.once('error', done);
  server.listen(port, () => {
    server.off('error', done);
    done();
  });
  return server;
}
