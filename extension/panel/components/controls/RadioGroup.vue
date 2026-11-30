<script setup lang="ts">
import { nextTick, ref, type PropType } from 'vue';
import PixelIcon from './PixelIcon.vue';

// A row (or list) of radio buttons. Arrow keys select the next enabled option and keep focus on it.
interface Option {
  value: string;
  label: string;
  hint?: string;
  title?: string;
  disabled?: boolean;
}
const props = defineProps({
  label: { type: String, required: true },
  name: { type: String, required: true },
  options: { type: Array as PropType<Option[]>, required: true },
  list: { type: Boolean, default: false },
});
const selected = defineModel({ type: String, default: null });
const root = ref<HTMLElement | null>(null);
const STEPS: Partial<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

async function onKeydown(event: KeyboardEvent) {
  const step = STEPS[event.key];
  if (!step) return;
  event.preventDefault();
  event.stopPropagation();
  const enabled = props.options.filter((o) => !o.disabled);
  if (!enabled.length) return;
  const index = enabled.findIndex((o) => o.value === selected.value);
  const next = enabled[(index + step + enabled.length) % enabled.length].value;
  selected.value = next;
  await nextTick();
  root.value
    ?.querySelector<HTMLElement>(`[data-key="${CSS.escape(props.name + ':' + next)}"]`)
    ?.focus();
}
</script>

<template>
  <div
    ref="root"
    class="radio-group"
    :class="{ 'is-list': list }"
    role="radiogroup"
    :aria-label="label"
    @keydown="onKeydown"
  >
    <button
      v-for="(option, index) in options"
      :key="option.value"
      type="button"
      role="radio"
      :aria-checked="option.value === selected"
      :tabindex="option.value === selected || (!selected && index === 0) ? 0 : -1"
      :data-key="`${name}:${option.value}`"
      :disabled="option.disabled"
      :title="option.title || undefined"
      @click="selected = option.value"
    >
      <PixelIcon
        :class="option.value === selected ? 'accent' : 'muted'"
        :name="option.value === selected ? 'check' : 'off'"
      />{{ ' ' }}<span class="radio-label">{{ option.label }}</span
      ><span v-if="option.hint" class="radio-hint">{{ option.hint }}</span>
    </button>
  </div>
</template>
