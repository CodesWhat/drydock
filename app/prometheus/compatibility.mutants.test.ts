import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

type CounterStub = { inc: ReturnType<typeof vi.fn> } | undefined;

async function loadFresh(counter: CounterStub) {
  vi.resetModules();
  vi.doMock('./counter-factory.js', () => ({
    createCounter: () => ({
      init: vi.fn(),
      getCounter: vi.fn(() => counter),
    }),
  }));
  return import('./compatibility.js');
}

describe('prometheus/compatibility mutants', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-06T07:08:09.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock('./counter-factory.js');
    vi.resetModules();
  });

  test('summary keys are sorted alphabetically and totals add up', async () => {
    const fresh = await loadFresh({ inc: vi.fn() });
    fresh.recordLegacyInput('env', 'WUD_ZETA');
    fresh.recordLegacyInput('env', 'WUD_ALPHA');
    fresh.recordLegacyInput('env', 'WUD_MIDDLE');
    fresh.recordLegacyInput('env', 'WUD_ALPHA');

    const summary = fresh.getLegacyInputSummary();
    expect(summary.env.keys).toStrictEqual(['WUD_ALPHA', 'WUD_MIDDLE', 'WUD_ZETA']);
    expect(summary.env.total).toBe(4);
    expect(summary.total).toBe(4);
  });

  test('last-seen timestamps are tracked for api keys only and never leak other sources', async () => {
    const fresh = await loadFresh({ inc: vi.fn() });
    fresh.recordLegacyInput('env', 'WUD_ENV_ONLY');
    fresh.recordLegacyInput('label', 'wud.label.only');
    fresh.recordLegacyInput('api', '/api/containers');

    const summary = fresh.getLegacyInputSummary();
    expect(summary.api.lastSeen).toStrictEqual({ '/api/containers': '2026-05-06T07:08:09.000Z' });
    expect(summary.env).not.toHaveProperty('lastSeen');
    expect(summary.label).not.toHaveProperty('lastSeen');
  });

  test('last-seen moves forward when an api key is hit again', async () => {
    const fresh = await loadFresh({ inc: vi.fn() });
    fresh.recordLegacyInput('api', '/api/containers');
    vi.setSystemTime(new Date('2026-05-06T07:09:09.000Z'));
    fresh.recordLegacyInput('api', '/api/containers');
    expect(fresh.getLegacyInputSummary().api.lastSeen).toStrictEqual({
      '/api/containers': '2026-05-06T07:09:09.000Z',
    });
  });

  test('init does not throw when the counter is unavailable but counts already exist', async () => {
    const fresh = await loadFresh(undefined);
    fresh.recordLegacyInput('env', 'WUD_BEFORE_INIT');
    fresh.recordLegacyInput('label', 'wud.before.init');
    fresh.recordLegacyInput('api', '/api/before-init');
    expect(() => fresh.init()).not.toThrow();
  });

  test('init replays each source count exactly once', async () => {
    const inc = vi.fn();
    const fresh = await loadFresh({ inc });
    fresh.recordLegacyInput('env', 'WUD_ONE');
    inc.mockClear();
    fresh.init();
    expect(inc.mock.calls).toStrictEqual([[{ source: 'env', key: 'WUD_ONE' }, 1]]);
  });
});
