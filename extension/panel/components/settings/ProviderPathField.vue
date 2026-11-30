<script setup lang="ts">
import type { PropType } from 'vue';
import type { ProviderInfo } from '../../types.ts';
import { ref, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import PixelIcon from '../controls/PixelIcon.vue';

// One CLI provider: install state and an optional absolute path, saved on Enter or "save".
const props = defineProps({ provider: { type: Object as PropType<ProviderInfo>, required: true } });
const { workspace, runner, feedback } = usePiko();
const value = ref('');
watch(
  () => workspace.state.boot?.settings[props.provider.id === 'claude' ? 'claudePath' : 'codexPath'],
  (path) => {
    value.value = path || '';
  },
  { immediate: true },
);

function save() {
  const path = value.value.trim();
  if (path && !path.startsWith('/') && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)) {
    feedback.showError(new Error('Use an absolute CLI path.'));
    return;
  }
  workspace.saveSetting(
    { [props.provider.id + 'Path']: path },
    `${props.provider.id} path saved and checked.`,
  );
}
</script>

<template>
  <div class="provider">
    <div class="split">
      <span class="hi"
        ><PixelIcon name="terminal" />{{
          ' ' + (provider.available ? provider.name : provider.id)
        }}</span
      ><span :class="provider.available ? 'accent' : 'warn'"
        ><PixelIcon :name="provider.available ? 'check' : 'error'" />{{
          provider.available ? ' installed' : ' not found'
        }}</span
      >
    </div>
    <span class="muted indent">{{
      provider.available ? provider.version : provider.error || 'Not found on PATH.'
    }}</span>
    <label class="path-field"
      ><span class="muted">path <PixelIcon name="caret-right" /></span
      ><input
        v-model="value"
        type="text"
        spellcheck="false"
        autocomplete="off"
        :aria-label="`${provider.id} CLI path`"
        :data-key="'path:' + provider.id"
        :placeholder="provider.available ? 'Auto-detected' : 'Auto-detect (leave empty)'"
        @keydown.enter="save"
      /><button type="button" class="button" :disabled="runner.isBusy('settings')" @click="save">
        save
      </button></label
    >
  </div>
</template>
