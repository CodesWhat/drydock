import { flushPromises } from '@vue/test-utils';
import { ref } from 'vue';

const mockGetContainerSbom = vi.fn();

vi.mock('@/services/container', () => ({
  getContainerSbom: (...args: any[]) => mockGetContainerSbom(...args),
}));

import { useSbomDetail } from '@/composables/useSbomDetail';
import type { ImageSummaryWithVulns } from '@/composables/useVulnerabilities';
import { vulnReportToCsv, vulnReportToJson } from '@/views/security/securityViewUtils';

function makeSummary(overrides: Partial<ImageSummaryWithVulns> = {}): ImageSummaryWithVulns {
  return {
    image: 'nginx',
    label: 'nginx',
    critical: 1,
    high: 0,
    medium: 0,
    low: 1,
    unknown: 0,
    total: 2,
    fixable: 1,
    vulns: [
      {
        id: 'CVE-LOW',
        severity: 'LOW',
        package: 'zlib',
        version: '1.0.0',
        fixedIn: null,
        image: 'nginx',
        publishedDate: '',
      },
      {
        id: 'CVE-CRIT',
        severity: 'CRITICAL',
        package: 'openssl',
        version: '3.0.0',
        fixedIn: '3.0.11',
        image: 'nginx',
        publishedDate: '',
      },
    ],
    ...overrides,
  };
}

async function readDownloadedBlob(createObjectUrl: ReturnType<typeof vi.fn>) {
  expect(createObjectUrl).toHaveBeenCalledOnce();
  const blob = createObjectUrl.mock.calls[0][0] as Blob;
  expect(blob).toBeInstanceOf(Blob);
  return {
    blob,
    text: await blob.text(),
  };
}

