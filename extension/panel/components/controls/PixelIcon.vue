<script setup lang="ts">
import { computed } from 'vue';
import { iconUrl } from '../../lib/icons.js';

// A decorative pixel icon, drawn as a CSS mask in the current text colour. The accessible name
// always comes from the control or text around it.
const props = defineProps({ name: { type: String, required: true } });
const url = computed(() => iconUrl(props.name));
</script>

<template>
  <span
    class="pixel-icon"
    :data-icon="name"
    aria-hidden="true"
    :style="url ? { '--icon': url } : null"
  ></span>
</template>
