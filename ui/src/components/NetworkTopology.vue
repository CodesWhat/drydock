<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import AppButton from './AppButton.vue';

interface TopologyContainer {
  id: string;
  name: string;
  networks?: readonly string[];
  watcher?: string;
  agent?: string;
  labels?: Readonly<Record<string, string>>;
  compose_project?: string;
}

const props = defineProps<{ containers: readonly TopologyContainer[] }>();
const { t } = useI18n();
const id = useId();
const networkFilter = ref('');
const stackFilter = ref('');
const labelFilter = ref('');
const scopeKey = (container: TopologyContainer) =>
  JSON.stringify([container.agent ?? '', container.watcher ?? '']);
const scopeLabel = (container: TopologyContainer) =>
  t('networkTopology.scope', {
    agent: container.agent || t('networkTopology.localAgent'),
    watcher: container.watcher || t('networkTopology.defaultWatcher'),
  });
const networksOf = (container: TopologyContainer) =>
  [...new Set(container.networks ?? [])].filter((name) => name.length > 0).sort();
const stackOf = (container: TopologyContainer) =>
  container.compose_project || container.labels?.['com.docker.compose.project'] || '';
const scopedValue = (container: TopologyContainer, name: string) =>
  JSON.stringify([scopeKey(container), name]);

