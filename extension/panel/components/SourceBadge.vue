<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../stores/piko.js';
import PixelIcon from './controls/PixelIcon.vue';

// Source link state of the selected local project, always in the top bar (home and terminal).
// Non-blocking: a click only opens that project's Source Link settings.
const { workspace, source } = usePiko();
const project = computed(() => workspace.project.value);
const status = computed(() => source.status(project.value));
</script>

<template>
  <button
    v-if="status && project"
    id="source-badge"
    type="button"
    class="source-badge"
    :class="[status.cls, { 'needs-attention': status.attention }]"
    :data-state="status.kind"
    :aria-label="`${status.text} for ${project.name}. Open Source Link settings`"
    :title="status.title"
    @click="source.revealSource(project)"
  >
    <PixelIcon :name="status.icon" /><span class="source-badge-label">{{ status.short }}</span>
  </button>
</template>
