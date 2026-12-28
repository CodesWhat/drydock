<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { writeToClipboard } from '../../composables/useClipboard';
import type { Build, BuildCapabilities } from '../../services/builds';
import { getAllContainers } from '../../services/container';
import { ROUTES } from '../../router/routes';
import { formatBytes } from '../../views/images/imagesViewHelpers';
import { imageParts, isActive } from '../../utils/build-display';
import { buildUsers } from '../../utils/build-users';
import type { ApiContainerInput } from '../../utils/container-mapper';
import AppButton from '../AppButton.vue';
import BuildPushForm from './BuildPushForm.vue';

const props = defineProps<{
  build: Build;
  registries: BuildCapabilities['registries'];
  canAct: boolean;
}>();
const emit = defineEmits<{ pushed: [] }>();
const { t } = useI18n();

const containers = ref<ApiContainerInput[]>([]);
const pushing = ref(false);
const copied = ref('');

onMounted(async () => {
  containers.value = await getAllContainers().catch(() => []);
});

const users = computed(() => buildUsers(props.build, containers.value));
const repository = computed(() => imageParts(props.build.tag).repository);
const lastPush = computed(() => props.build.pushes.at(-1));
const pushDisabled = computed(() => !props.canAct || !props.build.actions.push.allowed);
const shortId = computed(() => props.build.imageId?.slice(0, 19) ?? '');

async function copy(kind: string, text: string) {
  copied.value = (await writeToClipboard(text)) ? kind : '';
}

const link = (name: string) => ({ path: ROUTES.CONTAINERS, query: { q: name } });
</script>

<template>
  <div class="grid gap-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] items-start">
    <section class="dd-rounded dd-bg-card" data-test="used-by" :aria-label="t('buildsView.result.usedBy', { count: users.same.length })">
      <h2 class="px-4 py-3 text-sm font-semibold dd-text border-b dd-border">
        {{ users.same.length ? t('buildsView.result.usedBy', { count: users.same.length }) : t('buildsView.result.usedByNone', { tag: build.tag }) }}
      </h2>
      <ul>
        <li v-for="user in users.same" :key="user.id" class="flex flex-wrap items-center justify-between gap-2 px-4 min-h-12 border-b dd-border text-xs">
          <RouterLink class="font-semibold dd-text-info" :to="link(user.name)">{{ user.name }}</RouterLink>
          <span class="font-semibold" :class="user.current ? 'dd-text-success' : 'dd-text-warning'">
            {{ t(user.current ? 'buildsView.result.current' : 'buildsView.result.older') }}
          </span>
        </li>
      </ul>
      <template v-if="!users.same.length && users.other.length">
        <h3 class="px-4 pt-3 text-xs font-semibold dd-text-muted">{{ t('buildsView.result.otherTags', { repository }) }}</h3>
        <ul>
          <li v-for="user in users.other" :key="user.id" class="flex flex-wrap items-center justify-between gap-2 px-4 min-h-12 text-xs">
            <span class="dd-text">{{ user.name }} <span class="font-mono dd-text-muted">:{{ user.tag }}</span></span>
            <RouterLink class="inline-flex min-h-11 items-center font-semibold dd-text-info" :to="link(user.name)">{{ t('buildsView.result.open') }}</RouterLink>
          </li>
        </ul>
      </template>
    </section>

    <section class="dd-rounded dd-bg-card p-4 text-xs" data-test="image-panel" :aria-label="t('buildsView.result.image')">
      <h2 class="mb-2 text-sm font-semibold dd-text">{{ t('buildsView.result.image') }}</h2>
      <dl class="grid grid-cols-[7rem_minmax(0,1fr)] gap-y-3">
        <dt class="dd-text-muted">{{ t('buildsView.result.size') }}</dt>
        <dd class="dd-text">{{ build.imageSize === null ? t('buildsView.result.none') : formatBytes(build.imageSize) }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.id') }}</dt>
        <dd class="dd-text font-mono break-all">{{ shortId }}
          <AppButton size="none" variant="plain" weight="none" type="button" class="ms-2 min-h-11 md:min-h-0 font-sans font-semibold dd-text-info" data-test="copy-id" @click="copy('id', build.imageId ?? '')">{{ t(copied === 'id' ? 'buildsView.result.copied' : 'buildsView.result.copy') }}</AppButton>
        </dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.base') }}</dt>
        <dd class="dd-text break-all">{{ build.bases.map((base) => base.reference).join(', ') || t('buildsView.result.none') }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.args') }}</dt>
        <dd class="dd-text break-all">{{ build.argNames.join(', ') || t('buildsView.result.none') }}</dd>
        <dt class="dd-text-muted">{{ t('buildsView.result.registry') }}</dt>
        <dd class="dd-text flex flex-col gap-1" data-test="push-state">
          <span v-if="!lastPush">{{ t('buildsView.result.notPushed') }}</span>
          <span v-else-if="isActive(lastPush.status)" role="status" class="dd-text-info break-all">{{ t('buildsView.push.pushing', { destination: lastPush.destination }) }}</span>
          <span v-else-if="lastPush.status === 'succeeded'" class="break-all">{{ t('buildsView.push.done', { destination: lastPush.destination }) }}</span>
          <span v-else role="alert" class="dd-text-danger break-all">{{ t('buildsView.push.failed', { destination: lastPush.destination, error: lastPush.error ?? '' }) }}</span>
          <span v-if="lastPush?.digest" class="font-mono break-all">
            <span class="sr-only">{{ t('buildsView.push.digest') }}</span>{{ lastPush.digest.slice(0, 19) }}
            <AppButton size="none" variant="plain" weight="none" type="button" class="ms-2 min-h-11 md:min-h-0 font-sans font-semibold dd-text-info" data-test="copy-digest" @click="copy('digest', lastPush.digest)">{{ t(copied === 'digest' ? 'buildsView.result.copied' : 'buildsView.result.copy') }}</AppButton>
          </span>
          <span v-if="!pushing">
            <AppButton size="none" variant="plain" weight="semibold" class="dd-text-info min-h-11 md:min-h-6" data-test="push-open" :disabled="pushDisabled" @click="pushing = true">{{ t('buildsView.result.push') }}</AppButton>
          </span>
          <span v-if="pushDisabled && build.actions.push.reason" class="dd-text-muted">{{ build.actions.push.reason }}</span>
        </dd>
      </dl>
      <BuildPushForm v-if="pushing" class="mt-3" :build="build" :registries="registries" @close="pushing = false" @pushed="pushing = false; emit('pushed')" />
    </section>
  </div>
</template>
