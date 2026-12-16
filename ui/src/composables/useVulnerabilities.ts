import { computed, type Ref, ref } from 'vue';
import { i18n } from '../boot/i18n';
import { getSecurityVulnerabilityOverview } from '../services/container';
import type {
  Container,
  ContainerReleaseNotes,
  ContainerSecurityDelta,
  ContainerSecuritySummary,
} from '../types/container';
import { computeSecurityDelta } from '../utils/container-mapper';
import { errorMessage } from '../utils/error';
import { normalizeSeverity } from '../utils/security';
import type { Vulnerability } from '../views/security/securityViewTypes';
import {
  chooseLatestTimestamp,
  normalizeSeverityCount,
  severityOrder,
} from '../views/security/securityViewUtils';

export type { Vulnerability } from '../views/security/securityViewTypes';

export interface ImageSummary {
  /** Row key: the container name, or the image key when grouped by image. */
  image: string;
  /** Primary text: the container name, or the image reference when grouped by image. */
  label: string;
  /** Secondary text: the image reference, or the containers on it when grouped by image. */
  subLabel?: string;
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  total: number;
  fixable: number;
  /** Findings in the CISA KEV catalog; absent when there are none or the KEV feed is off. */
  kev?: number;
  delta?: ContainerSecurityDelta;
  hasUpdate?: boolean;
  containersWithUpdate?: string[];
  sourceRepo?: string;
  releaseNotes?: ContainerReleaseNotes | null;
  currentReleaseNotes?: ContainerReleaseNotes | null;
  releaseLink?: string;
  containerId?: string;
  fromTag?: string;
  toTag?: string;
  registry?: Container['registry'];
  registryName?: string;
  registryUrl?: string;
}

export interface ScanFailure {
  image: string;
  containerIds: string[];
  error: string;
  failedAt: string;
}

export interface ImageSummaryWithVulns extends ImageSummary {
  vulns: Vulnerability[];
}

const securitySortFields = [
  'image',
  'critical',
  'high',
  'medium',
  'low',
  'fixable',
  'total',
] as const;

type SecuritySortField = (typeof securitySortFields)[number];
type SecurityNumericSortField = Exclude<SecuritySortField, 'image'>;

function isSecuritySortField(value: string): value is SecuritySortField {
  return (securitySortFields as readonly string[]).includes(value);
}

function normalizeSecuritySortField(value: string): SecuritySortField {
  return isSecuritySortField(value) ? value : 'critical';
}

function readNumericSortValue(summary: ImageSummary, field: SecurityNumericSortField): number {
  switch (field) {
    case 'critical':
      return summary.critical;
    case 'high':
      return summary.high;
    case 'medium':
      return summary.medium;
    case 'low':
      return summary.low;
    case 'fixable':
      return summary.fixable;
    case 'total':
      return summary.total;
  }
}

interface UseVulnerabilitiesOptions {
  securitySortField: Ref<string>;
  securitySortAsc: Ref<boolean>;
  groupByImage?: Ref<boolean>;
  containers?: Ref<Container[]>;
}

interface UpdateScanSummary extends ContainerSecuritySummary {}

type VulnerabilityOverview = Awaited<ReturnType<typeof getSecurityVulnerabilityOverview>>;
type VulnerabilityOverviewImage = VulnerabilityOverview['images'][number];

/** Identity of one API group (one container) as the overview reports it. */
interface OverviewGroupMeta {
  imageName?: string;
  imageKey: string;
}

type ParsedOverviewVulnerabilities = {
  vulnerabilities: Vulnerability[];
  imageContainerMap: Record<string, string[]>;
  updateSummaryMap: Record<string, UpdateScanSummary>;
  groupMetaMap: Record<string, OverviewGroupMeta>;
  latestScanAt: string | null;
  scanFailures: ScanFailure[];
};

interface VulnerabilityStateRefs {
  securityVulnerabilities: Ref<Vulnerability[]>;
  containerIdsByImage: Ref<Record<string, string[]>>;
  updateScanSummaries: Ref<Record<string, UpdateScanSummary>>;
  groupMeta: Ref<Record<string, OverviewGroupMeta>>;
  latestSecurityScanAt: Ref<string | null>;
  totalContainerCount: Ref<number>;
  scannedContainerCount: Ref<number>;
  scanFailures: Ref<ScanFailure[]>;
}

interface FetchVulnerabilityStateRefs extends VulnerabilityStateRefs {
  loading: Ref<boolean>;
  error: Ref<string | null>;
}

