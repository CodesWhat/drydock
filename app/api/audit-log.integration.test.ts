/**
 * The audit log end to end over HTTP with the real store on in-memory SQLite:
 * the date range and user filters, the export round trip, and the rows written
 * for failed mutations and refused cross-site requests.
 */
import http from 'node:http';
import express, { type Application, type Response as ExpressResponse, type Request } from 'express';

vi.mock('../log/index.js', () => ({
  default: {
    child: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() })),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

import type { AuditEntry } from '../model/audit.js';
import * as auditStore from '../store/audit.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import * as auditRouter from './audit.js';
import { bindAuditActor } from './audit-actor.js';
import { recordAuditEvent } from './audit-events.js';
import { _resetAuditThrottleForTests } from './audit-throttle.js';
import { requireSameOriginForMutations } from './csrf.js';
import { auditFailedMutations } from './request-failure-audit.js';

/** The people the fake authenticator can sign in as, by the `x-test-user` header. */
const PEOPLE: Record<string, { username: string; role: string }> = {
  vera: { username: 'vera', role: 'viewer' },
  otto: { username: 'otto', role: 'operator' },
};

let slowRelease: Promise<void> = Promise.resolve();

function createTestApp(): Application {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const person = PEOPLE[String(req.headers['x-test-user'])];
    if (person) {
      (req as Request & { principal?: unknown }).principal = {
        kind: 'basic',
        username: person.username,
        role: person.role,
      };
    }
    next();
  });
  app.use(requireSameOriginForMutations);
  app.use(bindAuditActor);
  app.use(auditFailedMutations);
  app.use('/audit', auditRouter.init());

  // Throws without writing a row of its own.
  app.post('/silent-failure', () => {
    throw new Error('boom');
  });
  // Writes its own error row, then answers 500.
  app.post('/handled-failure', (_req: Request, res: ExpressResponse) => {
    recordAuditEvent({
      action: 'update-failed',
      status: 'error',
      containerName: 'web',
      details: 'registry unreachable',
    });
    res.status(500).json({ error: 'failed' });
  });
  // A route with an id in the path, mounted on a router like the real API.
  const nested = express.Router();
  nested.post('/:id/update', () => {
    throw new Error('boom');
  });
  app.use('/items', nested);
  // Two routers with the same route pattern, both of which throw.
  for (const mount of ['/groups', '/silences']) {
    const router = express.Router();
    router.delete('/:id', () => {
      throw new Error('boom');
    });
    app.use(mount, router);
  }
  // Waits for the test to release it, then throws, so a client can hang up first.
  app.post('/slow-failure', async () => {
    await slowRelease;
    throw new Error('boom');
  });
  app.post('/bad-input', (_req: Request, res: ExpressResponse) => {
    res.status(400).json({ error: 'nope' });
  });
  app.post('/fine', (_req: Request, res: ExpressResponse) => {
    res.status(200).json({ ok: true });
  });
  app.get('/silent-failure', () => {
    throw new Error('boom');
  });
  return app;
}

function insertAt(timestamp: string, overrides: Partial<AuditEntry> = {}): void {
  auditStore.insertAudit({
    id: '',
    action: 'update-applied',
    containerName: 'web',
    status: 'success',
    timestamp,
    ...overrides,
  });
}

