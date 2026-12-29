/**
 * Turns the samples of the three supported exporters into one reading per GPU:
 * utilization in percent, memory in bytes, temperature in Celsius. A metric an
 * exporter does not report is null, never zero.
 *
 * Every number belongs to a whole card. dcgm-exporter repeats a card's value once
 * per container, so values are taken once per device and never summed.
 */
import type { ExpositionSample } from './exposition.js';

export type GpuVendor = 'NVIDIA' | 'AMD';

/** GPU memory held by one container, summed over its processes. */
export interface GpuMemoryHolder {
  /** The full container ID, or its 12 character short form. */
  containerId: string;
  bytes: number;
}

export interface GpuReading {
  /** Stable within one source: the UUID, else the index. */
  key: string;
  vendor: GpuVendor;
  index: number | null;
  uuid: string | null;
  model: string | null;
  utilizationPercent: number | null;
  memoryUsedBytes: number | null;
  memoryTotalBytes: number | null;
  temperatureCelsius: number | null;
  powerWatts: number | null;
  powerLimitWatts: number | null;
  encoderPercent: number | null;
  decoderPercent: number | null;
  /** Which AMD sensor the temperature is. NVIDIA has one. */
  temperatureSensor: 'junction' | 'edge' | null;
  /** Biggest first. Null when the exporter does not attribute processes to containers. */
  holders: GpuMemoryHolder[] | null;
}

export const MAX_GPUS_PER_SOURCE = 64;

const MODEL_MAX_LENGTH = 96;
const MIB = 1024 * 1024;
const MAX_BYTES = 2 ** 50;
const MAX_TEMPERATURE = 250;
const MIN_TEMPERATURE = -60;
const MAX_WATTS = 100_000;
const MAX_INDEX = 1023;
const MAX_HOLDERS_PER_GPU = 128;
const CONTAINER_ID_PATTERN = /^(?:[0-9a-f]{12}|[0-9a-f]{64})$/;

const PROCESS_MEMORY = 'nvidia_smi_compute_app_used_memory_bytes';
const PROCESS_COUNT = 'nvidia_smi_compute_apps';
/** Matches every per-process series, none of which describes a card. */
const PROCESS_PREFIX = 'nvidia_smi_compute_app';
const PROCESS_SUCCESS = 'nvidia_smi_compute_apps_last_collect_success';

const DCGM_METRICS = [
  'DCGM_FI_DEV_GPU_UTIL_RATIO',
  'DCGM_FI_DEV_FB_USED_BYTES',
  'DCGM_FI_DEV_FB_CAPACITY_BYTES',
  'DCGM_FI_DEV_FB_FREE_BYTES',
  'DCGM_FI_DEV_GPU_TEMP_CELSIUS',
  'DCGM_FI_DEV_GPU_UTIL',
  'DCGM_FI_DEV_FB_USED',
  'DCGM_FI_DEV_FB_FREE',
  'DCGM_FI_DEV_FB_RESERVED',
  'DCGM_FI_DEV_GPU_TEMP',
  'DCGM_FI_DEV_BOARD_POWER_WATTS',
  'DCGM_FI_DEV_BOARD_POWER_LIMIT_ENFORCED_WATTS',
  'DCGM_FI_DEV_ENC_UTIL_RATIO',
  'DCGM_FI_DEV_DEC_UTIL_RATIO',
  'DCGM_FI_DEV_POWER_USAGE',
  'DCGM_FI_DEV_ENFORCED_POWER_LIMIT',
  'DCGM_FI_DEV_ENC_UTIL',
  'DCGM_FI_DEV_DEC_UTIL',
];
const SMI_METRICS = [
  'nvidia_smi_gpu_info',
  'nvidia_smi_utilization_gpu_ratio',
  'nvidia_smi_memory_used_bytes',
  'nvidia_smi_memory_total_bytes',
  'nvidia_smi_temperature_gpu',
  'nvidia_smi_power_draw_watts',
  'nvidia_smi_enforced_power_limit_watts',
  'nvidia_smi_power_limit_watts',
  'nvidia_smi_utilization_encoder_ratio',
  'nvidia_smi_utilization_decoder_ratio',
  PROCESS_MEMORY,
  PROCESS_COUNT,
  PROCESS_SUCCESS,
];
const AMD_METRICS = [
  'gpu_gfx_activity',
  'gpu_used_vram',
  'gpu_total_vram',
  'gpu_junction_temperature',
  'gpu_edge_temperature',
  'gpu_package_power',
  'gpu_average_package_power',
  'gpu_power_usage',
];
const METRIC_NAMES: ReadonlySet<string> = new Set([
  ...DCGM_METRICS,
  ...SMI_METRICS,
  ...AMD_METRICS,
  ...AMD_METRICS.map((name) => `amd_${name}`),
]);

