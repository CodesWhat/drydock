<script setup lang="ts">
import { RouterLink } from 'vue-router';
import BuildAccess from '../components/builds/BuildAccess.vue';
import BuildComposer from '../components/builds/BuildComposer.vue';
import { ROUTES } from '../router/routes';
</script>

<template>
  <DataViewLayout>
    <RouterLink :to="ROUTES.BUILDS" class="inline-flex min-h-11 md:min-h-6 items-center text-sm font-medium dd-text-info mb-3">
      {{ $t('buildsView.crumb') }}
    </RouterLink>
    <BuildAccess v-slot="{ capabilities }">
      <BuildComposer :capabilities="capabilities" />
    </BuildAccess>
  </DataViewLayout>
</template>
