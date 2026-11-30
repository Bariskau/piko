<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import ProjectCard from './ProjectCard.vue';
import PixelIcon from '../controls/PixelIcon.vue';

// Two ways in, one busy key: a folder is edited in place; an imported HTML file, asset folder or
// ZIP is copied first and only the copy is edited.
const { workspace, selectFolder, importHtml, runner } = usePiko();
const busy = computed(() => runner.isBusy('project'));
</script>

<template>
  <p class="intro">Your local workspaces. Choose one when starting a terminal.</p>
  <div class="project-list">
    <ProjectCard v-for="p in workspace.projects.value" :key="p.id" :project="p" />
    <p v-if="!workspace.projects.value.length" class="empty">No projects yet.</p>
  </div>
  <div class="add-row">
    <button
      type="button"
      class="add-box"
      data-key="add"
      :disabled="busy"
      aria-describedby="add-project-hint"
      @click="selectFolder()"
    >
      <PixelIcon name="add" /> Select folder</button
    ><button
      type="button"
      class="add-box"
      data-key="import-html"
      :disabled="busy"
      aria-describedby="add-project-hint"
      @click="importHtml()"
    >
      <PixelIcon name="add" /> Import HTML…
    </button>
  </div>
  <p id="add-project-hint" class="add-hint muted small">
    <template v-if="busy"><PixelIcon name="loading" /> Waiting for the file picker…</template>
    <template v-else
      >Folder: any framework or build tool, edited in place. Import: an HTML file, a folder with
      assets or a ZIP; Piko edits a copy.</template
    >
  </p>
</template>

<style scoped>
.add-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding: 0 16px;
  min-width: 0;
}
.add-row .add-box {
  flex: 1 1 130px;
  margin: 0;
  text-align: left;
  white-space: nowrap;
}
.add-hint {
  padding: 0 16px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
</style>
