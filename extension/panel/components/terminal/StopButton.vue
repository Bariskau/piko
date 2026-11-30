<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { STOP_LABEL } from '../../lib/stop.js';
import PixelIcon from '../controls/PixelIcon.vue';

// Stop is offered only for an interruptible activity the CLI reported; it never re-renders the terminal.
// `describedby` is the toolbar tooltip's id while that tooltip is describing this button.
defineProps<{ describedby?: string }>();
const { session } = usePiko();
const stop = computed(() => session.stop.value);
</script>

<template>
  <button
    id="stop-button"
    class="stop"
    type="button"
    :disabled="!stop.enabled"
    data-tip-title="Stop"
    data-tip-text="Interrupt the current response (Esc). The terminal keeps running."
    :data-tip-note="stop.reason || undefined"
    :aria-label="stop.enabled ? STOP_LABEL : 'Stop unavailable: ' + stop.reason"
    :aria-describedby="describedby"
    @click="session.requestStop()"
  >
    <PixelIcon class="stop-square" name="stop" />
  </button>
</template>
