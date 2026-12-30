<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { updateKindColor } from '../../utils/display';
import { isUnhealthy, type TopologyRow } from '../../utils/network-topology';
import { parsePortEntry } from '../../utils/ports';
import type { TopologyIndicator } from '../../utils/topology-indicators';
import { getUpdateKindLabel } from '../../utils/update-kind-labels';
import AppBadge from '../AppBadge.vue';
import StatusDot from '../StatusDot.vue';

const props = defineProps<{
  row: TopologyRow;
  /** Say when the row has no network; off where a heading or scope notice already does. */
  absence: boolean;
  selected: boolean;
  faded?: boolean;
  /** Two lines, for the small screen list. */
  stacked?: boolean;
  indicators: readonly TopologyIndicator[];
}>();

const { t } = useI18n();

const name = computed(() => props.row.container.name);
const running = computed(() => props.row.container.status === 'running');
const unhealthy = computed(() => isUnhealthy(props.row.container));
// The same words the list's status column shows.
const state = computed(() => t(`containersView.status.${running.value ? 'running' : 'stopped'}`));
const stateWord = computed(() => (unhealthy.value ? t('networkTopology.unhealthy') : state.value));
const healthy = computed(() => running.value && !unhealthy.value);
const kind = computed(() => getUpdateKindLabel(props.row.container.updateKind, t));

/** Ports reachable from outside, once per host port; IPv4 and IPv6 bindings are one. */
const ports = computed(() => {
  const published = new Map<string, { short: string; full: string }>();
  for (const raw of props.row.container.details.ports) {
    const port = parsePortEntry(raw);
    if (!port?.published) continue;
    const suffix = port.protocol === 'udp' ? '/udp' : '';
    published.set(`${port.hostPort}${suffix}`, {
      short: `${port.hostPort}${suffix}`,
      full: `${port.hostPort}->${port.containerPort}/${port.protocol}`,
    });
  }
  return [...published.values()];
});
const portSummary = computed(() => {
  const [first, ...rest] = ports.value;
  if (!first) return '';
  return rest.length ? `${first.short} +${rest.length}` : first.short;
});
const portList = computed(() =>
  ports.value.length
    ? t('networkTopology.ports', { ports: ports.value.map((port) => port.full).join(', ') })
    : '',
);

/** Keep "80 +2" in that order inside right-to-left text. */
const isolate = (value: string) => `\u2066${value}\u2069`;

const usage = computed(() => {
  const { namespace } = props.row;
  if (!namespace) return '';
  if (!namespace.name) return t('networkTopology.parentMissing');
  return t('networkTopology.usesNetwork', { name: namespace.name });
});
const missing = computed(() => {
  const { networks, namespace } = props.row;
  if (!props.absence || namespace) return '';
  if (!networks) return t('networkTopology.notReported');
  return networks.length === 0 ? t('networkTopology.noNetwork') : '';
});
// In the diagram a linked row says whose network it uses on the link underneath.
const linkBelow = computed(() => !props.stacked && !!props.row.namespace?.linked);
const users = computed(() => {
  const count = props.row.usedBy;
  return count ? t('networkTopology.networkUsers', { count }, count) : '';
});
const note = computed(() => (linkBelow.value ? '' : usage.value) || missing.value || users.value);

const accessibleName = computed(() => {
  const { networks } = props.row;
  return [
    name.value,
    state.value,
    unhealthy.value ? t('networkTopology.unhealthy') : '',
    kind.value,
    ...props.indicators.map((indicator) => indicator.label),
    usage.value || missing.value || users.value,
    networks?.length ? t('networkTopology.networksOf', { networks: networks.join(', ') }) : '',
    portList.value,
  ]
    .filter(Boolean)
    .join(', ');
});
const hint = computed(() =>
  [name.value, note.value, ...props.indicators.map((indicator) => indicator.detail), portList.value]
    .filter(Boolean)
    .join('\n'),
);
</script>

<template>
  <AppButton
    size="md"
    variant="plain"
    weight="none"
    class="topology-container"
    :class="{ 'is-faded': faded && !unhealthy, 'topology-stacked': stacked }"
    data-test="container-node"
    :data-container-key="row.key"
    :tooltip="{ value: hint, showDelay: 400 }"
    :aria-label="accessibleName"
    :aria-current="selected ? 'true' : undefined">
    <ContainerIcon :icon="row.container.icon" :size="18" class="topology-icon shrink-0" />
    <span class="flex min-w-0 flex-1 text-start" :class="stacked ? 'flex-col' : 'items-baseline gap-3'">
      <span class="topology-name truncate min-w-0 text-xs font-medium dd-text">{{ name }}</span>
      <span v-if="note || (stacked && portSummary)" class="flex min-w-0 shrink-[100] gap-x-2 text-2xs dd-text-muted" :class="{ 'flex-wrap': stacked }">
        <span v-if="note" class="topology-note min-w-0" :class="stacked ? 'break-words' : 'truncate'">{{ note }}</span>
        <span v-if="stacked && portSummary" class="topology-ports shrink-0">
          {{ t('networkTopology.portSummary', { ports: isolate(portSummary) }) }}
        </span>
      </span>
    </span>
    <span v-if="!stacked && portSummary" dir="ltr" class="topology-ports shrink-0 text-2xs font-mono dd-text-muted">:{{ portSummary }}</span>
    <AppIcon
      v-for="indicator in indicators"
      :key="indicator.id"
      :name="indicator.icon"
      :size="12"
      class="shrink-0"
      :data-indicator="indicator.id"
      :style="{ color: indicator.color }" />
    <span class="topology-kind flex shrink-0 justify-end">
      <AppBadge v-if="kind" :custom="updateKindColor(row.container.updateKind)" size="xs" :uppercase="false">{{ kind }}</AppBadge>
    </span>
    <span
      class="topology-state flex shrink-0 items-center gap-1.5 text-2xs font-medium"
      :class="healthy ? 'dd-text-success' : 'dd-text-danger'">
      <StatusDot :status="healthy ? 'running' : 'stopped'" />
      {{ stateWord }}
    </span>
  </AppButton>
</template>

<style scoped>
.topology-container {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
  height: calc(var(--topology-row) * var(--topology-unit));
  padding: 0 0.625rem;
  line-height: 1.25;
}
.topology-stacked {
  min-height: calc(var(--topology-row) * var(--topology-unit));
  height: auto;
  padding-block: 0.375rem;
}
.topology-container.is-faded :is(.dd-text, .dd-text-success, .dd-text-danger) {
  color: var(--dd-text-muted);
}
.topology-container.is-faded .topology-icon {
  opacity: 0.5;
}
.topology-kind {
  min-width: 3rem;
}
.topology-state {
  min-width: 4.75rem;
}
</style>
