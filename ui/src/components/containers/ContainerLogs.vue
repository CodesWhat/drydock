<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppLogViewer from '../AppLogViewer.vue';
import {
  createContainerLogStreamConnection,
  downloadContainerLogs,
  toLogTailValue,
  type ContainerLogStreamConnection,
  type ContainerLogStreamFrame,
  type ContainerLogStreamStatus,
} from '../../services/logs';
import {
  parseAnsiSegments,
  parseJsonLogLine,
  parseLogTimestampToUnixSeconds,
  stripAnsiCodes,
} from '../../utils/container-logs';
import { preferences } from '../../preferences/store';
import { usePreference } from '../../preferences/usePreference';
import type { AppLogEntry } from '../../types/log-entry';
import { useI18n } from 'vue-i18n';

const { t } = useI18n();

type TailOption = 100 | 500 | 1000 | 'all';

const props = withDefaults(
  defineProps<{
    containerId: string;
    containerName: string;
    compact?: boolean;
  }>(),
  {
    compact: false,
  },
);

const entries = ref<AppLogEntry[]>([]);
const streamStatus = ref<ContainerLogStreamStatus>('disconnected');
const streamPaused = ref(false);
const autoScrollPinned = ref(true);
const showStdout = ref(true);
const showStderr = ref(true);
const levelFilter = ref('all');
const tailSize = ref<TailOption>(100);
const downloadInProgress = ref(false);
const downloadError = ref<string | null>(null);
const nextEntryId = ref(1);
const lastSince = ref<number | undefined>(undefined);
const newestFirst = usePreference(
  () => preferences.views.logs.newestFirst,
  (value) => {
    preferences.views.logs.newestFirst = value;
  },
);

let streamConnection: ContainerLogStreamConnection | null = null;

const MAX_VISIBLE_LOGS = 5000;

const TAIL_OPTION_VALUES: ReadonlyArray<TailOption> = [100, 500, 1000, 'all'];

const tailOptions = computed(() =>
  TAIL_OPTION_VALUES.map((value) => ({
    label:
      value === 'all'
        ? t('containerComponents.containerLogs.tailAll')
        : t('containerComponents.containerLogs.tailCount', { count: value }),
    value,
  })),
);

const levelOptions = computed(() => {
  const uniqueLevels = new Set<string>();
  for (const entry of entries.value) {
    if (entry.level) {
      uniqueLevels.add(entry.level);
    }
  }
  return ['all', ...Array.from(uniqueLevels).sort((left, right) => left.localeCompare(right))];
});

const hasJsonEntries = computed(() => entries.value.some((entry) => entry.json !== null));

const noStreamShown = computed(() => !showStdout.value && !showStderr.value);

// The server refuses a request for neither stream, so ask for both and let the
// local filter hide the lines.
const streamChoice = computed(() => ({
  stdout: showStdout.value || noStreamShown.value,
  stderr: showStderr.value || noStreamShown.value,
}));

const visibleEntries = computed(() => {
  return entries.value.filter((entry) => {
    if (entry.channel === 'stdout' && !showStdout.value) {
      return false;
    }
    if (entry.channel === 'stderr' && !showStderr.value) {
      return false;
    }
    if (levelFilter.value !== 'all' && entry.level !== levelFilter.value) {
      return false;
    }
    return true;
  });
});

const statusLabel = computed(() => {
  if (streamPaused.value) {
    return t('containerComponents.containerLogs.statusPaused');
  }
  return streamStatus.value === 'connected'
    ? t('containerComponents.containerLogs.statusLive')
    : t('containerComponents.containerLogs.statusOffline');
});

const statusColor = computed(() => {
  if (streamPaused.value) {
    return 'var(--dd-warning)';
  }
  return streamStatus.value === 'connected' ? 'var(--dd-success)' : 'var(--dd-danger)';
});

function setStreamStatus(status: ContainerLogStreamStatus): void {
  streamStatus.value = status;
}

function connectStream(): void {
  if (!props.containerId) {
    return;
  }

  streamConnection?.close();
  streamConnection = createContainerLogStreamConnection({
    containerId: props.containerId,
    query: {
      ...streamChoice.value,
      tail: toLogTailValue(tailSize.value),
      since: lastSince.value,
      follow: true,
    },
    onMessage: appendLogEntry,
    onStatus: setStreamStatus,
  });
}

function clearLogsAndReconnect(): void {
  entries.value = [];
  lastSince.value = undefined;
  connectStream();
}

function appendLogEntry(frame: ContainerLogStreamFrame): void {
  if (streamPaused.value) {
    return;
  }

  const json = parseJsonLogLine(frame.line);
  const entry: AppLogEntry = {
    id: nextEntryId.value,
    timestamp: frame.displayTs,
    line: frame.line,
    plainLine: stripAnsiCodes(frame.line),
    ansiSegments: parseAnsiSegments(frame.line),
    json,
    level: json?.level ?? null,
    channel: frame.type,
  };
  nextEntryId.value += 1;

  entries.value.push(entry);
  if (entries.value.length > MAX_VISIBLE_LOGS) {
    entries.value = entries.value.slice(entries.value.length - MAX_VISIBLE_LOGS);
  }

  const parsedSince = parseLogTimestampToUnixSeconds(frame.ts);
  if (
    parsedSince !== undefined &&
    (lastSince.value === undefined || parsedSince > lastSince.value)
  ) {
    lastSince.value = parsedSince;
  }
}