function normalizeContainerIds(containerIds: VulnerabilityOverviewImage['containerIds']): string[] {
  if (!Array.isArray(containerIds)) {
    return [];
  }

  const uniqueContainerIds = new Set<string>();
  for (const containerId of containerIds) {
    if (typeof containerId === 'string' && containerId.length > 0) {
      uniqueContainerIds.add(containerId);
    }
  }
  return [...uniqueContainerIds];
}

function toNormalizedUpdateSummary(
  summary: VulnerabilityOverviewImage['updateSummary'],
): UpdateScanSummary | undefined {
  if (!summary) {
    return undefined;
  }
  return {
    unknown: normalizeSeverityCount(summary.unknown),
    low: normalizeSeverityCount(summary.low),
    medium: normalizeSeverityCount(summary.medium),
    high: normalizeSeverityCount(summary.high),
    critical: normalizeSeverityCount(summary.critical),
  };
}

function toVulnerability(
  vulnerability: VulnerabilityOverviewImage['vulnerabilities'][number],
  image: string,
): Vulnerability {
  return {
    id: vulnerability.id ?? 'unknown',
    severity: normalizeSeverity(vulnerability.severity),
    package: vulnerability.package ?? 'unknown',
    version: vulnerability.version ?? '',
    fixedIn: vulnerability.fixedIn ?? null,
    title: vulnerability.title ?? '',
    target: vulnerability.target ?? '',
    primaryUrl: vulnerability.primaryUrl ?? '',
    image,
    publishedDate: vulnerability.publishedDate ?? '',
    ...(vulnerability.kev === true ? { kev: true } : {}),
  };
}

function parseOverviewVulnerabilities(
  overview: VulnerabilityOverview,
): ParsedOverviewVulnerabilities {
  const vulnerabilities: Vulnerability[] = [];
  const imageContainerMap: Record<string, string[]> = {};
  const updateSummaryMap: Record<string, UpdateScanSummary> = {};
  const groupMetaMap: Record<string, OverviewGroupMeta> = {};
  const latestScanAt = chooseLatestTimestamp(null, overview.latestScannedAt);

  const imageOverviews = Array.isArray(overview.images) ? overview.images : [];
  for (const imageOverview of imageOverviews) {
    const imageName = imageOverview.image || 'unknown';
    groupMetaMap[imageName] = {
      imageName: imageOverview.imageName || undefined,
      imageKey: imageOverview.imageKey || imageName,
    };

    const imageContainerIds = normalizeContainerIds(imageOverview.containerIds);
    if (imageContainerIds.length > 0) {
      imageContainerMap[imageName] = imageContainerIds;
    }

    const updateSummary = toNormalizedUpdateSummary(imageOverview.updateSummary);
    if (updateSummary) {
      updateSummaryMap[imageName] = updateSummary;
    }

    const vulnList = Array.isArray(imageOverview.vulnerabilities)
      ? imageOverview.vulnerabilities
      : [];
    for (const vulnerability of vulnList) {
      vulnerabilities.push(toVulnerability(vulnerability, imageName));
    }
  }

  const scanFailures = (Array.isArray(overview.scanFailures) ? overview.scanFailures : []).map(
    (failure) => ({
      image: failure.image || 'unknown',
      containerIds: normalizeContainerIds(failure.containerIds),
      error: failure.error,
      failedAt: failure.failedAt,
    }),
  );

  return {
    vulnerabilities,
    imageContainerMap,
    updateSummaryMap,
    groupMetaMap,
    latestScanAt,
    scanFailures,
  };
}

interface SecurityRowData {
  vulnerabilities: Vulnerability[];
  containerIdsByImage: Record<string, string[]>;
  updateSummaries: Record<string, UpdateScanSummary>;
  labels: Record<string, { label: string; subLabel?: string }>;
}

/**
 * Shape the per-container overview groups into table rows. By container, each group is a row
 * labelled with the container and subtitled with its image. By image, containers that share an
 * image key collapse into one row; a shared image has one scan result, so only the first
 * group's vulnerabilities and update summary count, which keeps totals from doubling.
 */
