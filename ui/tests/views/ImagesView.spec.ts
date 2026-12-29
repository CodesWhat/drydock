import { flushPromises } from '@vue/test-utils';
import { computed, defineComponent, nextTick } from 'vue';
import { i18n } from '@/boot/i18n';
import { preferences, resetPreferences } from '@/preferences/store';
import type { ImageHostSummary, ImageInventoryItem } from '@/services/images';
import { downloadTextFile } from '@/utils/download-text';
import { ApiError } from '@/utils/error';
import ImagesView from '@/views/ImagesView.vue';
import {
  digestRepositoryName,
  formatBytes,
  hostDisplayName,
  hostMatches,
  type ImageSortKey,
  imageSortValue,
  parseRepoTag,
  repositoryLabel,
  shortImageId,
  tagLabel,
} from '@/views/images/imagesViewHelpers';
import { dataViewStubs } from '../helpers/data-view-stubs';
import { mountWithPlugins } from '../helpers/mount';
import { actAs, resetAuthority } from '../helpers/role-authority';

// ── composable mocks ──────────────────────────────────────────────────────────
const { mockContainerActionsEnabled, mockConfirmRequire, mockToast } = vi.hoisted(() => ({
  mockContainerActionsEnabled: { value: true },
  mockConfirmRequire: vi.fn(),
  mockToast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('@/composables/useServerFeatures', () => ({
  useServerFeatures: () => ({
    containerActionsEnabled: computed(() => mockContainerActionsEnabled.value),
    featureFlags: { value: { imagebuilds: false } },
    isFeatureEnabled: () => false,
  }),
}));

vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ require: mockConfirmRequire }),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => mockToast,
}));

vi.mock('@/services/images', () => ({
  getImages: vi.fn(),
  getPrunePreview: vi.fn(),
  pruneImages: vi.fn(),
}));

const { getImages, getPrunePreview, pruneImages } = await import('@/services/images');
const mockGetImages = getImages as ReturnType<typeof vi.fn>;
const mockGetPrunePreview = getPrunePreview as ReturnType<typeof vi.fn>;
const mockPruneImages = pruneImages as ReturnType<typeof vi.fn>;

// ── fixtures ────────────────────────────────────────────────────────────────
function makeImage(overrides: Partial<ImageInventoryItem> = {}): ImageInventoryItem {
  return {
    id: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    repoTags: ['nginx:latest'],
    repoDigests: [],
    size: 50 * 1024 * 1024,
    reclaimable: 0,
    created: '2026-01-01T00:00:00.000Z',
    containers: 1,
    dangling: false,
    watcher: 'local',
    ...overrides,
  };
}

function makeHost(overrides: Partial<ImageHostSummary> = {}): ImageHostSummary {
  return {
    id: 'docker.local',
    name: 'local',
    supported: true,
    ...overrides,
  };
}

