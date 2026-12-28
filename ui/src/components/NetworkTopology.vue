<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useBreakpoints } from '../composables/useBreakpoints';
import { findTopologyNode } from '../composables/useKeepNodeFocus';
import { preferences } from '../preferences/store';
import { getAgents } from '../services/agent';
import { formatAbsoluteTime } from '../utils/audit-helpers';
import type { Container } from '../types/container';
import { getContainerStack } from '../utils/container-membership';
import {
  buildTopologyScopes,
  countContainers,
  countUpdates,
  isSharedNetwork,
  TOPOLOGY_COLLAPSE_THRESHOLD,
  type TopologyScope,
} from '../utils/network-topology';
import { CARD_MODE_MAX_WIDTH } from '../utils/table-sizing';
import type { TopologyIndicator } from '../utils/topology-indicators';
import TopologyDiagram from './containers/TopologyDiagram.vue';
import TopologyNetworkList from './containers/TopologyNetworkList.vue';
import ToggleSwitch from './ToggleSwitch.vue';

const props = defineProps<{
  /** The rows the list would show, after every filter. */
  containers: readonly Container[];
  /** Every container, to resolve shared network namespaces. */
  allContainers: readonly Container[];
  loading: boolean;
  panelOpen: boolean;
  selectedId?: string;
  filtered: boolean;
  /** Changes with the filters; stacks then go back to their default open state. */
  filterSignature: string;
  sharedOnly: boolean;
  indicatorsOf: (container: Container) => readonly TopologyIndicator[];
}>();

const emit = defineEmits<{
  select: [container: Container];
  'filter-network': [name: string, scope: string];
  'clear-filters': [];
  'update:sharedOnly': [value: boolean];
}>();

const { t } = useI18n();
const root = ref<HTMLElement | null>(null);
const agents = ref<Awaited<ReturnType<typeof getAgents>>>([]);
const hasRemoteScopes = computed(() => props.allContainers.some((container) => !!container.agent));
let statusRequest = 0;
async function loadAgentStatus() {
  const request = ++statusRequest;
  if (!hasRemoteScopes.value) return;
  const known = await getAgents().catch(() => undefined);
  if (known && request === statusRequest) agents.value = known;
}
watch(hasRemoteScopes, () => void loadAgentStatus(), { immediate: true });

const agentEvents = ['dd:sse-agent-status-changed', 'dd:sse-connected', 'dd:sse-resync-required'];
onMounted(() => {
  for (const event of agentEvents) globalThis.addEventListener(event, loadAgentStatus);
});
onUnmounted(() => {
  statusRequest += 1;
  for (const event of agentEvents) globalThis.removeEventListener(event, loadAgentStatus);
});
const offlineAgents = computed(
  () =>
    new Map(agents.value.filter((agent) => !agent.connected).map((agent) => [agent.name, agent])),
);
function offlineTime(agent: string) {
  const value = offlineAgents.value.get(agent)?.lastSeen;
  return value ? formatAbsoluteTime(value) || value : '';
}

const scopes = computed(() =>
  buildTopologyScopes(
    props.containers,
    (container) => getContainerStack(container, preferences.containers.manualGroups),
    props.allContainers,
  ),
);

// Below the width where the list turns into cards there is no room for a diagram.
const { windowWidth } = useBreakpoints();
const measuredWidth = ref(0);
const layoutWidth = ref(0);
watch(measuredWidth, () => {
  // Opening the panel narrows the page; don't swap the layout under the reader.
  if (!props.panelOpen || !layoutWidth.value) layoutWidth.value = measuredWidth.value;
});
watch(
  () => props.panelOpen,
  (open) => {
    if (open) return;
    // After the sidebar is removed, the last observer entry still describes its narrower layout.
    const closedWidth = root.value?.getBoundingClientRect().width;
    if (closedWidth) layoutWidth.value = closedWidth;
  },
  { flush: 'post' },
);
const narrow = computed(() => (layoutWidth.value || windowWidth.value) < CARD_MODE_MAX_WIDTH);

