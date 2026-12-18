<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { stringify } from 'yaml';
import AppButton from './AppButton.vue';

interface Example {
  id: string;
  name: string;
  image: string;
  environment: { name: string; value: string; required?: boolean; secret?: boolean }[];
  port: string;
  target: string;
  source: string;
  destination: string;
  readOnly: boolean;
}

const { t } = useI18n();
const catalog: Example[] = [
  {
    id: 'nginx',
    name: 'Nginx',
    image: 'nginx:stable-alpine',
    environment: [{ name: 'TZ', value: 'UTC' }],
    port: '8080',
    target: '80',
    source: './html',
    destination: '/usr/share/nginx/html',
    readOnly: true,
  },
  {
    id: 'redis',
    name: 'Redis',
    image: 'redis:7-alpine',
    environment: [{ name: 'TZ', value: 'UTC' }],
    port: '6379',
    target: '6379',
    source: './redis-data',
    destination: '/data',
    readOnly: false,
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    image: 'postgres:17-alpine',
    environment: [
      { name: 'POSTGRES_DB', value: 'app' },
      { name: 'POSTGRES_USER', value: 'app' },
      { name: 'POSTGRES_PASSWORD', value: '', required: true, secret: true },
    ],
    port: '5432',
    target: '5432',
    source: './postgres-data',
    destination: '/var/lib/postgresql/data',
    readOnly: false,
  },
];
const selected = ref(catalog[0].id);
const draft = ref<Example>(structuredClone(catalog[0]));
const downloadFailed = ref(false);

function reset() {
  const example = catalog.find((entry) => entry.id === selected.value);
  if (example) draft.value = structuredClone(example);
  downloadFailed.value = false;
}

function validPort(value: string) {
  return /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535;
}

const errors = computed(() => {
  const result: string[] = [];
  if (!validPort(draft.value.port) || !validPort(draft.value.target))
    result.push(t('composeTemplates.invalidPort'));
  const { source, destination } = draft.value;
  if (
    !/^(\/|\.\.?\/).+/.test(source) ||
    !destination.startsWith('/') ||
    destination === '/' ||
    [source, destination].some((path) => path.trim() !== path || /\p{Cc}/u.test(path))
  ) {
    result.push(t('composeTemplates.invalidVolume'));
  }
  if (draft.value.environment.some((entry) => entry.required && !entry.value.trim()))
    result.push(t('composeTemplates.requiredEnvironment'));
  if (draft.value.environment.some((entry) => entry.value.includes('\0')))
    result.push(t('composeTemplates.invalidEnvironment'));
  return result;
});

// Compose interpolates dollar signs after parsing YAML, including quoted scalars.
const literal = (value: string) => value.replace(/\$/g, () => '$$');
const preview = computed(() => {
  if (errors.value.length) return '';
  const example = draft.value;
  return stringify({
    services: {
      [example.id]: {
        image: example.image,
        restart: 'unless-stopped',
        environment: Object.fromEntries(
          example.environment.map((entry) => [entry.name, literal(entry.value)]),
        ),
        ports: [
          {
            target: Number(example.target),
            published: example.port,
            host_ip: '127.0.0.1',
            protocol: 'tcp',
          },
        ],
        volumes: [
          {
            type: 'bind',
            source: literal(example.source),
            target: literal(example.destination),
            read_only: example.readOnly,
            bind: { create_host_path: false },
          },
        ],
      },
    },
  });
});

function download() {
  if (!preview.value) return;
  downloadFailed.value = false;
  let url: string | undefined;
  let link: HTMLAnchorElement | undefined;
  try {
    url = URL.createObjectURL(
      new Blob([preview.value], { type: 'application/yaml;charset=utf-8' }),
    );
    link = document.createElement('a');
    link.href = url;
    link.download = `compose-${draft.value.id}.yaml`;
    link.hidden = true;
    document.body.appendChild(link);
    link.click();
  } catch {
    downloadFailed.value = true;
  } finally {
    link?.remove();
    if (url) URL.revokeObjectURL(url);
  }
}
</script>

