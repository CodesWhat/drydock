<script setup lang="ts">
import BuildAccess from '../components/builds/BuildAccess.vue';
import BuildList from '../components/builds/BuildList.vue';
</script>

<template>
  <DataViewLayout>
    <BuildAccess v-slot="{ capabilities }">
      <BuildList :capabilities="capabilities" />
    </BuildAccess>
  </DataViewLayout>
</template>
