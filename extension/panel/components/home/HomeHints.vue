<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { SHORTCUTS } from '../../lib/shortcuts.js';

const { workspace, session } = usePiko();
const note = computed(
  () =>
    `${workspace.providerLabel(session.activeProvider.value) || 'The CLI'} can make mistakes. Review changes before approving.`,
);
</script>

<template>
  <footer id="hints" class="hints">
    <span id="hint-note">{{ note }}</span>
    <span class="split"
      ><span>↑↓ select · enter open</span
      ><span id="settings-shortcut">{{ SHORTCUTS.settings + ' settings' }}</span></span
    >
  </footer>
</template>
