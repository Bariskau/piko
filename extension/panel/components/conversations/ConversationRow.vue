<script setup lang="ts">
import type { PropType } from 'vue';
import type { Session } from '../../types.ts';
import { computed } from 'vue';
import { relativeTime, sessionTime } from '../../lib/format.js';

// Old or unmapped conversations stay listed but are not actionable.
const props = defineProps({
  entry: { type: Object as PropType<Session>, required: true },
  current: { type: Boolean, default: false },
});
defineEmits(['open']);
const live = computed(() => props.entry.status === 'live');
const resumable = computed(() => live.value || props.entry.canResume !== false);
const time = computed(() => relativeTime(new Date(sessionTime(props.entry)).toISOString()));
const meta = computed(() =>
  [
    live.value
      ? 'terminal open'
      : resumable.value
        ? 'exited · resume reopens this conversation'
        : 'can’t resume · ' + (props.entry.resumeUnavailableReason || 'no saved conversation link'),
    props.current ? 'current' : null,
  ]
    .filter(Boolean)
    .join(' · '),
);
</script>

<template>
  <div role="listitem">
    <component
      :is="resumable ? 'button' : 'div'"
      :type="resumable ? 'button' : null"
      class="row"
      :class="{ 'is-current': resumable && current, 'is-unavailable': !resumable }"
      :aria-current="current ? 'true' : null"
      :aria-disabled="resumable ? null : 'true'"
      :title="entry.title || entry.provider"
      @click="resumable && $emit('open')"
    >
      <span class="row-main"
        ><span class="row-engine" :class="'engine-' + entry.provider">{{ entry.provider }}</span
        ><span class="row-title">{{ entry.title || entry.provider }}</span
        ><span class="row-time">{{ time }}</span></span
      ><span class="row-meta" :class="{ 'is-live': live, 'is-unavailable': !live && !resumable }"
        ><span v-if="live" class="row-dot"></span>{{ meta }}</span
      >
    </component>
  </div>
</template>