describe('useSbomDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('waits for enablement and discards a pending result when disabled again', async () => {
    const pending = Promise.withResolvers<unknown>();
    const sbomEnabled = ref(false);
    const state = useSbomDetail({
      sbomEnabled,
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    mockGetContainerSbom.mockReturnValueOnce(pending.promise);

    state.openDetail(makeSummary());
    await state.loadDetailSbom();
    state.downloadDetailSbom();
    expect(mockGetContainerSbom).not.toHaveBeenCalled();

    sbomEnabled.value = true;
    expect(mockGetContainerSbom).toHaveBeenCalledExactlyOnceWith('container-1', 'spdx-json');
    expect(state.detailSbomLoading.value).toBe(true);

    sbomEnabled.value = false;
    pending.resolve({ format: 'spdx-json', document: { packages: [{}] } });
    await flushPromises();
    expect(state.detailSbomDocument.value).toBeUndefined();
    expect(state.detailSbomLoading.value).toBe(false);
    expect(state.detailSbomError.value).toBeNull();
    expect(state.detailOpen.value).toBe(true);
  });

  it('ignores a superseded format error and late success after closing', async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    mockGetContainerSbom.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    state.openDetail(makeSummary());
    state.selectedSbomFormat.value = 'cyclonedx-json';
    const refresh = state.loadDetailSbom();
    first.reject(new Error('old format'));
    await flushPromises();
    expect(state.detailSbomError.value).toBeNull();
    expect(state.detailSbomLoading.value).toBe(true);

    state.handleDetailOpenChange(false);
    second.resolve({ format: 'cyclonedx-json', document: { components: [{}] } });
    await refresh;
    expect(state.detailSbomDocument.value).toBeUndefined();
    expect(state.detailSbomLoading.value).toBe(false);
  });

  it('does not request an SBOM when runtime becomes enabled with no image detail open', () => {
    const sbomEnabled = ref(false);
    useSbomDetail({ sbomEnabled, containerIdsByImage: ref({ nginx: ['container-1'] }) });
    sbomEnabled.value = true;
    expect(mockGetContainerSbom).not.toHaveBeenCalled();
  });

  it('propagates the real SBOM API timestamp and opaque document without asserting a schema', async () => {
    const { getContainerSbom } =
      await vi.importActual<typeof import('@/services/container')>('@/services/container');
    const response = {
      generator: 'syft',
      image: 'nginx:1.27',
      generatedAt: '2026-09-10T12:00:00Z',
      format: 'cyclonedx-json',
      document: { bomFormat: 'CycloneDX', components: [{ name: 'nginx' }], extension: ['kept'] },
    };
    const previousFetch = globalThis.fetch;
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify(response), { headers: { 'Content-Type': 'application/json' } }),
      );
    globalThis.fetch = fetchMock;
    onTestFinished(() => {
      globalThis.fetch = previousFetch;
    });
    mockGetContainerSbom.mockImplementationOnce(getContainerSbom);
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.selectedSbomFormat.value = 'cyclonedx-json';
    state.openDetail(makeSummary());
    await vi.waitFor(() => expect(state.detailSbomLoading.value).toBe(false));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/v1/containers/container-1/sbom?format=cyclonedx-json',
      {
        credentials: 'include',
      },
    );
    expect(state.detailSbomResult.value).toEqual(response);
    expect(state.detailSbomGeneratedAt.value).toBe(response.generatedAt);
    expect(state.detailSbomDocument.value).toEqual(response.document);
    expect(state.detailSbomComponentCount.value).toBe(1);
    state.handleDetailOpenChange(false);
    expect(state.detailSbomGeneratedAt.value).toBeUndefined();
    expect(state.detailSbomDocument.value).toBeUndefined();
  });

  it('opens detail and loads sbom for the selected image', async () => {
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: '2026-03-01T00:00:00.000Z',
      format: 'spdx-json',
      document: { spdxVersion: 'SPDX-2.3', packages: [{}] },
    });

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    state.openDetail(makeSummary());

    await vi.waitFor(() => {
      expect(mockGetContainerSbom).toHaveBeenCalledWith('container-1', 'spdx-json');
    });

    expect(state.detailOpen.value).toBe(true);
    expect(state.selectedImage.value?.image).toBe('nginx');
    expect(state.detailSbomError.value).toBeNull();
    expect(state.detailSbomDocument.value).toEqual({ spdxVersion: 'SPDX-2.3', packages: [{}] });
    expect(state.detailSbomComponentCount.value).toBe(1);
  });

  it('counts CycloneDX components from the sbom document', async () => {
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: '2026-03-01T00:00:00.000Z',
      format: 'cyclonedx-json',
      document: { bomFormat: 'CycloneDX', components: [{}, {}, {}] },
    });

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    state.selectedSbomFormat.value = 'cyclonedx-json';
    state.openDetail(makeSummary());

    await vi.waitFor(() => {
      expect(mockGetContainerSbom).toHaveBeenCalledWith('container-1', 'cyclonedx-json');
    });

    expect(state.detailSbomDocument.value).toEqual({
      bomFormat: 'CycloneDX',
      components: [{}, {}, {}],
    });
    expect(state.detailSbomComponentCount.value).toBe(3);
  });

  it('returns an undefined component count when sbom document is not an object', async () => {
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: '2026-03-01T00:00:00.000Z',
      format: 'spdx-json',
      document: 'not-an-object',
    });

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    state.openDetail(makeSummary());

    await vi.waitFor(() => {
      expect(mockGetContainerSbom).toHaveBeenCalledWith('container-1', 'spdx-json');
    });

    expect(state.detailSbomDocument.value).toBe('not-an-object');
    expect(state.detailSbomComponentCount.value).toBeUndefined();
  });

  it('sets a helpful error when no container id can be resolved', async () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({}),
    });

    state.openDetail(makeSummary());

    await Promise.resolve();
    expect(mockGetContainerSbom).not.toHaveBeenCalled();
    expect(state.detailSbomError.value).toBe(
      'No container identifier is available for this image.',
    );
    expect(state.detailSbomResult.value).toBeNull();
  });

  it('sets a helpful error when no image is selected and sbom is requested directly', async () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    await state.loadDetailSbom();

    expect(mockGetContainerSbom).not.toHaveBeenCalled();
    expect(state.detailSbomError.value).toBe(
      'No container identifier is available for this image.',
    );
    expect(state.detailSbomResult.value).toBeNull();
  });

  it('sorts selected image vulnerabilities by severity by default', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.selectedImage.value = makeSummary();

    expect(state.selectedImageVulns.value.map((v) => v.id)).toEqual(['CVE-CRIT', 'CVE-LOW']);
  });

  it('returns an empty vulnerability list when no image is selected', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    expect(state.selectedImageVulns.value).toEqual([]);
  });

  it('falls back to unknown severity ordering for unexpected severity values', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.selectedImage.value = makeSummary({
      vulns: [
        {
          id: 'CVE-UNKNOWN',
          severity: 'UNEXPECTED',
          package: 'mystery',
          version: '1.0.0',
          fixedIn: null,
          image: 'nginx',
          publishedDate: '',
        },
        {
          id: 'CVE-HIGH',
          severity: 'HIGH',
          package: 'openssl',
          version: '3.0.0',
          fixedIn: null,
          image: 'nginx',
          publishedDate: '',
        },
      ],
    });

    expect(state.selectedImageVulns.value.map((v) => v.id)).toEqual(['CVE-HIGH', 'CVE-UNKNOWN']);

    state.selectedImage.value = makeSummary({
      vulns: [
        {
          id: 'CVE-HIGH-SECOND',
          severity: 'HIGH',
          package: 'openssl',
          version: '3.0.0',
          fixedIn: null,
          image: 'nginx',
          publishedDate: '',
        },
        {
          id: 'CVE-UNKNOWN-SECOND',
          severity: 'UNEXPECTED',
          package: 'mystery',
          version: '1.0.0',
          fixedIn: null,
          image: 'nginx',
          publishedDate: '',
        },
      ],
    });

    expect(state.selectedImageVulns.value.map((v) => v.id)).toEqual([
      'CVE-HIGH-SECOND',
      'CVE-UNKNOWN-SECOND',
    ]);
  });

  it('reloads sbom using the currently selected format', async () => {
    mockGetContainerSbom
      .mockResolvedValueOnce({
        generatedAt: '2026-03-01T00:00:00.000Z',
        format: 'spdx-json',
        document: { spdxVersion: 'SPDX-2.3', packages: [{}] },
      })
      .mockResolvedValueOnce({
        generatedAt: '2026-03-01T00:00:00.000Z',
        format: 'cyclonedx-json',
        document: { bomFormat: 'CycloneDX', components: [{}, {}] },
      });

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    state.openDetail(makeSummary());

    await vi.waitFor(() => {
      expect(mockGetContainerSbom).toHaveBeenNthCalledWith(1, 'container-1', 'spdx-json');
    });
    expect(state.detailSbomComponentCount.value).toBe(1);

    state.selectedSbomFormat.value = 'cyclonedx-json';
    await state.loadDetailSbom();

    expect(mockGetContainerSbom).toHaveBeenNthCalledWith(2, 'container-1', 'cyclonedx-json');
    expect(state.detailSbomDocument.value).toEqual({
      bomFormat: 'CycloneDX',
      components: [{}, {}],
    });
    expect(state.detailSbomComponentCount.value).toBe(2);
  });

  it('surfaces load errors when sbom retrieval fails', async () => {
    mockGetContainerSbom.mockRejectedValue(new Error('network down'));

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });

    state.openDetail(makeSummary());
    await vi.waitFor(() => {
      expect(state.detailSbomLoading.value).toBe(false);
    });

    expect(state.detailSbomResult.value).toBeNull();
    expect(state.detailSbomError.value).toBe('network down');
  });

  it('hides the previous format until the matching SBOM is ready to preview and download', async () => {
    const pending = Promise.withResolvers<unknown>();
    const spdxDocument = { spdxVersion: 'SPDX-2.3', packages: [{}] };
    const cyclonedxDocument = { bomFormat: 'CycloneDX', components: [{ name: 'nginx' }] };
    mockGetContainerSbom
      .mockResolvedValueOnce({ format: 'spdx-json', document: spdxDocument })
      .mockReturnValueOnce(pending.promise);
    const createObjectUrl = vi.fn(() => 'blob:sbom-document');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: createObjectUrl,
        revokeObjectURL: vi.fn(),
      }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.openDetail(makeSummary());
    await flushPromises();
    state.showSbomDocument.value = true;
    expect(state.detailSbomDocument.value).toEqual(spdxDocument);

    state.selectedSbomFormat.value = 'cyclonedx-json';
    const refresh = state.loadDetailSbom();
    expect(state.detailSbomLoading.value).toBe(true);
    expect(state.detailSbomDocument.value).toBeUndefined();
    expect(state.detailSbomDocumentJson.value).toBe('');
    state.downloadDetailSbom();
    expect(createObjectUrl).not.toHaveBeenCalled();

    pending.resolve({ format: 'cyclonedx-json', document: cyclonedxDocument });
    await refresh;
    expect(JSON.parse(state.detailSbomDocumentJson.value)).toEqual(cyclonedxDocument);
    state.downloadDetailSbom();
    const { text } = await readDownloadedBlob(createObjectUrl);
    expect(JSON.parse(text)).toEqual(cyclonedxDocument);
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe(
      'nginx.cyclonedx-json.sbom.json',
    );
  });

  it('downloads sbom json with a sanitized filename', () => {
    const createObjectUrl = vi.fn().mockReturnValue('blob:sbom-document');
    const revokeObjectUrl = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const appendChildSpy = vi.spyOn(document.body, 'appendChild');
    const removeChildSpy = vi.spyOn(document.body, 'removeChild');
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectUrl,
    });

    try {
      const state = useSbomDetail({
        sbomEnabled: ref(true),
        containerIdsByImage: ref({ nginx: ['container-1'] }),
      });
      state.selectedImage.value = makeSummary({
        image: 'row-key',
        label: 'ghcr.io/org/image:1.2.3',
      });
      state.selectedSbomFormat.value = 'cyclonedx-json';
      state.showSbomDocument.value = true;
      state.detailSbomResult.value = {
        format: 'cyclonedx-json',
        document: {
          bomFormat: 'CycloneDX',
          components: [{ name: 'openssl' }],
        },
      };

      state.downloadDetailSbom();

      expect(createObjectUrl).toHaveBeenCalledOnce();
      expect(appendChildSpy).toHaveBeenCalledOnce();

      const link = appendChildSpy.mock.calls[0][0] as HTMLAnchorElement;
      expect(link.download).toBe('ghcr.io-org-image-1.2.3.cyclonedx-json.sbom.json');
      expect(link.getAttribute('href')).toBe('blob:sbom-document');

      expect(clickSpy).toHaveBeenCalledOnce();
      expect(removeChildSpy).toHaveBeenCalledWith(link);
      expect(revokeObjectUrl).toHaveBeenCalledWith('blob:sbom-document');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  it('does not throw when createObjectURL is unavailable', () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const createElementSpy = vi.spyOn(document, 'createElement');

    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: undefined,
    });

    try {
      const state = useSbomDetail({
        sbomEnabled: ref(true),
        containerIdsByImage: ref({ nginx: ['container-1'] }),
      });
      state.selectedImage.value = makeSummary();
      state.showSbomDocument.value = true;
      state.detailSbomResult.value = {
        format: 'spdx-json',
        document: {
          spdxVersion: 'SPDX-2.3',
          packages: [{ name: 'openssl' }],
        },
      };

      expect(() => state.downloadDetailSbom()).not.toThrow();
      expect(createElementSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
    }
  });

  it('returns early when download is requested without a selected image', () => {
    const createObjectUrl = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });

    try {
      const state = useSbomDetail({
        sbomEnabled: ref(true),
        containerIdsByImage: ref({ nginx: ['container-1'] }),
      });
      state.detailSbomResult.value = {
        format: 'spdx-json',
        document: {
          spdxVersion: 'SPDX-2.3',
          packages: [{ name: 'openssl' }],
        },
      };
      state.showSbomDocument.value = true;

      state.downloadDetailSbom();
      expect(createObjectUrl).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
    }
  });

  it('downloads sbom even when document display toggle is off', () => {
    const createObjectUrl = vi.fn(() => 'blob:test');
    const revokeObjectUrl = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revokeObjectUrl,
    });

    try {
      const state = useSbomDetail({
        sbomEnabled: ref(true),
        containerIdsByImage: ref({ nginx: ['container-1'] }),
      });
      state.selectedImage.value = makeSummary();
      state.showSbomDocument.value = false;
      state.detailSbomResult.value = {
        format: 'spdx-json',
        document: {
          spdxVersion: 'SPDX-2.3',
          packages: [{ name: 'openssl' }],
        },
      };

      state.downloadDetailSbom();
      expect(createObjectUrl).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: originalRevokeObjectURL,
      });
    }
  });

  describe('downloadVulnReport', () => {
    it('returns early when no image is selected', () => {
      const createObjectUrl = vi.fn();
      const originalCreateObjectURL = URL.createObjectURL;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: createObjectUrl,
      });

      try {
        const state = useSbomDetail({
          sbomEnabled: ref(true),
          containerIdsByImage: ref({ nginx: ['container-1'] }),
        });

        state.downloadVulnReport();

        expect(createObjectUrl).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          value: originalCreateObjectURL,
        });
      }
    });

    it('returns early when the selected image has no vulnerabilities', () => {
      const createObjectUrl = vi.fn();
      const originalCreateObjectURL = URL.createObjectURL;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: createObjectUrl,
      });

      try {
        const state = useSbomDetail({
          sbomEnabled: ref(true),
          containerIdsByImage: ref({ nginx: ['container-1'] }),
        });
        state.selectedImage.value = makeSummary({
          vulns: [],
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          total: 0,
          fixable: 0,
        });

        state.downloadVulnReport();

        expect(createObjectUrl).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          value: originalCreateObjectURL,
        });
      }
    });

    it('downloads vulnerabilities as csv by default', async () => {
      const createObjectUrl = vi.fn().mockReturnValue('blob:vulns-csv');
      const revokeObjectUrl = vi.fn();
      const appendChildSpy = vi.spyOn(document.body, 'appendChild');
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const originalCreateObjectURL = URL.createObjectURL;
      const originalRevokeObjectURL = URL.revokeObjectURL;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: createObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: revokeObjectUrl,
      });

      try {
        const state = useSbomDetail({
          sbomEnabled: ref(true),
          containerIdsByImage: ref({ 'ghcr.io/org/image:1.2.3': ['container-1'] }),
        });
        state.selectedImage.value = makeSummary({
          image: 'row-key',
          label: 'ghcr.io/org/image:1.2.3',
        });

        state.downloadVulnReport();

        const { blob, text } = await readDownloadedBlob(createObjectUrl);
        expect(blob.type).toBe('text/csv');
        expect(text).toBe(vulnReportToCsv(state.selectedImageVulns.value));

        const link = appendChildSpy.mock.calls[0][0] as HTMLAnchorElement;
        expect(link.download).toBe('ghcr.io-org-image-1.2.3.vulnerabilities.csv');
        expect(link.getAttribute('href')).toBe('blob:vulns-csv');
        expect(clickSpy).toHaveBeenCalledOnce();
        expect(revokeObjectUrl).toHaveBeenCalledWith('blob:vulns-csv');
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          value: originalCreateObjectURL,
        });
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          value: originalRevokeObjectURL,
        });
      }
    });

    it('downloads vulnerabilities as json when selected', async () => {
      const createObjectUrl = vi.fn().mockReturnValue('blob:vulns-json');
      const revokeObjectUrl = vi.fn();
      const appendChildSpy = vi.spyOn(document.body, 'appendChild');
      const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const originalCreateObjectURL = URL.createObjectURL;
      const originalRevokeObjectURL = URL.revokeObjectURL;
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: createObjectUrl,
      });
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        value: revokeObjectUrl,
      });

      try {
        const state = useSbomDetail({
          sbomEnabled: ref(true),
          containerIdsByImage: ref({ 'ghcr.io/org/image:1.2.3': ['container-1'] }),
        });
        state.selectedImage.value = makeSummary({
          image: 'row-key',
          label: 'ghcr.io/org/image:1.2.3',
        });
        state.selectedVulnExportFormat.value = 'json';

        state.downloadVulnReport();

        const { blob, text } = await readDownloadedBlob(createObjectUrl);
        expect(blob.type).toBe('application/json');
        expect(text).toBe(vulnReportToJson(state.selectedImageVulns.value));

        const link = appendChildSpy.mock.calls[0][0] as HTMLAnchorElement;
        expect(link.download).toBe('ghcr.io-org-image-1.2.3.vulnerabilities.json');
        expect(link.getAttribute('href')).toBe('blob:vulns-json');
        expect(clickSpy).toHaveBeenCalledOnce();
        expect(revokeObjectUrl).toHaveBeenCalledWith('blob:vulns-json');
      } finally {
        Object.defineProperty(URL, 'createObjectURL', {
          configurable: true,
          value: originalCreateObjectURL,
        });
        Object.defineProperty(URL, 'revokeObjectURL', {
          configurable: true,
          value: originalRevokeObjectURL,
        });
      }
    });
  });

  it('clears selected detail state when panel closes', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.selectedImage.value = makeSummary();
    state.showSbomDocument.value = true;
    state.detailSbomResult.value = { format: 'spdx-json', document: { a: 1 } };
    state.detailSbomError.value = 'bad';

    state.handleDetailOpenChange(false);

    expect(state.detailOpen.value).toBe(false);
    expect(state.selectedImage.value).toBeNull();
    expect(state.showSbomDocument.value).toBe(false);
    expect(state.detailSbomResult.value).toBeNull();
    expect(state.detailSbomError.value).toBeNull();
  });

  it('keeps selected detail state when panel remains open', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.selectedImage.value = makeSummary();
    state.showSbomDocument.value = true;
    state.detailSbomResult.value = { format: 'spdx-json', document: { a: 1 } };
    state.detailSbomError.value = 'bad';

    state.handleDetailOpenChange(true);

    expect(state.detailOpen.value).toBe(true);
    expect(state.selectedImage.value?.image).toBe('nginx');
    expect(state.showSbomDocument.value).toBe(true);
    expect(state.detailSbomResult.value).toEqual({ format: 'spdx-json', document: { a: 1 } });
    expect(state.detailSbomError.value).toBe('bad');
  });

  it('serializes sbom document json only when document display is enabled', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.detailSbomResult.value = { format: 'spdx-json', document: { name: 'nginx' } };

    expect(state.showSbomDocument.value).toBe(false);
    expect(state.detailSbomDocumentJson.value).toBe('');

    state.showSbomDocument.value = true;

    expect(state.detailSbomDocumentJson.value).toBe(`{
  "name": "nginx"
}`);
  });

  it('returns an empty json preview when document serialization throws', () => {
    const state = useSbomDetail({
      sbomEnabled: ref(true),
      containerIdsByImage: ref({ nginx: ['container-1'] }),
    });
    state.showSbomDocument.value = true;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    state.detailSbomResult.value = { format: 'spdx-json', document: circular };

    expect(state.detailSbomDocumentJson.value).toBe('');
  });

  it('does not trigger download when sbom document serialization fails', () => {
    const createObjectUrl = vi.fn();
    const originalCreateObjectURL = URL.createObjectURL;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectUrl,
    });

    try {
      const state = useSbomDetail({
        sbomEnabled: ref(true),
        containerIdsByImage: ref({ nginx: ['container-1'] }),
      });
      state.selectedImage.value = makeSummary();
      state.showSbomDocument.value = true;
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      state.detailSbomResult.value = { format: 'spdx-json', document: circular };

      state.downloadDetailSbom();

      expect(createObjectUrl).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: originalCreateObjectURL,
      });
    }
  });
});
