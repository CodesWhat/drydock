<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ContainerLinks } from '../../types/container';
import { isHttpUrl } from '../../utils/http-url';
import AppIconButton from '../AppIconButton.vue';
import type { IconButtonSize } from '../appIconButtonSizes';

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    links?: ContainerLinks;
    iconSize?: IconButtonSize;
  }>(),
  { iconSize: 'sm' },
);

// The URL comes from the container's labels, so the name shown for a link
// carries its real destination and says the link is container-provided.
function describeLink(label: string, href: string): string {
  return t('containerComponents.labelLinks.containerProvided', {
    label,
    host: new URL(href).hostname,
  });
}

const entries = computed(() =>
  [
    {
      key: 'doc',
      icon: 'book',
      href: props.links?.doc,
      label: t('containerComponents.labelLinks.doc'),
      testId: 'doc-link',
    },
    {
      key: 'changelog',
      icon: 'file-text',
      href: props.links?.changelog,
      label: t('containerComponents.labelLinks.changelog'),
      testId: 'changelog-link',
    },
    {
      key: 'upstream',
      icon: 'external-link',
      href: props.links?.upstream,
      label: t('containerComponents.labelLinks.upstream'),
      testId: 'upstream-link',
    },
  ]
    .filter((entry): entry is typeof entry & { href: string } => isHttpUrl(entry.href))
    .map((entry) => ({ ...entry, label: describeLink(entry.label, entry.href) })),
);
</script>

<template>
  <AppIconButton
    v-for="entry in entries"
    :key="entry.key"
    :icon="entry.icon"
    :size="iconSize"
    variant="muted"
    :href="entry.href"
    target="_blank"
    rel="noopener noreferrer"
    :tooltip="entry.label"
    :aria-label="entry.label"
    :data-test="entry.testId"
    @click.stop
  />
</template>