function togglePause(): void {
  if (!streamConnection) {
    return;
  }

  streamPaused.value = !streamPaused.value;
  if (streamPaused.value) {
    streamConnection.pause();
    streamStatus.value = 'disconnected';
    return;
  }

  streamConnection.resume();
}

function togglePin(): void {
  autoScrollPinned.value = !autoScrollPinned.value;
}

function sanitizeFileName(value: string): string {
  const sanitizedValue = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  return sanitizedValue.length > 0 ? sanitizedValue : 'container';
}

function downloadBlob(blob: Blob, fileName: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(objectUrl);
}

async function downloadLogs(): Promise<void> {
  if (downloadInProgress.value) {
    return;
  }

  downloadInProgress.value = true;
  downloadError.value = null;

  try {
    const logBlob = await downloadContainerLogs(props.containerId, {
      ...streamChoice.value,
      tail: toLogTailValue(tailSize.value),
      since: lastSince.value,
    });

    const fileName = `${sanitizeFileName(props.containerName)}-logs.log`;
    downloadBlob(logBlob, fileName);
  } catch {
    downloadError.value = t('containerComponents.containerLogs.downloadError');
  } finally {
    downloadInProgress.value = false;
  }
}

watch([showStdout, showStderr], () => {
  // Both off only hides lines, so the open stream is left alone.
  if (noStreamShown.value) {
    return;
  }
  streamConnection?.update({
    ...streamChoice.value,
    since: lastSince.value,
    tail: toLogTailValue(tailSize.value),
    follow: true,
  });
});

watch(tailSize, () => {
  clearLogsAndReconnect();
});

watch(
  () => props.containerId,
  () => {
    entries.value = [];
    nextEntryId.value = 1;
    lastSince.value = undefined;
    connectStream();
  },
);

onMounted(() => {
  connectStream();
});

onBeforeUnmount(() => {
  streamConnection?.close();
  streamConnection = null;
});
</script>

<template>
  <div data-test="container-logs" class="min-h-0 flex flex-col flex-1">
    <AppLogViewer
      v-model:newest-first="newestFirst"
      :entries="visibleEntries"
      :compact="props.compact"
      :paused="streamPaused"
      :auto-scroll-pinned="autoScrollPinned"
      :status-label="statusLabel"
      :status-color="statusColor"
      :line-count="visibleEntries.length"
      @toggle-pause="togglePause"
      @toggle-pin="togglePin"
    >
      <template #toolbar-left>
        <AppIcon name="terminal" :size="12" class="dd-text-muted" />
        <span class="text-2xs-plus font-semibold uppercase tracking-wider dd-text-muted">{{ t('containerComponents.containerLogs.title') }}</span>
        <span class="text-2xs-plus font-mono text-drydock-secondary truncate">{{ props.containerName }}</span>
      </template>

      <template #toolbar-right>
        <AppButton
          size="compact"
          variant="muted"
          type="button"
          data-test="container-log-download"
          class="inline-flex items-center"
          :class="downloadInProgress || noStreamShown ? 'opacity-50 pointer-events-none' : ''"
          :disabled="noStreamShown"
          @click="downloadLogs"
        >
          <span class="inline-flex items-center gap-1">
            <AppIcon name="download" :size="11" />
            {{ t('containerComponents.containerLogs.download') }}
          </span>
        </AppButton>
      </template>

      <template #filter-bar>
        <AppButton
          size="compact"
          variant="text-success"
          type="button"
          :class="showStdout ? 'ring-1 ring-[var(--dd-border-strong)]' : ''"
          @click="showStdout = !showStdout"
        >
          <span class="inline-flex items-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full" style="background-color: var(--dd-success)" />
            {{ t('containerComponents.containerLogs.stdout') }}
          </span>
        </AppButton>

        <AppButton
          size="compact"
          variant="text-danger"
          type="button"
          data-test="container-log-toggle-stderr"
          :class="showStderr ? 'ring-1 ring-[var(--dd-border-strong)]' : ''"
          @click="showStderr = !showStderr"
        >
          <span class="inline-flex items-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full" style="background-color: var(--dd-danger)" />
            {{ t('containerComponents.containerLogs.stderr') }}
          </span>
        </AppButton>

        <select
          v-model="tailSize"
          :aria-label="t('configView.logs.toolbar.tailSize')"
          class="px-2 py-1.5 dd-rounded text-2xs font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text"
        >
          <option v-for="option in tailOptions" :key="option.label" :value="option.value">{{ option.label }}</option>
        </select>

        <select
          v-if="hasJsonEntries"
          v-model="levelFilter"
          :aria-label="t('configView.logs.toolbar.levelFilter')"
          class="px-2 py-1.5 dd-rounded text-2xs font-semibold uppercase tracking-wide outline-none cursor-pointer dd-bg dd-text"
        >
          <option v-for="option in levelOptions" :key="option" :value="option">
            {{ option === 'all' ? t('containerComponents.containerLogs.allLevels') : option }}
          </option>
        </select>

        <span v-if="downloadError" class="text-2xs" style="color: var(--dd-danger-text)">
          {{ downloadError }}
        </span>
      </template>

      <template #entry-prefix="{ entry }">
        <span
          class="shrink-0 font-semibold uppercase text-2xs"
          :style="{ color: entry.channel === 'stderr' ? 'var(--dd-danger-text)' : 'var(--dd-success-text)' }"
        >
          {{ entry.channel || '-' }}
        </span>
      </template>
    </AppLogViewer>
  </div>
</template>
