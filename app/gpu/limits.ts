/**
 * The limits that colour a GPU row and drive its alerts. AMD has no temperature
 * default: its junction and edge sensors run at different heats than NVIDIA's.
 */
import type { GpuVendor } from './adapters.js';
import type { GpuAlertSettings } from './config.js';

const DEFAULT_GPU_MEMORY_LIMIT_PERCENT = 95;
const DEFAULT_GPU_NVIDIA_TEMPERATURE_LIMIT_CELSIUS = 84;

export interface GpuLimits {
  utilization: number | null;
  memory: number | null;
  temperature: number | null;
}

export function getGpuLimits(alerts: GpuAlertSettings, vendor: GpuVendor): GpuLimits {
  const temperatureDefault = vendor === 'NVIDIA' ? DEFAULT_GPU_NVIDIA_TEMPERATURE_LIMIT_CELSIUS : 0;
  return {
    utilization: alerts.utilization || null,
    memory: (alerts.memory ?? DEFAULT_GPU_MEMORY_LIMIT_PERCENT) || null,
    temperature: (alerts.temperature ?? temperatureDefault) || null,
  };
}
