import { isDeepStrictEqual } from 'node:util';
import { redactRuntimeDetailsForStorage } from '../../../api/container/shared.js';
import { getNetworkNamespaceReference } from '../../../docker/network-namespace.js';
import {
  type ContainerGpuAssignment,
  type ContainerRuntimeDetails,
  GPU_ASSIGNMENT_VALUE_PATTERNS,
  GPU_ASSIGNMENT_VENDORS,
  MAX_GPU_ASSIGNMENTS,
} from '../../../model/container.js';

type UnknownRecord = Record<string, unknown>;

function getEmptyRuntimeDetails(): ContainerRuntimeDetails {
  return {
    ports: [],
    volumes: [],
    env: [],
  };
}

function asUnknownRecord(value: unknown): UnknownRecord | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return value as UnknownRecord;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function normalizeRuntimeStringList(values: unknown): string[] {
  if (!Array.isArray(values)) {
    return [];
  }
  return [...new Set(values.filter(isNonEmptyString).map((value) => value.trim()))];
}

function normalizeRuntimeEnvList(values: unknown): ContainerRuntimeDetails['env'] {
  if (!Array.isArray(values)) {
    return [];
  }
  const seen = new Set<string>();
  const envList: ContainerRuntimeDetails['env'] = [];
  for (const value of values) {
    const envValueCandidate = asUnknownRecord(value);
    if (!envValueCandidate) {
      continue;
    }
    const key = isNonEmptyString(envValueCandidate.key) ? envValueCandidate.key.trim() : '';
    if (key === '') {
      continue;
    }
    const rawEnvValue = envValueCandidate.value;
    const envValue = typeof rawEnvValue === 'string' ? rawEnvValue : `${rawEnvValue ?? ''}`;
    const dedupeKey = `${key}\u0000${envValue}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    envList.push({ key, value: envValue });
  }
  return envList;
}

/** One entry rebuilt from its known fields, or nothing when any of them is off. */
function toGpuAssignment(candidate: unknown): ContainerGpuAssignment | undefined {
  const record = asUnknownRecord(candidate);
  const vendor = GPU_ASSIGNMENT_VENDORS.find((known) => known === record?.vendor);
  if (!record || !vendor) {
    return undefined;
  }
  const { by, value } = record;
  if (by === 'all' || by === 'unknown') {
    return value === undefined ? { vendor, by } : undefined;
  }
  if (by !== 'index' && by !== 'uuid' && by !== 'count') {
    return undefined;
  }
  return typeof value === 'string' && GPU_ASSIGNMENT_VALUE_PATTERNS[by].test(value)
    ? { vendor, by, value }
    : undefined;
}

/** Deduplicated, ordered and capped, so the same devices always compare equal. */
function normalizeGpuAssignments(values: unknown): ContainerGpuAssignment[] {
  if (!Array.isArray(values)) {
    return [];
  }
  const byKey = new Map<string, ContainerGpuAssignment>();
  for (const value of values) {
    const assignment = toGpuAssignment(value);
    if (assignment) {
      byKey.set(`${assignment.vendor}|${assignment.by}|${assignment.value ?? ''}`, assignment);
    }
  }
  return [...byKey.entries()]
    .sort(([first], [second]) => first.localeCompare(second, 'en', { numeric: true }))
    .slice(0, MAX_GPU_ASSIGNMENTS)
    .map(([, assignment]) => assignment);
}

function mergeGpuVendors(
  vendors: string[],
  assignments: readonly ContainerGpuAssignment[],
): string[] {
  return [...new Set([...vendors, ...assignments.map(({ vendor }) => vendor)])].sort();
}

export function normalizeRuntimeDetails(details: unknown): ContainerRuntimeDetails {
  const runtimeDetails = asUnknownRecord(details);
  if (!runtimeDetails) {
    return getEmptyRuntimeDetails();
  }
  const startedAt = isNonEmptyString(runtimeDetails.startedAt)
    ? runtimeDetails.startedAt
    : undefined;
  const gpus = normalizeGpuAssignments(runtimeDetails.gpus);
  const gpuVendors = mergeGpuVendors(normalizeRuntimeStringList(runtimeDetails.gpuVendors), gpus);
  return {
    ...(gpuVendors.length > 0 ? { gpuVendors } : {}),
    ...(gpus.length > 0 ? { gpus } : {}),
    ...(Array.isArray(runtimeDetails.networks)
      ? { networks: normalizeRuntimeStringList(runtimeDetails.networks).sort() }
      : {}),
    ...(isNonEmptyString(runtimeDetails.networkParent)
      ? { networkParent: runtimeDetails.networkParent.trim() }
      : {}),
    ports: normalizeRuntimeStringList(runtimeDetails.ports),
    volumes: normalizeRuntimeStringList(runtimeDetails.volumes),
    env: normalizeRuntimeEnvList(runtimeDetails.env),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export function areRuntimeDetailsEqual(
  detailsA: ContainerRuntimeDetails | undefined,
  detailsB: ContainerRuntimeDetails | undefined,
) {
  // The store keeps sensitive env values redacted at rest (#1523), so a live
  // inspect would otherwise differ from the stored copy on every comparison.
  // Both sides are redacted the same way before comparing. The cost: a change to
  // the value of a sensitive variable alone no longer counts as a change.
  const normalizedDetailsA = normalizeRuntimeDetails(redactRuntimeDetailsForStorage(detailsA));
  const normalizedDetailsB = normalizeRuntimeDetails(redactRuntimeDetailsForStorage(detailsB));

  return isDeepStrictEqual(normalizedDetailsA, normalizedDetailsB);
}

function formatContainerPortsFromInspect(networkPorts: unknown): string[] {
  if (!networkPorts || typeof networkPorts !== 'object') {
    return [];
  }
  const formattedPorts = Object.entries(networkPorts as Record<string, unknown>).flatMap(
    ([containerPort, bindings]) => formatInspectContainerPortBindings(containerPort, bindings),
  );
  return normalizeRuntimeStringList(formattedPorts);
}

function formatInspectContainerPortBindings(containerPort: string, bindings: unknown): string[] {
  if (!Array.isArray(bindings) || bindings.length === 0) {
    return [containerPort];
  }
  const formattedPorts: string[] = [];
  for (const binding of bindings) {
    const formattedPort = formatInspectPortBinding(containerPort, binding);
    if (!formattedPort) {
      continue;
    }
    formattedPorts.push(formattedPort);
  }
  return formattedPorts;
}

function formatInspectPortBinding(containerPort: string, binding: unknown): string | null {
  const portBinding = asUnknownRecord(binding);
  if (!portBinding) {
    return null;
  }
  const hostIp = typeof portBinding.HostIp === 'string' ? portBinding.HostIp : '';
  const hostPortRaw = portBinding.HostPort;
  const hostPort = hostPortRaw !== undefined && hostPortRaw !== null ? `${hostPortRaw}` : '';
  if (hostPort === '') {
    return containerPort;
  }
  const hostBinding = hostIp !== '' ? `${hostIp}:${hostPort}` : hostPort;
  return `${hostBinding}->${containerPort}`;
}

function formatContainerPortsFromSummary(containerPorts: unknown): string[] {
  if (!Array.isArray(containerPorts)) {
    return [];
  }
  const formattedPorts: string[] = [];
  for (const port of containerPorts) {
    const summaryPort = asUnknownRecord(port);
    if (!summaryPort) {
      continue;
    }
    const privatePort = summaryPort.PrivatePort;
    if (privatePort === undefined || privatePort === null) {
      continue;
    }
    const protocol = isNonEmptyString(summaryPort.Type) ? summaryPort.Type : 'tcp';
    const containerPort = `${privatePort}/${protocol}`;
    const publicPort = summaryPort.PublicPort;
    if (publicPort === undefined || publicPort === null) {
      formattedPorts.push(containerPort);
      continue;
    }
    const hostIp = isNonEmptyString(summaryPort.IP) ? `${summaryPort.IP}:` : '';
    formattedPorts.push(`${hostIp}${publicPort}->${containerPort}`);
  }
  return normalizeRuntimeStringList(formattedPorts);
}

function formatContainerVolumes(mounts: unknown): string[] {
  if (!Array.isArray(mounts)) {
    return [];
  }
  const formattedVolumes = mounts.flatMap((mount) => {
    const formattedVolume = formatContainerMountVolume(mount);
    return formattedVolume ? [formattedVolume] : [];
  });
  return normalizeRuntimeStringList(formattedVolumes);
}

function formatContainerMountVolume(mount: unknown): string | null {
  const mountDetails = asUnknownRecord(mount);
  if (!mountDetails) {
    return null;
  }
  const source = getContainerMountSource(mountDetails);
  const destination = getContainerMountDestination(mountDetails);
  const baseVolume = formatVolumeBinding(source, destination);
  if (baseVolume === '') {
    return null;
  }
  return mountDetails.RW === false ? `${baseVolume}:ro` : baseVolume;
}

function getContainerMountSource(mount: UnknownRecord): string {
  if (isNonEmptyString(mount.Name)) {
    return mount.Name.trim();
  }
  if (isNonEmptyString(mount.Source)) {
    return mount.Source.trim();
  }
  return '';
}

function getContainerMountDestination(mount: UnknownRecord): string {
  return isNonEmptyString(mount.Destination) ? mount.Destination.trim() : '';
}

function formatVolumeBinding(source: string, destination: string): string {
  if (source !== '' && destination !== '') {
    return `${source}:${destination}`;
  }
  return source || destination;
}

export function formatContainerEnv(envVars: unknown): ContainerRuntimeDetails['env'] {
  if (!Array.isArray(envVars)) {
    return [];
  }
  const parsedEnv: ContainerRuntimeDetails['env'] = [];
  for (const envEntry of envVars) {
    if (!isNonEmptyString(envEntry)) {
      continue;
    }
    const separatorIndex = envEntry.indexOf('=');
    // normalizeRuntimeEnvList below trims keys and drops the blank ones.
    const key = separatorIndex >= 0 ? envEntry.slice(0, separatorIndex) : envEntry;
    const value = separatorIndex >= 0 ? envEntry.slice(separatorIndex + 1) : '';
    parsedEnv.push({ key, value });
  }
  return normalizeRuntimeEnvList(parsedEnv);
}

function networkMembership(settings: unknown) {
  const networks = asUnknownRecord(settings)?.Networks;
  if (!asUnknownRecord(networks) || Array.isArray(networks)) return {};
  return { networks: normalizeRuntimeStringList(Object.keys(networks as UnknownRecord)).sort() };
}

function namespaceMembership(hostConfig: unknown) {
  const reference = getNetworkNamespaceReference(asUnknownRecord(hostConfig)?.NetworkMode);
  return reference ? { networkParent: reference } : {};
}

const gpuDrivers = new Map([
  ['nvidia', 'NVIDIA'],
  ['amd', 'AMD'],
  ['rocm', 'AMD'],
  ['intel', 'Intel'],
]);

function requestedGpuVendor(request: unknown) {
  const record = asUnknownRecord(request);
  const capabilities = Array.isArray(record?.Capabilities) ? record.Capabilities.flat() : [];
  if (!capabilities.includes('gpu') && !capabilities.includes('compute')) return undefined;
  const driver = typeof record?.Driver === 'string' ? record.Driver.trim().toLowerCase() : '';
  return gpuDrivers.get(driver);
}

function getGpuVendors(hostConfigValue: unknown): string[] {
  const hostConfig = asUnknownRecord(hostConfigValue);
  const vendors = new Set<string>();
  const requests = Array.isArray(hostConfig?.DeviceRequests) ? hostConfig.DeviceRequests : [];
  for (const request of requests) {
    const vendor = requestedGpuVendor(request);
    if (vendor) vendors.add(vendor);
  }
  const devices = Array.isArray(hostConfig?.Devices) ? hostConfig.Devices : [];
  if (devices.some((device) => asUnknownRecord(device)?.PathOnHost === '/dev/kfd')) {
    vendors.add('AMD');
  }
  return [...vendors].sort();
}

type GpuVendorName = ContainerGpuAssignment['vendor'];

function gpuAssignmentForId(vendor: GpuVendorName, id: string): ContainerGpuAssignment {
  if (id === 'all') {
    return { vendor, by: 'all' };
  }
  // A MIG slice is written card:instance. The card is what has metrics.
  const value = /^\d{1,3}:\d{1,3}$/.test(id) ? id.slice(0, id.indexOf(':')) : id;
  if (GPU_ASSIGNMENT_VALUE_PATTERNS.index.test(value)) {
    return { vendor, by: 'index', value };
  }
  return GPU_ASSIGNMENT_VALUE_PATTERNS.uuid.test(value)
    ? { vendor, by: 'uuid', value }
    : { vendor, by: 'unknown' };
}

const cdiKinds: ReadonlyArray<[string, GpuVendorName]> = [
  ['nvidia.com/gpu=', 'NVIDIA'],
  ['amd.com/gpu=', 'AMD'],
];

function cdiAssignment(id: unknown): ContainerGpuAssignment[] {
  const name = typeof id === 'string' ? id : '';
  const kind = cdiKinds.find(([prefix]) => name.startsWith(prefix));
  return kind ? [gpuAssignmentForId(kind[1], name.slice(kind[0].length))] : [];
}

function deviceRequestVendor(record: UnknownRecord, driver: string): GpuVendorName | undefined {
  if (driver === 'amd' || driver === 'rocm') {
    return 'AMD';
  }
  const capabilities = Array.isArray(record.Capabilities) ? record.Capabilities.flat() : [];
  return driver === 'nvidia' || (driver === '' && capabilities.includes('gpu'))
    ? 'NVIDIA'
    : undefined;
}

function deviceRequestAssignments(request: unknown): ContainerGpuAssignment[] {
  const record = asUnknownRecord(request);
  if (!record) {
    return [];
  }
  const driver = typeof record.Driver === 'string' ? record.Driver.trim().toLowerCase() : '';
  const ids = Array.isArray(record.DeviceIDs) ? record.DeviceIDs : [];
  if (driver === 'cdi') {
    return ids.flatMap(cdiAssignment);
  }
  const vendor = deviceRequestVendor(record, driver);
  if (!vendor) {
    return [];
  }
  if (ids.length > 0) {
    return ids.map((id) => gpuAssignmentForId(vendor, String(id).trim()));
  }
  const count = Number(record.Count);
  if (count === -1) {
    return [{ vendor, by: 'all' }];
  }
  return Number.isInteger(count) && count > 0
    ? [{ vendor, by: 'count', value: String(Math.min(count, MAX_GPU_ASSIGNMENTS)) }]
    : [];
}

/** `2-4` as its indices; anything else as itself. */
function expandDeviceRange(entry: string): string[] {
  const range = /^(\d{1,3})-(\d{1,3})$/.exec(entry);
  const first = Number(range?.[1]);
  const length = Number(range?.[2]) - first + 1;
  return length > 0 && length <= MAX_GPU_ASSIGNMENTS
    ? Array.from({ length }, (_, offset) => String(first + offset))
    : [entry];
}

const visibleDeviceRuntimes: ReadonlyArray<[string, GpuVendorName, string]> = [
  ['nvidia', 'NVIDIA', 'NVIDIA_VISIBLE_DEVICES'],
  ['amd', 'AMD', 'AMD_VISIBLE_DEVICES'],
];

/**
 * The variable only selects GPUs under its own runtime. Plain CUDA images set it, so
 * under any other runtime it says nothing. Inspect names the runtime a container got,
 * the daemon's default included.
 */
function visibleDeviceAssignments(
  runtime: unknown,
  env: ContainerRuntimeDetails['env'],
): ContainerGpuAssignment[] {
  const match = visibleDeviceRuntimes.find(([name]) => name === runtime);
  if (!match) {
    return [];
  }
  const [, vendor, variable] = match;
  // The last assignment of a variable is the one the container sees.
  const selection =
    env
      .filter((entry) => entry.key === variable)
      .at(-1)
      ?.value.trim() ?? '';
  if (selection === '' || selection === 'none' || selection === 'void') {
    return [];
  }
  return selection
    .split(',')
    .slice(0, MAX_GPU_ASSIGNMENTS)
    .flatMap((entry) => expandDeviceRange(entry.trim()))
    .map((id) => gpuAssignmentForId(vendor, id));
}

/**
 * A device node says which vendor, never which card. `/dev/dri` alone says neither,
 * since every GPU vendor provides it, so it is left out rather than guessed at.
 */
function deviceNodeVendors(hostPaths: string[]): GpuVendorName[] {
  const vendors: GpuVendorName[] = [];
  if (hostPaths.some((path) => /^\/dev\/nvidia\d+$/.test(path))) {
    vendors.push('NVIDIA');
  }
  if (hostPaths.includes('/dev/kfd')) {
    vendors.push('AMD');
  }
  return vendors;
}

function getGpuAssignments(
  hostConfigValue: unknown,
  env: ContainerRuntimeDetails['env'],
): ContainerGpuAssignment[] {
  const hostConfig = asUnknownRecord(hostConfigValue);
  const requests = Array.isArray(hostConfig?.DeviceRequests) ? hostConfig.DeviceRequests : [];
  const assignments = requests.flatMap(deviceRequestAssignments);
  const named = (vendor: GpuVendorName) => assignments.some((entry) => entry.vendor === vendor);
  assignments.push(
    ...visibleDeviceAssignments(hostConfig?.Runtime, env).filter((entry) => !named(entry.vendor)),
  );
  const devices = Array.isArray(hostConfig?.Devices) ? hostConfig.Devices : [];
  const hostPaths = devices.map((device) => String(asUnknownRecord(device)?.PathOnHost));
  for (const vendor of deviceNodeVendors(hostPaths)) {
    if (!named(vendor)) {
      assignments.push({ vendor, by: 'unknown' });
    }
  }
  return normalizeGpuAssignments(assignments);
}

export function getRuntimeDetailsFromInspect(containerInspect: unknown): ContainerRuntimeDetails {
  const inspect = asUnknownRecord(containerInspect);
  const networkSettings = asUnknownRecord(inspect?.NetworkSettings);
  const config = asUnknownRecord(inspect?.Config);
  const state = asUnknownRecord(inspect?.State);
  const env = formatContainerEnv(config?.Env);
  const gpus = getGpuAssignments(inspect?.HostConfig, env);
  const gpuVendors = mergeGpuVendors(getGpuVendors(inspect?.HostConfig), gpus);
  const rawStartedAt = state?.StartedAt;
  const startedAt =
    isNonEmptyString(rawStartedAt) && !rawStartedAt.startsWith('0001-') ? rawStartedAt : undefined;

  return {
    ...networkMembership(networkSettings),
    ...namespaceMembership(inspect?.HostConfig),
    ports: formatContainerPortsFromInspect(networkSettings?.Ports),
    volumes: formatContainerVolumes(inspect?.Mounts),
    env,
    ...(gpuVendors.length > 0 ? { gpuVendors } : {}),
    ...(gpus.length > 0 ? { gpus } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export function getRuntimeDetailsFromContainerSummary(container: unknown): ContainerRuntimeDetails {
  const containerSummary = asUnknownRecord(container);
  return {
    ...networkMembership(containerSummary?.NetworkSettings),
    ...namespaceMembership(containerSummary?.HostConfig),
    ports: formatContainerPortsFromSummary(containerSummary?.Ports),
    volumes: formatContainerVolumes(containerSummary?.Mounts),
    env: [],
  };
}

export function mergeRuntimeDetails(
  preferredDetails: ContainerRuntimeDetails,
  fallbackDetails: ContainerRuntimeDetails,
): ContainerRuntimeDetails {
  const startedAt = preferredDetails.startedAt ?? fallbackDetails.startedAt;
  const networks = preferredDetails.networks ?? fallbackDetails.networks;
  const gpuVendors = preferredDetails.gpuVendors ?? fallbackDetails.gpuVendors;
  const gpus = preferredDetails.gpus ?? fallbackDetails.gpus;
  // A container keeps its network mode for life, so the cached value can't go stale.
  const networkParent = preferredDetails.networkParent ?? fallbackDetails.networkParent;
  return {
    ...(networks !== undefined ? { networks } : {}),
    ...(networkParent !== undefined ? { networkParent } : {}),
    ports: preferredDetails.ports.length > 0 ? preferredDetails.ports : fallbackDetails.ports,
    volumes:
      preferredDetails.volumes.length > 0 ? preferredDetails.volumes : fallbackDetails.volumes,
    env: preferredDetails.env.length > 0 ? preferredDetails.env : fallbackDetails.env,
    ...(gpuVendors !== undefined ? { gpuVendors } : {}),
    ...(gpus !== undefined ? { gpus } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}
