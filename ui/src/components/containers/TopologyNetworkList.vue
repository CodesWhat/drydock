<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AppIconButton from '../AppIconButton.vue';
import { useKeepNodeFocus } from '../../composables/useKeepNodeFocus';
import type { Container } from '../../types/container';
import {
  countContainers,
  describeNetwork,
  isSharedNetwork,
  orderRows,
  sharingWith,
  TOPOLOGY_TOUCH_UNITS,
  type TopologyRow,
  type TopologyScope,
} from '../../utils/network-topology';
import type { TopologyIndicator } from '../../utils/topology-indicators';
import TopologyContainerButton from './TopologyContainerButton.vue';

const props = defineProps<{
  scope: TopologyScope;
  sharedOnly: boolean;
  selectedId?: string;
  indicatorsOf: (container: Container) => readonly TopologyIndicator[];
}>();

const emit = defineEmits<{
  select: [container: Container, event: MouseEvent];
  'filter-network': [name: string, scope: string];
}>();

const { t } = useI18n();
const root = ref<HTMLElement | null>(null);
useKeepNodeFocus(root);

const pickedNetwork = ref<string>();
const dismissed = ref<string>();
const rows = computed(() => props.scope.groups.flatMap((group) => group.rows));
const selected = computed(() =>
  props.selectedId === dismissed.value
    ? undefined
    : rows.value.find((row) => row.container.id === props.selectedId),
);
const peers = computed(() =>
  selected.value ? sharingWith(props.scope, selected.value) : new Set<string>(),
);
watch(
  () => props.selectedId,
  () => {
    dismissed.value = undefined;
    pickedNetwork.value = undefined;
  },
);
function clearTrace() {
  pickedNetwork.value = undefined;
  dismissed.value = props.selectedId;
}
function onKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') clearTrace();
}
onMounted(() => window.addEventListener('keydown', onKeyDown));
onUnmounted(() => window.removeEventListener('keydown', onKeyDown));

const sections = computed(() => {
  const networks = props.scope.networks
    .filter((network) => !props.sharedOnly || isSharedNetwork(network))
    .map((network) => {
      const words = describeNetwork(network, t);
      return {
        key: network.key,
        name: network.name,
        title: words.title,
        meta: [words.note, words.meta].filter(Boolean).join(', '),
        updates: words.updates,
        all: words.all,
        network: true,
        rows: orderRows(network.rows),
      };
    });
  const without = (title: string, matched: TopologyRow[]) => ({
    key: JSON.stringify(['without', props.scope.key, title]),
    name: '',
    title,
    meta: countContainers(matched.length, t),
    updates: '',
    all: '',
    network: false,
    rows: orderRows(matched),
  });
  const extra = [
    without(
      t('networkTopology.noNetwork'),
      rows.value.filter((row) => row.networks?.length === 0),
    ),
    without(
      t('networkTopology.notReported'),
      rows.value.filter((row) => !row.networks),
    ),
  ];
  return [...networks, ...extra.filter((section) => section.rows.length > 0)];
});
const picked = computed(() =>
  sections.value.find((section) => section.key === pickedNetwork.value),
);

function faded(row: TopologyRow) {
  if (picked.value) return !row.networks?.includes(picked.value.name);
  return !!selected.value && row !== selected.value && !peers.value.has(row.container.id);
}
</script>

<template>
  <div ref="root" class="flex flex-col gap-5" :style="{ '--topology-row': TOPOLOGY_TOUCH_UNITS.row, '--topology-unit': 'max(1rem, 16px)' }">
    <div v-if="selected || picked" class="flex flex-wrap items-center gap-x-3" data-test="trace-summary">
      <p v-if="picked" class="text-xs dd-text-secondary" role="status">{{ picked.title }} · {{ picked.meta }}</p>
      <p v-else-if="selected" class="text-xs dd-text-secondary" role="status">
        {{ t('networkTopology.sharesWith', { name: selected.container.name, count: peers.size }, peers.size) }}
      </p>
      <AppButton size="sm" variant="plain" class="min-h-11" @click="clearTrace">
        {{ t('containerComponents.selection.clear') }}
      </AppButton>
    </div>
    <section v-for="section in sections" :key="section.key" class="dd-rounded dd-bg-card overflow-hidden" data-test="network-section">
      <div class="topology-section-heading flex items-stretch" :class="{ 'is-picked': pickedNetwork === section.key }">
        <h3 class="min-w-0 flex-1">
        <AppButton
          v-if="section.network"
          size="md"
          variant="plain"
          weight="none"
          class="topology-heading flex w-full min-h-11 items-center gap-2 py-2 text-start"
          data-test="network-node"
          :data-node="section.key"
          :aria-pressed="pickedNetwork === section.key"
          @click="pickedNetwork = section.key">
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="topology-name truncate text-sm font-semibold dd-text">{{ section.title }}</span>
            <span class="flex flex-wrap gap-x-2 text-2xs font-normal dd-text-muted">
              <span>{{ section.meta }}</span>
              <span v-if="section.updates" class="font-semibold dd-text-warning">{{ section.updates }}</span>
            </span>
          </span>
        </AppButton>
        <span v-else class="flex min-h-11 flex-col justify-center px-2.5 py-2">
          <span class="topology-name truncate text-sm font-semibold dd-text">{{ section.title }}</span>
          <span class="text-2xs font-normal dd-text-muted">{{ section.meta }}</span>
        </span>
        </h3>
        <AppIconButton
          v-if="section.network"
          icon="filter" size="toolbar"
          variant="muted"
          class="min-w-11 justify-center"
          data-test="filter-network"
          :aria-label="t('networkTopology.filterByNetwork', { name: section.title, details: section.all })"
          @click="emit('filter-network', section.name, scope.key)" />
      </div>
      <ul>
        <li v-for="row in section.rows" :key="row.key">
          <TopologyContainerButton
            :row="row"
            :absence="false"
            stacked
            :indicators="indicatorsOf(row.container)"
            :selected="row.container.id === selectedId"
            :faded="faded(row)"
            :class="{ 'dd-bg-elevated': row.container.id === selectedId, 'topology-dependent': row.namespace?.key }"
            :data-node="JSON.stringify([row.key, section.key])"
            :data-group="section.network ? section.key : undefined"
            @click="emit('select', row.container, $event)" />
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.topology-heading {
  padding-inline: 0.625rem;
}
.topology-section-heading {
  border-bottom: 1px solid var(--dd-border-strong);
}
.topology-section-heading.is-picked {
  box-shadow: inset 0 0 0 1px var(--dd-primary);
  background-color: var(--dd-bg-elevated);
}
.topology-dependent {
  padding-inline-start: 2.25rem;
}
</style>
