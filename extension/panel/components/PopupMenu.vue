<script setup lang="ts">
import { computed, nextTick, ref, watch, type PropType } from 'vue';
import { usePiko } from '../stores/piko.js';
import PixelIcon from './controls/PixelIcon.vue';

// The popup list of a menu button. Items: {label, hint, title, selected, disabled, onSelect},
// {note} or {separator}; an item may name an `icon`, an `id`, or be `danger`. Opening focuses the
// selected item, else the first.
interface MenuItem {
  label?: string;
  hint?: string;
  title?: string | null;
  selected?: boolean;
  disabled?: boolean;
  onSelect?: () => unknown;
  note?: string;
  separator?: boolean;
  icon?: string;
  id?: string;
  danger?: boolean;
}
const props = defineProps({
  role: { type: String, default: 'menu' },
  label: { type: String, required: true },
  items: { type: Array as PropType<MenuItem[]>, required: true },
  open: { type: Boolean, default: false },
});
const { menus } = usePiko();
const root = ref<HTMLElement | null>(null);
const itemRole = computed(() => (props.role === 'listbox' ? 'option' : 'menuitem'));

watch(
  () => props.open,
  async (open) => {
    await nextTick();
    if (!open || !props.open || !root.value) return;
    const nodes = [...root.value.querySelectorAll<HTMLElement>('.menu-item')];
    (nodes.find((n) => n.classList.contains('is-selected')) || nodes[0])?.focus();
  },
);

function choose(item: MenuItem) {
  if (item.disabled) return;
  menus.close();
  item.onSelect?.();
}
</script>

<template>
  <div ref="root" class="menu" :role="role" :aria-label="label" :hidden="!open">
    <template v-if="open">
      <template v-for="(item, index) in items" :key="index">
        <div v-if="item.separator" class="menu-sep" role="separator"></div>
        <div v-else-if="item.note" class="menu-note" role="presentation">{{ item.note }}</div>
        <button
          v-else
          :id="item.id || undefined"
          type="button"
          class="menu-item"
          :class="{ 'is-selected': item.selected, 'is-danger': item.danger }"
          :role="itemRole"
          :aria-selected="role === 'listbox' ? !!item.selected : undefined"
          :aria-disabled="item.disabled ? 'true' : undefined"
          :title="item.title || undefined"
          tabindex="-1"
          @click="choose(item)"
        >
          <span class="menu-caret"><PixelIcon v-if="item.selected" name="caret-right" /></span
          ><PixelIcon v-if="item.icon" class="menu-icon" :name="item.icon" /><span
            class="menu-label"
            >{{ item.label }}</span
          ><span v-if="item.hint" class="menu-hint">{{ item.hint }}</span>
        </button>
      </template>
    </template>
  </div>
</template>