/** A strict RFC 4180 reader, written separately from the writer it checks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else {
      cell += char;
    }
  }
  return rows;
}

const FORMULA_GUARD = /^'([=+\-@\t\r])/;

describe('audit log over HTTP', () => {
  let server: http.Server;
  let port: number;

  const url = (path: string) => `http://127.0.0.1:${port}${path}`;

  /** node:http rather than fetch so the cross-site headers go out as written. */
  function send(
    method: string,
    path: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const request = http.request(url(path), { method, headers }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body }),
        );
      });
      request.on('error', reject);
      request.end(method === 'GET' ? undefined : '{}');
    });
  }

  const asOtto = { 'x-test-user': 'otto', 'content-type': 'application/json' };

  beforeAll(async () => {
    server = http.createServer(createTestApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });

  beforeEach(() => {
    auditStore.createCollections(createMigratedMemoryDatabase());
    _resetAuditThrottleForTests();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function listAudit(query: string) {
    const response = await send('GET', `/audit?${query}`);
    return JSON.parse(response.body) as {
      data: AuditEntry[];
      total: number;
      retentionDays: number;
    };
  }

  describe('date range and user filters', () => {
    beforeEach(() => {
      insertAt('2026-11-27T23:59:59.999Z', { containerName: 'before', actor: 'otto' });
      insertAt('2026-11-28T08:00:00.000Z', { containerName: 'first-day', actor: 'otto' });
      insertAt('2026-11-29T23:59:59.000Z', { containerName: 'last-day', actor: 'vera' });
      insertAt('2026-11-30T00:00:00.000Z', { containerName: 'after', actor: 'otto' });
    });

    test('a from and to date return the whole of both days', async () => {
      const result = await listAudit('from=2026-11-28&to=2026-11-29');
      expect(result.data.map((entry) => entry.containerName).sort()).toEqual([
        'first-day',
        'last-day',
      ]);
    });

    test('a single day is a range of its own', async () => {
      const result = await listAudit('from=2026-11-29&to=2026-11-29');
      expect(result.data.map((entry) => entry.containerName)).toEqual(['last-day']);
    });

    test('full timestamps are taken exactly as written', async () => {
      const result = await listAudit(
        `from=${encodeURIComponent('2026-11-28T08:00:00.000Z')}&to=${encodeURIComponent('2026-11-29T23:59:58.999Z')}`,
      );
      expect(result.data.map((entry) => entry.containerName)).toEqual(['first-day']);
    });

    test('the range and the user combine', async () => {
      const result = await listAudit('from=2026-11-28&to=2026-11-30&actor=otto');
      expect(result.data.map((entry) => entry.containerName).sort()).toEqual([
        'after',
        'first-day',
      ]);
    });

    test('a backwards range and an unreadable date are refused rather than answered with nothing', async () => {
      expect((await send('GET', '/audit?from=2026-11-30&to=2026-11-28')).status).toBe(400);
      expect((await send('GET', '/audit?from=last-tuesday')).status).toBe(400);
      expect((await send('GET', '/audit/export?to=2026-99-99')).status).toBe(400);
    });

    test('the list says how long entries are kept', async () => {
      expect((await listAudit('')).retentionDays).toBe(30);
    });
  });

  describe('export round trip', () => {
    const awkward: Partial<AuditEntry>[] = [
      { containerName: 'plain', details: 'ok' },
      {
        containerName: 'a,b',
        details: 'said "hi", then\nleft\r\nagain',
        actor: 'Alice O@example.com',
        actorRole: 'admin',
      },
      { containerName: 'unicode', details: 'mise à jour 更新 \u{1F6A2}', actor: 'zoë' },
      {
        containerName: 'formula',
        details: '=HYPERLINK("http://x","y")',
        triggerName: '+1+1',
        fromVersion: '-2',
        toVersion: '@SUM(A1)',
      },
      {
        containerName: 'full',
        containerIdentityKey: 'edge::docker::full',
        containerImage: 'library/nginx',
        fromVersion: '1.24.0',
        toVersion: '1.25.0',
        updateKind: 'tag',
        semverDiff: 'minor',
        triggerName: 'docker.local',
        status: 'error',
        action: 'update-failed',
      },
    ];

    beforeEach(() => {
      awkward.forEach((overrides, index) => {
        insertAt(`2026-11-29T10:00:0${index}.000Z`, overrides);
      });
    });

    const stored = () => auditStore.getAuditEntries({ limit: 200 }).entries;

    test('the JSON export parses back to exactly the stored entries', async () => {
      const response = await send('GET', '/audit/export?format=json');
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual(stored());
      expect(response.headers['x-total-count']).toBe(String(awkward.length));
      expect(response.headers['x-audit-export-truncated']).toBeUndefined();
    });

    test('the CSV export reads back to the stored entries, cell for cell', async () => {
      const response = await send('GET', '/audit/export?format=csv');
      expect(response.status).toBe(200);
      const [header, ...rows] = parseCsv(response.body);
      expect(rows).toHaveLength(awkward.length);
      expect(response.headers['x-total-count']).toBe(String(rows.length));

      const entries = stored();
      rows.forEach((cells, rowIndex) => {
        expect(cells).toHaveLength(header.length);
        header.forEach((column, columnIndex) => {
          const original = (entries[rowIndex] as unknown as Record<string, string | undefined>)[
            column
          ];
          // The exporter prefixes a formula-looking cell with an apostrophe so a
          // spreadsheet shows it as text; the rest must come back unchanged.
          const restored = cells[columnIndex].replace(FORMULA_GUARD, '$1');
          expect(restored).toBe(original ?? '');
        });
      });
    });

    test('an export of a filtered view holds exactly the rows that view lists', async () => {
      const listed = await listAudit('actor=zo%C3%AB&from=2026-11-29&to=2026-11-29');
      const exported = JSON.parse(
        (
          await send(
            'GET',
            '/audit/export?format=json&actor=zo%C3%AB&from=2026-11-29&to=2026-11-29',
          )
        ).body,
      ) as AuditEntry[];
      expect(listed.total).toBe(1);
      expect(exported).toEqual(listed.data);
    });
  });

  describe('failure paths', () => {
    const rows = (action: string) => auditStore.getAuditEntries({ action }).entries;

    test('a mutation that dies with a 500 and no row of its own gets a request-failed row', async () => {
      const response = await send('POST', '/silent-failure', asOtto);
      expect(response.status).toBe(500);

      expect(rows('request-failed')).toEqual([
        expect.objectContaining({
          actor: 'otto',
          actorRole: 'operator',
          status: 'error',
          containerName: 'api',
          details: 'POST /silent-failure; status=500',
        }),
      ]);
    });

    test('a mutation that already recorded its own failure is not recorded twice', async () => {
      await send('POST', '/handled-failure', asOtto);
      expect(rows('update-failed')).toHaveLength(1);
      expect(rows('request-failed')).toEqual([]);
    });

    test('client errors, successes and reads leave no request-failed row', async () => {
      await send('POST', '/bad-input', asOtto);
      await send('POST', '/fine', asOtto);
      await send('GET', '/silent-failure', asOtto);
      expect(rows('request-failed')).toEqual([]);
    });

    test('the same failure repeated inside the window is written once', async () => {
      await send('POST', '/silent-failure', asOtto);
      await send('POST', '/silent-failure', asOtto);
      await send('POST', '/silent-failure', { ...asOtto, 'x-test-user': 'vera' });
      expect(
        rows('request-failed')
          .map((entry) => entry.actor)
          .sort(),
      ).toEqual(['otto', 'vera']);
    });

    test('failures on the same route with different ids share one throttle slot', async () => {
      await send('POST', '/items/a1/update', asOtto);
      await send('POST', '/items/b2/update', asOtto);
      await send('POST', '/items/c3/update', asOtto);
      expect(rows('request-failed')).toHaveLength(1);
    });

    test('failures on different mounts that share a route pattern each get a row', async () => {
      await send('DELETE', '/groups/x', asOtto);
      await send('DELETE', '/silences/y', asOtto);
      await send('DELETE', '/silences/z', asOtto);
      expect(
        rows('request-failed')
          .map((entry) => entry.details)
          .sort(),
      ).toEqual(['DELETE /groups/x; status=500', 'DELETE /silences/y; status=500']);
    });

    test('a client that hangs up before the handler fails still gets the failure audited', async () => {
      let release: () => void = () => undefined;
      slowRelease = new Promise<void>((resolve) => {
        release = resolve;
      });
      const closed = new Promise<void>((resolve) => {
        const request = http.request(
          url('/slow-failure'),
          { method: 'POST', headers: asOtto },
          () => undefined,
        );
        request.on('error', () => resolve());
        request.end();
        setTimeout(() => {
          request.destroy();
          resolve();
        }, 50);
      });
      await closed;
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      for (let i = 0; i < 50 && rows('request-failed').length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(rows('request-failed')).toEqual([
        expect.objectContaining({ details: 'POST /slow-failure; status=500' }),
      ]);
    });

    test('cross-site refusals aimed at made-up paths share one throttle slot', async () => {
      for (const id of ['a', 'b', 'c', 'd']) {
        await send('POST', `/containers/${id}/x`, {
          ...asOtto,
          host: `127.0.0.1:${port}`,
          origin: 'https://evil.example',
        });
      }
      expect(rows('auth-denied')).toHaveLength(1);
    });

    test('a cross-site mutation is refused and audited as a denial naming who it was sent as', async () => {
      const response = await send('POST', '/fine', {
        ...asOtto,
        host: `127.0.0.1:${port}`,
        origin: 'https://evil.example',
      });
      expect(response.status).toBe(403);

      expect(rows('auth-denied')).toEqual([
        expect.objectContaining({
          actor: 'otto',
          actorRole: 'operator',
          status: 'error',
          details: 'POST /fine; scope=csrf; role=operator',
        }),
      ]);
    });

    test('the failure rows are listed, filtered by user and exported like any other', async () => {
      await send('POST', '/silent-failure', asOtto);
      await send('POST', '/fine', { ...asOtto, 'sec-fetch-site': 'cross-site' });

      const failed = await listAudit('actions=request-failed,auth-denied&actor=otto');
      expect(failed.total).toBe(2);
      const exported = await send(
        'GET',
        '/audit/export?format=json&actions=request-failed,auth-denied&actor=otto',
      );
      expect(
        (JSON.parse(exported.body) as AuditEntry[]).map((entry) => entry.action).sort(),
      ).toEqual(['auth-denied', 'request-failed']);
    });
  });
});
