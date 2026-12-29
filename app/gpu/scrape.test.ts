import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import type { GpuSourceConfiguration } from './config.js';
import {
  createGpuScraper,
  describeScrapeFailure,
  GPU_SCRAPE_MAX_BYTES,
  GpuScrapeError,
} from './scrape.js';

const BODY = 'DCGM_FI_DEV_GPU_TEMP{gpu="0",UUID="GPU-aaa"} 40\n';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const servers: http.Server[] = [];
const temporaryDirectories: string[] = [];
const PROXY_KEYS = ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'DD_HTTP_PROXY'];

beforeEach(() => {
  for (const key of PROXY_KEYS) {
    vi.stubEnv(key, '');
  }
});

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.unstubAllEnvs();
});

async function listen(server: http.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function exporter(handler: Handler): Promise<string> {
  return `http://127.0.0.1:${await listen(http.createServer(handler))}/metrics`;
}

function source(url: string, extra: Partial<GpuSourceConfiguration> = {}): GpuSourceConfiguration {
  return { name: 'nas', url, watcher: 'local', alerts: { forSeconds: 300 }, ...extra };
}

async function failure(configuration: GpuSourceConfiguration, timeoutMs?: number) {
  try {
    await createGpuScraper(configuration, { timeoutMs })();
  } catch (error) {
    expect(error).toBeInstanceOf(GpuScrapeError);
    return error as GpuScrapeError;
  }
  throw new Error('the scrape succeeded');
}

describe('createGpuScraper', () => {
  test('reads the GPUs an exporter reports', async () => {
    const url = await exporter((_req, res) => res.end(BODY));
    await expect(createGpuScraper(source(url))()).resolves.toMatchObject([
      { key: 'aaa', temperatureCelsius: 40 },
    ]);
  });

  test.each([
    [{}, undefined],
    [{ user: 'prom', password: 'pw' }, `Basic ${Buffer.from('prom:pw').toString('base64')}`],
    [{ bearer: 'abc' }, 'Bearer abc'],
  ])('authenticates with %j', async (extra, expected) => {
    let authorization: string | undefined;
    const url = await exporter((req, res) => {
      authorization = req.headers.authorization;
      res.end(BODY);
    });
    await createGpuScraper(source(url, extra))();
    expect(authorization).toBe(expected);
  });

  test('follows no redirect, so credentials never reach another origin', async () => {
    let redirectedTo = false;
    const elsewhere = await exporter((_req, res) => {
      redirectedTo = true;
      res.end(BODY);
    });
    const url = await exporter((_req, res) => res.writeHead(302, { location: elsewhere }).end());
    const error = await failure(source(url, { bearer: 's3cret' }));
    expect(error.code).toBe('redirect');
    expect(redirectedTo).toBe(false);
  });

  test.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [500, 'http-status'],
  ])('reports HTTP %i as %s', async (status, code) => {
    const url = await exporter((_req, res) => res.writeHead(status).end('no'));
    const error = await failure(source(url, { user: 'u', password: 's3cret' }));
    expect(error.code).toBe(code);
    expect(error.message).toContain(String(status));
    expect(error.message).not.toContain('s3cret');
    expect(error.message).not.toContain('127.0.0.1');
  });

  test('gives up after the timeout even while bytes keep arriving', async () => {
    const url = await exporter((_req, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write('# x\n'), 20);
      res.on('close', () => clearInterval(drip));
    });
    const started = Date.now();
    expect((await failure(source(url), 200)).code).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('refuses a body over 5 MiB', async () => {
    const url = await exporter((_req, res) => res.end('#'.repeat(GPU_SCRAPE_MAX_BYTES + 1)));
    expect((await failure(source(url))).code).toBe('too-large');
  });

  test('refuses an exposition over the line caps', async () => {
    const url = await exporter((_req, res) => res.end(`a{b="${'x'.repeat(20_000)}"} 1\n`));
    expect((await failure(source(url))).code).toBe('too-large');
  });

  test('says so when the response has no GPU metrics', async () => {
    const url = await exporter((_req, res) => res.end('go_goroutines 3\n'));
    expect((await failure(source(url))).code).toBe('no-gpu-metrics');
  });

  test('accepts an identified GPU exporter that declares metrics but has no devices', async () => {
    const url = await exporter((_req, res) =>
      res.end(
        '# TYPE go_goroutines gauge\ngo_goroutines 3\n# HELP DCGM_FI_DEV_GPU_TEMP GPU temperature\n# TYPE DCGM_FI_DEV_GPU_TEMP gauge\n',
      ),
    );
    await expect(createGpuScraper(source(url))()).resolves.toEqual([]);
  });

  test.each([
    ['text/plain; version=0.0.4', 'go_goroutines 3\nprocess_cpu_seconds_total 15\n'],
    ['text/plain; version=0.0.4', ''],
    ['application/openmetrics-text; version=1.0.0', '# EOF\n'],
  ])(
    'accepts empty exposition from a previously identified exporter using %s',
    async (contentType, body) => {
      let text = BODY;
      const url = await exporter((_req, res) =>
        res.writeHead(200, { 'Content-Type': contentType }).end(text),
      );
      const scrape = createGpuScraper(source(url));
      await expect(scrape()).resolves.toHaveLength(1);
      text = body;
      await expect(scrape()).resolves.toEqual([]);
      text = '<html>wrong page</html>';
      await expect(scrape()).rejects.toMatchObject({ code: 'no-gpu-metrics' });
    },
  );

  test.each([undefined, 'text/html'])(
    'rejects a blank page without a Prometheus content type (%s)',
    async (contentType) => {
      let text = BODY;
      const url = await exporter((_req, res) => {
        if (contentType) res.setHeader('Content-Type', contentType);
        res.end(text);
      });
      const scrape = createGpuScraper(source(url));
      await scrape();
      text = '';
      await expect(scrape()).rejects.toMatchObject({ code: 'no-gpu-metrics' });
    },
  );

  test('reports a port nothing listens on', async () => {
    const server = http.createServer();
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    expect((await failure(source(`http://127.0.0.1:${port}/`))).code).toBe('refused');
  });

  test('accepts a private CA from the CA file and rejects the certificate without it', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-gpu-tls-'));
    temporaryDirectories.push(directory);
    const keyFile = path.join(directory, 'server.pem.key');
    const certFile = path.join(directory, 'server.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyFile,
        '-out',
        certFile,
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    const port = await listen(
      https.createServer(
        { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) },
        (_req, res) => res.end(BODY),
      ),
    );
    const url = `https://127.0.0.1:${port}/metrics`;
    expect((await failure(source(url))).code).toBe('tls');
    await expect(createGpuScraper(source(url, { cafile: certFile }))()).resolves.toHaveLength(1);
  });

  test('refuses to start with a CA file it cannot read', () => {
    expect(() => createGpuScraper(source('https://nas/', { cafile: '/no/such/ca.pem' }))).toThrow(
      'DD_GPU_NAS_CAFILE',
    );
  });
});

describe('describeScrapeFailure', () => {
  test.each([
    [{ code: 'ENOTFOUND' }, 'dns'],
    [{ code: 'EAI_AGAIN' }, 'dns'],
    [{ code: 'ECONNABORTED' }, 'timeout'],
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ code: 'ERR_CANCELED' }, 'timeout'],
    [{ code: 'ECONNRESET' }, 'unreachable'],
    [{ code: 'EHOSTUNREACH' }, 'unreachable'],
    [{ code: 'CERT_HAS_EXPIRED' }, 'tls'],
    [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'tls'],
    [new Error('proxy http://user:s3cret@proxy refused'), 'failed'],
    [undefined, 'failed'],
  ])('maps %j to %s without repeating it', (error, code) => {
    const described = describeScrapeFailure(error);
    expect(described.code).toBe(code);
    expect(described.message).not.toContain('s3cret');
  });

  test('passes its own error through', () => {
    const own = new GpuScrapeError('no-gpu-metrics');
    expect(describeScrapeFailure(own)).toBe(own);
  });
});
