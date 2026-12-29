<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import AppBadge from '@/components/AppBadge.vue';
import AppButton from '@/components/AppButton.vue';
import AppIcon from '@/components/AppIcon.vue';
import AppIconButton from '@/components/AppIconButton.vue';
import DataTable, { type DataTableColumn } from '@/components/DataTable.vue';
import DataViewLayout from '@/components/DataViewLayout.vue';
import EmptyState from '@/components/EmptyState.vue';
import { useConfirmDialog } from '@/composables/useConfirmDialog';
import { isFromControl } from '@/utils/interactive-target';
import { isTextEntryTarget } from '@/composables/useKeyboardShortcuts';
import { useToast } from '@/composables/useToast';
import { useUpdateMode } from '@/composables/useUpdateMode';
import { ROUTES } from '@/router/routes';
import { getContainerReleaseNotes } from '@/services/container';
import {
  approveApproval,
  bulkDecideApprovals,
  deferApproval,
  getApproval,
  getApprovalSummary,
  listApprovals,
  rejectApproval,
  type ApprovalDetailResponse,
  type ApprovalHoldReason,
  type ApprovalRecord,
  type ApprovalStatusFilter,
  type ApprovalSummary,
  type RejectScope,
} from '@/services/approval';
import type { ContainerReleaseNotes } from '@/types/container';
import { timeAgo } from '@/utils/audit-helpers';
import { isHttpUrl } from '@/utils/http-url';
import { errorMessage } from '@/utils/error';

const route = useRoute();
const router = useRouter();
const toast = useToast();
const confirm = useConfirmDialog();
const { t, locale } = useI18n();
const { updateMode } = useUpdateMode();

const APPROVAL_DEFER_DAYS = 7;

const STATUS_TABS: Array<{ key: ApprovalStatusFilter }> = [
  { key: 'pending' },
  { key: 'deferred' },
  { key: 'decided' },
];

const VALID_STATUSES: ApprovalStatusFilter[] = ['pending', 'deferred', 'decided', 'all'];

function statusFromQuery(value: unknown): ApprovalStatusFilter {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw === 'string' && (VALID_STATUSES as string[]).includes(raw)) {
    return raw as ApprovalStatusFilter;
  }
  return 'pending';
}

const status = ref<ApprovalStatusFilter>(statusFromQuery(route.query.status));
const approvals = ref<ApprovalRecord[]>([]);
const summary = ref<ApprovalSummary>({ pending: 0, deferred: 0, decidedToday: 0 });
const loading = ref(true);
const error = ref('');
const actingId = ref<string | null>(null);
const expandedId = ref<string | null>(null);
const focusedId = ref<string | null>(null);
const releaseNotesById = ref<Record<string, ContainerReleaseNotes | null>>({});
const holdReasonsById = ref<Record<string, ApprovalHoldReason[]>>({});
const hardBlockersById = ref<Record<string, ApprovalHoldReason[]>>({});
const detailLoadingId = ref<string | null>(null);
const selectedIds = ref<Set<string>>(new Set());
const rejectScopes = ref<Record<string, RejectScope>>({});
const bulkActing = ref(false);
const selectAllRef = ref<HTMLInputElement | null>(null);
let loadRequestId = 0;

const isNotifyMode = computed(() => updateMode.value === 'notify');

interface DetailRow {
  __kind: 'detail';
  __key: string;
  approvalId: string;
}
type TableRow = ApprovalRecord | DetailRow;

function isDetailRow(row: TableRow): row is DetailRow {
  return '__kind' in row && row.__kind === 'detail';
}

const tableRows = computed<TableRow[]>(() => {
  const rows: TableRow[] = [];
  for (const approval of approvals.value) {
    rows.push(approval);
    if (expandedId.value === approval.id) {
      rows.push({ __kind: 'detail', __key: `${approval.id}-detail`, approvalId: approval.id });
    }
  }
  return rows;
});

function rowKey(row: TableRow): string {
  return isDetailRow(row) ? row.__key : row.id;
}

// Table rows and cards mark the keyboard focus with their own class.
function focusClass(row: TableRow): string {
  return !isDetailRow(row) && row.id === focusedId.value
    ? 'dd-data-table-row-selected dd-data-table-card-selected'
    : '';
}

// Decided rows can't be decided again, so the Decided tab has nothing to select.
const isSelectionEnabled = computed(() => status.value !== 'decided');
const selectedCount = computed(() => selectedIds.value.size);
const visibleIds = computed(() => approvals.value.map((approval) => approval.id));
const selectAllState = computed<'none' | 'some' | 'all'>(() => {
  if (visibleIds.value.length === 0 || selectedCount.value === 0) return 'none';
  return visibleIds.value.every((id) => selectedIds.value.has(id)) ? 'all' : 'some';
});

