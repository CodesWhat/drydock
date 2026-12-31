import { describe, expect, test, vi } from 'vitest';
import type { ContainerResourceThresholdEventPayload } from '../event/index.js';
import type { Container } from '../model/container.js';
import { calculateContainerStatsSnapshot, type DockerContainerStats } from './calculation.js';
import { createContainerResourceAlerts, type ResourceAlertSample } from './resource-alerts.js';

const intervalMs = 10_000;

function sample(
  memoryPercent: number,
  cpuPercent = 0,
  previous: DockerContainerStats | undefined = {
    cpu_stats: { cpu_usage: { total_usage: 0 }, system_cpu_usage: 10 },
  },
): ResourceAlertSample {
  const raw = {
    memory_stats: { usage: memoryPercent, limit: 100 },
    cpu_stats: {
      cpu_usage: { total_usage: cpuPercent },
      system_cpu_usage: 110,
    },
  };
  return { snapshot: calculateContainerStatsSnapshot('c1', raw, previous, 0), raw, previous };
}

function harness(labels: Container['labels'] = {}) {
  const container = {
    id: 'c1',
    name: 'web',
    watcher: 'local',
    status: 'running',
    labels,
  } as Container;
  const emit = vi.fn<(payload: ContainerResourceThresholdEventPayload) => Promise<void>>(
    async () => {},
  );
  const getContainer = vi.fn((): Container | undefined => container);
  const alerts = createContainerResourceAlerts({ getContainer, emit });

  function evaluate(timestamp: number, reading?: ResourceAlertSample) {
    alerts.evaluate(
      [container],
      reading ? new Map([[container.id, reading]]) : new Map(),
      timestamp,
      intervalMs,
    );
  }

  return { alerts, container, emit, evaluate, getContainer };
}

