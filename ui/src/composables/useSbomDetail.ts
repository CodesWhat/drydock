import { computed, type Ref, ref, watch } from 'vue';
import { i18n } from '../boot/i18n';
import { getContainerSbom } from '../services/container';
import { errorMessage } from '../utils/error';
import type { SbomFormat } from '../views/security/securityViewTypes';
import {
  severityOrder,
  toSafeFileName,
  type VulnExportFormat,
  vulnReportToCsv,
  vulnReportToJson,
} from '../views/security/securityViewUtils';
import type { ImageSummaryWithVulns } from './useVulnerabilities';

interface UseSbomDetailOptions {
  containerIdsByImage: Ref<Record<string, string[]>>;
  sbomEnabled: Readonly<Ref<boolean>>;
}

type SbomResult = Awaited<ReturnType<typeof getContainerSbom>> | null;

function getMatchingSbom(result: SbomResult, selectedFormat: SbomFormat) {
  if (result?.format === selectedFormat) {
    return { document: result.document, generatedAt: result.generatedAt, format: selectedFormat };
  }
}

function resolveSelectedImageContainerId(
  selectedImage: ImageSummaryWithVulns | null,
  containerIdsByImage: Record<string, string[]>,
): string | undefined {
  if (!selectedImage) {
    return undefined;
  }
  const containerIds = containerIdsByImage[selectedImage.image];
  if (!Array.isArray(containerIds) || containerIds.length === 0) {
    return undefined;
  }
  return containerIds[0];
}

function sortSelectedImageVulns(selectedImage: ImageSummaryWithVulns | null) {
  if (!selectedImage) {
    return [];
  }
  const sorted = [...selectedImage.vulns];
  sorted.sort((a, b) => (severityOrder[a.severity] ?? 99) - (severityOrder[b.severity] ?? 99));
  return sorted;
}

function getSbomComponentCount(document: unknown): number | undefined {
  if (!document || typeof document !== 'object') {
    return undefined;
  }
  const documentRecord = document as Record<string, unknown>;
  if (Array.isArray(documentRecord.packages)) {
    return documentRecord.packages.length;
  }
  if (Array.isArray(documentRecord.components)) {
    return documentRecord.components.length;
  }
  return undefined;
}

function toSbomDocumentJson(showSbomDocument: boolean, document: unknown): string {
  if (!showSbomDocument || !document) {
    return '';
  }
  try {
    return JSON.stringify(document, null, 2);
  } catch {
    return '';
  }
}

function downloadSbomDocument(
  sbom: ReturnType<typeof getMatchingSbom>,
  selectedImage: ImageSummaryWithVulns | null,
): void {
  if (!sbom?.document || !selectedImage) {
    return;
  }
  let json: string;
  try {
    json = JSON.stringify(sbom.document, null, 2);
  } catch {
    return;
  }
  triggerBlobDownload(
    json,
    'application/json',
    `${toSafeFileName(selectedImage.label)}.${sbom.format}.sbom.json`,
  );
}

function triggerBlobDownload(content: string, mimeType: string, filename: string): void {
  const runtimeDocument = globalThis.document;
  const createObjectUrl = globalThis.URL?.createObjectURL;
  const revokeObjectUrl = globalThis.URL?.revokeObjectURL;
  if (
    !runtimeDocument?.body ||
    typeof createObjectUrl !== 'function' ||
    typeof revokeObjectUrl !== 'function'
  ) {
    return;
  }
  const blob = new Blob([content], { type: mimeType });
  const objectUrl = createObjectUrl(blob);
  const link = runtimeDocument.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  runtimeDocument.body.appendChild(link);
  try {
    link.click();
  } finally {
    runtimeDocument.body.removeChild(link);
    revokeObjectUrl(objectUrl);
  }
}

