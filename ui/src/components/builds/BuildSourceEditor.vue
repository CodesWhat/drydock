<script setup lang="ts">
import { computed, ref } from 'vue';
import { highlightLine } from '../../utils/build-display';

const props = defineProps<{ id?: string; label: string; dockerfile?: boolean }>();
const model = defineModel<string>({ required: true });
defineEmits<{ input: [] }>();

const backdrop = ref<HTMLPreElement>();
const lines = computed(() => model.value.split('\n'));
const gutter = computed(() => `${String(lines.value.length).length + 2}ch`);

function syncScroll(event: Event) {
  if (!backdrop.value) return;
  const editor = event.target as HTMLTextAreaElement;
  backdrop.value.scrollTop = editor.scrollTop;
  backdrop.value.scrollLeft = editor.scrollLeft;
}
</script>

<template>
  <div class="code-editor relative min-w-0 dd-rounded font-mono text-base md:text-sm" dir="ltr" :style="{ '--line-gutter': gutter }">
    <pre ref="backdrop" class="code-backdrop pointer-events-none absolute inset-0" aria-hidden="true"><code><span v-for="(line, index) in lines" :key="index" class="block code-line"><span class="code-number">{{ index + 1 }}</span><template
        v-if="props.dockerfile"><span v-for="(part, at) in highlightLine(line)" :key="at" :class="`code-${part.kind}`">{{ part.text }}</span></template><template
        v-else>{{ line }}</template></span></code></pre>
    <textarea :id="id" v-model="model" :aria-label="label" class="code-input relative block min-h-64 w-full resize-y md:min-h-[min(56vh,34rem)]"
              :maxlength="dockerfile ? 128 * 1024 : 200 * 1024" wrap="off" spellcheck="false" autocomplete="off" autocapitalize="off" @scroll="syncScroll" @input="$emit('input')" />
  </div>
</template>

<style scoped>
.code-editor {
  background: var(--dd-log-footer-bg);
  color: var(--dd-log-text);
  line-height: 1.55;
  font-variant-ligatures: none;
}
.code-backdrop,
.code-input {
  margin: 0;
  border: none;
  padding: 0.75rem;
  font: inherit;
  line-height: inherit;
  letter-spacing: inherit;
  tab-size: 2;
  white-space: pre;
  overflow: auto;
  scrollbar-gutter: stable;
}
.code-backdrop { overflow: hidden; scrollbar-width: none; }
.code-input {
  padding-inline-start: calc(0.75rem + var(--line-gutter));
  background: transparent;
  color: transparent;
  caret-color: var(--dd-log-text);
}
.code-input::selection { background: #5472ad55; }
.code-line { min-height: 1lh; }
.code-number { display: inline-block; width: var(--line-gutter); color: #a7b2c2; }
.code-keyword { color: #91c7fd; }
.code-comment { color: #a7b2c2; }
@media (forced-colors: active) {
  .code-backdrop { visibility: hidden; }
  .code-input { color: CanvasText; background: Canvas; caret-color: CanvasText; }
}
</style>
