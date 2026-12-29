import { flushPromises } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { i18n } from '@/boot/i18n';
import type { ApprovalDetailResponse, ApprovalRecord } from '@/services/approval';
import type { ContainerReleaseNotes } from '@/types/container';
import ApprovalsView from '@/views/ApprovalsView.vue';
import { mountWithPlugins } from '../helpers/mount';

// ── router mocks ─────────────────────────────────────────────────────────────
const { mockRoute, mockRouter } = vi.hoisted(() => ({
  mockRoute: { query: {} as Record<string, unknown>, path: '/approvals' },
  mockRouter: { replace: vi.fn(), push: vi.fn() },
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

// ── service mocks ─────────────────────────────────────────────────────────────
vi.mock('@/services/approval', () => ({
  listApprovals: vi.fn(),
  getApprovalSummary: vi.fn(),
  getApproval: vi.fn(),
  approveApproval: vi.fn(),
  rejectApproval: vi.fn(),
  deferApproval: vi.fn(),
}));

vi.mock('@/services/container', () => ({
  getContainerReleaseNotes: vi.fn(),
}));

// ── toast mock ────────────────────────────────────────────────────────────────
const mockToast = { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() };
vi.mock('@/composables/useToast', () => ({
  useToast: () => mockToast,
}));

// ── confirm dialog mock ───────────────────────────────────────────────────────
const mockConfirmRequire = vi.fn();
vi.mock('@/composables/useConfirmDialog', () => ({
  useConfirmDialog: () => ({ require: mockConfirmRequire }),
}));

// ── update mode mock ──────────────────────────────────────────────────────────
const mockUpdateMode = { value: 'manual' as string };
vi.mock('@/composables/useUpdateMode', () => ({
  useUpdateMode: () => ({ updateMode: mockUpdateMode }),
}));

import {
  approveApproval,
  deferApproval,
  getApproval,
  getApprovalSummary,
  listApprovals,
  rejectApproval,
} from '@/services/approval';
import { getContainerReleaseNotes } from '@/services/container';

const mockListApprovals = listApprovals as ReturnType<typeof vi.fn>;
const mockGetApprovalSummary = getApprovalSummary as ReturnType<typeof vi.fn>;
const mockGetApproval = getApproval as ReturnType<typeof vi.fn>;
const mockApproveApproval = approveApproval as ReturnType<typeof vi.fn>;
const mockRejectApproval = rejectApproval as ReturnType<typeof vi.fn>;
const mockDeferApproval = deferApproval as ReturnType<typeof vi.fn>;
const mockGetContainerReleaseNotes = getContainerReleaseNotes as ReturnType<typeof vi.fn>;

// ── fixture helpers ───────────────────────────────────────────────────────────
function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    schemaVersion: 1,
    id: 'approval-1',
    containerId: 'container-1',
    containerIdentityKey: 'docker.local/app',
    containerName: 'app',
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
    ...overrides,
  };
}

function makeListResponse(data: ApprovalRecord[] = [makeApproval()]) {
  return { data, total: data.length, limit: 50, offset: 0, hasMore: false };
}

function makeSummary(
  overrides: Partial<{ pending: number; deferred: number; decidedToday: number }> = {},
) {
  return { pending: 1, deferred: 0, decidedToday: 0, ...overrides };
}

function makeDetail(overrides: Partial<ApprovalDetailResponse> = {}): ApprovalDetailResponse {
  return {
    approval: makeApproval(),
    holdReasons: [],
    ...overrides,
  };
}

function makeReleaseNotes(overrides: Partial<ContainerReleaseNotes> = {}): ContainerReleaseNotes {
  return {
    title: 'v1.1.0',
    body: 'Release notes body',
    url: 'https://example.com/releases/1.1.0',
    publishedAt: '2026-08-28T00:00:00.000Z',
    provider: 'github',
    ...overrides,
  };
}

// ── component stubs ───────────────────────────────────────────────────────────
const DataTableStub = defineComponent({
  props: [
    'columns',
    'rows',
    'rowKey',
    'fixedLayout',
    'showActions',
    'actionsWidth',
    'fullWidthRow',
    'rowClass',
  ],
  template: `
    <div class="data-table" :data-row-count="rows?.length ?? 0">
      <template v-for="row in rows" :key="typeof rowKey === 'function' ? rowKey(row) : row[rowKey]">
        <div v-if="fullWidthRow && fullWidthRow(row)" class="data-table-full-row">
          <slot name="full-row" :row="row" />
        </div>
        <div v-else class="data-table-row" :data-row-id="row.id" :class="rowClass ? rowClass(row) : ''">
          <slot name="cell-containerName" :row="row" />
          <slot name="cell-image" :row="row" />
          <slot name="cell-version" :row="row" />
          <slot name="cell-scan" :row="row" />
          <slot name="cell-age" :row="row" />
          <slot name="actions" :row="row" />
        </div>
      </template>
      <slot name="empty" v-if="!rows || rows.length === 0" />
    </div>
  `,
});

const stubs: Record<string, unknown> = {
  DataViewLayout: defineComponent({ template: '<div class="data-view-layout"><slot /></div>' }),
  DataTable: DataTableStub,
  AppBadge: defineComponent({
    props: ['tone', 'size'],
    template: '<span class="app-badge" :data-tone="tone"><slot /></span>',
  }),
  AppButton: defineComponent({
    props: ['size', 'variant', 'weight', 'disabled', 'title'],
    emits: ['click'],
    template:
      '<button :disabled="disabled" :title="title" @click="$emit(\'click\', $event)"><slot /></button>',
  }),
  AppIconButton: defineComponent({
    props: ['icon', 'size', 'variant', 'tooltip', 'ariaLabel', 'ariaExpanded'],
    emits: ['click'],
    template:
      '<button :aria-label="ariaLabel" :aria-expanded="ariaExpanded" @click="$emit(\'click\', $event)"><slot /></button>',
  }),
  EmptyState: defineComponent({
    props: ['icon', 'message'],
    template: '<div class="empty-state"><span>{{ message }}</span></div>',
  }),
};

const mountedWrappers: Array<ReturnType<typeof mountWithPlugins>> = [];

async function mountView() {
  const wrapper = mountWithPlugins(ApprovalsView, { global: { stubs } });
  mountedWrappers.push(wrapper);
  await flushPromises();
  return wrapper;
}

function findButtonByText(wrapper: ReturnType<typeof mountWithPlugins>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().trim() === text);
}

