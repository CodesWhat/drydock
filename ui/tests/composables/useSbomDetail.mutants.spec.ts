import { flushPromises } from '@vue/test-utils';
import { ref } from 'vue';

const mockGetContainerSbom = vi.fn();

vi.mock('@/services/container', () => ({
  getContainerSbom: (...args: unknown[]) => mockGetContainerSbom(...args),
}));

import { useSbomDetail } from '@/composables/useSbomDetail';
import type { ImageSummaryWithVulns } from '@/composables/useVulnerabilities';

function makeSummary(overrides: Partial<ImageSummaryWithVulns> = {}): ImageSummaryWithVulns {
  return {
    image: 'ghcr.io/acme/web',
    label: 'ghcr.io/acme/web',
    critical: 1,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
    total: 1,
    fixable: 1,
    vulns: [
      {
        id: 'CVE-1',
        severity: 'CRITICAL',
        package: 'openssl',
        version: '3.0.0',
        fixedIn: '3.0.11',
        image: 'ghcr.io/acme/web',
        publishedDate: '',
      },
    ],
    ...overrides,
  };
}

function setup() {
  const containerIdsByImage = ref<Record<string, string[]>>({ 'ghcr.io/acme/web': ['c1'] });
  return useSbomDetail({ sbomEnabled: ref(true), containerIdsByImage });
}

const urlDescriptors = {
  createObjectURL: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
  revokeObjectURL: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
};

function setUrlFn(name: 'createObjectURL' | 'revokeObjectURL', value: unknown) {
  Object.defineProperty(URL, name, { value, configurable: true, writable: true });
}

function restoreUrlFns() {
  for (const name of ['createObjectURL', 'revokeObjectURL'] as const) {
    const descriptor = urlDescriptors[name];
    if (descriptor) {
      Object.defineProperty(URL, name, descriptor);
    } else {
      Reflect.deleteProperty(URL, name);
    }
  }
}

describe('useSbomDetail (mutation pins)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetContainerSbom.mockReset();
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: '2026-09-10T12:00:00Z',
      format: 'spdx-json',
      document: { packages: [] },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreUrlFns();
    vi.restoreAllMocks();
  });

  it('starts closed and idle', () => {
    const state = setup();
    expect(state.detailOpen.value).toBe(false);
    expect(state.detailSbomLoading.value).toBe(false);
    expect(state.detailSbomError.value).toBeNull();
    expect(state.selectedImage.value).toBeNull();
  });

  it('reports no component count for a null SBOM document without throwing', async () => {
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: '2026-09-10T12:00:00Z',
      format: 'spdx-json',
      document: null,
    });
    const state = setup();
    state.openDetail(makeSummary());
    await flushPromises();

    expect(state.detailSbomDocument.value).toBeNull();
    expect(state.detailSbomComponentCount.value).toBeUndefined();
    expect(state.detailSbomGeneratedAt.value).toBe('2026-09-10T12:00:00Z');
  });

  it('counts packages first and components second', async () => {
    mockGetContainerSbom.mockResolvedValue({
      generatedAt: 'x',
      format: 'spdx-json',
      document: { packages: [1, 2, 3], components: [1] },
    });
    const state = setup();
    state.openDetail(makeSummary());
    await flushPromises();
    expect(state.detailSbomComponentCount.value).toBe(3);

    mockGetContainerSbom.mockResolvedValue({
      generatedAt: 'x',
      format: 'spdx-json',
      document: { components: [1, 2] },
    });
    await state.loadDetailSbom();
    expect(state.detailSbomComponentCount.value).toBe(2);
  });

  it('shows the localized fallback when the SBOM request rejects with a non-error value', async () => {
    mockGetContainerSbom.mockRejectedValue({ status: 500 });
    const state = setup();
    state.openDetail(makeSummary());
    await flushPromises();

    expect(state.detailSbomError.value).toBe('Failed to load SBOM');
    expect(state.detailSbomResult.value).toBeNull();
    expect(state.detailSbomLoading.value).toBe(false);
  });

  it('downloads the SBOM document as application/json with a sanitized name', async () => {
    const createObjectUrl = vi.fn((_blob: Blob) => 'blob:sbom');
    const revokeObjectUrl = vi.fn();
    setUrlFn('createObjectURL', createObjectUrl);
    setUrlFn('revokeObjectURL', revokeObjectUrl);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const state = setup();
    state.openDetail(makeSummary());
    await flushPromises();

    state.downloadDetailSbom();

    const blob = createObjectUrl.mock.calls[0][0];
    expect(blob.type).toBe('application/json');
    expect(click).toHaveBeenCalledOnce();
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:sbom');
  });

  it('uses text/csv and json mime types for the vulnerability report', () => {
    const createObjectUrl = vi.fn((_blob: Blob) => 'blob:vulns');
    setUrlFn('createObjectURL', createObjectUrl);
    setUrlFn('revokeObjectURL', vi.fn());
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const state = setup();
    state.selectedImage.value = makeSummary();

    state.downloadVulnReport();
    expect(createObjectUrl.mock.calls[0][0].type).toBe('text/csv');

    state.selectedVulnExportFormat.value = 'json';
    state.downloadVulnReport();
    expect(createObjectUrl.mock.calls[1][0].type).toBe('application/json');
  });

  it('does nothing when the URL API is missing entirely', () => {
    vi.stubGlobal('URL', undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const state = setup();
    state.selectedImage.value = makeSummary();

    expect(() => state.downloadVulnReport()).not.toThrow();
    expect(click).not.toHaveBeenCalled();
  });

  it('does nothing when there is no document', () => {
    setUrlFn(
      'createObjectURL',
      vi.fn((_blob: Blob) => 'blob:x'),
    );
    setUrlFn('revokeObjectURL', vi.fn());
    const state = setup();
    state.selectedImage.value = makeSummary();
    vi.stubGlobal('document', undefined);

    expect(() => state.downloadVulnReport()).not.toThrow();
  });

  it('does nothing when revokeObjectURL is unavailable, even if createObjectURL exists', () => {
    const createObjectUrl = vi.fn((_blob: Blob) => 'blob:x');
    setUrlFn('createObjectURL', createObjectUrl);
    setUrlFn('revokeObjectURL', undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const state = setup();
    state.selectedImage.value = makeSummary();

    expect(() => state.downloadVulnReport()).not.toThrow();
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });
});
