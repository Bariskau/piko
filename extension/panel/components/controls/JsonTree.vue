<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import {
  PAGE,
  initialExpanded,
  keyText,
  nodeId,
  summary,
  valueText,
  visibleRows,
} from '../../lib/json-tree.js';
import PixelIcon from './PixelIcon.vue';

// A read-only, keyboard-operable JSON tree (WAI-ARIA tree with one tab stop). Arrows move and
// open/close, Enter or Space toggles, Home/End jump. Escape is left to the surrounding dialog.
const props = defineProps({
  value: { type: null, required: true },
  label: { type: String, required: true },
});
const root = ref<HTMLElement | null>(null);
const expanded = shallowRef(new Set<string>());
const pages = shallowRef(new Map<string, number>());
const fullStrings = shallowRef(new Set<string>());
const focusId = ref(nodeId([]));

watch(
  () => props.value,
  (value) => {
    expanded.value = initialExpanded(value);
    pages.value = new Map();
    fullStrings.value = new Set();
    focusId.value = nodeId([]);
  },
  { immediate: true },
);

const rows = computed(() =>
  visibleRows(props.value, { expanded: expanded.value, pages: pages.value }).map((row) => ({
    ...row,
    view:
      row.more || row.container
        ? null
        : valueText(row.value, { full: fullStrings.value.has(row.id) }),
  })),
);
type Row = (typeof rows.value)[number];
const display = (view: ReturnType<typeof valueText>) =>
  view.kind === 'string' ? `"${view.text}${view.hidden ? '' : '"'}` : view.text;
const focusIndex = computed(() => {
  const index = rows.value.findIndex((row) => row.id === focusId.value);
  return index < 0 ? 0 : index;
});

function setOpen(row: Row, open: boolean) {
  const next = new Set(expanded.value);
  if (open) next.add(row.id);
  else next.delete(row.id);
  expanded.value = next;
}
function showMore(row: Extract<Row, { more: true }>) {
  pages.value = new Map(pages.value).set(row.parent, row.shown + PAGE);
}
function toggleString(row: Row) {
  const next = new Set(fullStrings.value);
  if (next.has(row.id)) next.delete(row.id);
  else next.add(row.id);
  fullStrings.value = next;
}
function activate(row: Row) {
  focusId.value = row.id;
  if (row.more) showMore(row);
  else if (row.container) setOpen(row, !row.open);
  else if (row.view?.hidden || fullStrings.value.has(row.id)) toggleString(row);
}
async function moveTo(index: number) {
  const row = rows.value[Math.max(0, Math.min(rows.value.length - 1, index))];
  if (!row) return;
  focusId.value = row.id;
  await nextTick();
  root.value?.querySelectorAll<HTMLElement>('[role="treeitem"]')[focusIndex.value]?.focus();
}
function onKey(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const index = focusIndex.value,
    row = rows.value[index];
  if (!row) return;
  const actions: Partial<Record<string, () => unknown>> = {
    ArrowDown: () => moveTo(index + 1),
    ArrowUp: () => moveTo(index - 1),
    Home: () => moveTo(0),
    End: () => moveTo(rows.value.length - 1),
    ArrowRight: () => {
      if (row.container && !row.open) setOpen(row, true);
      else if (row.container && row.count) moveTo(index + 1);
    },
    ArrowLeft: () => {
      if (row.container && row.open) setOpen(row, false);
      else if (row.parent !== null) moveTo(rows.value.findIndex((r) => r.id === row.parent));
    },
    Enter: () => activate(row),
    ' ': () => activate(row),
  };
  const handled = actions[event.key];
  if (!handled) return;
  event.preventDefault();
  handled();
}
</script>

<template>
  <div ref="root" class="json-tree" role="tree" :aria-label="label" @keydown="onKey">
    <div
      v-for="(row, index) in rows"
      :key="row.id"
      class="json-row"
      :class="{ 'is-more': row.more, 'is-clipped': !!row.view?.hidden }"
      role="treeitem"
      :aria-level="row.depth + 1"
      :aria-expanded="row.container ? row.open : undefined"
      :tabindex="index === focusIndex ? 0 : -1"
      :style="{ '--depth': row.depth }"
      @click="activate(row)"
      @focus="focusId = row.id"
    >
      <template v-if="row.more">
        <span class="json-more"
          >show {{ row.next }} more · {{ row.count - row.shown }} of {{ row.count }} hidden</span
        >
      </template>
      <template v-else>
        <PixelIcon
          v-if="row.container"
          class="json-caret"
          :name="row.open ? 'caret-down' : 'caret-right'"
        /><span v-else class="json-caret" aria-hidden="true"></span>
        <span
          v-if="row.key !== null"
          class="json-key"
          :class="{ 'is-index': typeof row.key === 'number' }"
          :title="String(row.key)"
          >{{ keyText(row.key) }}</span
        ><span v-if="row.key !== null" class="json-colon" aria-hidden="true">:</span>
        <span v-if="row.container" class="json-summary">{{ summary(row) }}</span>
        <span v-else-if="row.view" class="json-cell" :class="{ 'is-clipped': row.view.hidden }"
          ><span class="json-value" :data-kind="row.view.kind">{{ display(row.view) }}</span
          ><button
            v-if="!row.view.hidden && fullStrings.has(row.id)"
            type="button"
            class="json-expand"
            tabindex="-1"
            aria-label="Shorten this string"
            @click.stop="activate(row)"
          >
            show less
          </button></span
        ><button
          v-if="!row.container && row.view?.hidden"
          type="button"
          class="json-expand is-full-line"
          tabindex="-1"
          :aria-label="`Show all ${row.view.text.length + row.view.hidden} characters`"
          @click.stop="activate(row)"
        >
          show all {{ row.view.text.length + row.view.hidden }} chars
        </button>
      </template>
    </div>
  </div>
</template>
