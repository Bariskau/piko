<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../stores/piko.js';
import { useMenu } from '../stores/menus.js';
import { SHORTCUTS } from '../lib/shortcuts.js';
import PopupMenu from './PopupMenu.vue';
import PixelIcon from './controls/PixelIcon.vue';

const { workspace, selectFolder, session, overlays } = usePiko();
const { button, popup, isOpen, toggle } = useMenu('project');
const project = computed(() => workspace.project.value);
// Saved folders are offered before Finder; only an empty catalog goes straight to the picker.
const hasMenu = computed(() => workspace.projects.value.length > 0);

const items = computed(() => {
  const list = workspace.projects.value.map((p) => ({
    label: p.name,
    hint: p.kind === 'html' ? 'copy' : '',
    selected: p.id === workspace.state.projectId,
    title: p.path,
    onSelect: () => session.selectProject(p.id),
  }));

  return [
    ...(list.length ? list : [{ note: 'No saved projects yet.' }]),
    { separator: true },
    { icon: 'add', label: 'Select folder', onSelect: selectFolder },
    {
      label: 'Manage projects',
      hint: SHORTCUTS.settings,
      onSelect: () => overlays.openSettings('projects'),
    },
  ];
});
</script>

<template>
  <div class="menu-anchor project-anchor">
    <button
      id="project-button"
      ref="button"
      class="crumb"
      :class="{ 'is-set': !!project }"
      type="button"
      :aria-haspopup="hasMenu ? 'menu' : undefined"
      :aria-expanded="hasMenu ? isOpen : undefined"
      aria-controls="project-menu"
      :title="
        project
          ? `Project: ${project.name} — choose another`
          : hasMenu
            ? 'Choose a saved folder or select a new one'
            : 'Select folder'
      "
      @click="hasMenu ? toggle() : selectFolder()"
    >
      <span class="crumb-text">{{ project ? project.name : 'Select folder' }}</span
      ><PixelIcon name="caret-down" />
    </button>
    <PopupMenu id="project-menu" ref="popup" label="Projects" :open="isOpen" :items="items" />
  </div>
</template>
