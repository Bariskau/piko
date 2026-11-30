<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { usePiko } from '../stores/piko.js';
import PixelIcon from './controls/PixelIcon.vue';

const TONE_ICONS = { info: 'terminal', success: 'check', warn: 'warning' };
// A floating notice: it never takes focus when it appears. If it closes while focus is on its
// own ✕, focus goes back to the shown terminal (or simply leaves the vanished button).
const { feedback, session } = usePiko();
const root = ref<HTMLElement | null>(null);
const tone = computed(() =>
  Object.hasOwn(TONE_ICONS, feedback.noticeKind.value.tone)
    ? feedback.noticeKind.value.tone
    : 'info',
);
const icon = computed(() => feedback.noticeKind.value.icon || TONE_ICONS[tone.value]);
watch(
  () => feedback.notice.value,
  (now, before) => {
    if (now || !before) return;
    const active = root.value?.ownerDocument.activeElement;
    if (!(active instanceof HTMLElement) || !root.value?.contains(active)) return;
    if (!session.focusShownTerminal()) active.blur();
  },
  { flush: 'pre' },
);
</script>

<template>
  <div id="flash" ref="root" class="flash" :data-tone="tone" :hidden="!feedback.notice.value">
    <PixelIcon class="flash-icon" :name="icon" />
    <p id="flash-text" class="flash-text" role="status" aria-live="polite">
      {{ feedback.notice.value }}
    </p>
    <button
      id="flash-dismiss"
      class="icon small flash-close"
      type="button"
      aria-label="Dismiss notice"
      title="Dismiss"
      @mousedown.prevent
      @click="feedback.dismissNotice()"
    >
      <PixelIcon name="close" />
    </button>
  </div>
</template>