function buildSecurityRowData(
  vulnerabilities: Vulnerability[],
  containerIdsByGroup: Record<string, string[]>,
  updateSummaries: Record<string, UpdateScanSummary>,
  groupMeta: Record<string, OverviewGroupMeta>,
  groupByImage: boolean,
): SecurityRowData {
  if (!groupByImage) {
    const labels: SecurityRowData['labels'] = {};
    for (const [group, meta] of Object.entries(groupMeta)) {
      labels[group] = { label: group, subLabel: meta.imageName };
    }
    return { vulnerabilities, containerIdsByImage: containerIdsByGroup, updateSummaries, labels };
  }

  const representativeGroups = new Set<string>();
  const keyByGroup: Record<string, string> = {};
  const containerIdsByImage: Record<string, string[]> = {};
  const containerNamesByKey = new Map<string, string[]>();
  const imageNameByKey = new Map<string, string | undefined>();
  const groupedUpdateSummaries: Record<string, UpdateScanSummary> = {};

  for (const [group, meta] of Object.entries(groupMeta)) {
    const key = meta.imageKey;
    keyByGroup[group] = key;
    let names = containerNamesByKey.get(key);
    if (!names) {
      names = [];
      containerNamesByKey.set(key, names);
      representativeGroups.add(group);
      imageNameByKey.set(key, meta.imageName);
      if (updateSummaries[group]) {
        groupedUpdateSummaries[key] = updateSummaries[group];
      }
    }
    names.push(group);
    const merged = containerIdsByImage[key] ?? [];
    for (const id of containerIdsByGroup[group] ?? []) {
      if (!merged.includes(id)) merged.push(id);
    }
    if (merged.length > 0) containerIdsByImage[key] = merged;
  }

  const groupedVulnerabilities: Vulnerability[] = [];
  for (const vulnerability of vulnerabilities) {
    if (representativeGroups.has(vulnerability.image)) {
      groupedVulnerabilities.push({ ...vulnerability, image: keyByGroup[vulnerability.image] });
    }
  }

  const labels: SecurityRowData['labels'] = {};
  for (const [key, names] of containerNamesByKey) {
    labels[key] = { label: imageNameByKey.get(key) ?? names[0], subLabel: names.join(', ') };
  }
  return {
    vulnerabilities: groupedVulnerabilities,
    containerIdsByImage,
    updateSummaries: groupedUpdateSummaries,
    labels,
  };
}

function buildVulnerabilitiesByImage(
  vulnerabilities: Vulnerability[],
): Record<string, Vulnerability[]> {
  const grouped: Record<string, Vulnerability[]> = {};
  const severityRank = (severity: Vulnerability['severity']) => severityOrder[severity] ?? 99;

  for (const vulnerability of vulnerabilities) {
    const bucket = grouped[vulnerability.image];
    if (bucket) bucket.push(vulnerability);
    else grouped[vulnerability.image] = [vulnerability];
  }

  for (const bucket of Object.values(grouped)) {
    bucket.sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  }

  return grouped;
}

function createImageSummary(image: string): ImageSummary {
  return {
    image,
    label: image,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
    total: 0,
    fixable: 0,
  };
}

function incrementImageSummary(summary: ImageSummary, vulnerability: Vulnerability) {
  if (vulnerability.severity === 'CRITICAL') summary.critical += 1;
  else if (vulnerability.severity === 'HIGH') summary.high += 1;
  else if (vulnerability.severity === 'MEDIUM') summary.medium += 1;
  else if (vulnerability.severity === 'LOW') summary.low += 1;
  else summary.unknown += 1;

  if (vulnerability.fixedIn) summary.fixable += 1;
  if (vulnerability.kev) summary.kev = (summary.kev ?? 0) + 1;
  summary.total += 1;
}

function annotateImageSummariesFromContainers(
  summaries: ImageSummary[],
  containerIdsByImage: Record<string, string[]>,
  containers: Container[],
): void {
  if (containers.length === 0) {
    return;
  }
  const containerById = new Map<string, Container>();
  for (const container of containers) {
    containerById.set(container.id, container);
  }

  for (const summary of summaries) {
    const ids = containerIdsByImage[summary.image] ?? [];

    // Populate running-tag metadata from all containers for this image,
    // independent of whether an update is available.
    for (const id of ids) {
      const container = containerById.get(id);
      if (!container) continue;
      if (!summary.sourceRepo && container.sourceRepo) {
        summary.sourceRepo = container.sourceRepo;
      }
      if (!summary.currentReleaseNotes && container.currentReleaseNotes) {
        summary.currentReleaseNotes = container.currentReleaseNotes;
      }
      if (!summary.releaseLink && container.releaseLink) {
        summary.releaseLink = container.releaseLink;
      }
      if (!summary.registry) {
        summary.registry = container.registry;
      }
      if (!summary.registryName && container.registryName) {
        summary.registryName = container.registryName;
      }
      if (!summary.registryUrl && container.registryUrl) {
        summary.registryUrl = container.registryUrl;
      }
    }

    // Update-specific behavior layered on top. The running-tag fields
    // (currentReleaseNotes, releaseLink, sourceRepo) are already owned by the
    // loop above, so the update path only contributes the new-tag releaseNotes.
    const withUpdate = ids.filter((id) => Boolean(containerById.get(id)?.newTag));
    const linkContext = containerById.get(withUpdate[0] ?? ids[0]);
    if (linkContext) {
      summary.containerId = linkContext.id;
      summary.fromTag = linkContext.currentTag;
      summary.toTag = linkContext.newTag ?? undefined;
    }
    if (withUpdate.length > 0) {
      summary.hasUpdate = true;
      summary.containersWithUpdate = withUpdate;
      for (const id of withUpdate) {
        const container = containerById.get(id);
        if (container?.releaseNotes) {
          summary.releaseNotes = container.releaseNotes;
          break;
        }
      }
    }
  }
}

