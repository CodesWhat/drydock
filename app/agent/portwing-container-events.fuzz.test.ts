import { fc, test as fcTest } from '@fast-check/vitest';
import { afterEach, beforeEach, describe, expect, vi } from 'vitest';

const mockGetContainer = vi.hoisted(() => vi.fn());
const mockEmit = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../store/container.js', () => ({ getContainer: mockGetContainer }));
vi.mock('../store/update-operation.js', () => ({ getOperationsByContainerId: () => [] }));
vi.mock('../event/index.js', () => ({ emitContainerStateAlert: mockEmit }));

import { STATE_ALERT_SETTLE_MS } from '../watchers/providers/docker/container-state-alerts.js';
import { PortwingStateAlerts } from './portwing-container-events.js';

const NOW = 1_700_000_000_000;
const log = { debug: vi.fn() };
const settle = () => vi.advanceTimersByTimeAsync(STATE_ALERT_SETTLE_MS + 10);

const anything = fc.anything({ withNullPrototype: true, withBigInt: true });
const timeNanoArb = fc.oneof(
  fc.string(),
  fc.integer({ min: 0 }).map(String),
  fc.bigInt({ min: 0n, max: 10n ** 30n }).map(String),
  anything,
);
const eventArb = fc.record(
  {
    containerId: fc.oneof(fc.constant('c1'), fc.string(), anything),
    name: fc.string(),
    action: fc.oneof(fc.constantFrom('die', 'oom', 'stop', 'start', 'restart'), fc.string()),
    exitCode: anything,
    timeNano: timeNanoArb,
    dedupeKey: fc.oneof(fc.string(), anything),
    replayed: anything,
  },
  { requiredKeys: [] },
);

describe('PortwingStateAlerts fuzz', () => {
  let alerts: PortwingStateAlerts;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockEmit.mockClear();
    mockGetContainer.mockReset().mockImplementation((id: string) => ({
      id,
      name: id,
      watcher: 'docker',
      agent: 'edge-1',
    }));
    alerts = new PortwingStateAlerts('edge-1', log);
  });

  afterEach(() => {
    alerts.dispose();
    vi.useRealTimers();
  });

  fcTest.prop([fc.array(fc.oneof(eventArb, anything), { maxLength: 40 }), fc.boolean()])(
    'observe never throws on arbitrary payloads, capable or not',
    async (events, capable) => {
      alerts.dispose();
      alerts = new PortwingStateAlerts('edge-1', log);
      for (const data of events) {
        expect(() => alerts.observe(data, capable)).not.toThrow();
      }
      await settle();
    },
  );

  fcTest.prop([
    fc.array(
      fc.record({
        key: fc.integer({ min: 0, max: 7 }),
        replayed: fc.boolean(),
        offsetMs: fc.integer({ min: -600_000, max: 600_000 }),
      }),
      { minLength: 1, maxLength: 60 },
    ),
  ])(
    'the same dedupeKey never alerts twice, however it is flagged or redelivered',
    async (deliveries) => {
      // fast-check reruns this body many times inside one test; start each run clean.
      alerts.dispose();
      alerts = new PortwingStateAlerts('edge-1', log);
      mockEmit.mockClear();
      for (const { key, replayed, offsetMs } of deliveries) {
        // One container per key, so a missed duplicate would show up as a second alert.
        const timeNano = `${(NOW - 3_600_000 + key) * 1_000_000}`;
        alerts.observe(
          {
            containerId: `c${key}`,
            name: `c${key}`,
            action: 'die',
            exitCode: 1,
            timeNano,
            dedupeKey: `c${key}:${timeNano}:die`,
            replayed,
            time: offsetMs,
          },
          true,
        );
        await settle();
      }
      const distinctKeys = new Set(deliveries.map((delivery) => delivery.key)).size;
      expect(mockEmit).toHaveBeenCalledTimes(distinctKeys);
    },
  );
});
