import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  calculateContainerStatsSnapshot,
  calculateCpuPercent,
  type DockerContainerStats,
} from './calculation.js';

const cpu = (
  total: number,
  system: number,
  extra: Record<string, unknown> = {},
): DockerContainerStats => ({
  cpu_stats: { cpu_usage: { total_usage: total }, system_cpu_usage: system, ...extra },
});

describe('calculateCpuPercent mutation guards', () => {
  test('returns 0 without previous stats', () => {
    expect(calculateCpuPercent(cpu(200, 2000, { online_cpus: 2 }))).toBe(0);
  });

  test('multiplies by online_cpus', () => {
    expect(calculateCpuPercent(cpu(200, 2000, { online_cpus: 4 }), cpu(100, 1000))).toBe(40);
  });

  test('truncates fractional online_cpus and ignores non-positive ones', () => {
    expect(calculateCpuPercent(cpu(200, 2000, { online_cpus: 2.9 }), cpu(100, 1000))).toBe(20);
    expect(
      calculateCpuPercent(
        cpu(200, 2000, {
          online_cpus: 0,
          cpu_usage: { total_usage: 200, percpu_usage: [1, 2, 3] },
        }),
        cpu(100, 1000),
      ),
    ).toBe(30);
  });

  test('falls back to the percpu_usage length when online_cpus is missing', () => {
    const current: DockerContainerStats = {
      cpu_stats: {
        cpu_usage: { total_usage: 200, percpu_usage: [1, 2] },
        system_cpu_usage: 2000,
      },
    };
    expect(calculateCpuPercent(current, cpu(100, 1000))).toBe(20);
  });

  test('falls back to one cpu when percpu_usage is empty or not an array', () => {
    const empty: DockerContainerStats = {
      cpu_stats: { cpu_usage: { total_usage: 200, percpu_usage: [] }, system_cpu_usage: 2000 },
    };
    expect(calculateCpuPercent(empty, cpu(100, 1000))).toBe(10);
    const notArray = {
      cpu_stats: { cpu_usage: { total_usage: 200, percpu_usage: 'x' }, system_cpu_usage: 2000 },
    } as unknown as DockerContainerStats;
    expect(calculateCpuPercent(notArray, cpu(100, 1000))).toBe(10);
  });

  test('survives a current sample without cpu_usage, online count included', () => {
    const current: DockerContainerStats = { cpu_stats: { system_cpu_usage: 2000 } };
    expect(calculateCpuPercent(current, cpu(100, 1000))).toBe(0);
  });

  test('survives samples with missing cpu_stats, cpu_usage or system_cpu_usage', () => {
    expect(calculateCpuPercent({}, cpu(100, 1000))).toBe(0);
    expect(calculateCpuPercent(cpu(200, 2000), {})).toBe(10);
    expect(calculateCpuPercent(cpu(200, 2000), { cpu_stats: {} })).toBe(10);
    expect(
      calculateCpuPercent({ cpu_stats: { cpu_usage: {}, system_cpu_usage: 2000 } }, cpu(100, 1000)),
    ).toBe(0);
    expect(calculateCpuPercent(cpu(200, 2000), { cpu_stats: { system_cpu_usage: 1000 } })).toBe(20);
    expect(calculateCpuPercent(cpu(200, 2000), cpu(100, 0))).toBe(5);
    expect(
      calculateCpuPercent({ cpu_stats: { cpu_usage: { total_usage: 200 } } }, cpu(100, 1000)),
    ).toBe(0);
  });

  test('returns 0 for a negative cpu delta', () => {
    expect(calculateCpuPercent(cpu(50, 2000), cpu(100, 1000))).toBe(0);
  });

  test('returns 0 for a zero or negative system delta', () => {
    expect(calculateCpuPercent(cpu(200, 1000), cpu(100, 1000))).toBe(0);
    expect(calculateCpuPercent(cpu(200, 500), cpu(100, 1000))).toBe(0);
  });

  test('rounds to two decimals', () => {
    expect(calculateCpuPercent(cpu(101, 1003), cpu(100, 1000))).toBe(33.33);
  });
});

