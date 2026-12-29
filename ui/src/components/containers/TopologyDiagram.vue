<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AppIconButton from '../AppIconButton.vue';
import { findTopologyNode, useKeepNodeFocus } from '../../composables/useKeepNodeFocus';
import type { Container } from '../../types/container';
import { updateKindColor } from '../../utils/display';
import {
  countContainers,
  countUpdates,
  describeNetwork,
  isBigScope,
  isUnhealthy,
  layoutTopologyScope,
  sharingWith,
  traceTopology,
  visibleNetworks,
  TOPOLOGY_TOUCH_UNITS,
  TOPOLOGY_UNITS,
  type TopologyEdge,
  type TopologyGroup,
  type TopologyNetwork,
  type TopologyRow,
  type TopologyScope,
} from '../../utils/network-topology';
import type { TopologyIndicator } from '../../utils/topology-indicators';
import AppBadge from '../AppBadge.vue';
import StatusDot from '../StatusDot.vue';
import TopologyContainerButton from './TopologyContainerButton.vue';

const props = defineProps<{
  scope: TopologyScope;
  collapsed: ReadonlySet<string>;
  sharedOnly: boolean;
  narrow: boolean;
  selectedId?: string;
  indicatorsOf: (container: Container) => readonly TopologyIndicator[];
}>();

const emit = defineEmits<{
  toggle: [groupKey: string];
  select: [container: Container, event: MouseEvent];
  'filter-network': [name: string, scope: string];
}>();

const { t } = useI18n();
const root = ref<HTMLElement | null>(null);
useKeepNodeFocus(root);

const units = window.matchMedia?.('(pointer: coarse)')?.matches
  ? TOPOLOGY_TOUCH_UNITS
  : TOPOLOGY_UNITS;

const showSingleStack = ref(false);
const big = computed(() => isBigScope(props.scope));
const hideSingleStack = computed(() => props.sharedOnly || (big.value && !showSingleStack.value));
const visible = computed(() => visibleNetworks(props.scope, hideSingleStack.value));
const foldedCount = computed(() =>
  props.sharedOnly || !big.value || showSingleStack.value
    ? 0
    : props.scope.networks.length - visible.value.length,
);

const layout = computed(() =>
  layoutTopologyScope(props.scope, {
    isCollapsed: (key) => props.collapsed.has(key),
    networks: visible.value,
    units,
    narrow: props.narrow,
    big: big.value,
    fold: foldedCount.value > 0,
  }),
);

// The trace: hover and focus win over a tapped link, which wins over the open row.
const hovered = ref<string>();
const focused = ref<string>();
const pinned = ref<string>();
const dismissed = ref<string>();
watch(
  () => props.selectedId,
  () => {
    pinned.value = undefined;
    dismissed.value = undefined;
  },
);

const rows = computed(() => props.scope.groups.flatMap((group) => group.rows));
const selected = computed(() =>
  props.selectedId === dismissed.value
    ? undefined
    : rows.value.find((row) => row.container.id === props.selectedId),
);
const peerCount = computed(() =>
  selected.value ? sharingWith(props.scope, selected.value).size : 0,
);
const networkSelection = computed(() =>
  visible.value.find((network) => network.key === pinned.value),
);

const related = computed(() => {
  const active = hovered.value ?? focused.value ?? pinned.value ?? selected.value?.key;
  if (
    !active ||
    props.scope.networks.some(
      (network) => network.key === active && !visible.value.includes(network),
    )
  )
    return;
  return traceTopology(layout.value.edges, props.scope, active, props.collapsed);
});

function resetTrace() {
  hovered.value = focused.value = pinned.value = undefined;
  dismissed.value = props.selectedId;
}
function clearTrace(event: KeyboardEvent) {
  if (event.key === 'Escape') resetTrace();
}
onMounted(() => window.addEventListener('keydown', clearTrace));
onUnmounted(() => window.removeEventListener('keydown', clearTrace));

// Draw the strongest paths last so crossings stay legible.
function edgeOrder(edge: TopologyEdge) {
  if (related.value?.own.has(edge.key)) return 2;
  return related.value?.peers.has(edge.key) ? 1 : 0;
}
const edges = computed(() =>
  related.value
    ? [...layout.value.edges].sort((a, b) => edgeOrder(a) - edgeOrder(b))
    : layout.value.edges,
);

