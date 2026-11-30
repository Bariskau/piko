<script setup lang="ts">
import { nextTick, ref, type PropType } from 'vue';

// Provider filter tabs with counts; ←/→ move the selection and focus with it.
const props = defineProps({
  filters: {
    type: Array as PropType<{ id: string; label: string; count: number }[]>,
    required: true,
  },
});
const selected = defineModel({ type: String, required: true });
const root = ref<HTMLElement | null>(null);

async function step(delta: number) {
  const ids = props.filters.map((f) => f.id);
  selected.value = ids[(ids.indexOf(selected.value) + delta + ids.length) % ids.length];
  await nextTick();
  root.value?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
}
</script>

<template>
  <div
    id="sessions-filter"
    ref="root"
    class="tabs-inline"
    role="tablist"
    aria-label="Provider filter"
    @keydown.left="step(-1)"
    @keydown.right="step(1)"
  >
    <button
      v-for="f in filters"
      :key="f.id"
      type="button"
      role="tab"
      class="filter"
      :data-filter="f.id"
      :aria-selected="selected === f.id"
      :tabindex="selected === f.id ? 0 : -1"
      @click="selected = f.id"
    >
      {{ f.label }} <span class="filter-count">{{ f.count }}</span>
    </button>
  </div>
</template>
