import { createManagedEventSource } from '../stores/eventStream';
import { readJsonResponse } from '../utils/api';

export type GpuRange = '1h' | '24h';
type GpuLimitMetric = 'utilization' | 'memory' | 'temperature';

export interface GpuHistoryPoint {
  at: string;
  utilizationPercent: number | null;
  utilizationPeakPercent: number | null;
  memoryUsedBytes: number | null;
  memoryUsedPeakBytes: number | null;
  temperatureCelsius: number | null;
  temperaturePeakCelsius: number | null;
  powerWatts: number | null;
  powerPeakWatts: number | null;
}

interface GpuContainer {
  id: string;
  name: string;
  memoryBytes?: number;
}

export interface GpuHost {
  watcher: string;
  agent: string | null;
}

export interface GpuDevice {
  id: string;
  host: GpuHost;
  model: string | null;
  vendor: 'NVIDIA' | 'AMD';
  index: number | null;
  utilizationPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  temperatureCelsius: number | null;
  temperatureSensor: 'junction' | 'edge' | null;
  powerWatts: number | null;
  powerLimitWatts: number | null;
  encoderPercent: number | null;
  decoderPercent: number | null;
  sampledAt: string;
  stale: boolean;
  missing: boolean;
  memoryAttributed: boolean;
  limits: {
    utilizationPercent: number | null;
    memoryPercent: number | null;
    temperatureCelsius: number | null;
  };
  peak24h: {
    utilizationPercent: number | null;
    utilizationAt: string | null;
    memoryUsedBytes: number | null;
    memoryUsedAt: string | null;
    temperatureCelsius: number | null;
    temperatureAt: string | null;
    powerWatts: number | null;
    powerAt: string | null;
  };
  over: Array<{ metric: GpuLimitMetric; since: string; alertedAt: string | null }>;
  containers: GpuContainer[];
  history?: GpuHistoryPoint[];
}

interface GpuSource extends GpuHost {
  name: string;
  status: 'pending' | 'ok' | 'error';
  error: string | null;
  lastSuccessAt: string | null;
  gpuCount: number;
  containerCount: number;
}

interface GpuUnmatched extends GpuHost {
  id: string;
  name: string;
  reason: 'no-source' | 'unidentified' | 'not-reported';
}

export interface GpuView {
  data: GpuDevice[];
  sources: GpuSource[];
  unmatched: GpuUnmatched[];
  historyVersion: number;
}

function isGpuView(value: unknown): value is GpuView {
  if (!value || typeof value !== 'object') return false;
  const { data, sources, unmatched, historyVersion } = value as Partial<GpuView>;
  return (
    Array.isArray(data) &&
    Array.isArray(sources) &&
    Array.isArray(unmatched) &&
    Number.isFinite(historyVersion)
  );
}

export async function getGpus(range: GpuRange, signal: AbortSignal): Promise<GpuView> {
  const response = await fetch(`/api/v1/gpus?range=${range}`, { credentials: 'include', signal });
  if (!response.ok) throw new Error(`GPU readings (HTTP ${response.status})`);
  const payload = await readJsonResponse(response);
  if (!isGpuView(payload)) throw new Error('Invalid GPU readings');
  return payload;
}

export function connectGpuStream(onSnapshot: (view: GpuView) => void): () => void {
  const source = createManagedEventSource('/api/v1/gpus/stream');
  source.addEventListener('dd:gpus', (event) => {
    if (typeof (event as MessageEvent).data !== 'string') return;
    let payload: unknown;
    try {
      payload = JSON.parse((event as MessageEvent<string>).data);
    } catch {
      return;
    }
    if (isGpuView(payload)) onSnapshot(payload);
  });
  return () => source.close();
}
