<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { highlightYaml } from '../../lib/yaml-highlight.js';

// A read-only, editor-styled YAML view: line numbers, highlighting and long-line wrapping.
// The text is shown exactly as given (every line's tokens join back to it) and never edited.
const PAGE = 400;
const props = defineProps({
  content: { type: String, required: true },
  file: { type: String, default: '' },
  label: { type: String, required: true },
});
const wrap = ref(true);
const limit = ref(PAGE);
watch(
  () => props.content,
  () => {
    limit.value = PAGE;
  },
);
const lines = computed(() => highlightYaml(props.content));
const shown = computed(() => lines.value.slice(0, limit.value));
const hidden = computed(() => lines.value.length - shown.value.length);
const digits = computed(() => String(lines.value.length).length);
</script>

<template>
  <div class="yaml-view" :class="{ 'is-wrapped': wrap }">
    <div class="yaml-bar">
      <span class="yaml-file" :title="file">{{ file || 'untitled' }}</span>
      <span class="yaml-tag">YAML</span>
      <span class="yaml-tag">read-only</span>
      <span class="yaml-lines dim">{{ lines.length }} lines</span>
      <button
        type="button"
        class="yaml-wrap"
        :aria-pressed="wrap"
        title="Wrap long lines"
        @click="wrap = !wrap"
      >
        wrap
      </button>
    </div>
    <div
      class="code yaml-code"
      role="region"
      :aria-label="label"
      tabindex="0"
      :style="{ '--gutter': digits + 'ch' }"
    >
      <div v-for="(line, index) in shown" :key="index" class="code-line">
        <span class="ln" aria-hidden="true">{{ index + 1 }}</span
        ><span class="lc"
          ><span
            v-for="(token, at) in line"
            :key="at"
            :class="token.type === 'space' ? null : 'y-' + token.type"
            >{{ token.text }}</span
          ></span
        >
      </div>
      <button v-if="hidden" type="button" class="code-more link" @click="limit += PAGE">
        show {{ Math.min(PAGE, hidden) }} more lines · {{ hidden }} hidden
      </button>
    </div>
  </div>
</template>