let observer: ResizeObserver | undefined;
onMounted(() => {
  if (typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(([entry]) => {
    measuredWidth.value = entry!.contentRect.width;
  });
  observer.observe(root.value!);
});
onUnmounted(() => observer?.disconnect());

// What the reader opened or closed, and the default for everything else.
const chosen = ref(new Map<string, boolean>());
const defaults = ref(new Map<string, boolean>());
watch(
  [scopes, () => props.filterSignature],
  ([next, signature], [, previous]) => {
    const map = new Map(signature === previous ? defaults.value : []);
    for (const scope of next) {
      if (!map.has(scope.key)) {
        map.set(scope.key, scope.containerCount > TOPOLOGY_COLLAPSE_THRESHOLD);
      }
    }
    defaults.value = map;
  },
  { immediate: true },
);

const groups = computed(() =>
  scopes.value.flatMap((scope) => scope.groups.map((group) => ({ scope, key: group.key }))),
);
const collapsed = computed(
  () =>
    new Set(
      groups.value
        .filter(({ scope, key }) => chosen.value.get(key) ?? defaults.value.get(scope.key))
        .map(({ key }) => key),
    ),
);
const allCollapsed = computed(() => collapsed.value.size === groups.value.length);

function toggle(key: string) {
  chosen.value.set(key, !collapsed.value.has(key));
}

function toggleAll() {
  const next = !allCollapsed.value;
  for (const { key } of groups.value) chosen.value.set(key, next);
}

const networks = computed(() => scopes.value.flatMap((scope) => scope.networks));
const hiddenNetworks = computed(() =>
  props.sharedOnly ? networks.value.filter((network) => !isSharedNetwork(network)).length : 0,
);
const canCollapse = computed(() => !narrow.value && groups.value.length > 1);

function scopeLabel(scope: TopologyScope) {
  const shared = scopes.value.filter((other) => other.server === scope.server).length > 1;
  return shared
    ? t('networkTopology.scope', { agent: scope.server, watcher: scope.watcher })
    : scope.server;
}

function scopeCounts(scope: TopologyScope) {
  const danger = 'font-semibold dd-text-danger';
  const counts = [{ text: countContainers(scope.containerCount, t), tone: 'dd-text-muted' }];
  if (scope.updates) {
    counts.push({ text: countUpdates(scope.updates, t), tone: 'font-semibold dd-text-warning' });
  }
  if (scope.stopped) {
    counts.push({
      text: t('networkTopology.stoppedCount', { count: scope.stopped }),
      tone: danger,
    });
  }
  if (scope.unhealthy) {
    counts.push({
      text: t('networkTopology.unhealthyCount', { count: scope.unhealthy }),
      tone: danger,
    });
  }
  return counts;
}

/** The header of the container's stack, for when the stack is collapsed over its row. */
function findStackHeader(within: Element, key: string) {
  const group = scopes.value
    .flatMap((scope) => scope.groups)
    .find((candidate) => candidate.rows.some((row) => row.key === key));
  return group && findTopologyNode(within, group.key);
}

let opener: { element: HTMLElement; key: string; node: string } | undefined;

function select(container: Container, event: MouseEvent) {
  const element = event.currentTarget as HTMLElement;
  opener = { element, key: element.dataset.containerKey!, node: element.dataset.node! };
  emit('select', container);
}

watch(
  () => props.panelOpen,
  async (open) => {
    if (open || !opener) return;
    const { element, key, node } = opener;
    opener = undefined;
    await nextTick();
    // Only when closing the panel dropped focus, never when the reader moved on.
    const active = document.activeElement;
    if (active !== document.body && active !== element) return;
    if (!root.value) return;
    const target = element.isConnected
      ? element
      : (findTopologyNode(root.value, node) ??
        Array.from(root.value.querySelectorAll<HTMLElement>('[data-container-key]')).find(
          (candidate) => candidate.dataset.containerKey === key,
        ) ??
        findStackHeader(root.value, key));
    target?.focus({ preventScroll: true });
  },
);
</script>

<template>
  <div ref="root" class="network-topology min-w-0 pb-4" data-test="network-topology">
    <template v-if="loading && containers.length === 0" />
    <EmptyState v-else-if="allContainers.length === 0" icon="network" :message="t('networkTopology.empty')" />
    <EmptyState
      v-else-if="containers.length === 0"
      icon="filter"
      :message="t('containerComponents.groupedViews.emptyState')"
      :show-clear="filtered"
      @clear="emit('clear-filters')" />
    <template v-else>
      <div v-if="networks.length || canCollapse" class="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1">
        <div v-if="networks.length" class="flex min-h-11 flex-wrap items-center gap-x-2 md:min-h-8">
          <ToggleSwitch
            size="sm"
            :model-value="sharedOnly"
            :aria-label="t('networkTopology.sharedOnly')"
            @update:model-value="emit('update:sharedOnly', $event)" />
          <span class="text-2xs-plus font-medium dd-text" aria-hidden="true">{{ t('networkTopology.sharedOnly') }}</span>
          <span class="ms-2 text-2xs-plus dd-text-muted" role="status" data-test="hidden-networks">
            {{ hiddenNetworks ? t('networkTopology.networksHidden', { count: hiddenNetworks }, hiddenNetworks) : '' }}
          </span>
        </div>
        <AppButton
          v-if="canCollapse"
          size="sm"
          variant="secondary"
          weight="semibold"
          class="ms-auto"
          data-test="toggle-all"
          @click="toggleAll">
          {{ t(`containerComponents.listContent.${allCollapsed ? 'expandAll' : 'collapseAll'}`) }}
        </AppButton>
      </div>
      <div class="flex flex-col gap-8">
        <div v-for="scope in scopes" :key="scope.key" data-test="scope">
          <div v-if="scopes.length > 1" class="mb-3 flex flex-wrap items-baseline gap-x-3" data-test="scope-heading">
            <h2 class="text-sm font-semibold dd-text">{{ scopeLabel(scope) }}</h2>
            <p class="flex flex-wrap gap-x-3 text-2xs-plus">
              <span v-for="count in scopeCounts(scope)" :key="count.text" :class="count.tone">{{ count.text }}</span>
            </p>
          </div>
          <p v-if="offlineAgents.has(scope.agent)" class="mb-3 flex flex-wrap gap-x-2 text-xs dd-text-warning" role="status" data-test="offline-scope">
            <span>{{ t('containerComponents.fleetHealth.disconnected') }}</span>
            <span>{{ t('containerComponents.fleetHealth.lastKnown') }}</span>
            <span v-if="offlineTime(scope.agent)">{{ t('containerComponents.fleetHealth.lastSeen', { value: offlineTime(scope.agent) }) }}</span>
          </p>
          <p v-if="!scope.reported" class="mb-3 text-xs dd-text-secondary" data-test="not-reported">
            {{ scope.agent ? t('networkTopology.agentNotReporting', { agent: scope.agent }) : t('networkTopology.localNotReporting') }}
          </p>
          <TopologyNetworkList
            v-if="narrow"
            :scope="scope"
            :shared-only="sharedOnly"
            :selected-id="selectedId"
            :indicators-of="indicatorsOf"
            @select="select"
            @filter-network="(name, scope) => emit('filter-network', name, scope)" />
          <TopologyDiagram
            v-else
            :scope="scope"
            :collapsed="collapsed"
            :narrow="measuredWidth > 0 && measuredWidth < 930"
            :shared-only="sharedOnly"
            :selected-id="selectedId"
            :indicators-of="indicatorsOf"
            @toggle="toggle"
            @select="select"
            @filter-network="(name, scope) => emit('filter-network', name, scope)" />
        </div>
      </div>
    </template>
  </div>
</template>
