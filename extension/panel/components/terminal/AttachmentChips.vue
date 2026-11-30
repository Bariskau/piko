<script setup lang="ts">
import { usePiko } from '../../stores/piko.js';

// Passive highlights drawn over the exact cells of known attachment references. The native text
// stays as typed underneath; clicks, selection and copy go through to xterm and its link provider.
const { session } = usePiko();
</script>

<template>
  <div id="attachment-chips" class="attachment-chips" aria-hidden="true">
    <span
      v-for="chip in session.chips.value"
      :key="chip.key"
      class="attachment-chip"
      :data-selection="chip.id"
      :style="{
        left: chip.left + 'px',
        top: chip.top + 'px',
        width: chip.width + 'px',
        height: chip.height + 'px',
      }"
    ></span>
  </div>
</template>