describe('calculateContainerStatsSnapshot mutation guards', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-02T03:04:05.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('handles an empty stats object', () => {
    expect(calculateContainerStatsSnapshot('abc', {})).toStrictEqual({
      containerId: 'abc',
      cpuPercent: 0,
      memoryUsageBytes: 0,
      memoryLimitBytes: 0,
      memoryPercent: 0,
      networkRxBytes: 0,
      networkTxBytes: 0,
      blockReadBytes: 0,
      blockWriteBytes: 0,
      timestamp: '2026-01-02T03:04:05.000Z',
    });
  });

  test('uses the supplied clock value for the timestamp', () => {
    expect(calculateContainerStatsSnapshot('abc', {}, undefined, 0).timestamp).toBe(
      '1970-01-01T00:00:00.000Z',
    );
  });

  test('computes memory usage, limit and percent', () => {
    const snapshot = calculateContainerStatsSnapshot('abc', {
      memory_stats: { usage: 256, limit: 1024 },
    });
    expect(snapshot.memoryUsageBytes).toBe(256);
    expect(snapshot.memoryLimitBytes).toBe(1024);
    expect(snapshot.memoryPercent).toBe(25);
  });

  test('reports usage with a missing limit and limit with a missing usage', () => {
    const noLimit = calculateContainerStatsSnapshot('abc', { memory_stats: { usage: 5 } });
    expect(noLimit.memoryUsageBytes).toBe(5);
    expect(noLimit.memoryLimitBytes).toBe(0);
    expect(noLimit.memoryPercent).toBe(0);
    const noUsage = calculateContainerStatsSnapshot('abc', { memory_stats: { limit: 9 } });
    expect(noUsage.memoryUsageBytes).toBe(0);
    expect(noUsage.memoryLimitBytes).toBe(9);
  });

  test('ignores non-finite and non-numeric metric values', () => {
    const snapshot = calculateContainerStatsSnapshot('abc', {
      memory_stats: { usage: Number.NaN, limit: '100' as unknown as number },
    });
    expect(snapshot.memoryUsageBytes).toBe(0);
    expect(snapshot.memoryLimitBytes).toBe(0);
  });

  test('sums network bytes across interfaces and tolerates empty ones', () => {
    const snapshot = calculateContainerStatsSnapshot('abc', {
      networks: {
        eth0: { rx_bytes: 10, tx_bytes: 1 },
        eth1: { rx_bytes: 5 },
        eth2: undefined,
        eth3: {},
      },
    });
    expect(snapshot.networkRxBytes).toBe(15);
    expect(snapshot.networkTxBytes).toBe(1);
  });

  test('treats null or non-object networks as zero', () => {
    const nullNetworks = calculateContainerStatsSnapshot('abc', {
      networks: null as unknown as undefined,
    });
    expect(nullNetworks.networkRxBytes).toBe(0);
    const numeric = calculateContainerStatsSnapshot('abc', {
      networks: 5 as unknown as undefined,
    });
    expect(numeric.networkTxBytes).toBe(0);
  });

  test('sums block io by operation, case-insensitively, and skips unlabeled entries', () => {
    const snapshot = calculateContainerStatsSnapshot('abc', {
      blkio_stats: {
        io_service_bytes_recursive: [
          { op: 'Read', value: 100 },
          { op: 'read', value: 50 },
          { op: 'WRITE', value: 7 },
          { op: 'Total', value: 999 },
          { value: 1000 },
        ],
      },
    });
    expect(snapshot.blockReadBytes).toBe(150);
    expect(snapshot.blockWriteBytes).toBe(7);
  });

  test('treats missing or non-array block io as zero', () => {
    expect(calculateContainerStatsSnapshot('abc', { blkio_stats: {} }).blockReadBytes).toBe(0);
    expect(
      calculateContainerStatsSnapshot('abc', {
        blkio_stats: { io_service_bytes_recursive: 'x' as unknown as [] },
      }).blockWriteBytes,
    ).toBe(0);
  });

  test('includes the cpu percent from previous stats', () => {
    const snapshot = calculateContainerStatsSnapshot(
      'abc',
      cpu(200, 2000, { online_cpus: 2 }),
      cpu(100, 1000),
    );
    expect(snapshot.cpuPercent).toBe(20);
  });
});