function buildImageSummaries(
  vulnerabilities: Vulnerability[],
  updateSummaries: Record<string, UpdateScanSummary>,
  containerIdsByImage: Record<string, string[]>,
  containers: Container[],
  labels: SecurityRowData['labels'],
): ImageSummary[] {
  const map = new Map<string, ImageSummary>();

  for (const vulnerability of vulnerabilities) {
    let summary = map.get(vulnerability.image);
    if (!summary) {
      summary = { ...createImageSummary(vulnerability.image), ...labels[vulnerability.image] };
      map.set(vulnerability.image, summary);
    }
    incrementImageSummary(summary, vulnerability);
  }

  for (const summary of map.values()) {
    const currentSummary: ContainerSecuritySummary = {
      critical: summary.critical,
      high: summary.high,
      medium: summary.medium,
      low: summary.low,
      unknown: summary.unknown,
    };
    summary.delta = computeSecurityDelta(currentSummary, updateSummaries[summary.image]);
  }

  const result = [...map.values()];
  annotateImageSummariesFromContainers(result, containerIdsByImage, containers);
  return result;
}

function filterSummariesBySeverity(summaries: ImageSummary[], severity: string): ImageSummary[] {
  if (severity === 'all') {
    return summaries;
  }
  return summaries.filter((summary) => {
    if (severity === 'CRITICAL') return summary.critical > 0;
    if (severity === 'HIGH') return summary.high > 0;
    if (severity === 'MEDIUM') return summary.medium > 0;
    if (severity === 'LOW') return summary.low > 0;
    return summary.unknown > 0;
  });
}

function filterSummariesByFixability(summaries: ImageSummary[], fixFilter: string): ImageSummary[] {
  if (fixFilter === 'all') {
    return summaries;
  }
  return summaries.filter((summary) =>
    fixFilter === 'yes' ? summary.fixable > 0 : summary.fixable < summary.total,
  );
}

function sortSummaries(
  summaries: ImageSummary[],
  configuredField: string,
  securitySortAsc: boolean,
): ImageSummary[] {
  const field = normalizeSecuritySortField(configuredField);
  const asc = isSecuritySortField(configuredField) ? securitySortAsc : false;
  const sorted = [...summaries];
  sorted.sort((a, b) => {
    let cmp = 0;
    if (field === 'image') {
      cmp = a.label.localeCompare(b.label);
    } else {
      const av = readNumericSortValue(a, field);
      const bv = readNumericSortValue(b, field);
      cmp = av - bv;
    }
    return asc ? cmp : -cmp;
  });
  return sorted;
}

function buildFilteredSummaries(
  summaries: ImageSummary[],
  severityFilter: string,
  fixFilter: string,
  configuredSortField: string,
  securitySortAsc: boolean,
): ImageSummary[] {
  const severityFiltered = filterSummariesBySeverity(summaries, severityFilter);
  const fixFiltered = filterSummariesByFixability(severityFiltered, fixFilter);
  return sortSummaries(fixFiltered, configuredSortField, securitySortAsc);
}

function applyOverviewToState(overview: VulnerabilityOverview, state: VulnerabilityStateRefs) {
  state.totalContainerCount.value = normalizeSeverityCount(overview.totalContainers);
  state.scannedContainerCount.value = normalizeSeverityCount(overview.scannedContainers);
  const parsedOverview = parseOverviewVulnerabilities(overview);
  state.securityVulnerabilities.value = parsedOverview.vulnerabilities;
  state.containerIdsByImage.value = parsedOverview.imageContainerMap;
  state.updateScanSummaries.value = parsedOverview.updateSummaryMap;
  state.groupMeta.value = parsedOverview.groupMetaMap;
  state.latestSecurityScanAt.value = parsedOverview.latestScanAt;
  state.scanFailures.value = parsedOverview.scanFailures;
}

