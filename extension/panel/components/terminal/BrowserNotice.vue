<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import PixelIcon from '../controls/PixelIcon.vue';

// Why the browser tools cannot act for the shown conversation from this panel. It appears only
// after a tool, "check again" or a refused attach asked, never takes focus by itself and never
// rebinds a tab.
const { session, runner, overlays } = usePiko();
const root = ref<HTMLElement | null>(null);
const issue = computed(() => {
  const value = session.browserIssue.value;
  return value && value.sessionId === session.state.sessionId ? value : null;
});
const shown = computed(
  () => !!issue.value && session.state.view === 'terminal' && !overlays.state.current,
);
const icon = computed(() => (issue.value?.state === 'other-tab' ? 'unlink' : 'warning'));
const checking = computed(() => runner.isBusy('browser'));
watch(shown, (now) => {
  if (now) return;
  const active = root.value?.ownerDocument.activeElement;
  if (
    active instanceof HTMLElement &&
    root.value?.contains(active) &&
    !session.focusShownTerminal()
  )
    active.blur();
});
</script>

<template>
  <div
    id="browser-notice"
    ref="root"
    class="browser-notice"
    :data-state="issue?.state || ''"
    :hidden="!shown"
  >
    <PixelIcon class="browser-notice-icon" :name="icon" />
    <div class="browser-notice-body" role="alert">
      <p id="browser-notice-text">{{ issue?.message }}</p>
      <p v-if="issue?.title" id="browser-notice-tab" class="browser-notice-tab">
        <span class="muted">linked tab</span> <span class="hi">{{ issue.title }}</span>
      </p>
      <button
        id="browser-recheck"
        class="link browser-recheck"
        type="button"
        :disabled="checking"
        @click="session.recheckBrowser()"
      >
        <PixelIcon :name="checking ? 'loading' : 'refresh'" /> check again
      </button>
    </div>
    <button
      id="browser-notice-dismiss"
      class="icon small"
      type="button"
      aria-label="Dismiss browser notice"
      title="Dismiss"
      @mousedown.prevent
      @click="session.dismissBrowserIssue()"
    >
      <PixelIcon name="close" />
    </button>
  </div>
</template>