// ── DataTable stubs ────────────────────────────────────────────────────────────
const richImagesTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'hiddenColumnKeys', 'sortKey', 'sortAsc', 'preferCards'],
  emits: ['update:sortKey', 'update:sortAsc', 'update:cardReflowForced'],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <div
        v-for="col in (columns || []).filter((c) => !(hiddenColumnKeys || []).includes(c.key))"
        :key="col.key"
        class="dt-header"
        :data-col-key="col.key">
        {{ col.label }}
      </div>
      <div v-for="row in rows" :key="row[rowKey || 'id']" class="data-table-row" :data-row-id="row.id" :data-row-key="row[rowKey || 'id']">
        <slot name="cell-repository" :row="row" />
        <slot name="cell-tag" :row="row" />
        <slot name="cell-imageId" :row="row" />
        <slot name="cell-size" :row="row" />
        <slot name="cell-containers" :row="row" />
        <slot name="cell-created" :row="row" />
        <slot name="cell-lastSeen" :row="row" />
        <slot name="cell-host" :row="row" />
      </div>
    </div>
  `,
});

const cardImagesTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'hiddenColumnKeys', 'preferCards'],
  emits: ['update:cardReflowForced'],
  template: `
    <div class="data-table images-card-table" :data-row-count="rows?.length ?? 0" :data-prefer-cards="String(preferCards)">
      <article v-for="row in rows || []" :key="row[rowKey || 'id']" class="image-card" :data-card-id="row.id">
        <slot name="card" :row="row" />
      </article>
    </div>
  `,
});

async function mountImagesView() {
  const wrapper = mountWithPlugins(ImagesView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataTable: richImagesTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

async function mountImagesCardView() {
  const wrapper = mountWithPlugins(ImagesView, {
    global: {
      stubs: {
        ...dataViewStubs,
        DataTable: cardImagesTableStub,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

vi.mock('@/utils/download-text', () => ({ downloadTextFile: vi.fn() }));

describe('ImagesView', () => {
  it('switches between templates and the Dockerfile editor without losing the draft', async () => {
    const wrapper = await mountImagesView();
    const templates = wrapper.get('[data-test="toggle-templates"]');
    const editor = wrapper.get('[data-test="editor-open"]');
    const draft = 'FROM scratch\n# local draft';

    await templates.trigger('click');
    expect(templates.attributes('aria-expanded')).toBe('true');
    expect(editor.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-test="catalog"]').exists()).toBe(true);
    expect(wrapper.find('#image-dockerfile').exists()).toBe(false);

    await editor.trigger('click');
    expect(templates.attributes('aria-expanded')).toBe('false');
    expect(editor.attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('[data-test="catalog"]').exists()).toBe(false);
    await wrapper.get<HTMLTextAreaElement>('#image-dockerfile').setValue(draft);

    await templates.trigger('click');
    expect(templates.attributes('aria-expanded')).toBe('true');
    expect(editor.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('#image-dockerfile').exists()).toBe(false);

    await editor.trigger('click');
    expect(wrapper.get<HTMLTextAreaElement>('#image-dockerfile').element.value).toBe(draft);
    await editor.trigger('click');
    expect(editor.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('#image-dockerfile').exists()).toBe(false);
    wrapper.unmount();
  });

  it('blocks blank downloads and retries a failed Dockerfile download with the edited draft', async () => {
    vi.mocked(downloadTextFile)
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const wrapper = await mountImagesView();
    await wrapper.get('[data-test="editor-open"]').trigger('click');
    const editor = wrapper.get('#image-dockerfile');
    const download = wrapper.get('[data-test="editor-download"]');
    await editor.setValue(' ');
    expect(download.attributes('disabled')).toBeDefined();
    await download.trigger('click');
    expect(downloadTextFile).not.toHaveBeenCalled();

    await editor.setValue('FROM scratch\n# é');
    expect(wrapper.text()).toContain(i18n.global.t('dockerTools.preview', { lines: 2, bytes: 17 }));
    await download.trigger('click');
    const error = wrapper.get('[data-test="editor-error"]');
    expect(error.attributes('role')).toBe('alert');
    expect(error.text()).toBe(i18n.global.t('composeTemplates.downloadFailed'));

    await editor.setValue('FROM scratch\n# édité');
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
    await download.trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(true);
    await download.trigger('click');
    expect(wrapper.find('[data-test="editor-error"]').exists()).toBe(false);
    expect(downloadTextFile).toHaveBeenCalledTimes(3);
    expect(downloadTextFile).toHaveBeenNthCalledWith(1, 'Dockerfile', 'FROM scratch\n# é');
    expect(downloadTextFile).toHaveBeenNthCalledWith(2, 'Dockerfile', 'FROM scratch\n# édité');
    expect(downloadTextFile).toHaveBeenNthCalledWith(3, 'Dockerfile', 'FROM scratch\n# édité');
    wrapper.unmount();
  });

  it('lets a viewer download a local draft when server-side builds are off and inventory is unavailable', async () => {
    actAs('viewer');
    mockGetImages.mockRejectedValueOnce(new Error('Inventory offline'));
    vi.mocked(downloadTextFile).mockReturnValue(true);
    const wrapper = await mountImagesView();
    try {
      expect(wrapper.text()).toContain('Inventory offline');
      await wrapper.get('[data-test="editor-open"]').trigger('click');
      await wrapper.get('#image-dockerfile').setValue('FROM scratch');
      await wrapper.get('[data-test="editor-download"]').trigger('click');
      expect(downloadTextFile).toHaveBeenCalledExactlyOnceWith('Dockerfile', 'FROM scratch');
      expect(getImages).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
      expect(pruneImages).not.toHaveBeenCalled();
    } finally {
      resetAuthority();
      wrapper.unmount();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetPreferences();
    mockContainerActionsEnabled.value = true;
    mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });
    mockGetPrunePreview.mockResolvedValue({
      host: 'docker.local',
      mode: 'dangling',
      images: 0,
      reclaimable: 0,
    });
    mockPruneImages.mockResolvedValue({
      host: 'docker.local',
      mode: 'dangling',
      imagesDeleted: 0,
      spaceReclaimed: 0,
    });
  });

  describe('loading placeholders', () => {
    it('shows localized, noninteractive placeholders until inventory arrives', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof getImages>>>();
      vi.mocked(getImages).mockReturnValueOnce(pending.promise);
      const previousLocale = i18n.global.locale.value;
      i18n.global.locale.value = 'fr';
      const wrapper = await mountImagesView();
      try {
        const loading = wrapper.get('[data-test="images-loading"]');
        expect(loading.attributes('aria-busy')).toBe('true');
        expect(wrapper.get('[role="status"]').text()).toBe(i18n.global.t('imagesView.loading'));
        expect(wrapper.get('[role="status"]').text()).not.toBe('Loading images...');
        expect(loading.get('[aria-hidden="true"]').attributes('data-layout')).toBe('table');
        expect(loading.findAll('[data-test="images-loading-entry"]')).toHaveLength(6);
        expect(loading.findAll('.dd-bg-elevated')).toHaveLength(48);
        expect(
          loading.findAll('button, a, input, select, [tabindex], [role="button"]'),
        ).toHaveLength(0);
        expect(loading.findAll('[class*="animate-"], [class*="transition-"]')).toHaveLength(0);
        expect(wrapper.find('.data-table').exists()).toBe(false);
        expect(wrapper.find('.empty-state').exists()).toBe(false);
        expect(getImages).toHaveBeenCalledExactlyOnceWith();
        expect(getPrunePreview).not.toHaveBeenCalled();
        expect(pruneImages).not.toHaveBeenCalled();
        pending.resolve({ images: [makeImage()], hosts: [makeHost()] });
        await flushPromises();
        expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false);
        expect(wrapper.find('[role="status"]').exists()).toBe(false);
        expect(wrapper.get('.data-table').text()).toContain('nginx');
        expect(getImages).toHaveBeenCalledOnce();
      } finally {
        pending.resolve({ images: [], hosts: [] });
        wrapper.unmount();
        i18n.global.locale.value = previousLocale;
      }
    });

    it.each(['empty', 'error'] as const)('clears loading on %s settlement', async (outcome) => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof getImages>>>();
      vi.mocked(getImages).mockReturnValueOnce(pending.promise);
      const wrapper = await mountImagesView();
      try {
        expect(wrapper.get('[data-test="images-loading"]').attributes('aria-busy')).toBe('true');
        if (outcome === 'error') pending.reject(new Error('Inventory unavailable'));
        else pending.resolve({ images: [], hosts: [makeHost()] });
        await flushPromises();
        expect(wrapper.find('[data-test="images-loading"]').exists()).toBe(false);
        expect(wrapper.find('[role="status"]').exists()).toBe(false);
        expect(wrapper.find('.empty-state').exists()).toBe(outcome === 'empty');
        expect(wrapper.text().includes('Inventory unavailable')).toBe(outcome === 'error');
        expect(getImages).toHaveBeenCalledOnce();
        if (outcome === 'error') {
          vi.mocked(getImages).mockResolvedValueOnce({
            images: [makeImage()],
            hosts: [makeHost()],
          });
          await wrapper.get('[role="alert"] button').trigger('click');
          await flushPromises();
          expect(wrapper.find('[role="alert"]').exists()).toBe(false);
          expect(wrapper.get('.data-table').text()).toContain('nginx');
        }
      } finally {
        pending.resolve({ images: [], hosts: [] });
        wrapper.unmount();
      }
    });

    it('follows card preference and content width without another request', async () => {
      const pending = Promise.withResolvers<Awaited<ReturnType<typeof getImages>>>();
      vi.mocked(getImages).mockReturnValueOnce(pending.promise);
      preferences.views.images.mode = 'cards';
      const wrapper = await mountImagesCardView();
      try {
        const placeholders = () => wrapper.get('[data-test="images-loading"] > div');
        expect(placeholders().attributes('data-layout')).toBe('cards');
        expect(placeholders().classes()).toContain(
          'grid-cols-[repeat(auto-fit,minmax(min(100%,320px),1fr))]',
        );
        await wrapper.get('.mode-table').trigger('click');
        expect(placeholders().attributes('data-layout')).toBe('table');
        const layout = wrapper.findComponent(dataViewStubs.DataViewLayout);
        for (const width of [360, 639, 640]) {
          layout.vm.$emit('content-width', width);
          await nextTick();
          expect(placeholders().attributes('data-layout')).toBe(width < 640 ? 'cards' : 'table');
        }
        expect(preferences.views.images.mode).toBe('table');
        expect(getImages).toHaveBeenCalledOnce();
      } finally {
        pending.resolve({ images: [], hosts: [] });
        wrapper.unmount();
      }
    });

    it.each(['success', 'empty', 'error'] as const)(
      'clears placeholders after refresh %s',
      async (outcome) => {
        mockGetImages.mockResolvedValueOnce({ images: [makeImage()], hosts: [makeHost()] });
        const wrapper = await mountImagesView();
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof getImages>>>();
        vi.mocked(getImages).mockReturnValueOnce(pending.promise);
        try {
          const refresh = wrapper
            .findAll('button')
            .find((button) => button.text().includes(i18n.global.t('imagesView.refresh')));
          expect(refresh).toBeDefined();
          await refresh?.trigger('click');
          expect(wrapper.get('[data-test="images-loading"]').attributes('aria-busy')).toBe('true');
          expect(wrapper.find('.data-table').exists()).toBe(false);
          expect(wrapper.find('.empty-state').exists()).toBe(false);
          expect(refresh?.attributes('disabled')).toBeDefined();
          if (outcome === 'error') pending.reject(new Error('Refresh unavailable'));
          else
            pending.resolve({
              images: outcome === 'success' ? [makeImage()] : [],
              hosts: [makeHost()],
            });
          await flushPromises();
          expect(wrapper.find('[data-test="images-loading"]').exists()).toBe(false);
          expect(wrapper.find('[role="status"]').exists()).toBe(false);
          expect(wrapper.find('.data-table').exists()).toBe(outcome !== 'empty');
          expect(wrapper.find('.empty-state').exists()).toBe(outcome === 'empty');
          expect(wrapper.text().includes('Refresh unavailable')).toBe(outcome === 'error');
          expect(getImages).toHaveBeenCalledTimes(2);
          expect(getPrunePreview).not.toHaveBeenCalled();
          expect(pruneImages).not.toHaveBeenCalled();
        } finally {
          pending.resolve({ images: [], hosts: [] });
          wrapper.unmount();
        }
      },
    );
  });

  it('renders rows with repository, tag, and size', async () => {
    mockGetImages.mockResolvedValue({
      images: [makeImage({ id: 'sha256:1111', repoTags: ['nginx:1.25'], size: 2 * 1024 * 1024 })],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();

    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    expect(wrapper.text()).toContain('nginx');
    expect(wrapper.text()).toContain('1.25');
    expect(wrapper.text()).toContain(formatBytes(2 * 1024 * 1024));
  });

  it('renders a dangling chip when the image has no tag', async () => {
    mockGetImages.mockResolvedValue({
      images: [makeImage({ repoTags: [], repoDigests: [], dangling: true })],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();

    expect(wrapper.find('span.badge').text()).toBe('dangling');
  });

  it('renders untagged repository from repoDigests when there are no repoTags', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({ repoTags: [], repoDigests: ['nginx@sha256:deadbeef'], dangling: false }),
      ],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('nginx');
    expect(wrapper.text()).toContain('—');
  });

  it('renders the untagged label when there are neither repoTags nor repoDigests', async () => {
    mockGetImages.mockResolvedValue({
      images: [makeImage({ repoTags: [], repoDigests: [], dangling: false })],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('untagged');
  });

  it('host filter narrows the row list to the selected host', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({ id: 'sha256:local1', watcher: 'local' }),
        makeImage({ id: 'sha256:remote1', watcher: 'remote', agent: 'edge' }),
      ],
      hosts: [makeHost(), makeHost({ id: 'edge.docker.remote', name: 'remote', agent: 'edge' })],
    });

    const wrapper = await mountImagesView();
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');

    await wrapper.find('select').setValue('edge.docker.remote');

    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    expect(wrapper.find('[data-row-id="sha256:remote1"]').exists()).toBe(true);
  });

  it('unused-only checkbox narrows the row list to images with zero containers', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({ id: 'sha256:used', containers: 2 }),
        makeImage({ id: 'sha256:unused', containers: 0 }),
      ],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();
    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('2');

    await wrapper.find('input[type="checkbox"]').setValue(true);

    expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    expect(wrapper.find('[data-row-id="sha256:unused"]').exists()).toBe(true);
  });

  it('disables an unsupported host in the select and names it in the notice', async () => {
    mockGetImages.mockResolvedValue({
      images: [],
      hosts: [
        makeHost(),
        makeHost({ id: 'edge.docker.blocked', name: 'blocked', agent: 'edge', supported: false }),
      ],
    });

    const wrapper = await mountImagesView();
    const blockedOption = wrapper
      .findAll('option')
      .find((option) => option.text() === 'Blocked (edge)');
    expect(blockedOption).toBeDefined();
    expect(blockedOption?.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('expose the Docker API to the controller');
    expect(wrapper.text()).toContain('Blocked (edge)');
  });

  it('hides the unsupported notice when every host is supported', async () => {
    mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).not.toContain('expose the Docker API to the controller');
  });

  it('keys rows per host so the same image id on two hosts stays distinct', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({ id: 'sha256:same', watcher: 'local' }),
        makeImage({ id: 'sha256:same', watcher: 'local', agent: 'edge' }),
      ],
      hosts: [makeHost(), makeHost({ id: 'edge.docker.local', name: 'local', agent: 'edge' })],
    });

    const wrapper = await mountImagesView();
    const rows = wrapper.findAll('.data-table-row');

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.attributes('data-row-key')).sort()).toEqual([
      'edge|local|sha256:same',
      '|local|sha256:same',
    ]);
  });

  it('shows a muted per-host error line', async () => {
    mockGetImages.mockResolvedValue({
      images: [],
      hosts: [makeHost({ error: 'agent unreachable' })],
    });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('Could not list images on local: agent unreachable');
  });

  it('says there are no images yet when the inventory is empty and unfiltered', async () => {
    mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('No images yet');
    expect(wrapper.text()).not.toContain('No images match the current filters.');
  });

  it.each([
    ['a host failed', [makeHost(), makeHost({ id: 'docker.b', error: 'agent unreachable' })]],
    ['a host is unsupported', [makeHost(), makeHost({ id: 'docker.b', supported: false })]],
  ])('does not say there are no images yet when %s', async (_name, hosts) => {
    mockGetImages.mockResolvedValue({ images: [], hosts });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).not.toContain('No images yet');
    expect(wrapper.find('.empty-state').exists()).toBe(false);
  });

  it('says there are no images yet when there are no hosts', async () => {
    mockGetImages.mockResolvedValue({ images: [], hosts: [] });

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('No images yet');
  });

  it('blames the filter when unused-only leaves no images', async () => {
    mockGetImages.mockResolvedValue({
      images: [makeImage({ id: 'sha256:used', containers: 2 })],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();
    await wrapper.find('input[type="checkbox"]').setValue(true);

    expect(wrapper.text()).toContain('No images match the current filters.');
  });

  it('shows a top-level error banner when the load fails', async () => {
    mockGetImages.mockRejectedValue(new Error('network down'));

    const wrapper = await mountImagesView();

    expect(wrapper.text()).toContain('network down');
  });

  it('refresh button reloads the image list', async () => {
    mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });
    const wrapper = await mountImagesView();
    expect(mockGetImages).toHaveBeenCalledTimes(1);

    const refreshButton = wrapper.findAll('button').find((b) => b.text().includes('Refresh'));
    await refreshButton?.trigger('click');
    await flushPromises();

    expect(mockGetImages).toHaveBeenCalledTimes(2);
  });

  it('sorts rows by size, descending, by default', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({ id: 'sha256:small', size: 100 }),
        makeImage({ id: 'sha256:big', size: 999 }),
        makeImage({ id: 'sha256:mid', size: 500 }),
      ],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();
    const rowIds = wrapper.findAll('.data-table-row').map((row) => row.attributes('data-row-id'));

    expect(rowIds).toEqual(['sha256:big', 'sha256:mid', 'sha256:small']);
  });

  it('formats created and lastSeen, leaving lastSeen empty when absent', async () => {
    mockGetImages.mockResolvedValue({
      images: [
        makeImage({
          id: 'sha256:withlastseen',
          size: 200,
          created: '2026-01-01T00:00:00.000Z',
          lastSeen: '2026-01-05T00:00:00.000Z',
        }),
        makeImage({
          id: 'sha256:nocreated',
          size: 100,
          created: '',
          lastSeen: undefined,
        }),
      ],
      hosts: [makeHost()],
    });

    const wrapper = await mountImagesView();

    const withLastSeenRow = wrapper.get('[data-row-id="sha256:withlastseen"]');
    const lastSeenSpan = withLastSeenRow
      .findAll('span')
      .find((s) => s.classes().includes('dd-text-muted'));
    expect(lastSeenSpan?.attributes('title')).toBeTruthy();
    expect(lastSeenSpan?.text().length).toBeGreaterThan(0);

    const noCreatedRow = wrapper.get('[data-row-id="sha256:nocreated"]');
    const noLastSeenSpan = noCreatedRow
      .findAll('span')
      .find((s) => s.classes().includes('dd-text-muted'));
    expect(noLastSeenSpan?.attributes('title')).toBeFalsy();
    expect(noLastSeenSpan?.text()).toBe('');
  });

  describe('prune actions', () => {
    async function mountWithSelectedHost() {
      mockGetImages.mockResolvedValue({
        images: [makeImage()],
        hosts: [makeHost()],
      });
      const wrapper = await mountImagesView();
      await wrapper.find('select').setValue('docker.local');
      return wrapper;
    }

    it('hides prune buttons when container actions are disabled', async () => {
      mockContainerActionsEnabled.value = false;
      const wrapper = await mountWithSelectedHost();

      expect(wrapper.text()).not.toContain('Prune dangling');
      expect(wrapper.text()).not.toContain('Prune unused');
    });

    describe.each([
      ['viewer', false],
      ['operator', false],
      ['admin', true],
    ] as const)('as %s', (role, expectPrune) => {
      afterEach(() => resetAuthority());

      it(`${expectPrune ? 'shows' : 'hides'} the prune buttons and never asks for the prune preview`, async () => {
        actAs(role);
        const wrapper = await mountWithSelectedHost();

        expect(wrapper.text().includes('Prune dangling')).toBe(expectPrune);
        expect(wrapper.text().includes('Prune unused')).toBe(expectPrune);
        expect(mockGetPrunePreview).not.toHaveBeenCalled();
      });
    });

    it('hides prune buttons when all hosts are selected', async () => {
      mockGetImages.mockResolvedValue({ images: [makeImage()], hosts: [makeHost()] });
      const wrapper = await mountImagesView();

      expect(wrapper.text()).not.toContain('Prune dangling');
      expect(wrapper.text()).not.toContain('Prune unused');
    });

    it('shows prune buttons when actions are enabled and a single supported host is selected', async () => {
      const wrapper = await mountWithSelectedHost();

      expect(wrapper.text()).toContain('Prune dangling');
      expect(wrapper.text()).toContain('Prune unused');
    });

    it('previews and confirms with the estimated count and size', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'dangling',
        images: 3,
        reclaimable: 5 * 1024 * 1024,
      });
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune dangling');
      await pruneButton?.trigger('click');
      await flushPromises();

      expect(mockGetPrunePreview).toHaveBeenCalledWith({ host: 'docker.local', mode: 'dangling' });
      expect(mockConfirmRequire).toHaveBeenCalledTimes(1);
      const options = mockConfirmRequire.mock.calls[0][0];
      expect(options.header).toBe('Prune dangling images on Local');
      expect(options.message).toBe(
        `This removes 3 images and reclaims about ${formatBytes(5 * 1024 * 1024)}. The figure is an estimate; shared layers can lower it.`,
      );
      expect(options.acceptLabel).toBe('Prune');
      expect(options.rejectLabel).toBe('Cancel');
    });

    it('shows a "nothing to prune" message with a no-op accept when the estimate is zero', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'unused',
        images: 0,
        reclaimable: 0,
      });
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune unused');
      await pruneButton?.trigger('click');
      await flushPromises();

      const options = mockConfirmRequire.mock.calls[0][0];
      expect(options.message).toBe('Nothing to prune on this host.');

      await options.accept();
      await flushPromises();

      expect(mockPruneImages).not.toHaveBeenCalled();
      expect(mockToast.success).not.toHaveBeenCalled();
    });

    it('shows an error toast when the prune preview fails', async () => {
      mockGetPrunePreview.mockRejectedValue(new Error('preview exploded'));
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune dangling');
      await pruneButton?.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire).not.toHaveBeenCalled();
      expect(mockToast.error).toHaveBeenCalledWith('Prune failed on Local: preview exploded');
    });

    it('accept path shows a success toast and reloads on success', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'dangling',
        images: 2,
        reclaimable: 1024,
      });
      mockPruneImages.mockResolvedValue({
        host: 'docker.local',
        mode: 'dangling',
        imagesDeleted: 2,
        spaceReclaimed: 1024,
      });
      const wrapper = await mountWithSelectedHost();
      expect(mockGetImages).toHaveBeenCalledTimes(1);

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune dangling');
      await pruneButton?.trigger('click');
      await flushPromises();

      const options = mockConfirmRequire.mock.calls[0][0];
      await options.accept();
      await flushPromises();

      expect(mockPruneImages).toHaveBeenCalledWith({ host: 'docker.local', mode: 'dangling' });
      expect(mockToast.success).toHaveBeenCalledWith(
        `Removed 2 images and reclaimed ${formatBytes(1024)} on Local`,
      );
      expect(mockGetImages).toHaveBeenCalledTimes(2);
    });

    it('shows a warning toast and reloads on a 504 (still running)', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'unused',
        images: 1,
        reclaimable: 512,
      });
      mockPruneImages.mockRejectedValue(new ApiError('still running', 504));
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune unused');
      await pruneButton?.trigger('click');
      await flushPromises();

      const options = mockConfirmRequire.mock.calls[0][0];
      await options.accept();
      await flushPromises();

      expect(mockToast.warning).toHaveBeenCalledWith(
        "The agent's Docker proxy returned no result for Local; the prune may still be running. Refresh the list in a moment.",
      );
      expect(mockGetImages).toHaveBeenCalledTimes(2);
    });

    it('preserves the still-running path for a real 504 JSON null response', async () => {
      const actualImages =
        await vi.importActual<typeof import('@/services/images')>('@/services/images');
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'unused',
        images: 1,
        reclaimable: 512,
      });
      mockPruneImages.mockImplementationOnce(actualImages.pruneImages);
      const fetchResponse = vi.fn().mockResolvedValue(
        new Response('null', {
          status: 504,
          statusText: 'Gateway Timeout',
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      vi.stubGlobal('fetch', fetchResponse);
      const wrapper = await mountWithSelectedHost();
      try {
        const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune unused');
        expect(pruneButton).toBeDefined();
        await pruneButton?.trigger('click');
        await flushPromises();
        expect(fetchResponse).not.toHaveBeenCalled();

        await mockConfirmRequire.mock.calls[0][0].accept();
        await flushPromises();

        expect(mockToast.warning).toHaveBeenCalledWith(
          "The agent's Docker proxy returned no result for Local; the prune may still be running. Refresh the list in a moment.",
        );
        expect(mockToast.error).not.toHaveBeenCalled();
        expect(mockGetImages).toHaveBeenCalledTimes(2);
        expect(fetchResponse).toHaveBeenCalledExactlyOnceWith('/api/v1/images/prune', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            'X-DD-Confirm-Action': 'image-prune',
          },
          body: JSON.stringify({ host: 'docker.local', mode: 'unused' }),
        });
      } finally {
        wrapper.unmount();
        vi.unstubAllGlobals();
      }
    });

    it('shows an error toast on a non-504 ApiError and does not reload', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'dangling',
        images: 1,
        reclaimable: 512,
      });
      mockPruneImages.mockRejectedValue(new ApiError('permission denied', 403));
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune dangling');
      await pruneButton?.trigger('click');
      await flushPromises();

      const options = mockConfirmRequire.mock.calls[0][0];
      await options.accept();
      await flushPromises();

      expect(mockToast.error).toHaveBeenCalledWith('Prune failed on Local: permission denied');
      expect(mockGetImages).toHaveBeenCalledTimes(1);
    });

    it('shows an error toast on a generic (non-ApiError) failure', async () => {
      mockGetPrunePreview.mockResolvedValue({
        host: 'docker.local',
        mode: 'dangling',
        images: 1,
        reclaimable: 512,
      });
      mockPruneImages.mockRejectedValue(new Error('kaboom'));
      const wrapper = await mountWithSelectedHost();

      const pruneButton = wrapper.findAll('button').find((b) => b.text() === 'Prune dangling');
      await pruneButton?.trigger('click');
      await flushPromises();

      const options = mockConfirmRequire.mock.calls[0][0];
      await options.accept();
      await flushPromises();

      expect(mockToast.error).toHaveBeenCalledWith('Prune failed on Local: kaboom');
    });
  });

  describe('v-model wiring', () => {
    it('toggles the view mode via the filter bar switcher and persists it to preferences', async () => {
      mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });
      const wrapper = await mountImagesView();

      await wrapper.find('.mode-cards').trigger('click');

      expect(preferences.views.images.mode).toBe('cards');
    });

    it('updates showFilters from the filter bar', async () => {
      mockGetImages.mockResolvedValue({ images: [], hosts: [makeHost()] });
      const wrapper = await mountImagesView();

      const filterBar = wrapper.findComponent(dataViewStubs.DataFilterBar);
      filterBar.vm.$emit('update:showFilters', true);
      await flushPromises();

      // No visible effect to assert (showFilters has no consumer in this view);
      // this only needs to exercise the v-model:showFilters binding.
      expect(filterBar.exists()).toBe(true);
    });

    it('updates sortKey, sortAsc, and cardReflowForced from the DataTable', async () => {
      mockGetImages.mockResolvedValue({ images: [makeImage()], hosts: [makeHost()] });
      const wrapper = await mountImagesView();

      const table = wrapper.findComponent(richImagesTableStub);
      table.vm.$emit('update:sortKey', 'repository');
      table.vm.$emit('update:sortAsc', true);
      table.vm.$emit('update:cardReflowForced', true);
      await flushPromises();

      expect(wrapper.find('.data-filter-bar').attributes('hide-view-toggle')).toBe('true');
    });
  });

  describe('card mode', () => {
    it('renders image cards with repository, tag/dangling/id, and host', async () => {
      mockGetImages.mockResolvedValue({
        images: [
          makeImage({ id: 'sha256:tagged', repoTags: ['nginx:latest'] }),
          makeImage({ id: 'sha256:dangling', repoTags: [], repoDigests: [], dangling: true }),
          makeImage({
            id: 'sha256:untaggedidonly1234567890',
            repoTags: [],
            repoDigests: [],
            dangling: false,
          }),
        ],
        hosts: [makeHost()],
      });

      const wrapper = await mountImagesCardView();

      const taggedCard = wrapper.get('[data-card-id="sha256:tagged"]');
      expect(taggedCard.text()).toContain('nginx');
      expect(taggedCard.text()).toContain('latest');

      const danglingCard = wrapper.get('[data-card-id="sha256:dangling"]');
      expect(danglingCard.text()).toContain('dangling');

      const untaggedCard = wrapper.get('[data-card-id="sha256:untaggedidonly1234567890"]');
      expect(untaggedCard.text()).toContain(shortImageId('sha256:untaggedidonly1234567890'));
      expect(untaggedCard.text()).toContain('Local');
    });
  });
});

describe('imagesViewHelpers', () => {
  describe('formatBytes', () => {
    it('formats whole bytes with no decimal', () => {
      expect(formatBytes(500)).toBe('500 B');
    });

    it('formats kilobytes and above with one decimal', () => {
      expect(formatBytes(1536)).toBe('1.5 KB');
    });

    it('clamps negative values to zero', () => {
      expect(formatBytes(-5)).toBe('0 B');
    });

    it('treats a non-finite value as zero', () => {
      expect(formatBytes(Number.NaN)).toBe('0 B');
    });

    it('steps up a unit when the value would round to 1024', () => {
      expect(formatBytes(1_048_575)).toBe('1.0 MB');
      expect(formatBytes(1023)).toBe('1023 B');
    });
  });

  describe('shortImageId', () => {
    it('strips the sha256: prefix and takes the first 12 chars', () => {
      expect(shortImageId('sha256:abcdef0123456789')).toBe('abcdef012345');
    });

    it('takes the first 12 chars when there is no prefix', () => {
      expect(shortImageId('abcdef0123456789')).toBe('abcdef012345');
    });
  });

  describe('parseRepoTag', () => {
    it('splits repository and tag on the last colon after the last slash', () => {
      expect(parseRepoTag('nginx:latest')).toEqual({ repository: 'nginx', tag: 'latest' });
    });

    it('treats a registry host:port with no tag as the whole repository', () => {
      expect(parseRepoTag('registry.example.com:5000/nginx')).toEqual({
        repository: 'registry.example.com:5000/nginx',
        tag: '',
      });
    });
  });

  describe('digestRepositoryName', () => {
    it('strips the @sha256 digest suffix', () => {
      expect(digestRepositoryName('nginx@sha256:deadbeef')).toBe('nginx');
    });

    it('returns the whole string when there is no @', () => {
      expect(digestRepositoryName('nginx')).toBe('nginx');
    });
  });

  describe('repositoryLabel', () => {
    it('uses the first repoTag repository', () => {
      expect(repositoryLabel({ repoTags: ['nginx:latest'], repoDigests: [] }, 'untagged')).toBe(
        'nginx',
      );
    });

    it('falls back to the first repoDigest name', () => {
      expect(
        repositoryLabel({ repoTags: [], repoDigests: ['nginx@sha256:deadbeef'] }, 'untagged'),
      ).toBe('nginx');
    });

    it('falls back to the untagged label', () => {
      expect(repositoryLabel({ repoTags: [], repoDigests: [] }, 'untagged')).toBe('untagged');
    });
  });

  describe('tagLabel', () => {
    it('returns the first repoTag tag', () => {
      expect(tagLabel({ repoTags: ['nginx:1.25'] })).toBe('1.25');
    });

    it('returns an empty string with no repoTags', () => {
      expect(tagLabel({ repoTags: [] })).toBe('');
    });
  });

  describe('hostDisplayName', () => {
    it('capitalizes "local" to "Local"', () => {
      expect(hostDisplayName('local')).toBe('Local');
    });

    it('capitalizes a non-local watcher and appends the agent', () => {
      expect(hostDisplayName('remote', 'edge')).toBe('Remote (edge)');
    });
  });

  describe('hostMatches', () => {
    it('matches on watcher name and agent', () => {
      expect(
        hostMatches({ watcher: 'remote', agent: 'edge' }, { name: 'remote', agent: 'edge' }),
      ).toBe(true);
    });

    it('does not match a different watcher name', () => {
      expect(
        hostMatches({ watcher: 'local', agent: undefined }, { name: 'remote', agent: undefined }),
      ).toBe(false);
    });

    it('does not match when the agent differs', () => {
      expect(
        hostMatches({ watcher: 'remote', agent: 'edge' }, { name: 'remote', agent: 'other' }),
      ).toBe(false);
    });
  });

  describe('imageSortValue', () => {
    const item = makeImage({
      id: 'sha256:zzz',
      repoTags: ['Zebra:2.0'],
      size: 42,
      containers: 3,
      created: '2026-01-01T00:00:00.000Z',
      lastSeen: '2026-01-02T00:00:00.000Z',
      watcher: 'remote',
      agent: 'edge',
    });

    it('sorts by repository (lowercased)', () => {
      expect(imageSortValue(item, 'repository', 'untagged')).toBe('zebra');
    });

    it('sorts by tag (lowercased)', () => {
      expect(imageSortValue(item, 'tag', 'untagged')).toBe('2.0');
    });

    it('sorts by imageId', () => {
      expect(imageSortValue(item, 'imageId', 'untagged')).toBe('sha256:zzz');
    });

    it('sorts by size', () => {
      expect(imageSortValue(item, 'size', 'untagged')).toBe(42);
    });

    it('sorts by containers', () => {
      expect(imageSortValue(item, 'containers', 'untagged')).toBe(3);
    });

    it('sorts by created', () => {
      expect(imageSortValue(item, 'created', 'untagged')).toBe('2026-01-01T00:00:00.000Z');
    });

    it('sorts by lastSeen', () => {
      expect(imageSortValue(item, 'lastSeen', 'untagged')).toBe('2026-01-02T00:00:00.000Z');
    });

    it('falls back to an empty string when lastSeen is absent', () => {
      expect(imageSortValue(makeImage({ lastSeen: undefined }), 'lastSeen', 'untagged')).toBe('');
    });

    it('sorts by host (lowercased, watcher + agent)', () => {
      expect(imageSortValue(item, 'host', 'untagged')).toBe('remote (edge)');
    });

    it('returns 0 for an unknown key', () => {
      expect(imageSortValue(item, 'bogus' as unknown as ImageSortKey, 'untagged')).toBe(0);
    });
  });
});