function findTabByText(wrapper: ReturnType<typeof mountWithPlugins>, text: string) {
  return wrapper.findAll('button').find((b) => b.text().includes(text));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ApprovalsView', () => {
  const originalLocale = i18n.global.locale.value;

  beforeEach(() => {
    vi.clearAllMocks();
    i18n.global.locale.value = 'en';
    mockRoute.query = {};
    mockRoute.path = '/approvals';
    mockUpdateMode.value = 'manual';
    mockListApprovals.mockResolvedValue(makeListResponse());
    mockGetApprovalSummary.mockResolvedValue(makeSummary());
    mockGetApproval.mockResolvedValue(makeDetail());
    mockApproveApproval.mockResolvedValue({ operationId: 'op-1' });
    mockRejectApproval.mockResolvedValue({ approval: makeApproval({ decision: 'rejected' }) });
    mockDeferApproval.mockResolvedValue({ approval: makeApproval({ decision: 'deferred' }) });
    mockGetContainerReleaseNotes.mockResolvedValue(makeReleaseNotes());
  });

  afterEach(() => {
    for (const wrapper of mountedWrappers.splice(0)) {
      wrapper.unmount();
    }
    document.body.innerHTML = '';
    i18n.global.locale.value = originalLocale;
  });

  describe.each([
    {
      locale: 'fr' as const,
      loading: 'Chargement des approbations…',
      loadError: 'Impossible de charger les approbations',
      count: '1 affichée',
      pending: 'En attente',
      empty: 'Aucune approbation en attente',
      notify:
        'Le mode de mise à jour est notify. Les approbations sont désactivées tant que le mode est différent de manual ou auto.',
      disabled: 'Le mode de mise à jour est notify ; les approbations sont désactivées',
      cancel: 'Annuler',
      holdSuffix:
        '\n\nCette mise à jour présente des motifs de mise en attente non résolus :\n• Policy reason',
      detailEmpty: 'Aucune note de version ni motif de mise en attente pour cette mise à jour',
      actions: [
        [
          'approve',
          'Approuver',
          'Approuver la mise à jour',
          'Approuver la mise à jour de app vers 1.1.0 ?',
          'Approbation demandée pour app',
          'Impossible d’approuver app',
        ],
        [
          'reject',
          'Rejeter',
          'Rejeter la mise à jour',
          'Rejeter la mise à jour de app vers 1.1.0 ? Elle ne sera pas appliquée automatiquement.',
          'Mise à jour rejetée pour app',
          'Impossible de rejeter app',
        ],
        [
          'defer',
          'Reporter',
          'Reporter la mise à jour',
          'Reporter la mise à jour de app de 7 jours ?',
          'Mise à jour reportée pour app',
          'Impossible de reporter app',
        ],
      ],
    },
    {
      locale: 'es' as const,
      loading: 'Cargando aprobaciones…',
      loadError: 'No se pudieron cargar las aprobaciones',
      count: '1 mostrada',
      pending: 'Pendientes',
      empty: 'No hay aprobaciones pendientes',
      notify:
        'El modo de actualización es notify. Las aprobaciones están desactivadas hasta que el modo se cambie a manual o auto.',
      disabled: 'El modo de actualización es notify; las aprobaciones están desactivadas',
      cancel: 'Cancelar',
      holdSuffix: '\n\nEsta actualización tiene motivos de espera sin resolver:\n• Policy reason',
      detailEmpty: 'No hay notas de la versión ni motivos de espera para esta actualización',
      actions: [
        [
          'approve',
          'Aprobar',
          'Aprobar actualización',
          '¿Aprobar la actualización de app a 1.1.0?',
          'Aprobación solicitada para app',
          'No se pudo aprobar app',
        ],
        [
          'reject',
          'Rechazar',
          'Rechazar actualización',
          '¿Rechazar la actualización de app a 1.1.0? No se aplicará automáticamente.',
          'Actualización rechazada para app',
          'No se pudo rechazar app',
        ],
        [
          'defer',
          'Posponer',
          'Posponer actualización',
          '¿Posponer la actualización de app durante 7 días?',
          'Actualización pospuesta para app',
          'No se pudo posponer app',
        ],
      ],
    },
  ])('$locale localization', (copy) => {
    beforeEach(() => {
      i18n.global.locale.value = copy.locale;
    });

    it('renders localized loading and empty states', async () => {
      const response = deferred<ReturnType<typeof makeListResponse>>();
      mockListApprovals.mockReturnValue(response.promise);
      const wrapper = await mountView();
      expect(wrapper.text()).toContain(copy.loading);
      response.resolve(makeListResponse([]));
      await flushPromises();
      expect(wrapper.find('.empty-state').text()).toBe(copy.empty);
      expect(wrapper.text()).not.toContain(copy.loading);
    });

    it('renders a localized fallback when loading fails without an error message', async () => {
      mockListApprovals.mockRejectedValue(null);
      const wrapper = await mountView();
      expect(wrapper.text()).toContain(copy.loadError);
    });

    it('updates the existing view when its locale changes', async () => {
      i18n.global.locale.value = 'en';
      const wrapper = await mountView();
      expect(wrapper.text()).toContain('1 shown');
      i18n.global.locale.value = copy.locale;
      await flushPromises();
      expect(wrapper.text()).toContain(copy.count);
      expect(wrapper.text()).toContain(copy.pending);
      expect(mockListApprovals).toHaveBeenCalledTimes(1);
    });

    it('wraps versions and actions inside their columns instead of spilling over', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse());
      const wrapper = await mountView();
      const version = wrapper.get('[data-testid="approval-from-ref"]').element.parentElement;
      expect(version?.classList).toContain('flex-wrap');
      expect(wrapper.get('[data-testid="approval-row-actions"]').classes()).toContain('flex-wrap');
      const scope = wrapper.get('[data-testid="approval-reject-scope"]').element.parentElement;
      expect(scope?.getAttribute('data-testid')).toBe('approval-reject-group');
      expect(scope?.querySelector('button')).not.toBeNull();
    });

    it('shows the tag delta in Version for bare tags and image:tag refs', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({ id: 'a', fromRef: '4.38.16', toRef: '4.39.0' }),
          makeApproval({
            id: 'b',
            fromRef: 'registry:5000/team/app:1.2.3',
            toRef: 'registry:5000/team/app:1.3.0',
          }),
        ]),
      );
      const wrapper = await mountView();
      const from = wrapper.findAll('[data-testid="approval-from-ref"]');
      const to = wrapper.findAll('[data-testid="approval-to-ref"]');
      expect(from.map((n) => n.text())).toEqual(['4.38.16', '1.2.3']);
      expect(to.map((n) => n.text())).toEqual(['4.39.0', '1.3.0']);
      expect(from[1].attributes('title')).toBe('registry:5000/team/app:1.2.3');
    });

    it('marks a candidate that is a security fast lane fix, and only that one', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({
            id: 'a',
            securityFastLane: {
              fixedIds: ['CVE-1'],
              fixedCount: 1,
              fixedCritical: 1,
              fixedHigh: 0,
            },
          }),
          makeApproval({ id: 'b' }),
        ]),
      );
      const wrapper = await mountView();
      const badges = wrapper.findAll('[data-testid="approval-security-fast-lane"]');
      expect(badges).toHaveLength(1);
      expect(badges[0].text()).toBe(i18n.global.t('approvalsView.securityFastLane.badge'));
      expect(badges[0].attributes('title')).toBe(
        i18n.global.t('approvalsView.securityFastLane.tooltip'),
      );
    });

    it('explains notify mode while keeping approval disabled', async () => {
      mockUpdateMode.value = 'notify';
      const wrapper = await mountView();
      const approveButton = findButtonByText(
        wrapper,
        i18n.global.t('approvalsView.actions.approve'),
      )!;
      expect(wrapper.text()).toContain(copy.notify);
      expect(approveButton.attributes('title')).toBe(copy.disabled);
      expect(approveButton.attributes('disabled')).toBeDefined();
      await approveButton.trigger('click');
      expect(mockConfirmRequire).not.toHaveBeenCalled();
      expect(mockApproveApproval).not.toHaveBeenCalled();
    });

    it('localizes expanded empty details', async () => {
      mockGetContainerReleaseNotes.mockResolvedValue(null);
      const wrapper = await mountView();
      await wrapper.find('[data-testid="approval-expand-toggle"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="approval-detail-row"]').text()).toBe(copy.detailEmpty);
    });

    it.each(copy.actions)(
      'localizes %s confirmation and success without changing the action',
      async (action, label, header, message, success) => {
        mockGetApproval.mockResolvedValue(
          makeDetail({
            holdReasons: [{ reason: 'scan', message: 'Policy reason', actionable: false }],
          }),
        );
        const wrapper = await mountView();
        const button = findButtonByText(wrapper, i18n.global.t(`approvalsView.actions.${action}`))!;
        await button.trigger('click');
        await flushPromises();
        expect(button.attributes('aria-label')).toBe(header);
        expect(mockConfirmRequire).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            header,
            message: action === 'approve' ? message + copy.holdSuffix : message,
            acceptLabel: label,
            rejectLabel: copy.cancel,
          }),
        );
        const service =
          action === 'approve'
            ? mockApproveApproval
            : action === 'reject'
              ? mockRejectApproval
              : mockDeferApproval;
        expect(service).not.toHaveBeenCalled();
        await mockConfirmRequire.mock.calls[0][0].accept();
        expect(service).toHaveBeenCalledExactlyOnceWith(
          ...(action === 'defer' ? ['approval-1', { days: 7 }] : ['approval-1']),
        );
        expect(mockToast.success).toHaveBeenCalledExactlyOnceWith(success);
        expect(mockListApprovals).toHaveBeenCalledTimes(2);
      },
    );

    it.each(copy.actions)(
      'localizes the %s fallback failure',
      async (action, _label, _header, _message, _success, failure) => {
        const service =
          action === 'approve'
            ? mockApproveApproval
            : action === 'reject'
              ? mockRejectApproval
              : mockDeferApproval;
        service.mockRejectedValue(null);
        const wrapper = await mountView();
        await findButtonByText(wrapper, i18n.global.t(`approvalsView.actions.${action}`))!.trigger(
          'click',
        );
        await flushPromises();
        await mockConfirmRequire.mock.calls[0][0].accept();
        expect(mockToast.error).toHaveBeenCalledExactlyOnceWith(failure);
        expect(mockToast.success).not.toHaveBeenCalled();
      },
    );
  });

  describe.each([
    ['ar', 'موافقة', 'هل تريد الموافقة على تحديث app إلى 1.1.0؟'],
    ['de', 'Genehmigen', 'Aktualisierung von app auf 1.1.0 genehmigen?'],
    ['it', 'Approva', 'Approvare l’aggiornamento di app a 1.1.0?'],
    ['ja', '承認', 'app を 1.1.0 に更新することを承認しますか？'],
    ['ko', '승인', 'app을(를) 1.1.0(으)로 업데이트하도록 승인하시겠습니까?'],
    ['nl', 'Goedkeuren', 'De update van app naar 1.1.0 goedkeuren?'],
    ['pl', 'Zatwierdź', 'Zatwierdzić aktualizację app do 1.1.0?'],
    ['pt-BR', 'Aprovar', 'Aprovar a atualização de app para 1.1.0?'],
    ['ru', 'Одобрить', 'Одобрить обновление app до 1.1.0?'],
    ['tr', 'Onayla', 'app için 1.1.0 sürümüne güncelleme onaylansın mı?'],
    ['uk', 'Схвалити', 'Схвалити оновлення app до 1.1.0?'],
    ['vi', 'Phê duyệt', 'Phê duyệt cập nhật app lên 1.1.0?'],
    ['zh-CN', '批准', '批准将 app 更新到 1.1.0？'],
    ['zh-TW', '核准', '核准將 app 更新至 1.1.0？'],
  ] as const)('%s approval flow', (locale, label, message) => {
    beforeEach(() => {
      i18n.global.locale.value = locale;
    });

    it('shows the translated confirmation before requesting an update', async () => {
      const wrapper = await mountView();
      const button = findButtonByText(wrapper, label);
      expect(button).toBeDefined();
      await button!.trigger('click');
      await flushPromises();
      expect(mockConfirmRequire).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message, acceptLabel: label }),
      );
      expect(mockApproveApproval).not.toHaveBeenCalled();
      await mockConfirmRequire.mock.calls[0][0].accept();
      expect(mockApproveApproval).toHaveBeenCalledExactlyOnceWith('approval-1');
    });

    it('keeps translated approval disabled in notify mode', async () => {
      mockUpdateMode.value = 'notify';
      const wrapper = await mountView();
      const button = findButtonByText(wrapper, label);
      expect(button).toBeDefined();
      expect(button!.attributes('disabled')).toBeDefined();
      await button!.trigger('click');
      expect(mockConfirmRequire).not.toHaveBeenCalled();
      expect(mockApproveApproval).not.toHaveBeenCalled();
    });
  });

  describe('initial load', () => {
    it('calls listApprovals with the pending status by default', async () => {
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledWith({ status: 'pending' });
    });

    it('renders one row when the response contains one approval', async () => {
      const wrapper = await mountView();
      expect(wrapper.find('.data-table').attributes('data-row-count')).toBe('1');
    });

    it('renders the container name in the table', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([makeApproval({ containerName: 'radarr' })]),
      );
      const wrapper = await mountView();
      expect(wrapper.text()).toContain('radarr');
      await wrapper.get('[data-testid="approval-container-name"]').trigger('click');
      expect(mockRouter.push).toHaveBeenCalledWith({
        path: '/containers',
        query: { containerIds: 'container-1' },
      });
    });

    it('shows an empty state when there are no approvals', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse([]));
      const wrapper = await mountView();
      expect(wrapper.find('.empty-state').exists()).toBe(true);
    });

    it('shows an error banner when listApprovals rejects', async () => {
      mockListApprovals.mockRejectedValue(new Error('Failed to load approvals: Bad Gateway'));
      const wrapper = await mountView();
      expect(wrapper.text()).toContain('Failed to load approvals: Bad Gateway');
      expect(wrapper.find('.empty-state').exists()).toBe(false);
      mockListApprovals.mockResolvedValue(makeListResponse([]));
      await wrapper.get('[data-test="queue-retry"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('.empty-state').exists()).toBe(true);
    });

    it('reads the status filter from the route query', async () => {
      mockRoute.query = { status: 'deferred' };
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledWith({ status: 'deferred' });
    });

    it('defaults to pending for an unrecognized status query value', async () => {
      mockRoute.query = { status: 'bogus' };
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledWith({ status: 'pending' });
    });
  });

  describe('status tabs', () => {
    it('calls router.replace with the deferred status when the Deferred tab is clicked', async () => {
      const wrapper = await mountView();
      const deferredTab = findTabByText(wrapper, 'Deferred');
      expect(deferredTab).toBeDefined();
      await deferredTab!.trigger('click');
      expect(mockRouter.replace).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ status: 'deferred' }) }),
      );
    });

    it('does not call router.replace for the already-active tab', async () => {
      const wrapper = await mountView();
      const pendingTab = findTabByText(wrapper, 'Pending');
      await pendingTab!.trigger('click');
      expect(mockRouter.replace).not.toHaveBeenCalled();
    });

    it('reruns listApprovals when the route query status changes externally', async () => {
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledTimes(1);
      mockRouter.replace({ query: { status: 'decided' } });
      await flushPromises();
      expect(mockListApprovals).toHaveBeenCalledTimes(2);
      expect(mockListApprovals).toHaveBeenLastCalledWith({ status: 'decided' });
    });
  });

  describe('notify mode', () => {
    it('shows the notify-mode banner and disables approve', async () => {
      mockUpdateMode.value = 'notify';
      const wrapper = await mountView();
      expect(wrapper.text()).toContain('Update mode is notify');
      const approveButton = findButtonByText(wrapper, 'Approve');
      expect(approveButton!.attributes('disabled')).toBeDefined();
    });

    it('does not show the banner in manual mode', async () => {
      const wrapper = await mountView();
      expect(wrapper.text()).not.toContain('Update mode is notify');
    });
  });

  describe('scan and semver badges', () => {
    it('renders a scan badge when scan data is present', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([makeApproval({ scanCritical: 2, scanHigh: 1 })]),
      );
      const wrapper = await mountView();
      expect(wrapper.find('.app-badge[data-tone="danger"]').exists()).toBe(true);
    });

    it('renders a warning scan badge for high-only findings', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse([makeApproval({ scanHigh: 3 })]));
      const wrapper = await mountView();
      expect(wrapper.find('.app-badge[data-tone="warning"]').exists()).toBe(true);
    });

    it('renders a dash when there is no scan data', async () => {
      const wrapper = await mountView();
      expect(wrapper.text()).toContain('—');
    });

    it.each([
      ['major', 'danger'],
      ['minor', 'warning'],
      ['patch', 'success'],
      ['prerelease', 'caution'],
      ['unknown', 'neutral'],
    ])('maps semverDiff %s to tone %s', async (semverDiff, tone) => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({ semverDiff: semverDiff as ApprovalRecord['semverDiff'] }),
        ]),
      );
      const wrapper = await mountView();
      expect(wrapper.find(`.app-badge[data-tone="${tone}"]`).exists()).toBe(true);
    });
  });

  describe('expand-in-place detail', () => {
    it('fetches release notes and hold reasons on first expand', async () => {
      mockGetApproval.mockResolvedValue(
        makeDetail({
          holdReasons: [{ reason: 'scan', message: 'Critical CVE found', actionable: false }],
        }),
      );
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();

      expect(mockGetApproval).toHaveBeenCalledWith('approval-1');
      expect(mockGetContainerReleaseNotes).toHaveBeenCalledWith('container-1');
      expect(wrapper.find('[data-testid="approval-hold-reasons"]').text()).toContain(
        'Critical CVE found',
      );
      expect(wrapper.find('[data-testid="approval-release-notes"]').text()).toContain('v1.1.0');
    });

    it('collapses the detail row on a second click', async () => {
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="approval-detail-row"]').exists()).toBe(true);

      await expandButton.trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-testid="approval-detail-row"]').exists()).toBe(false);
    });

    it('shows an empty message when there are no notes or hold reasons', async () => {
      mockGetContainerReleaseNotes.mockResolvedValue(null);
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('No release notes or hold reasons for this update');
    });

    it('does not refetch detail data already cached for the same approval', async () => {
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();
      await expandButton.trigger('click'); // collapse
      await flushPromises();
      await expandButton.trigger('click'); // expand again
      await flushPromises();
      expect(mockGetApproval).toHaveBeenCalledTimes(1);
    });
  });

  describe('approve action', () => {
    it('requires confirmation with the target version in the message', async () => {
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({
          header: 'Approve update',
          message: expect.stringContaining('1.1.0'),
        }),
      );
    });

    it('appends the soft-blocker list to the confirmation message when hold reasons exist', async () => {
      mockGetApproval.mockResolvedValue(
        makeDetail({
          holdReasons: [{ reason: 'scan', message: 'High severity CVE', actionable: false }],
        }),
      );
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('High severity CVE') }),
      );
    });

    it('calls approveApproval and shows a success toast on accept', async () => {
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();

      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockApproveApproval).toHaveBeenCalledWith('approval-1');
      expect(mockToast.success).toHaveBeenCalledWith('Approve requested for app');
      expect(mockListApprovals).toHaveBeenCalledTimes(2);
    });

    it('shows an error toast when approveApproval rejects', async () => {
      mockApproveApproval.mockRejectedValue(new Error('Update mode is notify'));
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockToast.error).toHaveBeenCalledWith('Update mode is notify');
    });
  });

  describe('reject action', () => {
    it('requires confirmation and calls rejectApproval on accept', async () => {
      const wrapper = await mountView();
      const rejectButton = findButtonByText(wrapper, 'Reject');
      await rejectButton!.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ header: 'Reject update' }),
      );
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockRejectApproval).toHaveBeenCalledWith('approval-1');
      expect(mockToast.success).toHaveBeenCalledWith('Rejected update for app');
    });

    it('keeps the reject scope usable in a narrow approval card', async () => {
      const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(320);
      try {
        const wrapper = mountWithPlugins(ApprovalsView, {
          global: { stubs: { ...stubs, DataTable: false } },
        });
        mountedWrappers.push(wrapper);
        await flushPromises();

        const scope = wrapper.get('[data-testid="approval-reject-scope"]');
        expect(scope.classes()).toContain('min-h-11');
        expect(scope.element.parentElement?.classList.contains('flex-wrap')).toBe(true);
        await scope.setValue('minor');
        await findButtonByText(wrapper, 'Reject')!.trigger('click');
        await flushPromises();

        expect(mockConfirmRequire.mock.calls[0][0].message).toContain('1.1.x');
        expect(mockRejectApproval).not.toHaveBeenCalled();
      } finally {
        width.mockRestore();
      }
    });

    it('offers tag, minor and major scopes on a tag update, defaulting to tag', async () => {
      const wrapper = await mountView();
      const select = wrapper.find('[data-testid="approval-reject-scope"]');

      expect(select.exists()).toBe(true);
      expect((select.element as HTMLSelectElement).value).toBe('tag');
      expect(select.findAll('option').map((option) => option.attributes('value'))).toEqual([
        'tag',
        'minor',
        'major',
      ]);
    });

    it.each([
      ['minor', '1.1'],
      ['major', '1'],
    ] as const)(
      'sends a %s scope and names the %s.x line in the confirmation',
      async (scope, line) => {
        const wrapper = await mountView();
        await wrapper.find('[data-testid="approval-reject-scope"]').setValue(scope);
        await findButtonByText(wrapper, 'Reject')!.trigger('click');
        await flushPromises();

        expect(mockConfirmRequire.mock.calls[0][0].message).toContain(`${line}.x`);
        await mockConfirmRequire.mock.calls[0][0].accept();
        await flushPromises();

        expect(mockRejectApproval).toHaveBeenCalledWith('approval-1', { scope });
      },
    );

    it('falls back to the whole tag in the confirmation when it has no version', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse([makeApproval({ toRef: 'latest' })]));
      const wrapper = await mountView();
      await wrapper.find('[data-testid="approval-reject-scope"]').setValue('major');
      await findButtonByText(wrapper, 'Reject')!.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire.mock.calls[0][0].message).toContain('latest.x');
    });

    it('hides the scope choice for a digest update, which only supports the exact skip', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([makeApproval({ updateKind: 'digest' })]),
      );
      const wrapper = await mountView();

      expect(wrapper.find('[data-testid="approval-reject-scope"]').exists()).toBe(false);
      await findButtonByText(wrapper, 'Reject')!.trigger('click');
      await flushPromises();
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();
      expect(mockRejectApproval).toHaveBeenCalledWith('approval-1');
    });

    it('does not let a click on the scope picker bubble to the row', async () => {
      const wrapper = await mountView();
      const rowClick = vi.fn();
      wrapper.element.addEventListener('click', rowClick);

      await wrapper.find('[data-testid="approval-reject-scope"]').trigger('click');

      expect(rowClick).not.toHaveBeenCalled();
    });

    it('ignores a scope value it does not know', async () => {
      const wrapper = await mountView();
      const select = wrapper.find('[data-testid="approval-reject-scope"]');
      (select.element as HTMLSelectElement).value = 'bogus';
      await select.trigger('change');
      await findButtonByText(wrapper, 'Reject')!.trigger('click');
      await flushPromises();
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockRejectApproval).toHaveBeenCalledWith('approval-1');
    });

    it('shows an error toast when rejectApproval rejects', async () => {
      mockRejectApproval.mockRejectedValue(new Error('boom'));
      const wrapper = await mountView();
      const rejectButton = findButtonByText(wrapper, 'Reject');
      await rejectButton!.trigger('click');
      await flushPromises();
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockToast.error).toHaveBeenCalledWith('boom');
    });
  });

  describe('defer action', () => {
    it('requires confirmation and calls deferApproval with the default day count on accept', async () => {
      const wrapper = await mountView();
      const deferButton = findButtonByText(wrapper, 'Defer');
      await deferButton!.trigger('click');
      await flushPromises();

      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ header: 'Defer update' }),
      );
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockDeferApproval).toHaveBeenCalledWith('approval-1', { days: 7 });
      expect(mockToast.success).toHaveBeenCalledWith('Deferred update for app');
    });

    it('shows an error toast when deferApproval rejects', async () => {
      mockDeferApproval.mockRejectedValue(new Error('deferral failed'));
      const wrapper = await mountView();
      const deferButton = findButtonByText(wrapper, 'Defer');
      await deferButton!.trigger('click');
      await flushPromises();
      await mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockToast.error).toHaveBeenCalledWith('deferral failed');
    });
  });

  describe('cards when the table does not fit', () => {
    let width: { mockRestore: () => void } | undefined;

    afterEach(() => width?.mockRestore());

    async function mountAt(pixels: number) {
      width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(pixels);
      const wrapper = mountWithPlugins(ApprovalsView, {
        global: { stubs: { ...stubs, DataTable: false } },
      });
      mountedWrappers.push(wrapper);
      await flushPromises();
      return wrapper;
    }

    it('keeps the table, with select all in its header, when it fits', async () => {
      const wrapper = await mountAt(1150);
      expect(wrapper.find('table').exists()).toBe(true);
      expect(wrapper.find('thead [data-testid="approval-select-all"]').exists()).toBe(true);
      expect(wrapper.findAll('[data-testid="approval-select-all"]')).toHaveLength(1);
    });

    it('switches to cards with the checkbox on the container name line', async () => {
      const wrapper = await mountAt(812);
      expect(wrapper.find('table').exists()).toBe(false);
      const titleRow = wrapper.get('[data-test="dd-card-title-row"]');
      expect(titleRow.find('[data-testid="approval-select"]').exists()).toBe(true);
      expect(titleRow.find('[data-testid="approval-container-name"]').exists()).toBe(true);
      expect(wrapper.get('[data-test="dd-card-subtitle"]').find('input').exists()).toBe(false);
    });

    it('keeps select all reachable above the cards', async () => {
      const wrapper = await mountAt(812);
      const selectAll = wrapper.get('[data-testid="approval-select-all"]');
      expect(selectAll.element.closest('label')?.textContent?.trim()).toBe(
        'Select all visible approvals',
      );
      await selectAll.trigger('click');
      expect(wrapper.find('[data-testid="approval-selection-bar"]').exists()).toBe(true);
      expect(
        (wrapper.get('[data-testid="approval-select"]').element as HTMLInputElement).checked,
      ).toBe(true);
    });

    // 1150px is the table's room at 1440 with the sidebar open.
    it('gives long Scan and Age headers room to wrap without losing the table at 1440', async () => {
      const wrapper = await mountAt(1150);
      for (const key of ['scan', 'age']) {
        expect(wrapper.get(`col[data-col-key="${key}"]`).attributes('style')).toContain(
          'width: 130px',
        );
        const header = wrapper.get(`th[data-col-key="${key}"]`);
        expect(header.classes()).toContain('px-2');
        expect(header.get('span').classes()).toContain('whitespace-normal');
      }
      const version = wrapper.get('td[data-col-key="version"]');
      expect(version.classes()).toContain('px-2');
      expect(version.get('.app-badge').classes()).toContain('whitespace-normal');
    });

    it('offers no select all on the decided tab', async () => {
      mockRoute.query = { status: 'decided' };
      const wrapper = await mountAt(812);
      expect(wrapper.find('[data-testid="approval-select-all"]').exists()).toBe(false);
    });

    it('outlines the keyboard focused card', async () => {
      const wrapper = await mountAt(812);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      await flushPromises();
      expect(wrapper.get('[data-test="dd-card"]').classes()).toContain(
        'dd-data-table-card-selected',
      );
    });
  });

  describe('refresh button', () => {
    it('re-fetches approvals and the summary when clicked', async () => {
      const wrapper = await mountView();
      const refreshButton = findButtonByText(wrapper, 'Refresh');
      await refreshButton!.trigger('click');
      await flushPromises();
      expect(mockListApprovals).toHaveBeenCalledTimes(2);
      expect(mockGetApprovalSummary).toHaveBeenCalledTimes(2);
    });
  });

  describe('keyboard shortcuts', () => {
    it('moves focus and toggles expand with j/k and Enter', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({ id: 'approval-1', containerName: 'app-1' }),
          makeApproval({ id: 'approval-2', containerName: 'app-2' }),
        ]),
      );
      const wrapper = await mountView();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(wrapper.find('[data-testid="approval-detail-row"]').exists()).toBe(true);
    });

    it('leaves Enter on a button to the button', async () => {
      const wrapper = await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      const button = document.body.appendChild(document.createElement('button'));
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      button.dispatchEvent(event);
      await flushPromises();
      button.remove();
      expect(event.defaultPrevented).toBe(false);
      expect(wrapper.find('[data-testid="approval-detail-row"]').exists()).toBe(false);
    });

    it('triggers reject via the r shortcut on the focused row', async () => {
      const wrapper = await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }));
      await flushPromises();
      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ header: 'Reject update' }),
      );
      void wrapper;
    });

    it('triggers defer via the d shortcut on the focused row', async () => {
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd' }));
      await flushPromises();
      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ header: 'Defer update' }),
      );
    });

    it('triggers approve via the a shortcut when not in notify mode', async () => {
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      await flushPromises();
      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ header: 'Approve update' }),
      );
    });

    it('ignores the a shortcut in notify mode', async () => {
      mockUpdateMode.value = 'notify';
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
      await flushPromises();
      expect(mockConfirmRequire).not.toHaveBeenCalled();
    });

    it('does nothing when no row is focused yet', async () => {
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }));
      await flushPromises();
      expect(mockConfirmRequire).not.toHaveBeenCalled();
    });

    it('ignores shortcuts while typing in a text field', async () => {
      const input = document.createElement('input');
      document.body.appendChild(input);
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));

      const event = new KeyboardEvent('keydown', { key: 'r' });
      Object.defineProperty(event, 'target', { value: input });
      window.dispatchEvent(event);
      await flushPromises();
      expect(mockConfirmRequire).not.toHaveBeenCalled();
    });

    it('ignores shortcuts when not on the approvals route', async () => {
      await mountView();
      mockRoute.path = '/containers';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r' }));
      await flushPromises();
      expect(mockConfirmRequire).not.toHaveBeenCalled();
    });
  });

  describe('SSE-driven refresh', () => {
    it.each(['dd:sse-approval-created', 'dd:sse-approval-decided', 'dd:sse-approval-resolved'])(
      'refetches approvals when %s fires',
      async (eventName) => {
        const wrapper = await mountView();
        expect(mockListApprovals).toHaveBeenCalledTimes(1);
        window.dispatchEvent(new CustomEvent(eventName));
        await flushPromises();
        expect(mockListApprovals).toHaveBeenCalledTimes(2);
        void wrapper;
      },
    );
  });

  describe('status parsing edge cases', () => {
    it('uses the first entry when the status query param is an array', async () => {
      mockRoute.query = { status: ['deferred', 'decided'] };
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledWith({ status: 'deferred' });
    });

    it('does not reload when the route query changes to the same effective status', async () => {
      await mountView();
      expect(mockListApprovals).toHaveBeenCalledTimes(1);
      mockRouter.replace({ query: { status: 'pending' } });
      await flushPromises();
      expect(mockListApprovals).toHaveBeenCalledTimes(1);
    });
  });

  describe('overlapping list requests (stale response guard)', () => {
    it('ignores a stale successful response that resolves after a newer request', async () => {
      const first = deferred<ReturnType<typeof makeListResponse>>();
      mockListApprovals.mockImplementationOnce(() => first.promise);
      const wrapper = await mountView();

      mockListApprovals.mockResolvedValueOnce(
        makeListResponse([makeApproval({ id: 'approval-2', containerName: 'fresh' })]),
      );
      const deferredTab = findTabByText(wrapper, 'Deferred');
      await deferredTab!.trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('fresh');

      first.resolve(makeListResponse([makeApproval({ id: 'approval-1', containerName: 'stale' })]));
      await flushPromises();
      expect(wrapper.text()).toContain('fresh');
      expect(wrapper.text()).not.toContain('stale');
    });

    it('ignores a stale rejection that resolves after a newer request already succeeded', async () => {
      const first = deferred<ReturnType<typeof makeListResponse>>();
      mockListApprovals.mockImplementationOnce(() => first.promise);
      const wrapper = await mountView();

      mockListApprovals.mockResolvedValueOnce(makeListResponse());
      const deferredTab = findTabByText(wrapper, 'Deferred');
      await deferredTab!.trigger('click');
      await flushPromises();

      first.reject(new Error('stale failure'));
      await flushPromises();
      expect(wrapper.text()).not.toContain('stale failure');
    });
  });

  describe('detail cache reuse', () => {
    it('reuses the cached hold reasons for a second confirm without refetching', async () => {
      mockGetApproval.mockResolvedValue(
        makeDetail({
          holdReasons: [{ reason: 'scan', message: 'cached reason', actionable: false }],
        }),
      );
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();
      expect(mockGetApproval).toHaveBeenCalledTimes(1);

      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();

      expect(mockGetApproval).toHaveBeenCalledTimes(1);
      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('cached reason') }),
      );
    });

    it('falls back to no hold reasons or release notes when both detail calls reject during expand', async () => {
      mockGetApproval.mockRejectedValueOnce(new Error('boom'));
      mockGetContainerReleaseNotes.mockRejectedValueOnce(new Error('notes failed'));
      const wrapper = await mountView();
      const expandButton = wrapper.find('[aria-label="Show release notes and hold reasons"]');
      await expandButton.trigger('click');
      await flushPromises();
      expect(wrapper.text()).toContain('No release notes or hold reasons for this update');
    });

    it('falls back to no hold reasons when getApproval rejects during an approve confirmation without expanding first', async () => {
      mockGetApproval.mockRejectedValueOnce(new Error('boom'));
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();

      expect(mockGetApproval).toHaveBeenCalledTimes(1);
      expect(mockConfirmRequire).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.not.stringContaining('open hold reasons') }),
      );
    });

    it('clears the loading flag only when it still refers to the settled approval', async () => {
      const pending = deferred<ReturnType<typeof makeDetail>>();
      mockGetApproval.mockReturnValueOnce(pending.promise as unknown as Promise<never>);
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({ id: 'approval-1', containerName: 'first' }),
          makeApproval({ id: 'approval-2', containerName: 'second' }),
        ]),
      );
      const wrapper = await mountView();
      const expandButtons = wrapper.findAll('[aria-label="Show release notes and hold reasons"]');

      await expandButtons[0].trigger('click');
      await expandButtons[0].trigger('click'); // collapse the first before its fetch resolves
      await expandButtons[1].trigger('click'); // expand the second, which resolves immediately
      await flushPromises();

      pending.resolve(makeDetail());
      await flushPromises();
      expect(wrapper.find('[data-testid="approval-detail-row"]').exists()).toBe(true);
    });
  });

  describe('scanTone branches', () => {
    it('returns neutral when scan data exists but no critical or high findings', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse([makeApproval({ scanMedium: 2 })]));
      const wrapper = await mountView();
      expect(wrapper.find('.app-badge[data-tone="neutral"]').exists()).toBe(true);
    });
  });

  describe('in-flight action guards', () => {
    it('ignores a second approve while the first is still in flight', async () => {
      const pending = deferred<{ operationId: string }>();
      mockApproveApproval.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();
      const approveButton = findButtonByText(wrapper, 'Approve');
      await approveButton!.trigger('click');
      await flushPromises();
      void mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();
      void mockConfirmRequire.mock.calls[0][0].accept();
      await flushPromises();

      expect(mockApproveApproval).toHaveBeenCalledTimes(1);
      pending.resolve({ operationId: 'op-1' });
      await flushPromises();
      void wrapper;
    });

    it('ignores a second reject while the first is still in flight', async () => {
      const pending = deferred<{ approval: ApprovalRecord }>();
      mockRejectApproval.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();
      const rejectButton = findButtonByText(wrapper, 'Reject');
      await rejectButton!.trigger('click');
      await flushPromises();
      const calls = mockConfirmRequire.mock.calls;
      void calls[calls.length - 1][0].accept();
      await flushPromises();
      void calls[calls.length - 1][0].accept();
      await flushPromises();

      expect(mockRejectApproval).toHaveBeenCalledTimes(1);
      pending.resolve({ approval: makeApproval({ decision: 'rejected' }) });
      await flushPromises();
    });

    it('ignores a second defer while the first is still in flight', async () => {
      const pending = deferred<{ approval: ApprovalRecord }>();
      mockDeferApproval.mockReturnValueOnce(pending.promise);
      const wrapper = await mountView();
      const deferButton = findButtonByText(wrapper, 'Defer');
      await deferButton!.trigger('click');
      await flushPromises();
      const calls = mockConfirmRequire.mock.calls;
      void calls[calls.length - 1][0].accept();
      await flushPromises();
      void calls[calls.length - 1][0].accept();
      await flushPromises();

      expect(mockDeferApproval).toHaveBeenCalledTimes(1);
      pending.resolve({ approval: makeApproval({ decision: 'deferred' }) });
      await flushPromises();
    });
  });

  describe('keyboard navigation edge cases', () => {
    it('does nothing when j is pressed with an empty approval list', async () => {
      mockListApprovals.mockResolvedValue(makeListResponse([]));
      await mountView();
      expect(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }))).not.toThrow();
    });

    it('moves focus backward with k after moving forward with j', async () => {
      mockListApprovals.mockResolvedValue(
        makeListResponse([
          makeApproval({ id: 'approval-1', containerName: 'first' }),
          makeApproval({ id: 'approval-2', containerName: 'second' }),
        ]),
      );
      await mountView();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      await flushPromises();
      expect(mockGetApproval).toHaveBeenCalledWith('approval-1');
    });
  });
});