function clearVulnerabilityState(state: VulnerabilityStateRefs) {
  state.securityVulnerabilities.value = [];
  state.containerIdsByImage.value = {};
  state.updateScanSummaries.value = {};
  state.groupMeta.value = {};
  state.latestSecurityScanAt.value = null;
  state.scanFailures.value = [];
  state.totalContainerCount.value = 0;
  state.scannedContainerCount.value = 0;
}

function createFetchVulnerabilities(
  state: FetchVulnerabilityStateRefs,
  t: (key: string) => string,
) {
  return async function fetchVulnerabilities() {
    if (state.securityVulnerabilities.value.length === 0) {
      state.loading.value = true;
    }
    state.error.value = null;

    try {
      const overview = await getSecurityVulnerabilityOverview();
      applyOverviewToState(overview, state);
      return true;
    } catch (caught: unknown) {
      state.error.value = errorMessage(caught, t('containerComponents.vulnerabilities.loadFailed'));
      clearVulnerabilityState(state);
      return false;
    } finally {
      state.loading.value = false;
    }
  };
}

export function useVulnerabilities({
  securitySortField,
  securitySortAsc,
  groupByImage,
  containers,
}: UseVulnerabilitiesOptions) {
  const t = i18n.global.t;
  const loading = ref(true);
  const error = ref<string | null>(null);
  const securityVulnerabilities = ref<Vulnerability[]>([]);
  const containerIdsByGroup = ref<Record<string, string[]>>({});
  const groupMeta = ref<Record<string, OverviewGroupMeta>>({});
  const latestSecurityScanAt = ref<string | null>(null);
  const updateScanSummaries = ref<Record<string, UpdateScanSummary>>({});
  const totalContainerCount = ref(0);
  const scannedContainerCount = ref(0);
  const scanFailures = ref<ScanFailure[]>([]);

  const showSecFilters = ref(false);
  const secFilterSeverity = ref('all');
  const secFilterFix = ref('all');

  const activeSecFilterCount = computed(
    () => [secFilterSeverity, secFilterFix].filter((f) => f.value !== 'all').length,
  );

  function clearSecFilters() {
    secFilterSeverity.value = 'all';
    secFilterFix.value = 'all';
  }

  const rowData = computed(() =>
    buildSecurityRowData(
      securityVulnerabilities.value,
      containerIdsByGroup.value,
      updateScanSummaries.value,
      groupMeta.value,
      groupByImage?.value ?? false,
    ),
  );

  const containerIdsByImage = computed(() => rowData.value.containerIdsByImage);

  const vulnerabilitiesByImage = computed<Record<string, Vulnerability[]>>(() =>
    buildVulnerabilitiesByImage(rowData.value.vulnerabilities),
  );

  const imageSummaries = computed<ImageSummary[]>(() =>
    buildImageSummaries(
      rowData.value.vulnerabilities,
      rowData.value.updateSummaries,
      rowData.value.containerIdsByImage,
      containers?.value ?? [],
      rowData.value.labels,
    ),
  );

  const filteredSummaries = computed(() =>
    buildFilteredSummaries(
      imageSummaries.value,
      secFilterSeverity.value,
      secFilterFix.value,
      securitySortField.value,
      securitySortAsc.value,
    ),
  );

  const vulnerabilityState = {
    securityVulnerabilities,
    containerIdsByImage: containerIdsByGroup,
    updateScanSummaries,
    groupMeta,
    latestSecurityScanAt,
    totalContainerCount,
    scannedContainerCount,
    scanFailures,
  };

  const fetchVulnerabilities = createFetchVulnerabilities(
    {
      loading,
      error,
      ...vulnerabilityState,
    },
    t,
  );

  return {
    loading,
    error,
    securityVulnerabilities,
    containerIdsByImage,
    latestSecurityScanAt,
    totalContainerCount,
    scannedContainerCount,
    scanFailures,
    showSecFilters,
    secFilterSeverity,
    secFilterFix,
    activeSecFilterCount,
    vulnerabilitiesByImage,
    imageSummaries,
    filteredSummaries,
    clearSecFilters,
    fetchVulnerabilities,
  };
}
