import type { GpuDevice, GpuHistoryPoint, GpuRange, GpuView } from '@/services/gpu';

const GIB = 1024 ** 3;

function history(index: number, range: GpuRange, now: number): GpuHistoryPoint[] {
  const [count, interval] = range === '1h' ? [60, 60_000] : [288, 300_000];
  return Array.from({ length: count }, (_, position) => {
    const wave = Math.sin(position / 7 + index) * 12;
    const reading = (value: number) => (position > 8 && position < 12 ? null : value);
    return {
      at: new Date(now - (count - position) * interval).toISOString(),
      utilizationPercent: reading(50 + wave),
      utilizationPeakPercent: reading(54 + wave),
      memoryUsedBytes: reading(10 * GIB),
      memoryUsedPeakBytes: reading(12 * GIB),
      temperatureCelsius: reading(72 + wave / 2),
      temperaturePeakCelsius: reading(77 + wave / 2),
      powerWatts: reading(52 + wave),
      powerPeakWatts: reading(57 + wave),
    };
  });
}

const readings = [
  {
    utilization: 38,
    memory: 9.5,
    temperature: 64,
    power: 42,
    encoder: 12,
    peakUtilization: 72,
    peakMemory: 12,
    peakTemperature: 71,
    peakPower: 57,
  },
  {
    utilization: 91,
    memory: 23,
    temperature: 86,
    power: 68,
    encoder: 0,
    peakUtilization: 98,
    peakMemory: 23.8,
    peakTemperature: 89,
    peakPower: 71,
  },
];

export function buildGpuView(range?: GpuRange): GpuView {
  const now = Date.now();
  const sampledAt = new Date(now).toISOString();
  const host = { watcher: 'local', agent: null };
  const data: GpuDevice[] = readings.map((reading, index) => {
    const overLimit = index === 1;
    const machineLearning = {
      id: '70b1c2d3e4f5',
      name: 'Immich Machine Learning',
      memoryBytes: (overLimit ? 18 : 5.2) * GIB,
    };
    const jellyfin = { id: 'f6a7b8c9d0e1', name: 'Jellyfin', memoryBytes: 3.1 * GIB };
    const peakAt = new Date(now - 36 * 60_000).toISOString();
    return {
      id: `demo:${index}`,
      host,
      model: 'NVIDIA L4',
      vendor: 'NVIDIA',
      index,
      sampledAt,
      utilizationPercent: reading.utilization,
      memoryUsedBytes: reading.memory * GIB,
      memoryTotalBytes: 24 * GIB,
      temperatureCelsius: reading.temperature,
      temperatureSensor: null,
      powerWatts: reading.power,
      powerLimitWatts: 72,
      encoderPercent: reading.encoder,
      decoderPercent: 0,
      stale: false,
      missing: false,
      memoryAttributed: true,
      limits: { utilizationPercent: null, memoryPercent: 95, temperatureCelsius: 84 },
      peak24h: {
        utilizationPercent: reading.peakUtilization,
        utilizationAt: peakAt,
        memoryUsedBytes: reading.peakMemory * GIB,
        memoryUsedAt: peakAt,
        temperatureCelsius: reading.peakTemperature,
        temperatureAt: peakAt,
        powerWatts: reading.peakPower,
        powerAt: peakAt,
      },
      over: overLimit
        ? [
            { metric: 'memory', since: sampledAt, alertedAt: null },
            { metric: 'temperature', since: sampledAt, alertedAt: null },
          ]
        : [],
      containers: overLimit ? [machineLearning] : [machineLearning, jellyfin],
      ...(range ? { history: history(index, range, now) } : {}),
    };
  });
  return {
    data,
    sources: [
      {
        ...host,
        name: 'demo',
        status: 'ok',
        error: null,
        lastSuccessAt: sampledAt,
        gpuCount: 2,
        containerCount: 2,
      },
    ],
    unmatched: [],
    historyVersion: Math.floor(now / 60_000),
  };
}
