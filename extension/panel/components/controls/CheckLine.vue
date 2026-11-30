<script setup lang="ts">
import PixelIcon from './PixelIcon.vue';

defineProps({
  icon: { type: String, required: true },
  tone: { type: String, required: true },
});
</script>

<template>
  <div class="check">
    <PixelIcon :class="tone" :name="icon" /><span class="check-text"><slot /></span>
  </div>
</template>
