<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { useDropTarget } from '../../composables/useDropTarget.js';
import TerminalStatus from './TerminalStatus.vue';
import AttachmentChips from './AttachmentChips.vue';
import PixelIcon from '../controls/PixelIcon.vue';

// Always mounted. #terminal has no template children or bindings, so Vue never patches the
// DOM xterm renders into; the single xterm instance lives in the terminal slot, not in Vue state.
// With scrollback, xterm's own scrollbar stays visible (has-scrollback). "Jump to latest" appears
// only while the reader is scrolled up.
const { session } = usePiko();
const view = ref<HTMLElement | null>(null),
  host = ref<HTMLElement | null>(null);
onMounted(() => {
  if (host.value) session.terminal.mount(host.value);
});
onBeforeUnmount(() => session.terminal.unmount());
const zone = useDropTarget({
  view,
  controller: session.drops,
  onStrayDrop: () => session.strayDrop(),
});
</script>

<template>
  <section
    id="terminal-view"
    ref="view"
    class="view terminal-view"
    :class="{ 'has-scrollback': session.hasScrollback.value }"
    aria-label="Terminal"
  >
    <TerminalStatus />
    <div id="terminal" ref="host" class="terminal-host"></div>
    <AttachmentChips />
    <button
      v-if="session.scrolledUp.value"
      id="jump-latest"
      class="jump-latest"
      type="button"
      title="Jump to the latest output"
      @click="session.jumpToLatest()"
    >
      <PixelIcon name="down" /><span>Jump to latest</span>
    </button>
    <div id="drop-zone" class="drop-zone" :hidden="!zone">
      drop files or folders to pass their paths to the CLI prompt
    </div>
  </section>
</template>