describe('ApprovalsView keys while a dialog is open', () => {
  let wrapper: Awaited<ReturnType<typeof mountWithRow>> | undefined;

  async function mountWithRow() {
    mockListApprovals.mockResolvedValue(
      makeListResponse([makeApproval(), makeApproval({ id: 'approval-2' })]),
    );
    mockGetApprovalSummary.mockResolvedValue(makeSummary());
    mockGetApproval.mockResolvedValue(makeDetail());
    mockGetContainerReleaseNotes.mockResolvedValue(makeReleaseNotes());
    const mounted = mountWithPlugins(ApprovalsView, { attachTo: document.body });
    await flushPromises();
    press('j');
    return mounted;
  }

  function press(key: string, target: EventTarget = document.body) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  }

  function addDialog(attribute: string, value: string) {
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute(attribute, value);
    return dialog;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockRoute.query = {};
    mockRoute.path = '/approvals';
    mockUpdateMode.value = 'manual';
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = '';
  });

  it.each(['a', 'r', 'd', 'j', 'k', 'Enter'])(
    'ignores %s while a modal is open and focus is outside it',
    async (key) => {
      wrapper = await mountWithRow();
      const dialog = addDialog('aria-modal', 'true');
      expect(press(key).defaultPrevented).toBe(false);
      await flushPromises();
      dialog.remove();
      expect(mockConfirmRequire).not.toHaveBeenCalled();
      expect(mockGetApproval).not.toHaveBeenCalled();
      press('r');
      expect(mockConfirmRequire).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['a', 'r', 'd', 'j', 'k', 'Enter'])(
    'ignores %s from a dialog that an earlier listener already closed',
    async (key) => {
      const dialog = addDialog('role', 'dialog');
      const close = () => dialog.remove();
      dialog.addEventListener('keydown', close);
      wrapper = await mountWithRow();
      const event = press(key, dialog);
      await flushPromises();
      expect(event.defaultPrevented).toBe(false);
      expect(mockConfirmRequire).not.toHaveBeenCalled();
      expect(mockGetApproval).not.toHaveBeenCalled();
    },
  );

  it('still toggles on an Enter a focused table row already prevented', async () => {
    wrapper = await mountWithRow();
    const row = document.body.querySelector('.dd-data-table-row, .data-table-row') as HTMLElement;
    row.focus();
    press('Enter', row);
    await flushPromises();
    expect(mockGetApproval).toHaveBeenCalledWith('approval-1');
  });
});
