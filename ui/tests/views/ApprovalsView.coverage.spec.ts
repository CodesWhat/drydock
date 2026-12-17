import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import type { ApprovalRecord } from '@/services/approval';
import ApprovalsView from '@/views/ApprovalsView.vue';
import { mountWithPlugins } from '../helpers/mount';

const { mockRoute, mockRouter } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown>, path: '/approvals' },
  mockRouter: { replace: vi.fn() },
}));

vi.mock('vue-router', async () => {
  const { reactive } = await import('vue');
  const routeState = reactive(mockRoute);
  return { useRoute: () => routeState, useRouter: () => mockRouter };
});

vi.mock('@/services/approval', () => ({
  listApprovals: vi.fn(),
  getApprovalSummary: vi.fn(),
  getApproval: vi.fn(),
  approveApproval: vi.fn(),
  rejectApproval: vi.fn(),
  deferApproval: vi.fn(),
  bulkDecideApprovals: vi.fn(),
}));
vi.mock('@/services/container', () => ({ getContainerReleaseNotes: vi.fn() }));

const mockToast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.mock('@/composables/useToast', () => ({ useToast: () => mockToast }));
const mockConfirmRequire = vi.fn();
vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ require: mockConfirmRequire }),
}));
vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: { value: 'manual' } }),
}));

import { bulkDecideApprovals, getApprovalSummary, listApprovals } from '@/services/approval';

function makeApproval(id: string): ApprovalRecord {
  return {
    schemaVersion: 1,
    id,
    containerId: `container-${id}`,
    containerIdentityKey: `docker.local/${id}`,
    containerName: `app-${id}`,
    watcher: 'local',
    image: 'ghcr.io/example/app',
    fromRef: '1.0.0',
    toRef: '1.1.0',
    candidateRef: '1.1.0',
    updateKind: 'tag',
    semverDiff: 'minor',
    createdAt: '2026-08-29T09:00:00.000Z',
    createdAtMs: 1_756_461_600_000,
    decision: 'pending',
  };
}

const DataTableStub = defineComponent({
  props: ['columns', 'rows', 'rowKey', 'fullWidthRow', 'rowClass'],
  template: `
    <div class="data-table">
      <div class="data-table-header"><slot name="header-select" /></div>
      <template v-for="row in rows" :key="typeof rowKey === 'function' ? rowKey(row) : row[rowKey]">
        <div class="data-table-row" :data-row-id="row.id">
          <slot name="cell-select" :row="row" />
        </div>
      </template>
    </div>
  `,
});

const stubs: Record<string, unknown> = {
  DataViewLayout: defineComponent({ template: '<div><slot /></div>' }),
  DataTable: DataTableStub,
  AppBadge: defineComponent({ template: '<span><slot /></span>' }),
  AppButton: defineComponent({
    props: ['disabled', 'title'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\', $event)"><slot /></button>',
  }),
  AppIconButton: defineComponent({
    emits: ['click'],
    template: '<button @click="$emit(\'click\', $event)"><slot /></button>',
  }),
  EmptyState: defineComponent({ template: '<div class="empty-state" />' }),
};

const mounted: Array<ReturnType<typeof mountWithPlugins>> = [];

async function mountView() {
  const wrapper = mountWithPlugins(ApprovalsView, { global: { stubs } });
  mounted.push(wrapper);
  await flushPromises();
  return wrapper;
}

describe('ApprovalsView coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRoute.query = {};
    vi.mocked(listApprovals).mockResolvedValue({
      data: [makeApproval('a'), makeApproval('b')],
      total: 2,
      limit: 0,
      offset: 0,
      hasMore: false,
    } as never);
    vi.mocked(getApprovalSummary).mockResolvedValue({
      pending: 2,
      deferred: 0,
      decidedToday: 0,
    } as never);
    vi.mocked(bulkDecideApprovals).mockResolvedValue({ accepted: [], rejected: [] } as never);
  });

  afterEach(() => {
    for (const wrapper of mounted.splice(0)) wrapper.unmount();
    document.body.innerHTML = '';
  });

  it('keeps keydown on a row checkbox from reaching the row', async () => {
    const wrapper = await mountView();
    const rowKeydown = vi.fn();
    wrapper.get('.data-table-row').element.addEventListener('keydown', rowKeydown);

    await wrapper.get('[data-testid="approval-select"]').trigger('keydown', { key: 'Enter' });

    expect(rowKeydown).not.toHaveBeenCalled();
  });

  it('does nothing when the selection was emptied before a bulk reject was confirmed', async () => {
    const wrapper = await mountView();
    const box = wrapper.get('[data-testid="approval-select"]');
    await box.trigger('click');
    await wrapper.get('[data-testid="approval-bulk-reject"]').trigger('click');
    const { accept } = mockConfirmRequire.mock.calls[0][0] as { accept: () => Promise<void> };

    await box.trigger('click');
    await accept();

    expect(bulkDecideApprovals).not.toHaveBeenCalled();
  });
});
