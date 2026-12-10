import { describe, expect, test, vi } from 'vitest';
import {
  createScannerAssetManager,
  type ScannerAssetAuditEvent,
  type ScannerAssetProvider,
} from './assets.js';

function createProvider(
  overrides: Partial<ScannerAssetProvider> & Pick<ScannerAssetProvider, 'id'>,
): ScannerAssetProvider {
  return {
    backend: 'docker',
    configuredImage: `scanner.example/${overrides.id}@sha256:abc`,
    inspect: vi.fn(async () => undefined),
    pull: vi.fn(async () => undefined),
    warm: vi.fn(async () => undefined),
    ...overrides,
  };
}

const FIXED_NOW = new Date('2026-07-12T12:00:00.000Z');

describe('scanner asset metadata normalisation', () => {
  test('trims metadata values', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          inspect: vi.fn(async () => ({ version: '  1.2.3  ', resolvedDigest: '\tsha256:abc\n' })),
        }),
      ],
      now: () => FIXED_NOW,
    });
    const [status] = await manager.status();
    expect(status.version).toBe('1.2.3');
    expect(status.resolvedDigest).toBe('sha256:abc');
  });

  test.each(['', '   ', '\t\n'])('drops blank metadata %j to undefined', async (blank) => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          inspect: vi.fn(async () => ({ version: blank, updatedAt: blank })),
        }),
      ],
      now: () => FIXED_NOW,
    });
    const [status] = await manager.status();
    expect(status.state).toBe('ready');
    expect(status.version).toBeUndefined();
    expect(status.updatedAt).toBeUndefined();
  });

  test('drops non-string metadata to undefined', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          inspect: vi.fn(async () => ({ version: 5 as unknown as string })),
        }),
      ],
      now: () => FIXED_NOW,
    });
    const [status] = await manager.status();
    expect(status.version).toBeUndefined();
  });

  test('strips control characters from metadata', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          inspect: vi.fn(async () => ({ version: '1.\u001b[31m2\u0007.3' })),
        }),
      ],
      now: () => FIXED_NOW,
    });
    const [status] = await manager.status();
    expect(status.version).toBe('1.2.3');
  });
});

describe('scanner asset operation ids and redaction', () => {
  test('operation ids count up from one per manager', async () => {
    const events: ScannerAssetAuditEvent[] = [];
    const manager = createScannerAssetManager({
      providers: [createProvider({ id: 'trivy' })],
      audit: (event) => {
        events.push(event);
      },
      now: () => FIXED_NOW,
    });
    await manager.pull('trivy');
    await manager.warm('trivy');
    const started = events.filter((event) => event.action.endsWith('-started'));
    const stamp = Date.parse(FIXED_NOW.toISOString());
    expect(started.map((event) => event.operationId)).toStrictEqual([
      `scanner-asset:trivy:pull:${stamp}:1`,
      `scanner-asset:trivy:warm:${stamp}:2`,
    ]);
  });

  test('an empty username or password is not redacted character by character', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          pull: vi.fn(async () => {
            throw new Error('denied for hunter2');
          }),
        }),
      ],
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy', { username: '', password: 'hunter2' })).rejects.toThrow(
      'denied for [REDACTED]',
    );
    expect(manager.get('trivy').lastError).toBe('denied for [REDACTED]');
  });

  test('redacts both the username and the password', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          pull: vi.fn(async () => {
            throw new Error('user robot pass hunter2 rejected');
          }),
        }),
      ],
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy', { username: 'robot', password: 'hunter2' })).rejects.toThrow(
      'user [REDACTED] pass [REDACTED] rejected',
    );
  });

  test('an error with no message gets the generic text', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          pull: vi.fn(async () => {
            throw undefined;
          }),
        }),
      ],
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy')).rejects.toThrow('Unknown scanner asset error');
  });

  test('keeps statusCode and code on the rethrown error', async () => {
    const manager = createScannerAssetManager({
      providers: [
        createProvider({
          id: 'trivy',
          pull: vi.fn(async () => {
            throw Object.assign(new Error('nope'), { statusCode: 401, code: 'DENIED' });
          }),
        }),
      ],
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy')).rejects.toMatchObject({
      message: 'nope',
      statusCode: 401,
      code: 'DENIED',
    });
  });

  test('works without an audit callback', async () => {
    const manager = createScannerAssetManager({
      providers: [createProvider({ id: 'trivy' })],
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy')).resolves.toMatchObject({ state: 'missing' });
  });

  test('a failing audit callback does not fail the operation', async () => {
    const manager = createScannerAssetManager({
      providers: [createProvider({ id: 'trivy' })],
      audit: () => {
        throw new Error('audit down');
      },
      now: () => FIXED_NOW,
    });
    await expect(manager.pull('trivy')).resolves.toMatchObject({ state: 'missing' });
  });

  test('audit events carry a copy of the diagnostics', async () => {
    const received: ScannerAssetAuditEvent[] = [];
    const manager = createScannerAssetManager({
      providers: [
        createProvider({ id: 'trivy', inspect: vi.fn(async () => ({ version: '9.9.9' })) }),
      ],
      audit: (event) => {
        received.push(event);
        event.diagnostics.version = 'tampered';
      },
      now: () => FIXED_NOW,
    });
    const status = await manager.pull('trivy');
    expect(status.version).toBe('9.9.9');
    expect(received.at(-1)?.diagnostics.version).toBe('tampered');
  });
});