export function isGpuMetricName(name: string): boolean {
  return METRIC_NAMES.has(name);
}

export function normalizeGpuUuid(uuid: string): string {
  return uuid.toLowerCase().replace(/^gpu-/, '');
}

/**
 * A model name reaches notifications, logs and the UI, so only the characters real
 * card names use survive. That drops markup, link syntax, mentions, line breaks and
 * direction overrides.
 */
export function sanitizeModel(raw: string | undefined): string | null {
  const cleaned = (raw ?? '')
    .replace(/[^A-Za-z0-9 ._+()/#-]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, MODEL_MAX_LENGTH)
    .trim();
  return cleaned === '' ? null : cleaned;
}

function parseIndex(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d{1,4}$/.test(raw)) {
    return null;
  }
  const index = Number(raw);
  return index <= MAX_INDEX ? index : null;
}

function parseUuid(raw: string | undefined): string | null {
  return raw !== undefined && /^[A-Za-z0-9-]{1,64}$/.test(raw) ? raw : null;
}

function inRange(value: number | undefined, min: number, max: number): number | null {
  return value !== undefined && value >= min && value <= max ? value : null;
}

const percent = (value: number | undefined) => inRange(value, 0, 100);
const bytes = (value: number | undefined) => inRange(value, 0, MAX_BYTES);
const celsius = (value: number | undefined) => inRange(value, MIN_TEMPERATURE, MAX_TEMPERATURE);
const watts = (value: number | undefined) => inRange(value, 0, MAX_WATTS);

function scaled(value: number | undefined, factor: number): number | undefined {
  return value === undefined ? undefined : value * factor;
}

function sum(...values: Array<number | null>): number | null {
  return values.includes(null) ? null : (values as number[]).reduce((total, v) => total + v, 0);
}

interface Device {
  identity: Pick<GpuReading, 'key' | 'vendor' | 'index' | 'uuid' | 'model'>;
  /** First finite value per metric name. */
  values: Map<string, number>;
}

interface SampleIdentity {
  vendor: GpuVendor;
  index: number | null;
  uuid: string | null;
  model: string | null;
  metric: string;
}

function identifyDcgm({ name, labels }: ExpositionSample): SampleIdentity | undefined {
  // MIG instance series carry GPU_I_ID. Only the whole card is shown.
  if (labels.GPU_I_ID) {
    return undefined;
  }
  return {
    vendor: 'NVIDIA',
    index: parseIndex(labels.gpu),
    uuid: parseUuid(labels.UUID),
    model: sanitizeModel(labels.modelName),
    metric: name,
  };
}

function identifySmi({ name, labels }: ExpositionSample): SampleIdentity {
  return {
    vendor: 'NVIDIA',
    index: parseIndex(labels.index),
    uuid: parseUuid(labels.uuid),
    model: sanitizeModel(labels.name),
    metric: name,
  };
}

function identifyAmd({ name, labels }: ExpositionSample): SampleIdentity | undefined {
  if (labels.gpu_partition_id && labels.gpu_partition_id !== '0') {
    return undefined;
  }
  return {
    vendor: 'AMD',
    index: parseIndex(labels.gpu_id),
    uuid: parseUuid(labels.gpu_uuid),
    model: sanitizeModel(labels.card_model),
    metric: name.replace(/^amd_/, ''),
  };
}

function identify(sample: ExpositionSample): SampleIdentity | undefined {
  if (sample.name.startsWith('DCGM_')) {
    return identifyDcgm(sample);
  }
  return sample.name.startsWith('nvidia_smi_') ? identifySmi(sample) : identifyAmd(sample);
}

function deviceKey({ uuid, index }: SampleIdentity): string | undefined {
  if (uuid !== null) {
    return normalizeGpuUuid(uuid);
  }
  return index === null ? undefined : `index-${index}`;
}

interface ProcessSeries {
  /** Parent card UUIDs whose process list was collected. */
  collected: Set<string>;
  failed: boolean;
  /** Per card UUID, the bytes of each process, keyed so a repeated series counts once. */
  bytes: Map<string, Map<string, { containerId: string | undefined; bytes: number }>>;
}

/** Only the container ID and the size are read. Process names and paths are not kept. */
function collectProcesses(samples: readonly ExpositionSample[]): ProcessSeries {
  const processes: ProcessSeries = { collected: new Set(), failed: false, bytes: new Map() };
  for (const { name, labels, value } of samples) {
    if (name === PROCESS_SUCCESS) {
      processes.failed ||= value !== 1;
      continue;
    }
    const uuid = parseUuid(labels.uuid);
    if (uuid === null || (name !== PROCESS_COUNT && name !== PROCESS_MEMORY)) {
      continue;
    }
    const card = normalizeGpuUuid(uuid);
    if (name === PROCESS_COUNT) {
      processes.collected.add(card);
      continue;
    }
    const size = bytes(value);
    if (size === null) {
      continue;
    }
    const byProcess = processes.bytes.get(card) ?? new Map();
    const key = JSON.stringify([labels.pid, labels.gpu_instance_id, labels.compute_instance_id]);
    byProcess.set(key, { containerId: labels.container_id, bytes: size });
    processes.bytes.set(card, byProcess);
  }
  return processes;
}

function readHolders(processes: ProcessSeries, card: string): GpuMemoryHolder[] | null {
  if (processes.failed || !processes.collected.has(card)) {
    return null;
  }
  const totals = new Map<string, number>();
  for (const { containerId, bytes: size } of processes.bytes.get(card)?.values() ?? []) {
    // No label at all means the exporter runs without --collect.compute-apps-identity.
    if (containerId === undefined) {
      return null;
    }
    if (size > 0 && CONTAINER_ID_PATTERN.test(containerId)) {
      totals.set(containerId, (totals.get(containerId) ?? 0) + size);
    }
  }
  return [...totals]
    .map(([containerId, size]) => ({ containerId, bytes: size }))
    .sort((a, b) => b.bytes - a.bytes || a.containerId.localeCompare(b.containerId))
    .slice(0, MAX_HOLDERS_PER_GPU);
}

function getDevice(
  devices: Map<string, Device>,
  mapKey: string,
  key: string,
  { metric: _metric, ...identity }: NonNullable<ReturnType<typeof identify>>,
): Device | undefined {
  const existing = devices.get(mapKey);
  if (existing) return existing;
  if (devices.size >= MAX_GPUS_PER_SOURCE) return undefined;
  const device: Device = { identity: { key, ...identity }, values: new Map() };
  devices.set(mapKey, device);
  return device;
}

function collectDevices(samples: readonly ExpositionSample[]): Device[] {
  const devices = new Map<string, Device>();
  for (const sample of samples) {
    if (sample.name.startsWith(PROCESS_PREFIX)) {
      continue;
    }
    const identity = identify(sample);
    const key = identity && deviceKey(identity);
    if (!identity || key === undefined) {
      continue;
    }
    const mapKey = `${identity.vendor}:${key}`;
    const device = getDevice(devices, mapKey, key, identity);
    if (!device) continue;
    device.identity.index ??= identity.index;
    device.identity.model ??= identity.model;
    if (Number.isFinite(sample.value) && !device.values.has(identity.metric)) {
      device.values.set(identity.metric, sample.value);
    }
  }
  return [...devices.values()];
}

function readUtilization(value: (metric: string) => number | undefined): number | null {
  return percent(
    scaled(value('DCGM_FI_DEV_GPU_UTIL_RATIO'), 100) ??
      scaled(value('nvidia_smi_utilization_gpu_ratio'), 100) ??
      value('DCGM_FI_DEV_GPU_UTIL') ??
      value('gpu_gfx_activity'),
  );
}

function readMemoryUsed(value: (metric: string) => number | undefined): number | null {
  return bytes(
    value('DCGM_FI_DEV_FB_USED_BYTES') ??
      value('nvidia_smi_memory_used_bytes') ??
      scaled(value('DCGM_FI_DEV_FB_USED') ?? value('gpu_used_vram'), MIB),
  );
}

/** dcgm-exporter has no total before 4.9, and may leave it out after. */
function readDcgmTotal(value: (metric: string) => number | undefined): number | null {
  const used = bytes(value('DCGM_FI_DEV_FB_USED_BYTES'));
  if (used !== null) {
    return sum(used, bytes(value('DCGM_FI_DEV_FB_FREE_BYTES')));
  }
  const reserved = value('DCGM_FI_DEV_FB_RESERVED') ?? 0;
  return sum(
    bytes(scaled(value('DCGM_FI_DEV_FB_USED'), MIB)),
    bytes(scaled(value('DCGM_FI_DEV_FB_FREE'), MIB)),
    bytes(reserved * MIB),
  );
}

function readMemoryTotal(value: (metric: string) => number | undefined): number | null {
  return (
    bytes(
      value('DCGM_FI_DEV_FB_CAPACITY_BYTES') ??
        value('nvidia_smi_memory_total_bytes') ??
        scaled(value('gpu_total_vram'), MIB),
    ) ?? readDcgmTotal(value)
  );
}

function readTemperature(
  value: (metric: string) => number | undefined,
): Pick<GpuReading, 'temperatureCelsius' | 'temperatureSensor'> {
  const nvidia = celsius(
    value('DCGM_FI_DEV_GPU_TEMP_CELSIUS') ??
      value('nvidia_smi_temperature_gpu') ??
      value('DCGM_FI_DEV_GPU_TEMP'),
  );
  if (nvidia !== null) {
    return { temperatureCelsius: nvidia, temperatureSensor: null };
  }
  const junction = celsius(value('gpu_junction_temperature'));
  if (junction !== null) {
    return { temperatureCelsius: junction, temperatureSensor: 'junction' };
  }
  const edge = celsius(value('gpu_edge_temperature'));
  return { temperatureCelsius: edge, temperatureSensor: edge === null ? null : 'edge' };
}

function readPower(value: (metric: string) => number | undefined) {
  return {
    powerWatts: watts(
      value('DCGM_FI_DEV_BOARD_POWER_WATTS') ??
        value('nvidia_smi_power_draw_watts') ??
        value('DCGM_FI_DEV_POWER_USAGE') ??
        value('gpu_package_power') ??
        value('gpu_average_package_power') ??
        value('gpu_power_usage'),
    ),
    powerLimitWatts: watts(
      value('DCGM_FI_DEV_BOARD_POWER_LIMIT_ENFORCED_WATTS') ??
        value('nvidia_smi_enforced_power_limit_watts') ??
        value('nvidia_smi_power_limit_watts') ??
        value('DCGM_FI_DEV_ENFORCED_POWER_LIMIT'),
    ),
  };
}

function readCodecs(value: (metric: string) => number | undefined) {
  return {
    encoderPercent: percent(
      scaled(value('DCGM_FI_DEV_ENC_UTIL_RATIO'), 100) ??
        scaled(value('nvidia_smi_utilization_encoder_ratio'), 100) ??
        value('DCGM_FI_DEV_ENC_UTIL'),
    ),
    decoderPercent: percent(
      scaled(value('DCGM_FI_DEV_DEC_UTIL_RATIO'), 100) ??
        scaled(value('nvidia_smi_utilization_decoder_ratio'), 100) ??
        value('DCGM_FI_DEV_DEC_UTIL'),
    ),
  };
}

function toReading({ identity, values }: Device, processes: ProcessSeries): GpuReading {
  const value = (metric: string) => values.get(metric);
  return {
    ...identity,
    utilizationPercent: readUtilization(value),
    memoryUsedBytes: readMemoryUsed(value),
    memoryTotalBytes: readMemoryTotal(value),
    ...readTemperature(value),
    ...readPower(value),
    ...readCodecs(value),
    holders: identity.uuid === null ? null : readHolders(processes, identity.key),
  };
}

function compareReadings(a: GpuReading, b: GpuReading): number {
  return (
    a.vendor.localeCompare(b.vendor) ||
    (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER) ||
    a.key.localeCompare(b.key)
  );
}

export function readGpus(samples: readonly ExpositionSample[]): GpuReading[] {
  const processes = collectProcesses(samples);
  return collectDevices(samples)
    .map((device) => toReading(device, processes))
    .sort(compareReadings);
}