function nodeClass(key: string, urgent = false) {
  if (!related.value) return '';
  if (related.value.nodes.has(key)) return 'is-active';
  return urgent ? '' : 'is-faded';
}
function edgeClass(key: string) {
  if (!related.value) return '';
  if (related.value.own.has(key)) return 'is-active';
  return related.value.peers.has(key) ? 'is-peer' : 'is-faded';
}

const activeByColumn = ref<Record<string, string>>({});
const columnNodes = computed(() => ({
  stacks: layout.value.groups.flatMap(({ group, collapsed }) => [
    group.key,
    ...(collapsed
      ? []
      : group.rows.flatMap((row) => [
          row.key,
          ...(row.namespace?.linked ? [ownerLinkKey(row)] : []),
        ])),
  ]),
  networks: [
    ...layout.value.networks.map(({ network }) => network.key),
    ...(layout.value.fold ? ['fold'] : []),
  ],
}));
type Column = keyof typeof columnNodes.value;

function ownerLinkKey(row: TopologyRow) {
  return JSON.stringify([row.key, 'link']);
}

function tabIndex(column: Column, key: string) {
  const nodes = columnNodes.value[column];
  const active = activeByColumn.value[column];
  return key === (active && nodes.includes(active) ? active : nodes[0]) ? 0 : -1;
}

function moveFocus(event: KeyboardEvent, column: Column) {
  const node = nodeOf(event.target);
  if (!node?.dataset.node) return;
  const nodes = columnNodes.value[column];
  const index = nodes.indexOf(column === 'networks' ? traceOf(node)! : node.dataset.node);
  if (index < 0) return;
  let next: string | undefined;
  switch (event.key) {
    case 'ArrowDown':
      next = nodes[Math.min(index + 1, nodes.length - 1)];
      break;
    case 'ArrowUp':
      next = nodes[Math.max(index - 1, 0)];
      break;
    case 'Home':
      next = nodes[0];
      break;
    case 'End':
      next = nodes.at(-1);
      break;
    default:
      return;
  }
  event.preventDefault();
  findTopologyNode(root.value!, next!)?.focus();
}

function nodeOf(target: EventTarget | null) {
  return (target as Element).closest<HTMLElement>('[data-node]');
}
const traceOf = (node: HTMLElement | null) => node?.dataset.trace ?? node?.dataset.node;

function isKeyboardFocus(element: Element) {
  try {
    return element.matches(':focus-visible');
  } catch {
    return true;
  }
}

function onPointerOver(event: PointerEvent) {
  if (event.pointerType !== 'touch') hovered.value = traceOf(nodeOf(event.target));
}

function onFocusIn(event: FocusEvent) {
  const node = nodeOf(event.target);
  focused.value = node && isKeyboardFocus(node) ? traceOf(node) : undefined;
  const column = node?.closest<HTMLElement>('[data-column]')?.dataset.column;
  if (column && node?.dataset.node) {
    activeByColumn.value[column] = column === 'networks' ? traceOf(node)! : node.dataset.node;
  }
}

function traceOwner(row: TopologyRow) {
  const owner = row.namespace!.key!;
  pinned.value = owner;
  const group = props.scope.groups.find((entry) => entry.rows.some((item) => item.key === owner))!;
  const target = props.collapsed.has(group.key) ? group.key : owner;
  findTopologyNode(root.value!, target)?.scrollIntoView?.({ block: 'nearest' });
}

const path = ({ y1, y2 }: TopologyEdge) => `M0 ${y1}C50 ${y1} 50 ${y2} 100 ${y2}`;
const slot = (top: number, size: number) => ({ '--top': top, '--size': size });
const stackName = (group: TopologyGroup) => group.stack || t('networkTopology.noStack');

function networkActionKey(key: string) {
  return JSON.stringify([key, 'filter']);
}

function switchNetworkAction(event: KeyboardEvent, key: string, toFilter: boolean) {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const rtl = getComputedStyle(root.value!).direction === 'rtl';
  const forward = event.key === (rtl ? 'ArrowLeft' : 'ArrowRight');
  if (forward !== toFilter) return;
  event.preventDefault();
  findTopologyNode(root.value!, toFilter ? networkActionKey(key) : key)?.focus();
}

async function revealNetworks() {
  const previouslyVisible = new Set(visible.value.map((network) => network.key));
  showSingleStack.value = true;
  await nextTick();
  const firstRevealed = layout.value.networks.find(
    ({ network }) => !previouslyVisible.has(network.key),
  );
  if (firstRevealed) findTopologyNode(root.value!, firstRevealed.network.key)?.focus();
}