describe('container resource alerts', () => {
  test('requires opt-in and accepts CPU above one core while bounding the memory threshold', () => {
    const { container, emit, evaluate, getContainer } = harness({ 'dd.alert.for': '0' });
    evaluate(0, sample(100, 155));
    container.labels = { 'dd.alert.cpu': '9'.repeat(400), 'dd.alert.for': '0' };
    evaluate(5_000, sample(100, 155));
    container.labels = { 'dd.alert.cpu': 'NaN', 'dd.alert.memory': '100.1', 'dd.alert.for': '0' };
    evaluate(10_000, sample(100, 155));
    expect(getContainer).not.toHaveBeenCalled();

    container.labels = { 'dd.alert.cpu': '150', 'dd.alert.for': '0' };
    evaluate(20_000, sample(100, 155));
    expect(emit).toHaveBeenCalledExactlyOnceWith({
      container,
      containerName: 'web',
      state: 'firing',
      metric: 'cpu',
      value: 155,
      limit: 150,
      forSeconds: 0,
      timestamp: '1970-01-01T00:00:20.000Z',
    });
  });

  test('debounces firing and recovery and never sends multiple alerts for the same breach', () => {
    const { emit, evaluate } = harness({ 'dd.alert.memory': '75', 'dd.alert.for': '10' });
    evaluate(0, sample(75));
    evaluate(10_000, sample(72));
    evaluate(20_000, sample(85));
    expect(emit).not.toHaveBeenCalled();
    evaluate(30_000, sample(82));
    evaluate(40_000, sample(82));
    expect(emit.mock.calls.map(([event]) => [event.state, event.value])).toEqual([['firing', 82]]);

    evaluate(50_000, sample(74));
    expect(emit).toHaveBeenCalledTimes(1);
    evaluate(60_000, sample(71));
    expect(emit.mock.calls.map(([event]) => [event.state, event.value])).toEqual([
      ['firing', 82],
      ['recovered', 71],
    ]);
  });

  test('rates repeat fires per metric while recovery is immediate when hold is disabled', () => {
    const { emit, evaluate } = harness({
      'dd.alert.cpu': '10',
      'dd.alert.memory': '80',
      'dd.alert.for': '0',
      'dd.alert.cooldown': '30',
    });
    evaluate(0, sample(90));
    evaluate(10_000, sample(75, 20));
    evaluate(20_000, sample(95, 20));
    expect(emit.mock.calls.map(([event]) => [event.metric, event.state])).toEqual([
      ['memory', 'firing'],
      ['cpu', 'firing'],
      ['memory', 'recovered'],
    ]);
    evaluate(30_000, sample(95, 0));
    expect(emit.mock.calls.slice(3).map(([event]) => [event.metric, event.state])).toEqual([
      ['cpu', 'recovered'],
      ['memory', 'firing'],
    ]);
  });

  test('missing and delayed samples interrupt a hold without sending a spurious recovery', () => {
    const { emit, evaluate } = harness({ 'dd.alert.memory': '75', 'dd.alert.for': '10' });
    evaluate(0, sample(80));
    evaluate(10_000);
    evaluate(20_000, sample(86));
    evaluate(70_000, sample(85));
    expect(emit).not.toHaveBeenCalled();
    evaluate(80_000, sample(84));
    evaluate(90_000);
    evaluate(100_000, sample(84));
    expect(emit.mock.calls.map(([event]) => event.state)).toEqual(['firing']);
  });

  test('invalid memory data and reset CPU counters never count as a recovery', () => {
    const { emit, evaluate } = harness({
      'dd.alert.memory': '80',
      'dd.alert.cpu': '10',
      'dd.alert.for': '0',
    });
    evaluate(0, sample(85, 50));
    const missing = sample(85, 3, {
      cpu_stats: { cpu_usage: { total_usage: 9 }, system_cpu_usage: 10 },
    });
    missing.raw.memory_stats = { limit: 100 };
    missing.snapshot.memoryPercent = 0;
    evaluate(10_000, missing);
    const noPrior = sample(0, 3);
    noPrior.previous = undefined;
    noPrior.raw.memory_stats = { usage: 0, limit: 0 };
    evaluate(20_000, noPrior);
    expect(emit.mock.calls.map(([event]) => [event.metric, event.state])).toEqual([
      ['cpu', 'firing'],
      ['memory', 'firing'],
    ]);
  });

  test('rule changes, stop, removal and shutdown reset state', () => {
    const { alerts, container, emit, evaluate } = harness({
      'dd.alert.memory': '80',
      'dd.alert.for': '0',
    });
    evaluate(0, sample(90));
    container.labels!['dd.alert.memory'] = '85';
    evaluate(10_000, sample(90));
    container.status = 'paused';
    evaluate(20_000, sample(90));
    container.status = 'running';
    evaluate(30_000, sample(90));
    alerts.evaluate([], new Map(), 40_000, intervalMs);
    evaluate(50_000, sample(90));
    alerts.clear();
    evaluate(60_000, sample(90));
    expect(emit.mock.calls.map(([event]) => event.state)).toEqual(Array(5).fill('firing'));
  });

  test('defaults to a minute of readings when a hold duration is invalid', () => {
    const { emit, evaluate } = harness({ 'dd.alert.memory': '80', 'dd.alert.for': '1.5' });
    for (let ms = 0; ms < 60_000; ms += 10_000) {
      evaluate(ms, sample(90));
    }
    expect(emit).not.toHaveBeenCalled();
    evaluate(60_000, sample(90));
    expect(emit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ forSeconds: 60 }));
  });

  test('skips a container that has gone away and can recover from a rejected emission', async () => {
    const { emit, evaluate, getContainer } = harness({
      'dd.alert.memory': '80',
      'dd.alert.for': '0',
      'dd.alert.cooldown': '0',
    });
    getContainer.mockReturnValueOnce(undefined);
    evaluate(0, sample(90));
    expect(emit).not.toHaveBeenCalled();
    emit.mockRejectedValueOnce(new Error('dispatch failed'));
    evaluate(10_000, sample(90));
    await Promise.resolve();
    evaluate(20_000, sample(75));
    expect(emit.mock.calls.map(([event]) => event.state)).toEqual(['firing', 'recovered']);
  });
});
