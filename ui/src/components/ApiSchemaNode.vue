<script setup lang="ts">
/**
 * ApiSchemaNode: one row of the API explorer's schema tree, recursive.
 *
 * A row with children is a button that expands and collapses them. A circular
 * or unresolved `$ref` has no children and renders as a flagged leaf, so a
 * self-referential schema never expands forever.
 */
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import type { SchemaTreeNode } from '../utils/openapi-explorer';
import AppButton from './AppButton.vue';
import AppIcon from './AppIcon.vue';

const props = withDefaults(
  defineProps<{
    node: SchemaTreeNode;
    defaultOpen?: boolean;
  }>(),
  { defaultOpen: false },
);

const { t } = useI18n();
const open = ref(props.defaultOpen);
const expandable = computed(() => props.node.children.length > 0);
const displayName = computed(() => props.node.key || props.node.refName || props.node.label);
const typeText = computed(() => {
  const { refName, label, format } = props.node;
  const base = refName && refName !== label ? `${refName} · ${label}` : label;
  return format ? `${base} (${format})` : base;
});
</script>

<template>
  <li class="py-0.5" data-testid="schema-node">
    <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <AppButton
        v-if="expandable"
        size="none"
        variant="plain"
        weight="none"
        class="inline-flex items-center gap-1 font-mono text-2xs-plus font-semibold dd-text hover:underline"
        :aria-expanded="open"
        @click="open = !open"
      >
        <AppIcon :name="open ? 'chevron-down' : 'chevron-right'" :size="11" class="dd-text-muted" />
        {{ displayName }}
      </AppButton>
      <span v-else class="font-mono text-2xs-plus font-semibold dd-text">{{ displayName }}</span>
      <span class="font-mono text-2xs dd-text-muted" data-testid="schema-type">{{ typeText }}</span>
      <span v-if="node.required" class="text-2xs dd-text-warning">{{ t('apiExplorerView.schema.required') }}</span>
      <span v-if="node.circular" class="text-2xs dd-text-muted" data-testid="schema-circular">{{ t('apiExplorerView.schema.circular') }}</span>
      <span v-if="node.unresolved" class="text-2xs dd-text-danger" data-testid="schema-unresolved">{{ t('apiExplorerView.schema.unresolved') }}</span>
    </div>
    <p v-if="node.description" class="text-2xs dd-text-muted whitespace-pre-wrap break-words ps-4">{{ node.description }}</p>
    <p v-if="node.enumValues && node.enumValues.length > 0" class="text-2xs dd-text-muted ps-4 break-words" data-testid="schema-enum">
      {{ t('apiExplorerView.schema.values') }}
      <code v-for="value in node.enumValues" :key="value" class="font-mono dd-text-secondary me-1.5">{{ value }}</code>
    </p>
    <ul v-if="expandable && open" class="ms-3 ps-2">
      <ApiSchemaNode v-for="(child, index) in node.children" :key="`${child.key}-${index}`" :node="child" />
    </ul>
  </li>
</template>
