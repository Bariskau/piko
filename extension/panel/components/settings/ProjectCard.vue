<script setup lang="ts">
import type { PropType } from 'vue';
import type { Project } from '../../types.ts';
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import CheckLine from '../controls/CheckLine.vue';
import PixelIcon from '../controls/PixelIcon.vue';
import SourceLink from './SourceLink.vue';

const props = defineProps({ project: { type: Object as PropType<Project>, required: true } });
const { workspace, session, overlays, runner, source } = usePiko();
const p = computed(() => props.project);
const open = computed(() => source.state.expanded.has(p.value.id));
const current = computed(() => p.value.id === workspace.state.projectId);
const html = computed(() => p.value.kind === 'html');
const summary = computed(() => source.summary(p.value));
const live = computed(
  () =>
    workspace.sessions.value.filter((s) => s.projectId === p.value.id && s.status === 'live')
      .length,
);
const exported = computed(() => workspace.state.exports.get(p.value.id));
const exporting = computed(() => runner.isBusy('export:' + p.value.id));

function use() {
  session.selectProject(p.value.id);
  overlays.close();
}
function preview() {
  session.selectProject(p.value.id);
  workspace.openPreview();
}
async function remove() {
  if (await workspace.removeProject(p.value)) source.forget(p.value.id);
}
</script>

<template>
  <div class="project" :class="{ 'is-open': open }">
    <button
      type="button"
      class="project-row"
      :class="{ 'is-open': open }"
      :aria-expanded="open"
      :data-key="'p:' + p.id"
      @click="source.toggleExpanded(p)"
    >
      <span class="project-name"
        ><PixelIcon class="muted" :name="open ? 'caret-down' : 'caret-right'" /><span
          :class="{ hi: open || current, strong: open || current }"
          >{{ p.name }}</span
        ></span
      ><span :class="summary.cls + ' small project-summary'"
        ><PixelIcon v-if="summary.icon" :name="summary.icon" />{{
          (current ? 'selected · ' : '') + summary.text
        }}</span
      >
    </button>
    <div v-if="open" class="project-body">
      <template v-if="html">
        <span class="path" :title="p.path">{{ p.path }}</span>
        <div class="checks">
          <CheckLine icon="check" tone="accent"
            ><span class="hi">Piko edits this copy; the original stays untouched.</span></CheckLine
          >
          <CheckLine icon="off" tone="dim"
            ><span class="muted"
              >No source adapter needed: Claude and Codex edit the copied HTML, CSS and JS
              directly.</span
            ></CheckLine
          >
        </div>
      </template>
      <section
        v-else
        class="source-area"
        :data-source="p.id"
        tabindex="-1"
        :aria-label="'Source Link · ' + p.name"
      >
        <SourceLink :project="p" />
      </section>
      <CheckLine v-if="live" icon="terminal" tone="accent"
        ><span>{{ `${live} running terminal${live === 1 ? '' : 's'}` }}</span></CheckLine
      >
      <div class="actions">
        <button type="button" class="button" :disabled="current" @click="use">
          {{ current ? 'selected' : 'use project' }}</button
        ><button v-if="html" type="button" class="button" @click="preview">
          preview <PixelIcon name="external" /></button
        ><button
          v-if="html"
          type="button"
          class="button"
          :data-key="'export:' + p.id"
          :disabled="exporting"
          @click="workspace.exportWorkspace(p)"
        >
          {{ exporting ? 'exporting…' : 'export ZIP' }}</button
        ><a v-if="exported" class="button" :href="exported" target="_blank" rel="noopener"
          ><PixelIcon name="download" /> download ZIP</a
        ><button
          type="button"
          class="button danger"
          :disabled="live > 0"
          :title="
            live
              ? 'Close this project’s live terminals first'
              : 'Removes the registration only; files stay on disk'
          "
          @click="remove"
        >
          remove
        </button>
      </div>
      <span class="muted small">Your files and git history stay unchanged.</span>
    </div>
  </div>
</template>
