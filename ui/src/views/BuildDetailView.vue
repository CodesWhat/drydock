<script setup lang="ts">
import { ref } from 'vue';
import { useRoute } from 'vue-router';
import BuildDetail from '../components/builds/BuildDetail.vue';

const route = useRoute();
const contentWidth = ref(0);
</script>

<template>
  <DataViewLayout @content-width="contentWidth = $event">
    <BuildDetail :key="String(route.params.id)" :id="String(route.params.id)" :compact="contentWidth > 0 && contentWidth < 700" />
  </DataViewLayout>
</template>
