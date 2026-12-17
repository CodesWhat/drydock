import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import {
  deleteOutboxEntry,
  getOutboxEntries,
  type NotificationOutboxEntry,
  retryOutboxEntry,
} from '@/services/notification-outbox';
import NotificationOutboxView from '@/views/NotificationOutboxView.vue';
import { mountWithPlugins } from '../helpers/mount';
import { actAs, resetAuthority } from '../helpers/role-authority';

const { mockRoute, mockRouter } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown> },
  mockRouter: { replace: vi.fn() },
}));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const routeState = reactive(mockRoute);
  mockRouter.replace.mockImplementation((to: { query?: Record<string, unknown> }) => {
    if (!to.query) return;
    for (const key of Object.keys(routeState.query)) delete routeState.query[key];
    Object.assign(routeState.query, to.query);
  });
  return {
    useRoute: () => routeState,
    useRouter: () => mockRouter,
  };
});

vi.mock('@/services/notification-outbox', () => ({
  getOutboxEntries: vi.fn(),
  retryOutboxEntry: vi.fn(),
  deleteOutboxEntry: vi.fn(),
}));

const mockToast = { success: vi.fn(), error: vi.fn() };
vi.mock('@/composables/useToast', () => ({
  useToast: () => mockToast,
}));

const mockGet = getOutboxEntries as ReturnType<typeof vi.fn>;
const mockRetry = retryOutboxEntry as ReturnType<typeof vi.fn>;
const mockDelete = deleteOutboxEntry as ReturnType<typeof vi.fn>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeEntry(overrides: Partial<NotificationOutboxEntry> = {}): NotificationOutboxEntry {
  return {
    id: 'e1',
    eventName: 'update-available',
    triggerId: 'slack.ops',
    attempts: 3,
    maxAttempts: 3,
    nextAttemptAt: '2026-04-29T10:00:00.000Z',
    status: 'dead-letter',
    createdAt: '2026-04-29T09:00:00.000Z',
    payload: {},
    ...overrides,
  };
}

function makeResponse(entries: NotificationOutboxEntry[]) {
  return {
    data: entries,
    total: entries.length,
    counts: { pending: 0, delivered: 0, deadLetter: entries.length },
  };
}

const stubs = {
  DataViewLayout: defineComponent({ template: '<div><slot /></div>' }),
  DataTable: defineComponent({
    props: ['columns', 'rows'],
    template: `
      <div class="data-table">
        <div v-for="row in rows" :key="row.id" class="data-table-row" :data-row-id="row.id">
          <slot name="cell-triggerId" :row="row" />
          <slot name="cell-attempts" :row="row" />
          <slot name="cell-createdAt" :row="row" />
          <slot name="actions" :row="row" />
        </div>
      </div>
    `,
  }),
  AppBadge: defineComponent({
    props: ['tone'],
    template: '<span class="app-badge" :data-tone="tone"><slot /></span>',
  }),
  AppButton: defineComponent({
    props: ['disabled'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\', $event)"><slot /></button>',
  }),
  EmptyState: defineComponent({ template: '<div />' }),
};

async function mountView() {
  const wrapper = mountWithPlugins(NotificationOutboxView, { global: { stubs } });
  await flushPromises();
  return wrapper;
}

function rowButtons(wrapper: Awaited<ReturnType<typeof mountView>>, rowId: string) {
  return wrapper.findAll(`[data-row-id="${rowId}"] button`);
}

describe('NotificationOutboxView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRoute.query = {};
    actAs('admin');
    mockGet.mockResolvedValue(makeResponse([makeEntry()]));
    mockRetry.mockResolvedValue(makeEntry({ status: 'pending' }));
    mockDelete.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetAuthority();
  });

  it('reads the status from the first value of an array query', async () => {
    mockRoute.query = { status: ['pending', 'delivered'] };
    const wrapper = await mountView();
    expect(mockGet).toHaveBeenCalledWith('pending');
    wrapper.unmount();
  });

  it('does not reload when the query changes to the status already shown', async () => {
    const wrapper = await mountView();
    expect(mockGet).toHaveBeenCalledTimes(1);
    mockRouter.replace({ query: { status: 'dead-letter' } });
    await flushPromises();
    expect(mockGet).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('shows an unparseable timestamp as-is and warns while attempts remain', async () => {
    mockGet.mockResolvedValue(
      makeResponse([makeEntry({ createdAt: 'not-a-date', attempts: 1, maxAttempts: 3 })]),
    );
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('not-a-date');
    const attempts = wrapper.findAll('.app-badge').find((badge) => badge.text() === '1 / 3');
    expect(attempts?.attributes('data-tone')).toBe('warning');
    wrapper.unmount();
  });

  it('ignores a discard click on another row while a retry is in flight', async () => {
    mockGet.mockResolvedValue(makeResponse([makeEntry({ id: 'e1' }), makeEntry({ id: 'e2' })]));
    const pending = deferred<NotificationOutboxEntry>();
    mockRetry.mockReturnValue(pending.promise);
    const wrapper = await mountView();
    await rowButtons(wrapper, 'e1')[0].trigger('click');
    await rowButtons(wrapper, 'e2')[1].trigger('click');
    expect(mockRetry).toHaveBeenCalledTimes(1);
    expect(mockDelete).not.toHaveBeenCalled();
    pending.resolve(makeEntry({ status: 'pending' }));
    await flushPromises();
    wrapper.unmount();
  });

  it('ignores a retry click on another row while a discard is in flight', async () => {
    mockGet.mockResolvedValue(makeResponse([makeEntry({ id: 'e1' }), makeEntry({ id: 'e2' })]));
    const pending = deferred<undefined>();
    mockDelete.mockReturnValue(pending.promise);
    const wrapper = await mountView();
    await rowButtons(wrapper, 'e1')[1].trigger('click');
    await rowButtons(wrapper, 'e2')[0].trigger('click');
    expect(mockDelete).toHaveBeenCalledTimes(1);
    expect(mockRetry).not.toHaveBeenCalled();
    pending.resolve(undefined);
    await flushPromises();
    wrapper.unmount();
  });
});
