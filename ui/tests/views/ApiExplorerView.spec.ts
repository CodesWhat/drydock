import { flushPromises } from '@vue/test-utils';
import { getOpenApiDocument } from '@/services/openapi';
import ApiExplorerView from '@/views/ApiExplorerView.vue';
import { mountWithPlugins } from '../helpers/mount';
import { makeOpenApiFixture } from '../helpers/openapi-fixture';

const { mockRoute, mockRouter } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
  mockRouter: { replace: vi.fn() },
}));

vi.mock('vue-router', () => ({
  useRoute: () => mockRoute,
  useRouter: () => mockRouter,
}));

vi.mock('@/services/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/openapi')>()),
  getOpenApiDocument: vi.fn(),
  sendTryItRequest: vi.fn(),
}));

const mockGetDocument = getOpenApiDocument as ReturnType<typeof vi.fn>;

async function mountView() {
  const wrapper = mountWithPlugins(ApiExplorerView);
  await flushPromises();
  return wrapper;
}

function itemKeys(wrapper: Awaited<ReturnType<typeof mountView>>): string[] {
  return wrapper
    .findAll('[data-testid="api-operation-item"]')
    .map((item) => item.attributes('data-operation-key') as string);
}

describe('ApiExplorerView', () => {
  beforeEach(() => {
    mockRoute.query = {};
    mockRouter.replace.mockReset();
    mockGetDocument.mockReset();
    mockGetDocument.mockResolvedValue(makeOpenApiFixture());
  });

  it('shows a loading note, then the operations grouped by tag', async () => {
    const wrapper = mountWithPlugins(ApiExplorerView);
    expect(wrapper.find('[data-testid="api-explorer-loading"]').exists()).toBe(true);
    await flushPromises();

    expect(wrapper.find('[data-testid="api-explorer-loading"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="api-explorer-count"]').text()).toBe('8 of 8 operations');
    expect(wrapper.text()).toContain('Drydock API 1.10.0');
    expect(
      wrapper.findAll('[data-testid="api-operation-group"] h3').map((heading) => heading.text()),
    ).toEqual(['System', 'Containers', 'Realtime', 'Other']);
    expect(wrapper.get('[data-testid="api-explorer-placeholder"]').text()).toContain(
      'Select an operation',
    );
  });

  it('filters by path, summary or operation id and keeps the count honest', async () => {
    const wrapper = await mountView();
    const search = wrapper.get('[data-testid="api-explorer-search"]');

    await search.setValue('events');
    expect(itemKeys(wrapper)).toEqual(['GET /api/v1/events']);
    expect(wrapper.get('[data-testid="api-explorer-count"]').text()).toBe('1 of 8 operations');
    expect(mockRouter.replace).toHaveBeenLastCalledWith({ query: { q: 'events' } });

    await search.setValue('delete a container');
    expect(itemKeys(wrapper)).toEqual(['DELETE /api/v1/containers/{id}']);

    await search.setValue('webhookWatchAll');
    expect(itemKeys(wrapper)).toEqual(['POST /api/v1/webhook/watch', 'POST /api/v1/webhook/watch']);
  });

  it('shows an empty state for no match and clears the search from it', async () => {
    const wrapper = await mountView();

    await wrapper.get('[data-testid="api-explorer-search"]').setValue('zzz-nothing');
    expect(itemKeys(wrapper)).toEqual([]);
    expect(wrapper.text()).toContain('No operations match.');

    await wrapper.get('[data-testid="api-explorer-search"]').setValue('');
    expect(itemKeys(wrapper).length).toBeGreaterThan(0);
    expect(mockRouter.replace).toHaveBeenLastCalledWith({ query: {} });
  });

  it('clears the search from the empty state button', async () => {
    const wrapper = await mountView();
    await wrapper.get('[data-testid="api-explorer-search"]').setValue('zzz-nothing');

    const clear = wrapper.findAll('button').find((button) => button.text().includes('Clear'));
    await clear?.trigger('click');

    expect(
      (wrapper.get('[data-testid="api-explorer-search"]').element as HTMLInputElement).value,
    ).toBe('');
  });

  it('opens an operation on click, with its detail, and remembers it in the URL', async () => {
    const wrapper = await mountView();

    await wrapper.get('[data-operation-key="GET /api/v1/containers/{id}"]').trigger('click');

    expect(wrapper.find('[data-testid="api-explorer-placeholder"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="operation-path"]').text()).toBe('/api/v1/containers/{id}');
    expect(mockRouter.replace).toHaveBeenLastCalledWith({
      query: { op: 'GET /api/v1/containers/{id}' },
    });
    expect(
      wrapper.get('[data-operation-key="GET /api/v1/containers/{id}"]').attributes('aria-current'),
    ).toBe('true');
  });

  it('switches the detail, and its try-it, when another operation is picked', async () => {
    const wrapper = await mountView();

    await wrapper.get('[data-operation-key="GET /api/v1/app"]').trigger('click');
    expect(wrapper.find('[data-testid="try-it-send"]').exists()).toBe(true);

    await wrapper.get('[data-operation-key="POST /api/v1/containers"]').trigger('click');
    expect(wrapper.get('[data-testid="operation-method"]').text()).toBe('POST');
    expect(wrapper.find('[data-testid="try-it-send"]').exists()).toBe(false);
  });

  it('restores the search and the selection from the URL', async () => {
    mockRoute.query = { q: 'containers', op: 'POST /api/v1/containers' };
    const wrapper = await mountView();

    expect(
      (wrapper.get('[data-testid="api-explorer-search"]').element as HTMLInputElement).value,
    ).toBe('containers');
    expect(wrapper.get('[data-testid="operation-method"]').text()).toBe('POST');
  });

  it('reads the first value of a repeated query parameter and ignores a non-string one', async () => {
    mockRoute.query = { q: ['events', 'x'], op: 42 };
    const wrapper = await mountView();

    expect(itemKeys(wrapper)).toEqual(['GET /api/v1/events']);
    expect(wrapper.find('[data-testid="api-explorer-placeholder"]').exists()).toBe(true);
  });

  it('shows the error and offers a refresh when the document does not load', async () => {
    mockGetDocument.mockRejectedValueOnce(new Error('Failed to load the API document (HTTP 500)'));
    const wrapper = await mountView();

    expect(wrapper.get('[data-testid="api-explorer-error"]').text()).toBe(
      'Failed to load the API document (HTTP 500)',
    );
    expect(itemKeys(wrapper)).toEqual([]);

    await wrapper.get('[data-testid="api-explorer-refresh"]').trigger('click');
    await flushPromises();

    expect(wrapper.find('[data-testid="api-explorer-error"]').exists()).toBe(false);
    // 8 operations; the multi-tag webhook operation is listed under each of its two tags.
    expect(itemKeys(wrapper)).toHaveLength(9);
  });

  it('falls back to a generic message for an error with no text', async () => {
    mockGetDocument.mockRejectedValueOnce(undefined);
    const wrapper = await mountView();

    expect(wrapper.get('[data-testid="api-explorer-error"]').text()).toBe(
      'Failed to load the API document',
    );
  });
});
