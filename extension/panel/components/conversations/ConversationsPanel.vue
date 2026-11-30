<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { useArrowList } from '../../composables/useArrowList.js';
import { filterSessions, matchSessions } from '../../lib/format.js';
import { SHORTCUTS } from '../../lib/shortcuts.js';
import ConversationFilter from './ConversationFilter.vue';
import ConversationRow from './ConversationRow.vue';
import PixelIcon from '../controls/PixelIcon.vue';

// Piko's own conversations, 10 rows per page. A row reopens a live terminal or resumes that
// exact conversation; it never falls back to a provider's generic resume picker. Opening or
// closing the list starts, resumes and stops nothing.
const PAGE_SIZE = 10;
const { workspace, session, overlays, menus, feedback } = usePiko();
const root = ref<HTMLElement | null>(null),
  search = ref<HTMLInputElement | null>(null),
  rowsEl = ref<HTMLElement | null>(null);
const query = ref(''),
  filter = ref<import('../../types.ts').ProviderId | 'all'>('all'),
  page = ref(0);
useArrowList(root, '#sessions-search, .row', { paused: menus.isOpen });

const project = computed(() => workspace.project.value);
const inProject = computed(() =>
  project.value ? filterSessions(workspace.sessions.value, { projectId: project.value.id }) : [],
);
const filters = computed(() => [
  { id: 'all', label: 'All', count: inProject.value.length },
  ...workspace.providers.value.map((p) => ({
    id: p.id,
    label: p.name,
    count: inProject.value.filter((s) => s.provider === p.id).length,
  })),
]);
// Sorted once here; the provider and search filters keep that order.
const list = computed(() =>
  matchSessions(inProject.value, { provider: filter.value, query: query.value }),
);
const pages = computed(() => Math.max(1, Math.ceil(list.value.length / PAGE_SIZE)));
// Clamped when the list shrinks (a refresh, a removed conversation) under the current page.
const pageIndex = computed(() => Math.min(page.value, pages.value - 1));
const rows = computed(() =>
  list.value.slice(pageIndex.value * PAGE_SIZE, (pageIndex.value + 1) * PAGE_SIZE),
);
const range = computed(() =>
  list.value.length
    ? `${pageIndex.value * PAGE_SIZE + 1}–${pageIndex.value * PAGE_SIZE + rows.value.length} of ${list.value.length}`
    : '0 results',
);
const count = computed(
  () =>
    `${project.value ? project.value.name + ' · ' : ''}${inProject.value.length} conversation${inProject.value.length === 1 ? '' : 's'}`,
);
const empty = computed(() =>
  workspace.state.connection === 'failed'
    ? 'Not connected to Piko.'
    : !project.value
      ? 'Choose a project to see its conversations.'
      : !inProject.value.length
        ? 'No Piko conversations for this project yet.'
        : 'No conversations match.',
);

watch([() => project.value?.id, query, filter], () => {
  page.value = 0;
});
watch(pageIndex, (index) => {
  page.value = index;
  if (rowsEl.value) rowsEl.value.scrollTop = 0;
});
onMounted(async () => {
  void workspace.refresh(true).catch(feedback.showError);
  await nextTick();
  search.value?.focus();
});

function openRow(s: import('../../types.ts').Session) {
  if (s.status === 'live') session.openSession(s.id);
  else session.resumeSession(s);
}
// Tab stays inside the drawer while it is open; everything behind it is inert anyway.
function trapTab(event: KeyboardEvent) {
  if (!root.value) return;
  const focusable = [
    ...root.value.querySelectorAll<HTMLElement>(
      'button:not(:disabled):not([tabindex="-1"]), input',
    ),
  ].filter((n) => n.getClientRects().length);
  const first = focusable[0],
    last = focusable.at(-1);
  if (!first) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
</script>

<template>
  <section
    id="sessions"
    ref="root"
    class="conversations"
    role="dialog"
    aria-modal="true"
    aria-labelledby="sessions-title"
    @keydown.tab="trapTab"
  >
    <div class="drawer-head">
      <PixelIcon class="accent" name="conversations" />
      <h2 id="sessions-title">Conversations</h2>
      <span id="sessions-count" class="muted">{{ count }}</span>
      <span class="icon-group drawer-actions"
        ><button
          id="sessions-new"
          class="icon"
          type="button"
          aria-label="New chat"
          :title="`New chat (${SHORTCUTS.newChat})`"
          @click="overlays.openMenu('new-chat')"
        >
          <PixelIcon name="add" /></button
        ><button
          id="sessions-close"
          class="icon"
          type="button"
          aria-label="Close conversations"
          title="Close (Esc)"
          @click="overlays.close()"
        >
          <PixelIcon name="close" /></button
      ></span>
    </div>
    <label class="search"
      ><PixelIcon class="accent" name="search" /><input
        id="sessions-search"
        ref="search"
        v-model="query"
        type="search"
        placeholder="Search conversations…"
        aria-label="Search conversations"
        autocomplete="off"
        spellcheck="false"
    /></label>
    <div class="drawer-filters">
      <ConversationFilter v-model="filter" :filters="filters" />
      <span class="dim small">only Piko</span>
    </div>
    <div id="sessions-list" ref="rowsEl" class="rows" role="list">
      <ConversationRow
        v-for="s in rows"
        :key="s.id"
        :entry="s"
        :current="s.id === session.state.sessionId"
        @open="openRow(s)"
      />
      <p v-if="!rows.length" class="empty">{{ empty }}</p>
    </div>
    <div class="pager">
      <span id="sessions-range" aria-live="polite">{{ range }}</span>
      <span class="pager-page">Page {{ pageIndex + 1 }}/{{ pages }}</span>
      <button
        id="sessions-prev"
        class="icon small"
        type="button"
        aria-label="Previous page"
        :disabled="pageIndex === 0"
        @click="page = pageIndex - 1"
      >
        <PixelIcon name="back" /></button
      ><button
        id="sessions-next"
        class="icon small"
        type="button"
        aria-label="Next page"
        :disabled="pageIndex >= pages - 1"
        @click="page = pageIndex + 1"
      >
        <PixelIcon name="next" />
      </button>
    </div>
    <div class="overlay-foot">
      <span>resume reopens that exact conversation</span>
      <span class="split"><span>↑↓ navigate · enter open</span><span>esc close</span></span>
    </div>
  </section>
</template>
