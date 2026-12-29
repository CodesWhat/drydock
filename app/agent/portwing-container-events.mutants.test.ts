import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const mockGetContainer = vi.hoisted(() => vi.fn());
const mockGetOperations = vi.hoisted(() => vi.fn(() => []));
const mockEmit = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('../store/update-operation.js', () => ({ getOperationsByContainerId: mockGetOperations }));
vi.mock('../event/index.js', () => ({ emitContainerStateAlert: mockEmit }));

import { STATE_ALERT_SETTLE_MS } from '../watchers/providers/docker/container-state-alerts.js';
import { PORTWING_CONTAINER_EVENT, PortwingStateAlerts } from './portwing-container-events.js';

const container = { id: 'c1', name: 'web', watcher: 'docker', agent: 'edge-1' };
const settle = () => vi.advanceTimersByTimeAsync(STATE_ALERT_SETTLE_MS + 10);
const ev = (action: string, extra: Record<string, unknown> = {}) => ({
  containerId: 'c1',
  name: 'web',
  action,
  time: 1,
  ...extra,
});

describe('PortwingStateAlerts mutants', () => {
  let debug: ReturnType<typeof vi.fn>;
  let alerts: PortwingStateAlerts;

  beforeEach(() => {
    vi.useFakeTimers();
    debug = vi.fn();
    mockEmit.mockClear();
    mockGetContainer.mockReset().mockReturnValue(container);
    mockGetOperations.mockReset().mockReturnValue([]);
    alerts = new PortwingStateAlerts('edge-1', { debug });
  });

  afterEach(() => {
    alerts.dispose();
    vi.useRealTimers();
  });

  test('an unknown container is dropped quietly, without a failed-evaluation log', async () => {
    mockGetContainer.mockReturnValue(undefined);
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalled();
  });

  test('a container owned by another agent is dropped quietly', async () => {
    mockGetContainer.mockReturnValue({ ...container, agent: 'edge-2' });
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalled();
  });

  test('a container with no agent is not claimed by an agent', async () => {
    mockGetContainer.mockReturnValue({ ...container, agent: undefined });
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test('the store is asked about the event container id', async () => {
    alerts.observe(ev('die', { exitCode: 1 }));
    await settle();
    expect(mockGetContainer).toHaveBeenCalledWith('c1');
  });

  test('the configured restart loop threshold and window are honoured', async () => {
    alerts.dispose();
    alerts = new PortwingStateAlerts('edge-1', { debug }, { threshold: 2, window: 30 });
    for (let i = 0; i < 2; i += 1) {
      alerts.observe(ev('die', { exitCode: 1 }));
      await settle();
    }
    expect(mockEmit).toHaveBeenCalledTimes(2);
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'container-restart-loop',
        restartCount: 2,
        windowSeconds: 30,
      }),
    );
  });

  test('two crashes are not a loop under the default threshold', async () => {
    for (let i = 0; i < 2; i += 1) {
      alerts.observe(ev('die', { exitCode: 1 }));
      await settle();
    }
    expect(mockEmit).toHaveBeenCalledTimes(2);
    expect(mockEmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'container-exited' }),
    );
  });

  test('an integer exit code is passed through, zero included', async () => {
    alerts.observe(ev('die', { exitCode: 0 }));
    await settle();
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-stopped', exitCode: 0 }),
    );
  });

  test('a fractional exit code is dropped', async () => {
    alerts.observe(ev('die', { exitCode: 1.5 }));
    await settle();
    expect(mockEmit).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'container-exited', exitCode: undefined }),
    );
  });

  test('malformed payloads neither throw nor schedule anything', async () => {
    expect(() => {
      alerts.observe(undefined);
      alerts.observe(null);
      alerts.observe(0);
      alerts.observe('die');
      alerts.observe(42);
      alerts.observe({ containerId: 42, action: 'die' });
      alerts.observe({ containerId: 'c1', action: ['die'] });
    }).not.toThrow();
    await settle();
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  test.each([
    ['an empty container id', { containerId: '', action: 'die', exitCode: 1 }],
    ['a start action', { containerId: 'c1', action: 'start' }],
    ['a restart action', { containerId: 'c1', action: 'restart' }],
    ['a missing action', { containerId: 'c1' }],
    ['a missing container id', { action: 'die', exitCode: 1 }],
    ['an array payload', [{ containerId: 'c1', action: 'die' }]],
  ])('%s is ignored before the store is consulted', async (_label, payload) => {
    alerts.observe(payload);
    await settle();
    expect(mockGetContainer).not.toHaveBeenCalled();
    expect(mockEmit).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalled();
  });

  test('a stop for a container never seen dying schedules nothing', async () => {
    alerts.observe(ev('stop'));
    await settle();
    expect(mockGetContainer).not.toHaveBeenCalled();
  });

  test('the event type is the wire name Portwing sends', () => {
    expect(PORTWING_CONTAINER_EVENT).toBe('dd:container-event');
  });

  test('dispose cancels a pending alert', async () => {
    alerts.observe(ev('die', { exitCode: 1 }));
    alerts.dispose();
    await settle();
    expect(mockEmit).not.toHaveBeenCalled();
  });

  describe('replay-capable agents', () => {
    const nano = (ms: number) => String(BigInt(ms) * 1_000_000n);
    const crash = (dedupeKey: string, extra: Record<string, unknown> = {}) =>
      alerts.observe(ev('die', { exitCode: 1, dedupeKey, ...extra }), true);

    test('a timeNano with trailing characters is ignored and the crash still alerts', async () => {
      expect(() => crash('k', { timeNano: '123abc' })).not.toThrow();
      await settle();
      expect(mockEmit).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['exactly 5 minutes ahead is used', 0, 'container-exited'],
      ['further ahead gives way to receive time', 1, 'container-restart-loop'],
    ])('an event time %s', async (_label, excessMs, kind) => {
      alerts.dispose();
      alerts = new PortwingStateAlerts('edge-1', { debug }, { threshold: 2 });
      crash('first', { timeNano: nano(Date.now()) });
      await settle();
      crash('second', { timeNano: nano(Date.now() + 5 * 60 * 1000 + excessMs) });
      await settle();
      expect(mockEmit).toHaveBeenCalledTimes(2);
      expect(mockEmit).toHaveBeenLastCalledWith(expect.objectContaining({ kind }));
    });

    test.each([
      ['an empty dedupe key never dedupes', '', 2],
      ['a 512 character dedupe key dedupes', 'k'.repeat(512), 1],
      ['a 513 character dedupe key never dedupes', 'k'.repeat(513), 2],
    ])('%s', async (_label, dedupeKey, alertCount) => {
      crash(dedupeKey);
      await settle();
      crash(dedupeKey);
      await settle();
      expect(mockEmit).toHaveBeenCalledTimes(alertCount);
    });

    test('the last 1024 dedupe keys are all remembered', async () => {
      crash('oldest');
      await settle();
      for (let i = 0; i < 1023; i += 1) {
        alerts.observe(ev('stop', { dedupeKey: `filler-${i}` }), true);
      }
      crash('oldest');
      await settle();
      expect(mockEmit).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['a start action', { action: 'start' }],
      ['an empty container id', { containerId: '' }],
      ['a numeric container id', { containerId: 7 }],
    ])('events with %s take no place among the remembered keys', async (_label, ignored) => {
      crash('oldest');
      await settle();
      for (let i = 0; i < 1024; i += 1) {
        alerts.observe(ev('die', { ...ignored, dedupeKey: `ignored-${i}` }), true);
      }
      crash('oldest');
      await settle();
      expect(mockEmit).toHaveBeenCalledTimes(1);
    });
  });
});
