<script setup lang="ts">
import type { PropType } from 'vue';
import type { Project, SourceContainer } from '../../types.ts';
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import RadioGroup from '../controls/RadioGroup.vue';

// Docker runtime: pick the Compose container; restarting it with the adapter needs confirmation.
const props = defineProps({
  project: { type: Object as PropType<Project>, required: true },
  containers: { type: Array as PropType<SourceContainer[]>, required: true },
  unavailable: { type: String, default: '' },
});
const { source } = usePiko();
const busy = computed(() => source.isBusy(props.project));
const selected = computed(
  () =>
    props.containers.find((c) => c.id === source.picked(props.project).container) ||
    props.containers[0],
);
const container = computed({
  get: () => selected.value?.id ?? null,
  set: (value) => source.choose(props.project, { container: value }),
});
const options = computed(() =>
  props.containers.map((c) => ({
    value: c.id,
    label: c.name,
    hint: c.attached ? 'adapter attached' : '',
  })),
);
</script>

<template>
  <p v-if="!containers.length" class="muted small">
    {{
      unavailable
        ? 'Start Docker Desktop, then refresh.'
        : 'Start this project’s Compose service, then refresh.'
    }}
  </p>
  <template v-else>
    <RadioGroup
      v-model="container"
      label="Container"
      :name="'container:' + project.id"
      :options="options"
      list
    />
    <button
      type="button"
      class="primary"
      :data-key="'docker:' + project.id"
      :disabled="busy"
      @click="source.activateDocker(project, selected)"
    >
      {{
        busy
          ? 'working…'
          : selected.attached
            ? 'restart with adapter'
            : 'activate adapter · restart container'
      }}
    </button>
  </template>
</template>
