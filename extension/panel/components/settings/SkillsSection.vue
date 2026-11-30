<script setup lang="ts">
import { computed, ref, watchEffect } from 'vue';
import { usePiko } from '../../stores/piko.js';
import SkillRow from './SkillRow.vue';
import YamlEditor from '../controls/YamlEditor.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const { skills } = usePiko();
const state = skills.state;
const draft = ref<string | null>(null);
const issue = ref('');
const saving = ref(false);
function start() {
  issue.value = '';
  draft.value = 'id: my-skill\nname: My skill\nenabled: true\ninstructions: |\n  ';
}
async function save() {
  if (draft.value === null || saving.value) return;
  saving.value = true;
  issue.value = '';
  try {
    await skills.add(draft.value);
    draft.value = null;
  } catch (error) {
    issue.value = error instanceof Error ? error.message : 'Could not save this skill.';
  } finally {
    saving.value = false;
  }
}
const loading = computed(() => state.list === null && !state.error);
watchEffect(() => {
  if (loading.value) skills.load();
});
</script>

<template>
  <p v-if="loading" class="intro"><PixelIcon name="loading" /> loading Piko skills…</p>
  <template v-else-if="state.error">
    <p class="err intro">{{ state.error }}</p>
    <button type="button" class="link pad" @click="skills.retry()">try again</button>
  </template>
  <template v-else>
    <header class="skills-head">
      <div>
        <h3>Piko skills</h3>
        <span class="muted small">Instructions for new Claude and Codex sessions</span>
      </div>
      <button v-if="draft === null" type="button" class="action primary" @click="start">
        <PixelIcon name="add" /> Add skill
      </button>
    </header>
    <form v-if="draft !== null" class="skill-form" @submit.prevent="save">
      <div class="editor-heading"><strong>New skill</strong><span class="yaml-tag">YAML</span></div>
      <YamlEditor v-model="draft" :disabled="saving" />
      <p v-if="issue" role="alert" class="err">{{ issue }}</p>
      <div class="actions">
        <button type="button" class="action" :disabled="saving" @click="draft = null">
          Cancel
        </button>
        <button type="submit" class="action primary" :disabled="saving || !draft.trim()">
          {{ saving ? 'Saving…' : 'Save skill' }}
        </button>
      </div>
    </form>
    <div class="skill-list">
      <SkillRow v-for="skill in state.list" :key="skill.id" :skill="skill" />
      <p v-if="!state.list?.length && draft === null" class="empty">No Piko skills yet.</p>
    </div>
  </template>
</template>

<style scoped>
.skills-head,
.editor-heading,
.actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 12px;
}
.skills-head {
  justify-content: space-between;
  border-bottom: 1px solid var(--line);
}
.skills-head h3 {
  font-size: 14px;
  margin: 0 0 3px;
  color: var(--hi);
}
.skill-form {
  min-width: 0;
  margin: 10px 0;
  border: 1px solid var(--border);
  background: var(--bar);
}
.editor-heading {
  justify-content: space-between;
  border-bottom: 1px solid var(--line);
}
.actions {
  justify-content: flex-end;
  border-top: 1px solid var(--line);
}
.action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  min-height: 32px;
  border: 1px solid var(--border);
  color: var(--hi);
  background: var(--bg);
  white-space: nowrap;
}
.action.primary {
  color: var(--term-bg);
  border-color: var(--accent);
  background: var(--accent);
  font-weight: bold;
}
.action:hover:not(:disabled) {
  border-color: var(--hi);
}
.action:focus-visible {
  outline: 2px solid var(--hi);
  outline-offset: 2px;
}
.action:disabled {
  opacity: 0.55;
}
.skill-form .err {
  margin: 8px 12px;
}
</style>