function useSbomRequest(
  selectedImageContainerId: Readonly<Ref<string | undefined>>,
  sbomEnabled: Readonly<Ref<boolean>>,
) {
  const t = i18n.global.t;
  const selectedSbomFormat = ref<SbomFormat>('spdx-json');
  const detailSbomResult = ref<SbomResult>(null);
  const detailSbomLoading = ref(false);
  const detailSbomError = ref<string | null>(null);
  const showSbomDocument = ref(false);
  let requestId = 0;

  function resetDetailSbomState() {
    requestId += 1;
    showSbomDocument.value = false;
    detailSbomResult.value = null;
    detailSbomError.value = null;
    detailSbomLoading.value = false;
  }

  async function loadDetailSbom() {
    if (!sbomEnabled.value) {
      return;
    }
    const currentRequest = ++requestId;
    const containerId = selectedImageContainerId.value;
    if (!containerId) {
      resetDetailSbomState();
      detailSbomError.value = t('containerComponents.sbomDetail.noContainerId');
      return;
    }

    detailSbomLoading.value = true;
    detailSbomError.value = null;
    try {
      const result = await getContainerSbom(containerId, selectedSbomFormat.value);
      if (currentRequest === requestId) {
        detailSbomResult.value = result;
      }
    } catch (caught: unknown) {
      if (currentRequest === requestId) {
        detailSbomResult.value = null;
        detailSbomError.value = errorMessage(
          caught,
          t('containerComponents.sbomDetail.loadFailed'),
        );
      }
    } finally {
      if (currentRequest === requestId) {
        detailSbomLoading.value = false;
      }
    }
  }

  return {
    selectedSbomFormat,
    detailSbomResult,
    detailSbomLoading,
    detailSbomError,
    showSbomDocument,
    resetDetailSbomState,
    loadDetailSbom,
  };
}

export function useSbomDetail({ containerIdsByImage, sbomEnabled }: UseSbomDetailOptions) {
  const selectedImage = ref<ImageSummaryWithVulns | null>(null);
  const detailOpen = ref(false);
  const selectedImageContainerId = computed(() =>
    resolveSelectedImageContainerId(selectedImage.value, containerIdsByImage.value),
  );

  const selectedImageVulns = computed(() => sortSelectedImageVulns(selectedImage.value));

  const {
    selectedSbomFormat,
    detailSbomResult,
    detailSbomLoading,
    detailSbomError,
    showSbomDocument,
    resetDetailSbomState,
    loadDetailSbom,
  } = useSbomRequest(selectedImageContainerId, sbomEnabled);
  const matchingSbom = computed(() =>
    getMatchingSbom(detailSbomResult.value, selectedSbomFormat.value),
  );
  const detailSbomDocument = computed(() => matchingSbom.value?.document);
  const detailSbomGeneratedAt = computed(() => matchingSbom.value?.generatedAt);
  const detailSbomComponentCount = computed(() => getSbomComponentCount(detailSbomDocument.value));
  const detailSbomDocumentJson = computed(() =>
    toSbomDocumentJson(showSbomDocument.value, detailSbomDocument.value),
  );

  function downloadDetailSbom() {
    if (!sbomEnabled.value) {
      return;
    }
    downloadSbomDocument(matchingSbom.value, selectedImage.value);
  }

  watch(
    sbomEnabled,
    (enabled) => {
      if (!enabled) {
        resetDetailSbomState();
      } else if (detailOpen.value) {
        void loadDetailSbom();
      }
    },
    { flush: 'sync' },
  );

  const selectedVulnExportFormat = ref<VulnExportFormat>('csv');

  function downloadVulnReport() {
    if (!selectedImage.value) {
      return;
    }
    const vulns = selectedImageVulns.value;
    if (vulns.length === 0) {
      return;
    }
    const format = selectedVulnExportFormat.value;
    const content = format === 'csv' ? vulnReportToCsv(vulns) : vulnReportToJson(vulns);
    const mimeType = format === 'csv' ? 'text/csv' : 'application/json';
    const ext = format === 'csv' ? 'csv' : 'json';
    triggerBlobDownload(
      content,
      mimeType,
      `${toSafeFileName(selectedImage.value.label)}.vulnerabilities.${ext}`,
    );
  }

  function openDetail(summary: ImageSummaryWithVulns) {
    selectedImage.value = summary;
    detailOpen.value = true;
    resetDetailSbomState();
    void loadDetailSbom();
  }

  function handleDetailOpenChange(open: boolean) {
    detailOpen.value = open;
    if (!open) {
      selectedImage.value = null;
      resetDetailSbomState();
    }
  }

  return {
    selectedImage,
    detailOpen,
    selectedSbomFormat,
    selectedVulnExportFormat,
    detailSbomResult,
    detailSbomLoading,
    detailSbomError,
    showSbomDocument,
    selectedImageVulns,
    detailSbomDocument,
    detailSbomGeneratedAt,
    detailSbomComponentCount,
    detailSbomDocumentJson,
    loadDetailSbom,
    downloadDetailSbom,
    downloadVulnReport,
    openDetail,
    handleDetailOpenChange,
  };
}