<template>
  <section class="space-y-4 dd-text">
    <h2 class="text-lg font-semibold">{{ t('composeTemplates.title') }}</h2>
    <p class="dd-text-muted">{{ t('composeTemplates.notice') }}</p>
    <label class="block space-y-1">
      <span>{{ t('composeTemplates.catalog') }}</span>
      <select v-model="selected" data-test="catalog" class="dd-bg-input rounded border dd-border p-2 w-full" @change="reset">
        <option v-for="example in catalog" :key="example.id" :value="example.id">{{ example.name }}</option>
      </select>
    </label>
    <p class="dd-text-muted">{{ t(`composeTemplates.descriptions.${draft.id}`) }}</p>
    <p class="font-mono">{{ draft.image }}</p>
    <fieldset class="space-y-2">
      <legend>{{ t('composeTemplates.environment') }}</legend>
      <label v-for="entry in draft.environment" :key="entry.name" class="block space-y-1">
        <span>{{ entry.name }}</span>
        <textarea v-if="!entry.secret" v-model="entry.value" :data-test="`env-${entry.name}`" rows="2" autocomplete="off" class="dd-bg-input rounded border dd-border p-2 w-full" />
        <input v-else v-model="entry.value" :data-test="`env-${entry.name}`" type="password" :required="entry.required" autocomplete="off" class="dd-bg-input rounded border dd-border p-2 w-full" />
      </label>
    </fieldset>
    <fieldset class="space-y-2">
      <legend>{{ t('composeTemplates.ports') }}</legend>
      <p class="dd-text-muted">{{ t('composeTemplates.loopback') }}</p>
      <label class="block"><span>{{ t('composeTemplates.hostPort') }}</span><input v-model="draft.port" data-test="host-port" type="text" inputmode="numeric" class="dd-bg-input rounded border dd-border p-2 w-full" /></label>
      <label class="block"><span>{{ t('composeTemplates.containerPort') }}</span><input v-model="draft.target" data-test="container-port" type="text" inputmode="numeric" class="dd-bg-input rounded border dd-border p-2 w-full" /></label>
    </fieldset>
    <fieldset class="space-y-2">
      <legend>{{ t('composeTemplates.volume') }}</legend>
      <label class="block"><span>{{ t('composeTemplates.source') }}</span><input v-model="draft.source" data-test="volume-source" type="text" class="dd-bg-input rounded border dd-border p-2 w-full" /></label>
      <label class="block"><span>{{ t('composeTemplates.destination') }}</span><input v-model="draft.destination" data-test="volume-target" type="text" class="dd-bg-input rounded border dd-border p-2 w-full" /></label>
      <label class="flex gap-2"><input v-model="draft.readOnly" data-test="read-only" type="checkbox" /><span>{{ t('composeTemplates.readOnly') }}</span></label>
    </fieldset>
    <ul v-if="errors.length" role="alert" class="dd-text-danger"><li v-for="error in errors" :key="error">{{ error }}</li></ul>
    <AppButton type="button" data-test="reset" @click="reset">{{ t('composeTemplates.reset') }}</AppButton>
    <h3 class="font-semibold">{{ t('composeTemplates.preview') }}</h3>
    <p class="dd-text-muted">{{ t('composeTemplates.secretsNotice') }}</p>
    <pre v-if="preview" data-test="preview" class="overflow-auto rounded dd-bg-elevated p-3 text-sm"><code>{{ preview }}</code></pre>
    <AppButton type="button" data-test="download" :disabled="!preview" @click="download">{{ t('composeTemplates.download') }}</AppButton>
    <p v-if="downloadFailed" role="alert" class="dd-text-danger">{{ t('composeTemplates.downloadFailed') }}</p>
  </section>
</template>