const networkOptions = computed(() => {
  const options = new Map<string, string>();
  for (const container of props.containers) {
    for (const name of networksOf(container)) {
      options.set(scopedValue(container, name), `${name} (${scopeLabel(container)})`);
    }
  }
  return [...options].sort((a, b) => a[1].localeCompare(b[1]));
});
const stackOptions = computed(() => {
  const options = new Map<string, string>();
  for (const container of props.containers) {
    const stack = stackOf(container);
    if (stack) options.set(scopedValue(container, stack), `${stack} (${scopeLabel(container)})`);
  }
  return [...options].sort((a, b) => a[1].localeCompare(b[1]));
});
const labelOptions = computed(() => {
  const options = new Map<string, string>();
  for (const container of props.containers) {
    for (const [key, value] of Object.entries(container.labels ?? {})) {
      options.set(JSON.stringify([key, value]), `${key}=${value}`);
    }
  }
  return [...options].sort((a, b) => a[1].localeCompare(b[1]));
});
for (const [options, selection] of [
  [networkOptions, networkFilter],
  [stackOptions, stackFilter],
  [labelOptions, labelFilter],
] as const) {
  watch(options, (values) => {
    if (selection.value && !values.some(([value]) => value === selection.value))
      selection.value = '';
  });
}
const visibleContainers = computed(() =>
  props.containers.filter((container) => {
    if (
      networkFilter.value &&
      !networksOf(container).some((name) => scopedValue(container, name) === networkFilter.value)
    )
      return false;
    if (stackFilter.value && scopedValue(container, stackOf(container)) !== stackFilter.value)
      return false;
    if (
      labelFilter.value &&
      !Object.entries(container.labels ?? {}).some(
        ([key, value]) => JSON.stringify([key, value]) === labelFilter.value,
      )
    )
      return false;
    return true;
  }),
);
const groups = computed(() => {
  const scopes = new Map<string, { key: string; label: string; containers: TopologyContainer[] }>();
  for (const container of visibleContainers.value) {
    const key = scopeKey(container);
    let group = scopes.get(key);
    if (!group) {
      group = { key, label: scopeLabel(container), containers: [] };
      scopes.set(key, group);
    }
    group.containers.push(container);
  }
  return [...scopes.values()]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((group) => {
      const containers = [...group.containers].sort(
        (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
      const networks = [...new Set(containers.flatMap(networksOf))].sort();
      const networkRows = new Map(networks.map((name, index) => [name, index]));
      const edges = containers.flatMap((container, row) =>
        networksOf(container).map((name) => ({
          key: JSON.stringify([container.id, name]),
          container: container.id,
          network: name,
          y1: 64 + row * 52,
          y2: 64 + (networkRows.get(name) ?? 0) * 52,
        })),
      );
      return {
        ...group,
        containers,
        networks,
        edges,
        height: Math.max(containers.length, networks.length) * 52 + 48,
      };
    });
});
function clearFilters() {
  networkFilter.value = '';
  stackFilter.value = '';
  labelFilter.value = '';
}
</script>

<template>
  <section class="network-topology dd-text" :aria-labelledby="`${id}-title`">
    <h2 :id="`${id}-title`" class="text-lg font-semibold">{{ t('networkTopology.title') }}</h2>
    <div class="topology-filters">
      <label :for="`${id}-network`">{{ t('networkTopology.networkFilter') }}
        <select :id="`${id}-network`" v-model="networkFilter" data-test="network-filter">
          <option value="">{{ t('networkTopology.allNetworks') }}</option>
          <option v-for="[value, label] in networkOptions" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <label :for="`${id}-stack`">{{ t('networkTopology.stackFilter') }}
        <select :id="`${id}-stack`" v-model="stackFilter" data-test="stack-filter">
          <option value="">{{ t('networkTopology.allStacks') }}</option>
          <option v-for="[value, label] in stackOptions" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <label :for="`${id}-label`">{{ t('networkTopology.labelFilter') }}
        <select :id="`${id}-label`" v-model="labelFilter" data-test="label-filter">
          <option value="">{{ t('networkTopology.allLabels') }}</option>
          <option v-for="[value, label] in labelOptions" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <AppButton size="xs" variant="outlined" @click="clearFilters">{{ t('networkTopology.clearFilters') }}</AppButton>
    </div>
    <p role="status" class="text-sm dd-text-muted">{{ t('networkTopology.count', { count: visibleContainers.length }) }}</p>
    <p v-if="!groups.length" data-test="empty">{{ t(containers.length ? 'networkTopology.noMatches' : 'networkTopology.empty') }}</p>
    <article v-for="group in groups" :key="group.key" class="topology-scope" data-test="scope">
      <h3 class="font-semibold">{{ group.label }}</h3>
      <div class="topology-scroll">
        <svg :viewBox="`0 0 800 ${group.height}`" :height="group.height" aria-hidden="true" focusable="false" class="topology-graph">
          <text x="16" y="22" class="topology-heading">{{ t('networkTopology.containers') }}</text>
          <text x="556" y="22" class="topology-heading">{{ t('networkTopology.networks') }}</text>
          <path v-for="edge in group.edges" :key="edge.key" :data-container="edge.container" :data-network="edge.network" data-test="edge"
                :d="`M 244 ${edge.y1} C 390 ${edge.y1}, 410 ${edge.y2}, 556 ${edge.y2}`" class="topology-edge" />
          <g v-for="(container, row) in group.containers" :key="container.id" data-test="container-node">
            <title>{{ container.name }}</title>
            <rect x="16" :y="44 + row * 52" width="228" height="40" rx="6" class="topology-container" />
            <text x="28" :y="69 + row * 52">{{ container.name.length > 27 ? `${container.name.slice(0, 26)}…` : container.name }}</text>
          </g>
          <g v-for="(network, row) in group.networks" :key="network" data-test="network-node">
            <title>{{ network }}</title>
            <rect x="556" :y="44 + row * 52" width="228" height="40" rx="20" class="topology-network" />
            <text x="568" :y="69 + row * 52">{{ network.length > 27 ? `${network.slice(0, 26)}…` : network }}</text>
          </g>
        </svg>
      </div>
      <details>
        <summary>{{ t('networkTopology.connectionList') }}</summary>
        <ul>
          <li v-for="container in group.containers" :key="container.id" data-test="connection">
            {{ t('networkTopology.connection', { name: container.name, networks: networksOf(container).join(', ') || t('networkTopology.noNetworks') }) }}
          </li>
        </ul>
      </details>
    </article>
  </section>
</template>

<style scoped>
.topology-filters { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-block: 1rem; align-items: end; }
.topology-filters label { display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; }
.topology-filters select { color: var(--dd-text); background: var(--dd-bg-card); border: 1px solid var(--dd-border); border-radius: 0.375rem; padding: 0.5rem; max-width: 100%; }
.topology-filters :is(select, button):focus-visible, summary:focus-visible { outline: 2px solid var(--dd-secondary); outline-offset: 2px; }
.topology-scope { margin-block: 1rem; padding: 1rem; border: 1px solid var(--dd-border); border-radius: 0.5rem; background: var(--dd-bg-card); }
.topology-scroll { overflow-x: auto; }
.topology-graph { width: 100%; min-width: 640px; display: block; }
.topology-graph text { fill: currentColor; font-size: 14px; }
.topology-heading { font-weight: 600; }
.topology-edge { fill: none; stroke: var(--dd-secondary, currentColor); stroke-width: 2; }
.topology-container, .topology-network { fill: var(--dd-bg-card); stroke: currentColor; }
.topology-network { stroke-dasharray: 4 2; }
summary { cursor: pointer; }
ul { padding-inline-start: 1.5rem; list-style: disc; }
</style>
