import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { resolveWorkspaceFile } from './test/workspace-file.js';

async function listen(server: http.Server | https.Server) {
  return await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected an ephemeral TCP port'));
        return;
      }
      resolve(address.port);
    });
  });
}

async function close(server: http.Server | https.Server) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function runProbe(binaryPath: string, args: string[], env: NodeJS.ProcessEnv) {
  return await new Promise<number>((resolve, reject) => {
    execFile(
      binaryPath,
      args,
      {
        env,
      },
      (error) => {
        if (!error) {
          resolve(0);
          return;
        }
        if (typeof error.code === 'number') {
          resolve(error.code);
          return;
        }
        reject(error);
      },
    );
  });
}

function handlerWithStatus(status: number): http.RequestListener {
  return (req, res) => {
    if (req.url === '/health') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"uptime":1}');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  };
}

const probeHandler = handlerWithStatus(200);

describe('/bin/healthcheck compatibility', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drydock-healthcheck-test-'));
  const binaryPath = path.join(tempDir, 'healthcheck');
  const missingNodeBinaryPath = path.join(tempDir, 'healthcheck-no-node');
  const keyPath = path.join(tempDir, 'key.pem');
  const certPath = path.join(tempDir, 'cert.pem');
  const sourcePath = resolveWorkspaceFile(import.meta.url, 'healthcheck.c');
  // The image runs the compiled dist/healthcheck.js; Node strips the types from
  // the source, so the test exercises the same script without a build step.
  const tlsScriptPath = resolveWorkspaceFile(import.meta.url, 'app/healthcheck.ts');

  // Bare environment: nothing from the runner can switch the probe on or off.
  const bareEnv: NodeJS.ProcessEnv = {};

  function compile(outputPath: string, defines: Record<string, string>) {
    const defineArgs = Object.entries(defines).map(
      ([name, value]) => `-D${name}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`,
    );
    execFileSync('cc', ['-Os', ...defineArgs, sourcePath, '-o', outputPath], { stdio: 'ignore' });
  }

  beforeAll(() => {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-sha256',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      { stdio: 'ignore' },
    );
    compile(binaryPath, {
      HEALTHCHECK_NODE_PATH: process.execPath,
      HEALTHCHECK_SCRIPT_PATH: tlsScriptPath,
    });
    compile(missingNodeBinaryPath, {
      HEALTHCHECK_NODE_PATH: path.join(tempDir, 'no-such-node'),
      HEALTHCHECK_SCRIPT_PATH: tlsScriptPath,
    });
  });

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function withHttpServer<T>(
    handler: http.RequestListener,
    body: (port: number) => Promise<T>,
  ): Promise<T> {
    const server = http.createServer(handler);
    const port = await listen(server);
    try {
      return await body(port);
    } finally {
      await close(server);
    }
  }

  async function withHttpsServer<T>(
    handler: http.RequestListener,
    body: (port: number) => Promise<T>,
  ): Promise<T> {
    const server = https.createServer(
      {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
      handler,
    );
    const port = await listen(server);
    try {
      return await body(port);
    } finally {
      await close(server);
    }
  }

  test('succeeds against a plain HTTP /health endpoint', async () => {
    await withHttpServer(probeHandler, async (port) => {
      expect(await runProbe(binaryPath, [String(port)], bareEnv)).toBe(0);
    });
  });

  test('fails on a non-2xx /health response', async () => {
    await withHttpServer(handlerWithStatus(503), async (port) => {
      expect(await runProbe(binaryPath, [String(port)], bareEnv)).toBe(1);
    });
  });

  test('fails when nothing is listening', async () => {
    const port = await withHttpServer(probeHandler, async (listening) => listening);
    expect(await runProbe(binaryPath, [String(port)], bareEnv)).toBe(1);
  });

  test('reads the port from DD_SERVER_PORT when no argument is given', async () => {
    await withHttpServer(probeHandler, async (port) => {
      expect(await runProbe(binaryPath, [], { ...bareEnv, DD_SERVER_PORT: String(port) })).toBe(0);
    });
  });

  test('prefers the port argument over DD_SERVER_PORT', async () => {
    await withHttpServer(probeHandler, async (port) => {
      expect(
        await runProbe(binaryPath, [String(port)], { ...bareEnv, DD_SERVER_PORT: 'not-a-port' }),
      ).toBe(0);
    });
  });

  test.each([['0'], ['65536'], ['abc'], ['80abc'], ['-1'], ['']])(
    'rejects the invalid port argument %j',
    async (argument) => {
      await withHttpServer(probeHandler, async () => {
        expect(await runProbe(binaryPath, [argument], bareEnv)).toBe(1);
      });
    },
  );

  test('rejects an invalid DD_SERVER_PORT', async () => {
    expect(await runProbe(binaryPath, [], { ...bareEnv, DD_SERVER_PORT: '70000' })).toBe(1);
    expect(await runProbe(binaryPath, [], { ...bareEnv, DD_SERVER_PORT: '30x0' })).toBe(1);
  });

  test.each([['false'], ['0'], ['TRUE'], ['no']])(
    'exits 0 without probing when DD_SERVER_ENABLED=%s',
    async (enabled) => {
      // No server is listening on the (valid) port, so only the skip can succeed.
      const port = await withHttpServer(probeHandler, async (listening) => listening);
      expect(
        await runProbe(binaryPath, [String(port)], { ...bareEnv, DD_SERVER_ENABLED: enabled }),
      ).toBe(0);
    },
  );

  test.each([[''], ['true']])('still probes when DD_SERVER_ENABLED=%j', async (enabled) => {
    const port = await withHttpServer(probeHandler, async (listening) => listening);
    expect(
      await runProbe(binaryPath, [String(port)], { ...bareEnv, DD_SERVER_ENABLED: enabled }),
    ).toBe(1);
  });

  test('succeeds against a self-signed HTTPS /health endpoint when TLS is enabled', async () => {
    await withHttpsServer(probeHandler, async (port) => {
      expect(
        await runProbe(binaryPath, [String(port)], { ...bareEnv, DD_SERVER_TLS_ENABLED: 'true' }),
      ).toBe(0);
    });
  });

  test('takes the HTTPS port from DD_SERVER_PORT', async () => {
    await withHttpsServer(probeHandler, async (port) => {
      expect(
        await runProbe(binaryPath, [], {
          ...bareEnv,
          DD_SERVER_TLS_ENABLED: 'true',
          DD_SERVER_PORT: String(port),
        }),
      ).toBe(0);
    });
  });

  test('fails on a non-2xx HTTPS /health response', async () => {
    await withHttpsServer(handlerWithStatus(503), async (port) => {
      expect(
        await runProbe(binaryPath, [String(port)], { ...bareEnv, DD_SERVER_TLS_ENABLED: 'true' }),
      ).toBe(1);
    });
  });

  test('does not need a shell, openssl or a PATH for the HTTPS probe', async () => {
    // bareEnv has no PATH at all: only the absolute Node path can be reached.
    await withHttpsServer(probeHandler, async (port) => {
      expect(await runProbe(binaryPath, [String(port)], { DD_SERVER_TLS_ENABLED: 'true' })).toBe(0);
    });
  });

  test('fails when TLS is enabled and Node is missing', async () => {
    await withHttpsServer(probeHandler, async (port) => {
      expect(
        await runProbe(missingNodeBinaryPath, [String(port)], {
          ...bareEnv,
          DD_SERVER_TLS_ENABLED: 'true',
        }),
      ).toBe(1);
    });
  });
});
