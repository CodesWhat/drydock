import { openApiDocument } from '../api/openapi/index.js';
import * as event from '../event/index.js';
import * as storeContainer from '../store/container.js';
import * as gpuAlertState from '../store/gpu-alert-state.js';
import * as gpuHistoryStore from '../store/gpu-history.js';
import * as notificationStore from '../store/notification.js';
import { createMigratedMemoryDatabase } from '../test/sqlite-db.js';
import type { GpuReading } from './adapters.js';
import { getGpuConfiguration } from './config.js';
import * as scrape from './scrape.js';
import {
  getGpuView,
  initGpuMonitoring,
  shutdownGpuMonitoring,
  subscribeGpuUpdates,
} from './service.js';

vi.mock('../log/index.js', () => ({
  default: { child: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../store/container.js', () => ({ getContainersForGpu: vi.fn(() => []) }));
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  getGpuConfiguration: vi.fn(),
}));

const ID = 'a'.repeat(64);

function reading(extra: Partial<GpuReading> = {}): GpuReading {
  return {
    key: 'aaa',
    vendor: 'NVIDIA',
    index: 0,
    uuid: 'GPU-aaa',
    model: 'NVIDIA L4',
    utilizationPercent: 25,
    memoryUsedBytes: 990,
    memoryTotalBytes: 1000,
    temperatureCelsius: 50,
    powerWatts: 40,
    powerLimitWatts: 72,
    encoderPercent: 0,
    decoderPercent: null,
    temperatureSensor: null,
    holders: [{ containerId: ID, bytes: 900 }],
    ...extra,
  };
}

const source = (name: string, extra = {}) => ({
  name,
  url: `http://user-host-${name}/metrics`,
  watcher: 'local',
  password: 's3cret',
  user: 'prom',
  alerts: { forSeconds: 0 },
  ...extra,
});

const containers = [
  {
    id: ID,
    name: 'ollama',
    watcher: 'local',
    status: 'running',
    gpus: [{ vendor: 'NVIDIA' as const, by: 'all' as const }],
  },
  {
    id: 'far',
    name: 'remote',
    watcher: 'local',
    agent: 'edge',
    status: 'running',
    gpus: [{ vendor: 'NVIDIA' as const, by: 'all' as const }],
  },
];

describe('GPU service', () => {
  let cards: GpuReading[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    cards = [reading()];
    const database = createMigratedMemoryDatabase();
    gpuAlertState.createCollections(database);
    gpuHistoryStore.createCollections(database);
    vi.mocked(storeContainer.getContainersForGpu).mockReturnValue(containers);
    vi.spyOn(scrape, 'createGpuScraper').mockImplementation(() => async () => cards);
    vi.mocked(getGpuConfiguration).mockReturnValue({
      intervalSeconds: 15,
      sources: [source('nas')],
    });
  });

  afterEach(() => {
    shutdownGpuMonitoring();
    gpuAlertState.clearCollectionForTesting();
    gpuHistoryStore.clearCollectionForTesting();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('says why containers are unmatched when nothing is configured', () => {
    vi.mocked(getGpuConfiguration).mockReturnValue({ intervalSeconds: 15, sources: [] });
    initGpuMonitoring();
    expect(getGpuView()).toEqual({
      data: [],
      sources: [],
      unmatched: [
        { id: ID, name: 'ollama', watcher: 'local', agent: null, reason: 'no-source' },
        { id: 'far', name: 'remote', watcher: 'local', agent: 'edge', reason: 'no-source' },
      ],
      historyVersion: 0,
    });
    expect(subscribeGpuUpdates(() => undefined)()).toBeUndefined();
  });

  test('joins readings, containers, limits, peaks and history', async () => {
    initGpuMonitoring();
    await vi.advanceTimersByTimeAsync(0);
    const view = getGpuView('1h');
    expect(view.sources).toEqual([
      {
        name: 'nas',
        watcher: 'local',
        agent: null,
        status: 'ok',
        errorCode: null,
        error: null,
        lastSuccessAt: '2026-01-01T00:00:00.000Z',
        gpuCount: 1,
        containerCount: 1,
      },
    ]);
    expect(view.unmatched.map((entry) => entry.name)).toEqual(['remote']);
    expect(view.data).toHaveLength(1);
    const [gpu] = view.data;
    expect(gpu).toMatchObject({
      id: 'nas:aaa',
      host: { watcher: 'local', agent: null },
      vendor: 'NVIDIA',
      index: 0,
      uuid: 'GPU-aaa',
      model: 'NVIDIA L4',
      utilizationPercent: 25,
      memoryUsedBytes: 990,
      memoryTotalBytes: 1000,
      temperatureCelsius: 50,
      temperatureSensor: null,
      powerWatts: 40,
      powerLimitWatts: 72,
      encoderPercent: 0,
      decoderPercent: null,
      stale: false,
      missing: false,
      limits: { utilizationPercent: null, memoryPercent: 95, temperatureCelsius: 84 },
      peak24h: {
        utilizationPercent: 25,
        utilizationAt: '2026-01-01T00:00:00.000Z',
        memoryUsedBytes: 990,
        memoryUsedAt: '2026-01-01T00:00:00.000Z',
        temperatureCelsius: 50,
        temperatureAt: '2026-01-01T00:00:00.000Z',
        powerWatts: 40,
        powerAt: '2026-01-01T00:00:00.000Z',
      },
      over: [{ metric: 'memory', since: '2026-01-01T00:00:00.000Z', alertedAt: null }],
      memoryAttributed: true,
      containers: [{ id: ID, name: 'ollama', memoryBytes: 900 }],
    });
    expect(gpu.history).toHaveLength(60);
    // The documented schema allows no other properties, so the two have to agree.
    const schemas = openApiDocument.components.schemas;
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(gpu)).toEqual(keys(schemas.GpuDevice.properties));
    expect(keys(view.sources[0])).toEqual(keys(schemas.GpuSource.properties));
    expect(keys(view)).toEqual(keys(schemas.GpuResponse.properties));
    expect(keys((gpu.history as object[])[59])).toEqual(keys(schemas.GpuHistoryPoint.properties));
    expect(JSON.stringify(view)).not.toMatch(/s3cret|user-host|holders|prom/);
    expect(getGpuView().data[0]).not.toHaveProperty('history');
  });

  test('says when the alert went only while the rule that sends it is on', async () => {
    vi.spyOn(event, 'emitGpuThreshold').mockResolvedValue(undefined);
    const rule = vi.spyOn(notificationStore, 'getNotificationRule');
    initGpuMonitoring();
    await vi.advanceTimersByTimeAsync(0);
    rule.mockReturnValue({ enabled: true } as never);
    expect(getGpuView().data[0].over).toEqual([
      expect.objectContaining({ alertedAt: '2026-01-01T00:00:00.000Z' }),
    ]);
    rule.mockReturnValue({ enabled: false } as never);
    expect(getGpuView().data[0].over).toEqual([expect.objectContaining({ alertedAt: null })]);
  });

  test('has no peaks and nothing over a limit for a GPU that reports nothing', async () => {
    cards = [
      reading({
        utilizationPercent: null,
        memoryUsedBytes: null,
        temperatureCelsius: null,
        powerWatts: null,
        holders: null,
      }),
    ];
    initGpuMonitoring();
    await vi.advanceTimersByTimeAsync(0);
    const [gpu] = getGpuView().data;
    expect(gpu.over).toEqual([]);
    expect(Object.values(gpu.peak24h).every((value) => value === null)).toBe(true);
  });

  test('has no peaks for a remembered GPU whose history has aged out', () => {
    gpuHistoryStore.writeGpuMinutes(
      [],
      [
        {
          gpuId: 'nas:old',
          sourceName: 'nas',
          key: 'old',
          vendor: 'NVIDIA',
          index: 1,
          uuid: null,
          model: null,
          lastSeen: Date.now() - 1000,
        },
      ],
      0,
    );
    vi.mocked(scrape.createGpuScraper).mockImplementation(() => () => new Promise(() => undefined));
    initGpuMonitoring();
    expect(getGpuView().data[0]).toMatchObject({
      id: 'nas:old',
      peak24h: { utilizationPercent: null, utilizationAt: null },
      over: [],
    });
  });

  test('orders GPUs by host, vendor and index', async () => {
    vi.mocked(getGpuConfiguration).mockReturnValue({
      intervalSeconds: 15,
      sources: [source('z'), source('a', { agent: 'edge' })],
    });
    cards = [
      reading({ key: 'd', index: null, holders: null }),
      reading({ key: 'b', index: null, holders: null }),
      reading({ key: 'c', index: 1, holders: null }),
      reading({ key: 'a', index: 0, holders: null }),
      reading({ key: 'm', vendor: 'AMD', index: 0, holders: null }),
    ];
    initGpuMonitoring();
    await vi.advanceTimersByTimeAsync(0);
    const view = getGpuView();
    expect(view.data.map((gpu) => gpu.id)).toEqual([
      'z:m',
      'z:a',
      'z:c',
      'z:b',
      'z:d',
      'a:m',
      'a:a',
      'a:c',
      'a:b',
      'a:d',
    ]);
    expect(view.data[0]).toMatchObject({
      memoryAttributed: false,
      limits: { temperatureCelsius: null },
    });
  });

  test('alerts with the containers given the GPU and writes history each minute', async () => {
    const emit = vi.spyOn(event, 'emitGpuThreshold').mockResolvedValue(undefined);
    const listener = vi.fn();
    initGpuMonitoring();
    initGpuMonitoring();
    const unsubscribe = subscribeGpuUpdates(listener);
    await vi.advanceTimersByTimeAsync(0);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ metric: 'memory', state: 'firing', containers: ['ollama'] }),
    );
    expect(getGpuView().historyVersion).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getGpuView().historyVersion).toBe(Date.parse('2026-01-01T00:01:00.000Z'));
    expect(gpuHistoryStore.listGpuMinutes(0)).toHaveLength(1);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
  });

  test('alerts on a source that keeps failing, and restores the GPUs it knew', async () => {
    const emit = vi.spyOn(event, 'emitGpuThreshold').mockResolvedValue(undefined);
    initGpuMonitoring();
    await vi.advanceTimersByTimeAsync(60_000);
    shutdownGpuMonitoring();
    emit.mockClear();
    vi.mocked(scrape.createGpuScraper).mockImplementation(() => async () => {
      throw new scrape.GpuScrapeError('refused');
    });
    initGpuMonitoring();
    expect(getGpuView().data).toEqual([
      expect.objectContaining({ id: 'nas:aaa', stale: true, utilizationPercent: null }),
    ]);
    await vi.advanceTimersByTimeAsync(601_000);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ metric: 'source', value: 10 }));
    shutdownGpuMonitoring();
    expect(getGpuView().data).toEqual([]);
  });
});
