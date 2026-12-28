<script setup lang="ts">
import { computed } from 'vue';
import type { BuildStatus } from '../../services/builds';
import { statusLook } from '../../utils/build-display';
import AppIcon from '../AppIcon.vue';

const props = defineProps<{ status: BuildStatus; label: string }>();
const look = computed(() => statusLook(props.status));
</script>

<template>
  <span class="inline-flex items-center gap-2 font-semibold" :style="{ color: `var(--dd-${look.tone}-badge)` }" :data-status="status">
    <AppIcon :name="look.icon" :size="13" class="shrink-0" :class="look.icon === 'spinner' ? 'motion-safe:animate-spin' : ''" aria-hidden="true" />
    <span>{{ label }}</span>
  </span>
</template>
