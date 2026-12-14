import https from 'node:https';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * HTTPS half of the image healthcheck. `/bin/healthcheck` (healthcheck.c)
 * probes plain HTTP itself and execs `node dist/healthcheck.js <port>` when
 * `DD_SERVER_TLS_ENABLED=true`, so the HEALTHCHECK needs neither a shell nor
 * the openssl CLI. Nothing in the default runtime imports it.
 *
 * It must stay cheap to start: no app imports, only `node:` builtins.
 */

/** Under the image HEALTHCHECK's 5 s timeout, so Docker never has to kill this. */
export const PROBE_TIMEOUT_MS = 3000;

export interface ProbeResponse {
  statusCode?: number;
  resume(): unknown;
}

export interface ProbeRequest {
  on(event: 'error' | 'timeout', listener: () => void): unknown;
  destroy(): unknown;
}

export interface HealthcheckDeps {
  get(options: https.RequestOptions, callback: (response: ProbeResponse) => void): ProbeRequest;
}

/** Digits only, 1-65535. Anything else is not a port. */
export function parsePort(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d{1,5}$/u.test(text)) {
    return undefined;
  }
  const port = Number(text);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * GET https://127.0.0.1:<port>/health. Loopback, so a self-signed certificate
 * is normal and isn't verified. Resolves 0 on a 2xx, 1 on anything else.
 */
export function probe(port: number, deps: HealthcheckDeps): Promise<number> {
  return new Promise<number>((resolve) => {
    const request = deps.get(
      {
        host: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        headers: { host: 'localhost' },
        // No shared keep-alive agent: an idle pooled socket would hold the
        // process open after the status is known.
        agent: false,
        rejectUnauthorized: false,
        timeout: PROBE_TIMEOUT_MS,
      },
      (response) => {
        response.resume();
        const status = response.statusCode ?? 0;
        resolve(status >= 200 && status <= 299 ? 0 : 1);
      },
    );
    request.on('error', () => resolve(1));
    request.on('timeout', () => {
      request.destroy();
      resolve(1);
    });
  });
}

/** `argv` is `process.argv`: the port is the first argument after the script. */
export async function run(argv: string[], deps: HealthcheckDeps): Promise<number> {
  const port = parsePort(argv[2]);
  if (port === undefined) {
    return 1;
  }
  return probe(port, deps);
}

/** True when this module is the process entry (`node dist/healthcheck.js`). */
export function isEntrypoint(moduleUrl: string, argv1: string | undefined): boolean {
  return argv1 !== undefined && pathToFileURL(path.resolve(argv1)).href === moduleUrl;
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  // Set rather than process.exit(): nothing here keeps the loop alive once the
  // non-pooled socket closes or times out.
  process.exitCode = await run(process.argv, {
    get: (options, callback) => https.get(options, callback),
  });
}
