<script setup lang="ts">
import { reactive } from 'vue';
import { useI18n } from 'vue-i18n';
import type { Build, RebuildRequest } from '../../services/builds';
import AppButton from '../AppButton.vue';

const props = defineProps<{ build: Build; busy: boolean }>();
const emit = defineEmits<{ submit: [request: RebuildRequest] }>();
const { t } = useI18n();

// Held in this component only, and emptied as soon as they are sent.
const args = reactive<Record<string, string>>({});
const secrets = reactive<Record<string, string>>({});
const git = reactive({ username: '', password: '' });

function submit() {
  const request: RebuildRequest = {};
  if (!props.build.rememberArgs && props.build.argNames.length) {
    request.argValues = Object.fromEntries(
      props.build.argNames.map((name) => [name, args[name] ?? '']),
    );
  }
  if (props.build.secretNames.length) {
    request.secrets = props.build.secretNames.map((id) => ({ id, value: secrets[id] ?? '' }));
  }
  if (props.build.gitAuth) {
    request.gitAuth = {
      ...(git.username ? { username: git.username } : {}),
      password: git.password,
    };
  }
  for (const name of Object.keys(secrets)) {
    secrets[name] = '';
  }
  git.password = '';
  emit('submit', request);
}
</script>

<template>
  <form class="dd-rounded dd-bg-card p-4 flex flex-col gap-3" autocomplete="off" @submit.prevent="submit">
    <h2 class="text-sm font-semibold dd-text">{{ t('buildsView.detail.needs') }}</h2>
    <template v-if="!build.rememberArgs">
      <label v-for="name in build.argNames" :key="name" class="flex flex-col gap-1 text-xs dd-text">
        {{ name }}
        <input v-model="args[name]" type="text" :data-test="`rebuild-arg-${name}`" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text text-base md:text-xs" />
      </label>
    </template>
    <label v-for="name in build.secretNames" :key="name" class="flex flex-col gap-1 text-xs dd-text">
      {{ name }}
      <input v-model="secrets[name]" type="password" autocomplete="new-password" required :data-test="`rebuild-secret-${name}`" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text text-base md:text-xs" />
    </label>
    <template v-if="build.gitAuth">
      <label class="flex flex-col gap-1 text-xs dd-text">
        {{ t('buildsView.composer.gitUser') }}
        <input v-model="git.username" type="text" autocomplete="off" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text text-base md:text-xs" />
      </label>
      <label class="flex flex-col gap-1 text-xs dd-text">
        {{ t('buildsView.composer.gitPassword') }}
        <input v-model="git.password" type="password" autocomplete="new-password" required data-test="rebuild-git-password" class="min-h-11 md:min-h-8 px-3 dd-rounded dd-border dd-bg dd-text text-base md:text-xs" />
      </label>
    </template>
    <p class="text-2xs dd-text-muted">{{ t('buildsView.composer.once') }}</p>
    <AppButton type="submit" variant="secondary" :disabled="busy">{{ t('buildsView.detail.rebuild') }}</AppButton>
  </form>
</template>
