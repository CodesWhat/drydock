<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';

interface Field {
  key: string;
  label: string;
  options: { value: string; label: string }[];
}

const props = defineProps<{
  modelValue: string;
  fields: Field[];
  placeholder: string;
}>();

const emit = defineEmits<{
  'update:modelValue': [value: string];
  select: [fieldKey: string, value: string];
}>();

const input = ref<HTMLInputElement>();
const menu = ref<HTMLElement>();
const draft = ref(props.modelValue);
const open = ref(false);
const activeIndex = ref(-1);
const pickedField = ref(false);
let restoringFocus = false;
/** Label and stack values can run to hundreds; typing narrows the rest. */
const MAX_VALUE_SUGGESTIONS = 50;
const listId = useId();

function parseQuery(value: string) {
  const match = [...value.matchAll(/(?:^|\s)([\w-]+):/gu)].at(-1);
  if (!match) return;
  const field = props.fields.find(({ key }) => key === match[1].toLowerCase());
  if (!field) return;
  return {
    field,
    text: value.slice(0, match.index).trimEnd(),
    query: value.slice(match.index + match[0].length).trim(),
  };
}

const fieldQuery = computed(() => parseQuery(draft.value));

watch(
  () => props.modelValue,
  (value) => {
    if (value !== draft.value && value !== fieldQuery.value?.text) {
      draft.value = value;
      pickedField.value = false;
      activeIndex.value = -1;
    }
  },
);

const suggestions = computed(() => {
  const query = fieldQuery.value;
  if (query) {
    const needle = query.query.toLowerCase();
    const exact = [];
    const partial = [];
    for (const option of query.field.options) {
      const value = option.value.toLowerCase();
      const label = option.label.toLowerCase();
      if (value === needle || label === needle) exact.push(option);
      else if (value.includes(needle) || label.includes(needle)) partial.push(option);
    }
    return [...exact, ...partial]
      .slice(0, MAX_VALUE_SUGGESTIONS)
      .map(({ value, label }) => ({ field: query.field, value, label, text: query.text }));
  }

  const needle = draft.value.slice(draft.value.lastIndexOf(' ') + 1).toLowerCase();
  return props.fields
    .filter(({ key, label }) => [key, label].some((part) => part.toLowerCase().includes(needle)))
    .map((field) => ({ field, value: undefined, label: field.label, text: draft.value }));
});

const expanded = computed(() => open.value && suggestions.value.length > 0);

function optionId(index: number) {
  return `${listId}-${index}`;
}

function updateDraft(value: string) {
  draft.value = value;
  const query = fieldQuery.value;
  emit(
    'update:modelValue',
    query && (pickedField.value || suggestions.value.length > 0) ? query.text : value,
  );
  activeIndex.value = query?.query && suggestions.value.length ? 0 : -1;
  open.value = true;
}

function dismiss() {
  if (fieldQuery.value && !pickedField.value) emit('update:modelValue', draft.value);
  else draft.value = props.modelValue;
  pickedField.value = false;
  open.value = false;
  activeIndex.value = -1;
}

function focus() {
  restoringFocus = true;
  input.value?.focus({ preventScroll: true });
  restoringFocus = false;
  open.value = false;
  activeIndex.value = -1;
}

function reset(text = '') {
  draft.value = text;
  pickedField.value = false;
  focus();
}

defineExpose({ focus, reset });

function selectOption(option: (typeof suggestions.value)[number]) {
  if (option.value !== undefined) {
    const text = option.text;
    emit('update:modelValue', text);
    emit('select', option.field.key, option.value);
    pickedField.value = false;
    draft.value = text;
    open.value = false;
  } else {
    const prefix = /\s$/u.test(draft.value) ? draft.value : draft.value.replace(/\S+$/u, '');
    pickedField.value = true;
    updateDraft(`${prefix}${option.field.key}:`);
  }
  activeIndex.value = -1;
}

async function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Escape' && open.value && (expanded.value || fieldQuery.value)) {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
    return;
  }

  const { length } = suggestions.value;
  if (length === 0) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    open.value = true;
    const index = activeIndex.value < 0 && event.key === 'ArrowUp' ? 0 : activeIndex.value;
    const change = event.key === 'ArrowDown' ? 1 : -1;
    activeIndex.value = (index + length + change) % length;
    await nextTick();
    menu.value?.children[activeIndex.value]?.scrollIntoView?.({ block: 'nearest' });
    return;
  }

  const active = expanded.value && suggestions.value[activeIndex.value];
  if (
    active &&
    (event.key === 'Enter' ||
      (event.key === 'ArrowRight' &&
        active.value === undefined &&
        input.value?.selectionStart === draft.value.length &&
        input.value.selectionEnd === draft.value.length))
  ) {
    event.preventDefault();
    selectOption(active);
  }
}
</script>

<template>
  <div class="relative w-full min-w-0">
    <div class="flex min-h-11 flex-wrap items-center gap-1.5 dd-rounded border dd-border dd-bg px-2 py-1 focus-within:outline focus-within:outline-2 focus-within:outline-[var(--dd-secondary)] md:min-h-9">
      <slot />
      <input ref="input" :value="draft" :placeholder="placeholder" :aria-label="placeholder"
             type="text" role="combobox" aria-autocomplete="list" autocomplete="off"
             :aria-expanded="expanded" :aria-controls="listId"
             :aria-activedescendant="expanded && activeIndex >= 0 ? optionId(activeIndex) : undefined"
             class="min-h-8 min-w-0 flex-[1_1_16ch] bg-transparent py-1 text-sm dd-text dd-placeholder outline-none"
             @input="!($event as InputEvent).isComposing && updateDraft(($event.target as HTMLInputElement).value)"
             @compositionend="updateDraft(($event.target as HTMLInputElement).value)"
             @focus="open = !restoringFocus" @click="open = true" @blur="dismiss" @keydown="onKeydown" />
      <slot name="clear" />
    </div>

    <ul v-show="expanded" :id="listId" ref="menu" role="listbox" :aria-label="placeholder"
        class="absolute start-0 top-full z-30 mt-1 max-h-[min(16rem,35dvh)] w-full max-w-md overflow-y-auto dd-rounded border dd-border dd-bg-elevated p-1 shadow-md">
      <li v-for="(option, index) in suggestions" :id="optionId(index)"
          :key="option.value ?? option.field.key"
          role="option" :aria-selected="activeIndex === index"
          class="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded px-2 py-1 text-sm dd-text hover:bg-[var(--dd-bg)] md:min-h-8"
          :class="{ 'dd-bg outline outline-1 -outline-offset-1': activeIndex === index }"
          @mousedown.prevent @click="selectOption(option)">
        <span class="min-w-0 break-words">{{ option.label }}</span>
        <span v-if="option.value === undefined" aria-hidden="true" class="dd-text-muted">{{ option.field.key }}:</span>
      </li>
    </ul>
  </div>
</template>
