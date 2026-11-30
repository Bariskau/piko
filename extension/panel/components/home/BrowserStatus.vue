<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import PixelIcon from '../controls/PixelIcon.vue';

// One quiet line: which Chrome tab Piko is bound to, with a small re-check.
const { workspace, runner } = usePiko();
const browser = computed<import('../../types.ts').BrowserState>(
  () => workspace.state.boot?.browser || { connected: false },
);
const checking = computed(() => runner.isBusy('check'));
const title = computed(() =>
  browser.value.connected
    ? browser.value.url || ''
    : 'Open Piko from the Chrome toolbar on your page to bind a tab.',
);
</script>

<template>
  <div class="browser-line" :class="{ 'is-bound': browser.connected }">
    <span id="browser-state" :title="title"
      ><PixelIcon class="browser-icon" :name="browser.connected ? 'link' : 'unlink'" /><span
        class="browser-text"
        >{{
          browser.connected ? browser.title || browser.url || 'Chrome tab' : 'No Chrome tab bound'
        }}</span
      ></span
    ><button
      id="browser-check"
      class="icon small"
      type="button"
      aria-label="Check the browser connection again"
      title="Check again"
      :disabled="checking"
      @click="runner.run('check', workspace.refresh)"
    >
      <PixelIcon :name="checking ? 'loading' : 'refresh'" />
    </button>
  </div>
</template>