watchEffect(() => {
  const el = selectAllRef.value;
  if (el) el.indeterminate = selectAllState.value === 'some';
});

// A reload or a tab switch can drop rows the selection still names, and a bulk decision
// would then be sent for rows nobody can see.
watch(visibleIds, (ids) => {
  const visible = new Set(ids);
  const kept = [...selectedIds.value].filter((id) => visible.has(id));
  if (kept.length !== selectedIds.value.size) selectedIds.value = new Set(kept);
});

function toggleSelected(id: string) {
  const next = new Set(selectedIds.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selectedIds.value = next;
}

function toggleSelectAll() {
  selectedIds.value = selectAllState.value === 'all' ? new Set() : new Set(visibleIds.value);
}

function clearSelection() {
  selectedIds.value = new Set();
}

const tableColumns = computed<DataTableColumn[]>(() => [
  ...(isSelectionEnabled.value
    ? [
        {
          key: 'select',
          label: '',
          // Icon columns sit beside the card title instead of taking the subtitle line.
          icon: true,
          sortable: false,
          size: 44,
          minSize: 44,
          maxSize: 44,
          autoSize: 'fixed' as const,
        },
      ]
    : []),
  {
    key: 'containerName',
    label: t('approvalsView.columns.container'),
    sortable: false,
    size: 220,
    minSize: 160,
    maxSize: 320,
    align: 'text-left',
    cardTitle: true,
  },
  {
    key: 'image',
    label: t('approvalsView.columns.image'),
    sortable: false,
    size: 240,
    minSize: 160,
    maxSize: 360,
    align: 'text-left',
  },
  {
    key: 'version',
    label: t('approvalsView.columns.version'),
    sortable: false,
    size: 220,
    minSize: 160,
    maxSize: 320,
    align: 'text-left',
    // Long translated semver badges need the room.
    px: 'px-2',
  },
  {
    key: 'scan',
    label: t('approvalsView.columns.scan'),
    sortable: false,
    // Wide enough for the longest one-word header; longer phrases wrap.
    size: 130,
    minSize: 130,
    maxSize: 160,
    px: 'px-2',
  },
  {
    key: 'age',
    label: t('approvalsView.columns.age'),
    sortable: false,
    // Wide enough for the longest one-word header; longer phrases wrap.
    size: 130,
    minSize: 130,
    maxSize: 170,
    px: 'px-2',
  },
]);

function statusToCount(s: ApprovalStatusFilter): number {
  if (s === 'pending') return summary.value.pending;
  if (s === 'deferred') return summary.value.deferred;
  return summary.value.decidedToday;
}

async function loadSummary() {
  try {
    summary.value = await getApprovalSummary();
  } catch {
    // Non-fatal: tab counts stay stale rather than blocking the list.
  }
}

async function loadApprovals() {
  const requestId = ++loadRequestId;
  loading.value = true;
  error.value = '';
  try {
    const response = await listApprovals({ status: status.value });
    if (requestId !== loadRequestId) return;
    approvals.value = response.data;
  } catch (e: unknown) {
    if (requestId !== loadRequestId) return;
    error.value = errorMessage(e, t('approvalsView.loadError'));
  } finally {
    if (requestId === loadRequestId) {
      loading.value = false;
    }
  }
}

async function refresh() {
  await Promise.all([loadApprovals(), loadSummary()]);
}

watch(
  () => route.query.status,
  (value) => {
    const next = statusFromQuery(value);
    if (next !== status.value) {
      status.value = next;
      loadApprovals();
    }
  },
);

function selectStatus(next: ApprovalStatusFilter) {
  if (next === status.value) return;
  router.replace({ query: { ...route.query, status: next } });
}

// A blocker with no severity is a legacy payload and is treated as hard, the safe reading.
function hardBlockersOf(detail: ApprovalDetailResponse | undefined): ApprovalHoldReason[] {
  return (detail?.eligibility?.blockers ?? []).filter(
    (blocker) => blocker.severity === undefined || blocker.severity === 'hard',
  );
}

async function ensureDetailLoaded(approval: ApprovalRecord) {
  if (holdReasonsById.value[approval.id] !== undefined) return;
  detailLoadingId.value = approval.id;
  try {
    const [detail, notes] = await Promise.all([
      getApproval(approval.id).catch(() => undefined),
      getContainerReleaseNotes(approval.containerId).catch(() => null),
    ]);
    holdReasonsById.value = {
      ...holdReasonsById.value,
      [approval.id]: detail?.holdReasons ?? [],
    };
    hardBlockersById.value = {
      ...hardBlockersById.value,
      [approval.id]: hardBlockersOf(detail),
    };
    releaseNotesById.value = {
      ...releaseNotesById.value,
      [approval.id]: (notes as ContainerReleaseNotes | null) ?? null,
    };
  } finally {
    if (detailLoadingId.value === approval.id) {
      detailLoadingId.value = null;
    }
  }
}

function toggleExpanded(approval: ApprovalRecord) {
  if (expandedId.value === approval.id) {
    expandedId.value = null;
    return;
  }
  expandedId.value = approval.id;
  void ensureDetailLoaded(approval);
}

async function getBlockers(
  approval: ApprovalRecord,
): Promise<{ soft: ApprovalHoldReason[]; hard: ApprovalHoldReason[] }> {
  if (
    holdReasonsById.value[approval.id] !== undefined &&
    hardBlockersById.value[approval.id] !== undefined
  ) {
    return { soft: holdReasonsById.value[approval.id], hard: hardBlockersById.value[approval.id] };
  }
  try {
    const detail = await getApproval(approval.id);
    const hard = hardBlockersOf(detail);
    holdReasonsById.value = { ...holdReasonsById.value, [approval.id]: detail.holdReasons };
    hardBlockersById.value = { ...hardBlockersById.value, [approval.id]: hard };
    return { soft: detail.holdReasons, hard };
  } catch {
    return { soft: [], hard: [] };
  }
}

async function getHoldReasons(approval: ApprovalRecord): Promise<ApprovalHoldReason[]> {
  return (await getBlockers(approval)).soft;
}

function semverTone(diff: string): 'danger' | 'warning' | 'success' | 'caution' | 'neutral' {
  if (diff === 'major') return 'danger';
  if (diff === 'minor') return 'warning';
  if (diff === 'patch') return 'success';
  if (diff === 'prerelease') return 'caution';
  return 'neutral';
}

function scanTone(approval: ApprovalRecord): 'danger' | 'warning' | 'neutral' {
  if ((approval.scanCritical ?? 0) > 0) return 'danger';
  if ((approval.scanHigh ?? 0) > 0) return 'warning';
  return 'neutral';
}

function hasScanData(approval: ApprovalRecord): boolean {
  return (
    approval.scanCritical !== undefined ||
    approval.scanHigh !== undefined ||
    approval.scanMedium !== undefined ||
    approval.scanLow !== undefined
  );
}

async function approveRow(approval: ApprovalRecord) {
  if (actingId.value) return;
  actingId.value = approval.id;
  try {
    await approveApproval(approval.id);
    toast.success(t('approvalsView.toast.approved', { name: approval.containerName }));
    expandedId.value = null;
    await refresh();
  } catch (e: unknown) {
    toast.error(
      errorMessage(e, t('approvalsView.toast.approveFailed', { name: approval.containerName })),
    );
  } finally {
    actingId.value = null;
  }
}

async function rejectRow(approval: ApprovalRecord) {
  if (actingId.value) return;
  actingId.value = approval.id;
  const scope = rejectScopeFor(approval);
  try {
    if (scope === 'tag') {
      await rejectApproval(approval.id);
    } else {
      await rejectApproval(approval.id, { scope });
    }
    toast.success(t('approvalsView.toast.rejected', { name: approval.containerName }));
    expandedId.value = null;
    await refresh();
  } catch (e: unknown) {
    toast.error(
      errorMessage(e, t('approvalsView.toast.rejectFailed', { name: approval.containerName })),
    );
  } finally {
    actingId.value = null;
  }
}

async function deferRow(approval: ApprovalRecord) {
  if (actingId.value) return;
  actingId.value = approval.id;
  try {
    await deferApproval(approval.id, { days: APPROVAL_DEFER_DAYS });
    toast.success(t('approvalsView.toast.deferred', { name: approval.containerName }));
    expandedId.value = null;
    await refresh();
  } catch (e: unknown) {
    toast.error(
      errorMessage(e, t('approvalsView.toast.deferFailed', { name: approval.containerName })),
    );
  } finally {
    actingId.value = null;
  }
}

async function runBulk(action: 'approve' | 'reject', ids: string[]) {
  if (bulkActing.value || actingId.value) return;
  if (ids.length === 0) return;
  bulkActing.value = true;
  try {
    const result = await bulkDecideApprovals(ids, action);
    if (result.accepted.length > 0) {
      toast.success(
        t(
          action === 'approve'
            ? 'approvalsView.toast.bulkApproved'
            : 'approvalsView.toast.bulkRejected',
          {
            count: result.accepted.length,
          },
        ),
      );
    }
    if (result.rejected.length > 0) {
      const list = [...new Set(result.rejected.map((entry) => entry.message))].join('; ');
      toast.warning(
        t('approvalsView.toast.bulkPartialFailure', { count: result.rejected.length, list }),
      );
    }
    clearSelection();
    expandedId.value = null;
    await refresh();
  } catch (e: unknown) {
    toast.error(errorMessage(e, t('approvalsView.toast.bulkFailed')));
  } finally {
    bulkActing.value = false;
  }
}

async function confirmBulkApprove() {
  const selected = approvals.value.filter((approval) => selectedIds.value.has(approval.id));
  const blockers = await Promise.all(selected.map((approval) => getBlockers(approval)));
  const approvable: ApprovalRecord[] = [];
  const skipped: string[] = [];
  const holds: string[] = [];
  selected.forEach((approval, index) => {
    const { soft, hard } = blockers[index];
    if (hard.length > 0) {
      skipped.push(`• ${approval.containerName}: ${hard.map((b) => b.message).join('; ')}`);
      return;
    }
    approvable.push(approval);
    for (const reason of soft) holds.push(`• ${approval.containerName}: ${reason.message}`);
  });

  // Every selected row is refused by the same gate the Approve button would hit, so there
  // is nothing to confirm; say why instead of opening a dialog that approves nothing.
  if (approvable.length === 0) {
    toast.warning(
      t('approvalsView.toast.bulkPartialFailure', {
        count: skipped.length,
        list: skipped.join('\n'),
      }),
    );
    return;
  }

  let message = t('approvalsView.confirm.bulkApprove.message', { count: approvable.length });
  if (holds.length > 0) {
    message += t('approvalsView.confirm.bulkApprove.holdsSuffix', { list: holds.join('\n') });
  }
  if (skipped.length > 0) {
    message += t('approvalsView.confirm.bulkApprove.excludedSuffix', {
      count: skipped.length,
      list: skipped.join('\n'),
    });
  }
  const ids = approvable.map((approval) => approval.id);
  confirm.require({
    header: t('approvalsView.confirm.bulkApprove.header'),
    message,
    rejectLabel: t('approvalsView.confirm.cancel'),
    acceptLabel: t('approvalsView.confirm.bulkApprove.acceptLabel'),
    severity: 'warn',
    accept: () => runBulk('approve', ids),
  });
}

function confirmBulkReject() {
  confirm.require({
    header: t('approvalsView.confirm.bulkReject.header'),
    message: t('approvalsView.confirm.bulkReject.message', { count: selectedCount.value }),
    rejectLabel: t('approvalsView.confirm.cancel'),
    acceptLabel: t('approvalsView.confirm.bulkReject.acceptLabel'),
    severity: 'warn',
    accept: () => runBulk('reject', [...selectedIds.value]),
  });
}

async function confirmApprove(approval: ApprovalRecord) {
  const holdReasons = await getHoldReasons(approval);
  let message = t('approvalsView.confirm.approve.message', {
    name: approval.containerName,
    toRef: approval.toRef,
  });
  if (holdReasons.length > 0) {
    const list = holdReasons.map((reason) => `• ${reason.message}`).join('\n');
    message = `${message}${t('approvalsView.confirm.approve.softBlockerSuffix', { list })}`;
  }
  confirm.require({
    header: t('approvalsView.confirm.approve.header'),
    message,
    rejectLabel: t('approvalsView.confirm.cancel'),
    acceptLabel: t('approvalsView.confirm.approve.acceptLabel'),
    severity: 'warn',
    accept: () => approveRow(approval),
  });
}

function rejectScopeFor(approval: ApprovalRecord): RejectScope {
  return approval.updateKind === 'tag' ? (rejectScopes.value[approval.id] ?? 'tag') : 'tag';
}

function setRejectScope(approval: ApprovalRecord, event: Event) {
  const value = (event.target as HTMLSelectElement).value;
  if (value === 'tag' || value === 'minor' || value === 'major') {
    rejectScopes.value = { ...rejectScopes.value, [approval.id]: value };
  }
}

// "3" for a major scope, "3.4" for minor, read off the tag the row shows. A tag that does not
// start with a version falls back to the whole tag; the server still decides what it accepts.
function rejectLine(approval: ApprovalRecord, scope: 'minor' | 'major'): string {
  const tag = refTag(approval.toRef);
  const match = /^v?(\d+)\.(\d+)/.exec(tag);
  if (!match) return tag;
  return scope === 'major' ? match[1] : `${match[1]}.${match[2]}`;
}

function confirmReject(approval: ApprovalRecord) {
  const scope = rejectScopeFor(approval);
  confirm.require({
    header: t('approvalsView.confirm.reject.header'),
    message:
      scope === 'tag'
        ? t('approvalsView.confirm.reject.message', {
            name: approval.containerName,
            toRef: approval.toRef,
          })
        : t('approvalsView.confirm.reject.messageLine', {
            name: approval.containerName,
            toRef: approval.toRef,
            line: rejectLine(approval, scope),
          }),
    rejectLabel: t('approvalsView.confirm.cancel'),
    acceptLabel: t('approvalsView.confirm.reject.acceptLabel'),
    severity: 'warn',
    accept: () => rejectRow(approval),
  });
}

function confirmDefer(approval: ApprovalRecord) {
  confirm.require({
    header: t('approvalsView.confirm.defer.header'),
    message: t('approvalsView.confirm.defer.message', {
      name: approval.containerName,
      days: APPROVAL_DEFER_DAYS,
    }),
    rejectLabel: t('approvalsView.confirm.cancel'),
    acceptLabel: t('approvalsView.confirm.defer.acceptLabel'),
    severity: 'warn',
    accept: () => deferRow(approval),
  });
}

// The backend stores bare tags (`4.38.16`); the demo seed and some providers send
// `image:tag`. Show only the tag so the Version column reads as a delta, not a truncated image.
function refTag(ref: string): string {
  const colon = ref.lastIndexOf(':');
  return colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : ref;
}

function formatAge(approval: ApprovalRecord): string {
  return timeAgo(approval.createdAt, locale.value, t);
}

function focusableRows(): ApprovalRecord[] {
  return approvals.value;
}

function moveFocus(delta: number) {
  const rows = focusableRows();
  if (rows.length === 0) return;
  const currentIndex = rows.findIndex((row) => row.id === focusedId.value);
  const nextIndex =
    currentIndex === -1 ? 0 : Math.min(rows.length - 1, Math.max(0, currentIndex + delta));
  focusedId.value = rows[nextIndex].id;
}

function focusedRow(): ApprovalRecord | undefined {
  return approvals.value.find((row) => row.id === focusedId.value);
}

// The target check covers a dialog whose own handler already closed it on this keypress.
function isDialogKey(target: EventTarget | null): boolean {
  if (document.querySelector('[aria-modal="true"]')) return true;
  return target instanceof Element && !!target.closest('[role="dialog"], [aria-modal="true"]');
}

function handleKeydown(event: KeyboardEvent) {
  if (isTextEntryTarget(event.target) || isDialogKey(event.target)) return;
  if (route.path !== '/approvals') return;
  if (event.key === 'j') {
    event.preventDefault();
    moveFocus(1);
    return;
  }
  if (event.key === 'k') {
    event.preventDefault();
    moveFocus(-1);
    return;
  }
  const row = focusedRow();
  if (!row) return;
  if (event.key === 'a' && !isNotifyMode.value) {
    event.preventDefault();
    void confirmApprove(row);
    return;
  }
  if (event.key === 'r') {
    event.preventDefault();
    confirmReject(row);
    return;
  }
  if (event.key === 'd') {
    event.preventDefault();
    confirmDefer(row);
    return;
  }
  if (event.key === 'Enter' && !isFromControl(event.target)) {
    event.preventDefault();
    toggleExpanded(row);
  }
}

function handleApprovalSseEvent() {
  void refresh();
}

onMounted(() => {
  loadApprovals();
  loadSummary();
  globalThis.addEventListener('keydown', handleKeydown);
  globalThis.addEventListener('dd:sse-approval-created', handleApprovalSseEvent);
  globalThis.addEventListener('dd:sse-approval-decided', handleApprovalSseEvent);
  globalThis.addEventListener('dd:sse-approval-resolved', handleApprovalSseEvent);
});

onUnmounted(() => {
  globalThis.removeEventListener('keydown', handleKeydown);
  globalThis.removeEventListener('dd:sse-approval-created', handleApprovalSseEvent);
  globalThis.removeEventListener('dd:sse-approval-decided', handleApprovalSseEvent);
  globalThis.removeEventListener('dd:sse-approval-resolved', handleApprovalSseEvent);
});
</script>

<template>
  <DataViewLayout>
    <div class="mb-3 flex items-center justify-between">
      <div class="flex items-center gap-2">
        <h2 class="text-base font-semibold dd-text">{{ t('appShell.layout.nav.approvals') }}</h2>
        <span class="text-xs dd-text-muted">{{ t('approvalsView.ofCount', { count: approvals.length }) }}</span>
      </div>
      <AppButton size="xs" variant="text-muted" weight="medium" :disabled="loading" @click="refresh">
        <AppIcon name="refresh" :size="14" class="mr-1" /> {{ t('approvalsView.refresh') }}
      </AppButton>
    </div>

    <div class="mb-3 flex flex-wrap items-center gap-2">
      <AppButton v-for="tab in STATUS_TABS" :key="tab.key" type="button" size="md" weight="medium"
                 :aria-pressed="status === tab.key"
                 :variant="status === tab.key ? 'elevated' : 'text-muted'"
                 @click="selectStatus(tab.key)">
        {{ t(`approvalsView.tabs.${tab.key}`) }}
        <AppBadge tone="neutral" size="xs" class="ml-2">
          {{ statusToCount(tab.key) }}
        </AppBadge>
      </AppButton>
    </div>

    <div v-if="isNotifyMode"
         class="mb-3 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-warning-muted)', color: 'var(--dd-warning-badge)' }">
      {{ t('approvalsView.notifyModeBanner') }}
    </div>

    <div v-if="selectedCount > 0"
         role="region"
         :aria-label="t('approvalsView.bulk.barLabel')"
         data-testid="approval-selection-bar"
         class="mb-3 flex flex-wrap items-center justify-between gap-3 px-3 py-2 dd-rounded dd-bg-elevated dd-text">
      <span class="text-2xs-plus font-semibold">{{ t('approvalsView.bulk.count', { count: selectedCount }) }}</span>
      <div class="flex items-center gap-2">
        <AppButton size="sm" variant="text-muted" weight="medium" data-testid="approval-bulk-clear"
                   @click="clearSelection">
          {{ t('approvalsView.bulk.clear') }}
        </AppButton>
        <AppButton v-can="'containers:update'" size="sm" variant="danger-subtle" weight="bold" data-testid="approval-bulk-reject"
                   :disabled="bulkActing || actingId !== null"
                   @click="confirmBulkReject">
          <AppIcon name="xmark" :size="12" class="mr-1" />
          {{ t('approvalsView.bulk.rejectSelected') }}
        </AppButton>
        <AppButton v-can="'containers:update'" size="sm" variant="success-subtle" weight="bold" data-testid="approval-bulk-approve"
                   :disabled="bulkActing || actingId !== null || isNotifyMode"
                   :title="isNotifyMode ? t('approvalsView.actions.approveDisabledNotify') : undefined"
                   @click="confirmBulkApprove">
          <AppIcon name="check" :size="12" class="mr-1" />
          {{ t('approvalsView.bulk.approveSelected') }}
        </AppButton>
      </div>
    </div>

    <div v-if="error" role="alert"
         class="mb-3 flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-2xs-plus dd-rounded"
         :style="{ backgroundColor: 'var(--dd-danger-muted)', color: 'var(--dd-danger-badge)' }">
      <span>{{ error }}</span>
      <AppButton size="xs" variant="outlined" data-test="queue-retry" @click="refresh">{{ t('common.retry') }}</AppButton>
    </div>

    <div v-if="loading" class="text-2xs-plus dd-text-muted py-3 px-1">{{ t('approvalsView.loading') }}</div>

    <!-- @vue-generic {TableRow} -->
    <DataTable
      v-if="!loading && !error"
      :columns="tableColumns"
      storage-key="approvals"
      :rows="tableRows"
      :row-key="rowKey"
      :fixed-layout="true"
      :show-actions="true"
      actions-width="340px"
      :full-width-row="(row) => isDetailRow(row)"
      :row-class="focusClass"
      :cards-when-overflowing="true"
    >
      <template v-if="isSelectionEnabled" #header-select>
        <input
          ref="selectAllRef"
          type="checkbox"
          :checked="selectAllState === 'all'"
          :aria-label="t('approvalsView.bulk.selectAll')"
          data-testid="approval-select-all"
          class="accent-[var(--dd-secondary)]"
          @click.stop="toggleSelectAll"
        />
      </template>
      <template v-if="isSelectionEnabled" #card-toolbar>
        <label class="inline-flex min-h-11 items-center gap-2 px-4 text-2xs-plus dd-text cursor-pointer">
          <input
            ref="selectAllRef"
            type="checkbox"
            :checked="selectAllState === 'all'"
            data-testid="approval-select-all"
            class="accent-[var(--dd-secondary)]"
            @click.stop="toggleSelectAll"
          />
          {{ t('approvalsView.bulk.selectAll') }}
        </label>
      </template>
      <template #header-scan="{ column }">
        <span class="inline-block max-w-full whitespace-normal align-middle">{{ column.label }}</span>
      </template>
      <template #header-age="{ column }">
        <span class="inline-block max-w-full whitespace-normal align-middle">{{ column.label }}</span>
      </template>
      <template #cell-select="{ row, cardMode }">
        <input
          v-if="!isDetailRow(row)"
          type="checkbox"
          :checked="selectedIds.has(row.id)"
          :aria-label="t('approvalsView.bulk.selectRow', { name: row.containerName })"
          data-testid="approval-select"
          class="accent-[var(--dd-secondary)]"
          :class="cardMode ? 'shrink-0 self-start mt-1' : undefined"
          @click.stop="toggleSelected(row.id)"
          @keydown.stop
        />
      </template>
      <template #cell-containerName="{ row }">
        <template v-if="!isDetailRow(row)">
          <AppButton size="none" variant="plain" weight="none" type="button" data-testid="approval-container-name" class="block max-w-full truncate text-start font-semibold text-2xs-plus dd-text underline underline-offset-2" :title="row.containerName"
                  @click.stop="router.push({path:ROUTES.CONTAINERS,query:{containerIds:row.containerId}})">
            {{ row.containerName }}
          </AppButton>
          <span class="block min-w-0 truncate whitespace-nowrap text-2xs dd-text-muted">
            {{ row.agent || row.watcher }}
          </span>
        </template>
      </template>
      <template #cell-image="{ row }">
        <span v-if="!isDetailRow(row)" class="block min-w-0 truncate whitespace-nowrap font-mono text-2xs-plus dd-text" :title="row.image">
          {{ row.image }}
        </span>
      </template>
      <template #cell-version="{ row }">
        <div v-if="!isDetailRow(row)" class="flex flex-wrap items-center gap-1.5 min-w-0">
          <span class="truncate font-mono text-2xs-plus dd-text-muted" :title="row.fromRef" data-testid="approval-from-ref">{{ refTag(row.fromRef) }}</span>
          <AppIcon name="arrow-right" :size="10" class="shrink-0 dd-text-muted" />
          <span class="truncate font-mono text-2xs-plus dd-text" :title="row.toRef" data-testid="approval-to-ref">{{ refTag(row.toRef) }}</span>
          <AppBadge :tone="semverTone(row.semverDiff)" size="xs" class="max-w-full whitespace-normal">
            {{ t(`approvalsView.semver.${row.semverDiff}`) }}
          </AppBadge>
          <AppBadge
            v-if="row.securityFastLane"
            tone="info"
            size="xs"
            class="shrink-0"
            data-testid="approval-security-fast-lane"
            :title="t('approvalsView.securityFastLane.tooltip')"
          >
            {{ t('approvalsView.securityFastLane.badge') }}
          </AppBadge>
        </div>
      </template>
      <template #cell-scan="{ row }">
        <template v-if="!isDetailRow(row)">
          <AppBadge v-if="hasScanData(row)" :tone="scanTone(row)" size="xs">
            {{ (row.scanCritical ?? 0) + (row.scanHigh ?? 0) }}
          </AppBadge>
          <span v-else class="text-2xs dd-text-muted">—</span>
        </template>
      </template>
      <template #cell-age="{ row }">
        <span v-if="!isDetailRow(row)" class="block whitespace-nowrap text-2xs dd-text-muted">
          {{ formatAge(row) }}
        </span>
      </template>
      <template #actions="{ row, cardMode }">
        <div v-if="!isDetailRow(row)" class="flex flex-wrap items-center justify-end gap-1 whitespace-nowrap"
             data-testid="approval-row-actions"
             :class="cardMode ? 'w-full min-w-0' : undefined">
          <AppIconButton
            icon="file-text"
            size="sm"
            variant="muted"
            :tooltip="t('approvalsView.actions.notesAriaLabel')"
            :aria-label="t('approvalsView.actions.notesAriaLabel')"
            :aria-expanded="String(expandedId === row.id)"
            data-testid="approval-expand-toggle"
            @click.stop="toggleExpanded(row)"
          />
          <AppButton v-can="'containers:update'"
            size="sm"
            variant="success-subtle"
            weight="bold"
            class="inline-flex min-w-[74px] items-center justify-center gap-1 whitespace-nowrap"
            :disabled="actingId === row.id || bulkActing || isNotifyMode"
            :title="isNotifyMode ? t('approvalsView.actions.approveDisabledNotify') : undefined"
            :aria-label="t('approvalsView.actions.approveAriaLabel')"
            @click.stop="confirmApprove(row)"
          >
            <AppIcon name="check" :size="12" />
            {{ t('approvalsView.actions.approve') }}
          </AppButton>
          <span class="inline-flex max-w-full flex-wrap items-center justify-end gap-1" data-testid="approval-reject-group">
            <select
              v-if="row.updateKind === 'tag'"
              v-can="'containers:update'"
              class="px-1 py-0.5 dd-rounded text-2xs-plus dd-text"
              :class="cardMode ? 'min-h-11 max-w-full' : undefined"
              :style="{ backgroundColor: 'var(--dd-bg)', border: '1px solid var(--dd-border)' }"
              :value="rejectScopeFor(row)"
              :disabled="actingId === row.id || bulkActing"
              :aria-label="t('approvalsView.actions.rejectScopeAriaLabel')"
              data-testid="approval-reject-scope"
              @click.stop
              @change="setRejectScope(row, $event)"
            >
              <option value="tag">{{ t('approvalsView.rejectScope.tag') }}</option>
              <option value="minor">{{ t('approvalsView.rejectScope.minor') }}</option>
              <option value="major">{{ t('approvalsView.rejectScope.major') }}</option>
            </select>
            <AppButton v-can="'containers:update'"
              size="sm"
              variant="danger-subtle"
              weight="bold"
              class="inline-flex min-w-[74px] items-center justify-center gap-1 whitespace-nowrap"
              :disabled="actingId === row.id || bulkActing"
              :aria-label="t('approvalsView.actions.rejectAriaLabel')"
              @click.stop="confirmReject(row)"
            >
              <AppIcon name="xmark" :size="12" />
              {{ t('approvalsView.actions.reject') }}
            </AppButton>
          </span>
          <AppButton v-can="'containers:update'"
            size="sm"
            variant="text-muted"
            weight="bold"
            class="inline-flex min-w-[74px] items-center justify-center gap-1 whitespace-nowrap"
            :disabled="actingId === row.id || bulkActing"
            :aria-label="t('approvalsView.actions.deferAriaLabel')"
            @click.stop="confirmDefer(row)"
          >
            <AppIcon name="clock" :size="12" />
            {{ t('approvalsView.actions.defer') }}
          </AppButton>
        </div>
      </template>
      <template #full-row="{ row }">
        <div v-if="isDetailRow(row)" class="px-5 py-3 space-y-2" :style="{ backgroundColor: 'var(--dd-bg-inset)' }" data-testid="approval-detail-row">
          <div v-if="detailLoadingId === row.approvalId" class="text-2xs dd-text-muted">
            {{ t('approvalsView.detail.loading') }}
          </div>
          <template v-else>
            <div v-if="holdReasonsById[row.approvalId].length > 0" class="space-y-1" data-testid="approval-hold-reasons">
              <div class="text-2xs-plus font-semibold dd-text-secondary">{{ t('approvalsView.detail.holdReasons') }}</div>
              <div v-for="reason in holdReasonsById[row.approvalId]" :key="reason.reason" class="text-2xs dd-text-muted">
                {{ reason.message }}
              </div>
            </div>
            <div v-if="releaseNotesById[row.approvalId]" class="space-y-1" data-testid="approval-release-notes">
              <div class="text-2xs-plus font-semibold dd-text">{{ releaseNotesById[row.approvalId]?.title }}</div>
              <p class="text-2xs dd-text-muted whitespace-pre-line break-words">{{ releaseNotesById[row.approvalId]?.body }}</p>
              <a
                v-if="isHttpUrl(releaseNotesById[row.approvalId]?.url)"
                :href="releaseNotesById[row.approvalId]?.url"
                target="_blank"
                rel="noopener noreferrer"
                class="inline-flex items-center gap-1 text-2xs underline hover:no-underline dd-text-info"
              >
                {{ t('approvalsView.detail.viewFullNotes') }}
                <AppIcon name="external-link" :size="10" />
              </a>
            </div>
            <div v-if="!releaseNotesById[row.approvalId] && holdReasonsById[row.approvalId].length === 0" class="text-2xs dd-text-muted">
              {{ t('approvalsView.detail.empty') }}
            </div>
          </template>
        </div>
      </template>
      <template #empty>
        <EmptyState icon="updates" :message="t(`approvalsView.empty.${status}`)" />
      </template>
    </DataTable>
  </DataViewLayout>
</template>
