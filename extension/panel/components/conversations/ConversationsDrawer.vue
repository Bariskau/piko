<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import ConversationsPanel from './ConversationsPanel.vue';

// Slides in from the left over the whole panel. Only mounted while open, so no hidden list is
// kept; the terminal underneath stays mounted at its size and is never re-laid out.
const { overlays } = usePiko();
const open = computed(() => overlays.state.current === 'sessions');
</script>

<template>
  <Transition name="drawer">
    <div v-if="open" class="conversations-layer">
      <div class="drawer-backdrop" aria-hidden="true" @click="overlays.close()"></div>
      <ConversationsPanel />
    </div>
  </Transition>
</template>