// A newer tag without a known kind still gets a visible, neutral badge.
const updateColor = (group: TopologyGroup) => updateKindColor(group.updateKind ?? 'unknown');

function networkLabel(network: TopologyNetwork) {
  const { title, all } = describeNetwork(network, t);
  return t('networkTopology.filterByNetwork', { name: title, details: all });
}
</script>

<template>
  <div class="topology-surface">
    <div v-if="selected || networkSelection" class="mb-3 flex flex-wrap items-center gap-x-3" data-test="trace-summary">
      <p v-if="networkSelection" class="text-xs dd-text-secondary" role="status">
        {{ describeNetwork(networkSelection, t).title }} · {{ countContainers(networkSelection.containerCount, t) }}
      </p>
      <p v-else-if="selected" class="text-xs dd-text-secondary" role="status">
        {{ t('networkTopology.sharesWith', { name: selected.container.name, count: peerCount }, peerCount) }}
      </p>
      <AppButton size="sm" variant="plain" class="min-h-11 md:min-h-8" @click="resetTrace">
        {{ t('containerComponents.selection.clear') }}
      </AppButton>
    </div>
    <div
    ref="root"
    class="topology-diagram"
    role="group"
    :aria-label="t('networkTopology.title')"
    :style="{ '--topology-row': units.row, '--topology-header': units.header, '--topology-link': units.link }"
    @pointerover="onPointerOver"
    @pointerleave="hovered = undefined"
    @focusin="onFocusIn"
    @focusout="focused = undefined">
    <div class="topology-columns topology-body" :style="{ '--height': layout.height }">
      <ul class="topology-column" data-column="stacks" :aria-label="t('networkTopology.stacks')" @keydown="moveFocus($event, 'stacks')">
        <li
          v-for="entry in layout.groups"
          :key="entry.group.key"
          class="topology-slot topology-group dd-rounded dd-bg-card"
          data-test="group"
          :style="slot(entry.top, entry.height)">
          <AppButton
            size="md"
            variant="plain"
            weight="none"
            class="topology-node topology-header"
            :class="nodeClass(entry.group.key, entry.group.unhealthy > 0)"
            :tabindex="tabIndex('stacks', entry.group.key)"
            data-test="group-header"
            :data-node="entry.group.key"
            :aria-expanded="!entry.collapsed"
            :tooltip="{ value: stackName(entry.group), showDelay: 400 }"
            @click="emit('toggle', entry.group.key)">
            <AppIcon :name="entry.collapsed ? 'chevron-right' : 'chevron-down'" :size="12" class="topology-chevron shrink-0 dd-text-muted" />
            <span class="topology-name truncate min-w-0 text-xs font-semibold dd-text">{{ stackName(entry.group) }}</span>
            <span class="topology-count shrink-0 text-2xs dd-text-muted">{{ countContainers(entry.group.rows.length, t) }}</span>
            <span class="flex-1" />
            <AppBadge v-if="entry.group.updates" :custom="updateColor(entry.group)" size="xs" :uppercase="false" class="shrink-0">
              {{ countUpdates(entry.group.updates, t) }}
            </AppBadge>
            <span v-if="entry.group.unhealthy" class="shrink-0 text-2xs font-semibold dd-text-danger">
              {{ t('networkTopology.unhealthyCount', { count: entry.group.unhealthy }) }}
            </span>
            <span v-if="entry.group.stopped" class="shrink-0 text-2xs font-semibold dd-text-danger">
              {{ t('networkTopology.stoppedCount', { count: entry.group.stopped }) }}
            </span>
            <span v-if="!entry.group.unhealthy && !entry.group.stopped" class="topology-all-running shrink-0 text-2xs dd-text-muted">
              {{ t('networkTopology.allRunning') }}
            </span>
          </AppButton>
          <ul v-if="!entry.collapsed">
            <li v-for="row in entry.group.rows" :key="row.key">
              <TopologyContainerButton
                class="topology-node"
                :class="{ 'topology-dependent': row.namespace?.key && !row.namespace.linked }"
                :faded="!!related && !related.nodes.has(row.key)"
                :row="row"
                :absence="scope.reported"
                :indicators="indicatorsOf(row.container)"
                :selected="row.container.id === selectedId"
                :data-node="row.key"
                :tabindex="tabIndex('stacks', row.key)"
                :data-group="entry.group.key"
                @click="emit('select', row.container, $event)" />
              <AppButton
                v-if="row.namespace?.linked"
                size="md"
                variant="plain"
                weight="none"
                class="topology-node topology-link"
                :class="nodeClass(row.key)"
                data-test="owner-link"
                :data-node="ownerLinkKey(row)"
                :tabindex="tabIndex('stacks', ownerLinkKey(row))"
                :data-trace="row.namespace.key"
                :data-group="entry.group.key"
                @click="traceOwner(row)">
                <span class="truncate text-2xs font-medium underline underline-offset-2 text-drydock-secondary">
                  {{ t('networkTopology.usesNetwork', { name: row.namespace.name }) }}
                </span>
              </AppButton>
            </li>
          </ul>
        </li>
      </ul>
      <svg
        class="topology-edges"
        :viewBox="`0 0 100 ${layout.height}`"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false">
        <path
          v-for="edge in edges"
          :key="edge.key"
          data-test="edge"
          :data-from="edge.from"
          :data-to="edge.to"
          :class="edgeClass(edge.key)"
          :d="path(edge)"
          vector-effect="non-scaling-stroke" />
      </svg>
      <ul class="topology-column" data-column="networks" :aria-label="t('networkTopology.networks')" @keydown="moveFocus($event, 'networks')">
        <li
          v-for="placed in layout.networks"
          :key="placed.network.key"
          class="topology-slot"
          :style="slot(placed.top, placed.size)">
          <div class="topology-network dd-rounded dd-bg-card"
            :class="{ 'is-picked': pinned === placed.network.key }">
          <AppButton
            size="md"
            variant="plain"
            weight="none"
            class="topology-node topology-network-pick"
            :class="nodeClass(placed.network.key)"
            data-test="network-node"
            :data-node="placed.network.key"
            :tabindex="tabIndex('networks', placed.network.key)"
            :tooltip="{ value: describeNetwork(placed.network, t).title, showDelay: 400 }"
            :aria-label="describeNetwork(placed.network, t).all ? `${describeNetwork(placed.network, t).title}, ${describeNetwork(placed.network, t).all}` : describeNetwork(placed.network, t).title"
            :aria-pressed="pinned === placed.network.key"
            @click="pinned = placed.network.key"
            @keydown="switchNetworkAction($event, placed.network.key, true)">
            <span class="flex min-w-0 flex-1 flex-col gap-0.5 text-start">
              <span class="topology-name truncate text-xs font-semibold dd-text">{{ describeNetwork(placed.network, t).title }}</span>
              <span v-if="describeNetwork(placed.network, t).note" class="topology-note line-clamp-2 text-2xs dd-text-muted">
                {{ describeNetwork(placed.network, t).note }}
              </span>
              <span class="topology-meta break-words text-2xs dd-text-muted">
                {{ describeNetwork(placed.network, t).meta }}
                <span v-if="describeNetwork(placed.network, t).updates" class="ms-1 whitespace-nowrap font-semibold dd-text-warning">
                  {{ describeNetwork(placed.network, t).updates }}
                </span>
              </span>
            </span>
          </AppButton>
          <AppIconButton
            icon="filter" size="toolbar"
            variant="muted"
            class="topology-node topology-filter"
            :class="nodeClass(placed.network.key)"
            data-test="filter-network"
            :data-node="networkActionKey(placed.network.key)"
            :data-trace="placed.network.key"
            tabindex="-1"
            :tooltip="{ value: networkLabel(placed.network), showDelay: 400 }"
            :aria-label="networkLabel(placed.network)"
            @click="emit('filter-network', placed.network.name, scope.key)"
            @keydown="switchNetworkAction($event, placed.network.key, false)" />
          </div>
        </li>
        <li v-if="layout.fold" class="topology-slot" :style="slot(layout.fold.top, layout.fold.size)">
          <AppButton
            size="md"
            variant="secondary"
            class="topology-fold h-full w-full whitespace-normal text-start"
            data-node="fold"
            data-test="fold-networks"
            :tabindex="tabIndex('networks', 'fold')"
            @click="revealNetworks">
            {{ t('networkTopology.foldedNetworks', { count: foldedCount }, foldedCount) }}
          </AppButton>
        </li>
      </ul>
    </div>
    </div>
  </div>
