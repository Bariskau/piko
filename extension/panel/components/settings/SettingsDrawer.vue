<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { useArrowList } from '../../composables/useArrowList.js';
import ProjectsSection from './ProjectsSection.vue';
import SkillsSection from './SkillsSection.vue';
import GeneralSection from './GeneralSection.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const TABS = [
  { id: 'projects', label: 'Projects' },
  { id: 'skills', label: 'Skills' },
  { id: 'general', label: 'General' },
];
const { overlays, workspace, skills, source, menus } = usePiko();
const root = ref<HTMLElement | null>(null),
  panel = ref<HTMLElement | null>(null);
useArrowList(panel, '.project-row, .skill-row, .add-box, input, .select, .link', {
  paused: menus.isOpen,
});

const open = computed(() => overlays.state.current === 'settings');
const active = computed(() => overlays.state.settingsTab);

const footer = computed(() => {
  if (active.value === 'skills') return skills.footer.value;
  if (active.value === 'general') {
    const installed = workspace.providers.value.filter((p) => p.available).length,
      defaultProvider = workspace.state.boot?.settings?.defaultProvider;
    return {
      icon: installed ? 'check' : 'error',
      status: `${installed} provider${installed === 1 ? '' : 's'} installed · default: ${defaultProvider || 'none'}`,
      hint: 'tab next field · enter save',
    };
  }
  const list = workspace.projects.value,
    attention = list.filter((p) => source.summary(p).attention).length;
  return {
    icon: attention ? 'warning' : null,
    status:
      `${list.length} project${list.length === 1 ? '' : 's'}` +
      (attention ? ` · ${attention} need${attention === 1 ? 's' : ''} attention` : ''),
    hint: '↑↓ navigate · enter expand',
  };
});

function focusTab(id: string) {
  root.value?.querySelector<HTMLElement>('#tab-' + id)?.focus();
}
// Every opening reloads Piko's skills and focuses the current tab, or the Source Link area of a
// project the source indicator asked to reveal. One watcher, so an opening with a reveal focuses
// the area once and clearing the reveal never refocuses the tab.
watch([open, () => source.state.reveal], async ([shown, id], [wasShown]) => {
  if (!shown) return;
  const opening = !wasShown;
  if (!opening && !id) return;
  if (opening) skills.reset();
  await nextTick();
  if (!open.value || source.state.reveal !== id) return;
  if (!reveal() && opening) focusTab(active.value);
});
function reveal() {
  const id = source.state.reveal;
  if (!id || !open.value || active.value !== 'projects') return false;
  source.state.reveal = null;
  const area = root.value?.querySelector<HTMLElement>(`[data-source="${CSS.escape(id)}"]`);
  if (!area) return false;
  area.scrollIntoView?.({ block: 'nearest' });
  area.focus({ preventScroll: true });
  return true;
}

async function step(id: string, delta: number) {
  const index = TABS.findIndex((t) => t.id === id);
  const next = TABS[(index + delta + TABS.length) % TABS.length].id;
  overlays.state.settingsTab = next;
  await nextTick();
  focusTab(next);
}
</script>

<template>
  <section
    id="settings"
    ref="root"
    class="settings"
    aria-labelledby="settings-title"
    :hidden="!open"
  >
    <header class="settings-head">
      <button id="settings-back" class="link-muted" type="button" @click="overlays.close()">
        <PixelIcon name="back" /> back
      </button>
      <h2 id="settings-title">/settings</h2>
      <button
        id="settings-close"
        class="icon"
        type="button"
        aria-label="Close settings"
        title="Close settings"
        @click="overlays.close()"
      >
        <PixelIcon name="close" />
      </button>
    </header>
    <div class="settings-tabs" role="tablist" aria-label="Settings sections">
      <button
        v-for="tab in TABS"
        :id="'tab-' + tab.id"
        :key="tab.id"
        class="tab"
        type="button"
        role="tab"
        :data-tab="tab.id"
        aria-controls="settings-panel"
        :aria-selected="active === tab.id"
        :tabindex="active === tab.id ? 0 : -1"
        @click="overlays.state.settingsTab = tab.id"
        @keydown.left="step(tab.id, -1)"
        @keydown.right="step(tab.id, 1)"
      >
        {{ tab.label }}
      </button>
    </div>
    <div
      id="settings-panel"
      ref="panel"
      class="settings-panel"
      role="tabpanel"
      :aria-labelledby="'tab-' + active"
    >
      <template v-if="open">
        <ProjectsSection v-if="active === 'projects'" />
        <SkillsSection v-else-if="active === 'skills'" />
        <GeneralSection v-else />
      </template>
    </div>
    <footer class="overlay-foot">
      <span id="settings-status"
        ><PixelIcon v-if="open && footer.icon" :name="footer.icon" />{{
          open ? (footer.icon ? ' ' : '') + footer.status : ''
        }}</span
      >
      <span class="split"
        ><span id="settings-hint">{{ open ? footer.hint : '' }}</span
        ><span>esc back</span></span
      >
    </footer>
  </section>
</template>
