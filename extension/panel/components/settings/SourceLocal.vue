<script setup lang="ts">
import type { PropType } from 'vue';
import type { Project, SourceLocal, SourceScript } from '../../types.ts';
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import RadioGroup from '../controls/RadioGroup.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const MANAGERS = ['npm', 'pnpm', 'yarn'].map((m) => ({ value: m, label: m }));
// Local runtime: start a package.json dev script with the adapter, or stop the one Piko started.
const props = defineProps({
  project: { type: Object as PropType<Project>, required: true },
  local: { type: Object as PropType<SourceLocal>, required: true },
  scripts: { type: Array as PropType<SourceScript[]>, required: true },
  hint: { type: String, default: '' },
});
const { source } = usePiko();
const busy = computed(() => source.isBusy(props.project));
const pick = computed(() => source.picked(props.project));
const script = computed(
  () => props.scripts.find((s) => s.name === pick.value.script) || props.scripts[0],
);
const scriptName = computed({
  get: () => script.value?.name ?? null,
  set: (value) => source.choose(props.project, { script: value }),
});
const manager = computed({
  get: () => pick.value.manager || 'npm',
  set: (value) => source.choose(props.project, { manager: value }),
});
const scriptOptions = computed(() =>
  props.scripts.map((s) => ({ value: s.name, label: s.name, hint: s.command })),
);
</script>

<template>
  <p v-if="!scripts.length" class="muted small">No package.json dev scripts found.</p>
  <button
    v-else-if="local.running"
    type="button"
    class="button danger"
    :data-key="'stop:' + project.id"
    :disabled="busy"
    @click="source.stopLocal(project, local)"
  >
    {{ busy ? 'working…' : 'stop Piko-launched server' }}
  </button>
  <template v-else>
    <RadioGroup
      v-model="scriptName"
      label="Dev script"
      :name="'script:' + project.id"
      :options="scriptOptions"
      list
    />
    <RadioGroup
      v-model="manager"
      label="Package manager"
      :name="'manager:' + project.id"
      :options="MANAGERS"
    />
    <button
      type="button"
      class="primary"
      :data-key="'local:' + project.id"
      :disabled="busy"
      @click="source.startLocal(project, script, manager)"
    >
      {{ busy ? 'working…' : `start ${manager} run ${script.name}` }}
    </button>
  </template>
  <details v-if="local.output" class="disclosure">
    <summary><PixelIcon class="disclosure-caret" name="caret-right" /> dev server output</summary>
    <pre class="log">{{ local.output }}</pre>
  </details>
  <details v-if="hint" class="disclosure">
    <summary>
      <PixelIcon class="disclosure-caret" name="caret-right" /> run it yourself in Terminal
    </summary>
    <pre class="log">{{ hint }}</pre>
  </details>
</template>
