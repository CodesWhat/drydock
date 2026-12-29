import type { GpuHost } from '../services/gpu';

export function gpuHostLabel({ agent, watcher }: GpuHost): string {
  if (!agent) return watcher;
  return watcher === 'local' ? agent : `${agent}/${watcher}`;
}

export function gpuMemoryPercent(value: number | null, total: number | null): number | null {
  return value !== null && total && total > 0 ? (value / total) * 100 : null;
}

export function formatGpuMemory(bytes: number, locale: string): string {
  return `${(bytes / 1024 ** 3).toLocaleString(locale, { maximumFractionDigits: 1 })} GiB`;
}
