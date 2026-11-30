<script setup lang="ts">
import { usePiko } from '../stores/piko.js';
import PixelIcon from './controls/PixelIcon.vue';

const { feedback } = usePiko();
</script>

<template>
  <div id="error" class="error-bar" role="alert" :hidden="feedback.error.value === null">
    <span id="error-text">{{ feedback.error.value }}</span
    ><button
      id="error-dismiss"
      class="icon small"
      type="button"
      aria-label="Dismiss error"
      title="Dismiss"
      @click="feedback.clearError()"
    >
      <PixelIcon name="close" />
    </button>
  </div>
</template>
