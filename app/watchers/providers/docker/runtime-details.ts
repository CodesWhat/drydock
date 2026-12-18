import { isDeepStrictEqual } from 'node:util';
import { redactRuntimeDetailsForStorage } from '../../../api/container/shared.js';
import type { ContainerRuntimeDetails } from '../../../model/container.js';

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

export function normalizeRuntimeDetails(details: unknown): ContainerRuntimeDetails {
  const runtimeDetails = asUnknownRecord(details);
  if (!runtimeDetails) {
    return getEmptyRuntimeDetails();
  }
  const startedAt = isNonEmptyString(runtimeDetails.startedAt)
    ? runtimeDetails.startedAt
    : undefined;
  const gpuVendors = normalizeRuntimeStringList(runtimeDetails.gpuVendors).sort();
  return {
    ...(gpuVendors.length > 0 ? { gpuVendors } : {}),
    ...(Array.isArray(runtimeDetails.networks)
      ? { networks: normalizeRuntimeStringList(runtimeDetails.networks).sort() }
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

  if (
    !isDeepStrictEqual(normalizedDetailsA.networks, normalizedDetailsB.networks) ||
    !isDeepStrictEqual(normalizedDetailsA.gpuVendors, normalizedDetailsB.gpuVendors)
  ) {
    return false;
  }
  if (normalizedDetailsA.startedAt !== normalizedDetailsB.startedAt) {
    return false;
  }
  if (normalizedDetailsA.ports.length !== normalizedDetailsB.ports.length) {
    return false;
  }
  if (normalizedDetailsA.volumes.length !== normalizedDetailsB.volumes.length) {
    return false;
  }
  if (normalizedDetailsA.env.length !== normalizedDetailsB.env.length) {
    return false;
  }

  for (let index = 0; index < normalizedDetailsA.ports.length; index += 1) {
    if (normalizedDetailsA.ports[index] !== normalizedDetailsB.ports[index]) {
      return false;
    }
  }

  for (let index = 0; index < normalizedDetailsA.volumes.length; index += 1) {
    if (normalizedDetailsA.volumes[index] !== normalizedDetailsB.volumes[index]) {
      return false;
    }
  }

  for (let index = 0; index < normalizedDetailsA.env.length; index += 1) {
    if (
      normalizedDetailsA.env[index].key !== normalizedDetailsB.env[index].key ||
      normalizedDetailsA.env[index].value !== normalizedDetailsB.env[index].value
    ) {
      return false;
    }
  }

  return true;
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

function getGpuVendors(hostConfigValue: unknown): string[] {
  const hostConfig = asUnknownRecord(hostConfigValue);
  const vendors = new Set<string>();
  const requests = Array.isArray(hostConfig?.DeviceRequests) ? hostConfig.DeviceRequests : [];
  for (const request of requests) {
    const record = asUnknownRecord(request);
    const capabilities = Array.isArray(record?.Capabilities) ? record.Capabilities.flat() : [];
    if (!capabilities.includes('gpu') && !capabilities.includes('compute')) {
      continue;
    }
    const driver = typeof record?.Driver === 'string' ? record.Driver.trim().toLowerCase() : '';
    if (driver === 'nvidia') vendors.add('NVIDIA');
    if (driver === 'amd' || driver === 'rocm') vendors.add('AMD');
    if (driver === 'intel') vendors.add('Intel');
  }
  const devices = Array.isArray(hostConfig?.Devices) ? hostConfig.Devices : [];
  if (devices.some((device) => asUnknownRecord(device)?.PathOnHost === '/dev/kfd')) {
    vendors.add('AMD');
  }
  return [...vendors].sort();
}

export function getRuntimeDetailsFromInspect(containerInspect: unknown): ContainerRuntimeDetails {
  const inspect = asUnknownRecord(containerInspect);
  const networkSettings = asUnknownRecord(inspect?.NetworkSettings);
  const config = asUnknownRecord(inspect?.Config);
  const state = asUnknownRecord(inspect?.State);
  const gpuVendors = getGpuVendors(inspect?.HostConfig);
  const rawStartedAt = state?.StartedAt;
  const startedAt =
    isNonEmptyString(rawStartedAt) && !rawStartedAt.startsWith('0001-') ? rawStartedAt : undefined;

  return {
    ...networkMembership(networkSettings),
    ports: formatContainerPortsFromInspect(networkSettings?.Ports),
    volumes: formatContainerVolumes(inspect?.Mounts),
    env: formatContainerEnv(config?.Env),
    ...(gpuVendors.length > 0 ? { gpuVendors } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

export function getRuntimeDetailsFromContainerSummary(container: unknown): ContainerRuntimeDetails {
  const containerSummary = asUnknownRecord(container);
  return {
    ...networkMembership(containerSummary?.NetworkSettings),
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
  return {
    ...(networks !== undefined ? { networks } : {}),
    ports: preferredDetails.ports.length > 0 ? preferredDetails.ports : fallbackDetails.ports,
    volumes:
      preferredDetails.volumes.length > 0 ? preferredDetails.volumes : fallbackDetails.volumes,
    env: preferredDetails.env.length > 0 ? preferredDetails.env : fallbackDetails.env,
    ...(gpuVendors !== undefined ? { gpuVendors } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}