</template>

<style scoped>
.topology-diagram {
  --topology-unit: 1rem;
  container-type: inline-size;
}
@media (pointer: coarse) {
  .topology-diagram {
    --topology-unit: max(1rem, 16px);
  }
}
.topology-columns {
  display: grid;
  grid-template-columns: minmax(0, 1.6fr) minmax(2.5rem, 0.7fr) minmax(0, 0.9fr);
}
.topology-body {
  height: calc(var(--height) * var(--topology-unit));
}
.topology-column {
  position: relative;
  min-width: 0;
}
.topology-slot {
  position: absolute;
  inset-inline: 0;
  top: calc(var(--top) * var(--topology-unit));
  height: calc(var(--size) * var(--topology-unit));
}
/* An outline takes no layout space, so rows stay where the edges expect them. */
.topology-group,
.topology-network {
  outline: 1px solid var(--dd-border-strong);
  outline-offset: -1px;
}
.topology-header {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  height: calc(var(--topology-header) * var(--topology-unit));
  padding: 0 0.625rem;
}
.topology-network {
  display: flex;
  align-items: center;
  gap: 0.625rem;
  width: 100%;
  height: 100%;
  padding: 0;
  line-height: 1.25;
}
.topology-network-pick {
  flex: 1;
  justify-content: flex-start;
  min-width: 0;
  height: 100%;
  padding-inline: 0.75rem 0;
}
.topology-filter {
  align-self: stretch;
  height: auto;
  min-width: 2rem;
  padding: 0;
}
@media (pointer: coarse) {
  .topology-filter {
    min-width: 44px;
  }
}
.topology-network.is-picked,
.topology-node[aria-current="true"] {
  box-shadow: inset 0 0 0 1px var(--dd-primary);
  background-color: var(--dd-bg-elevated);
}
.topology-dependent {
  position: relative;
  padding-inline-start: 2.25rem;
}
.topology-dependent::before {
  position: absolute;
  inset-inline-start: 0.9rem;
  inset-block-start: 0;
  width: 0.75rem;
  height: 50%;
  content: '';
  border-block-end: 1px solid var(--dd-border-strong);
  border-inline-start: 1px solid var(--dd-border-strong);
}
.topology-link {
  display: flex;
  align-items: flex-start;
  width: 100%;
  height: calc(var(--topology-link) * var(--topology-unit));
  padding-block: 0;
  padding-inline: 2.25rem 0.625rem;
  text-align: start;
}
.topology-node {
  transition: background-color 150ms ease-out;
}
.topology-node:hover {
  background-color: var(--dd-bg-elevated);
}
.topology-node.is-active:not(.topology-container, .topology-filter, .topology-network-pick) {
  outline: 2px solid var(--dd-primary);
  outline-offset: -2px;
}
/* A header on a traced row's path stays lit, but only the traced thing is outlined. */
.topology-header.is-active[aria-expanded="true"]:not(:hover, :focus-visible) {
  outline: none;
}
.topology-node.is-faded :is(.dd-text, .dd-text-success, .dd-text-danger, .dd-text-warning) {
  color: var(--dd-text-muted);
}
.topology-node:focus-visible {
  outline: 2px solid var(--dd-primary);
  outline-offset: -2px;
}
.topology-edges {
  display: block;
  width: 100%;
  height: 100%;
}
.topology-edges path {
  fill: none;
  stroke: var(--dd-text-muted);
  stroke-width: 1.25px;
  stroke-opacity: 0.6;
  transition: stroke-opacity 150ms ease-out;
}
.topology-edges path.is-active {
  stroke: var(--dd-primary);
  stroke-width: 2.5px;
  stroke-opacity: 1;
}
.topology-edges path.is-peer {
  stroke: var(--dd-primary);
  stroke-opacity: 0.85;
}
:global(html.light) .topology-edges path:not(.is-active, .is-peer, .is-faded) {
  stroke-opacity: 0.75;
}
.topology-edges path.is-faded {
  stroke-opacity: 0.12;
}
:global([dir="rtl"] .topology-edges) {
  transform: scaleX(-1);
}
@media (prefers-reduced-motion: reduce) {
  .topology-node,
  .topology-edges path {
    transition: none;
  }
}
@container (max-width: 58rem) {
  .topology-group :deep(.topology-ports) {
    display: none;
  }
  .topology-header,
  .topology-network-pick,
  .topology-group :deep(.topology-container) {
    gap: 0.375rem;
    padding-left: 0.5rem;
    padding-right: 0.5rem;
  }
  .topology-group :deep(.topology-kind),
  .topology-group :deep(.topology-state) {
    min-width: 0;
  }
}
</style>
