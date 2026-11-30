import { computed, reactive } from 'vue';

import type { Skill, SkillInput } from '../types.ts';
interface Options {
  api: {
    saveSkill(input: SkillInput): Promise<Skill[]>;
    skills(): Promise<Skill[]>;
    toggleSkill(id: string, enabled: boolean): Promise<Skill[]>;
  };
}
interface State {
  list: Skill[] | null;
  error: string | null;
  toggleError: { id: string; message: string } | null;
  loading: boolean;
  expanded: Set<string>;
  saving: Set<string>;
}
export function skillScope(skill: Skill) {
  const parts = [skill.scope || 'Piko'];
  if (skill.projectFolder) parts.push('only in ' + skill.projectFolder);
  if (skill.requiresDependency)
    parts.push(
      typeof skill.requiresDependency === 'string'
        ? 'needs ' + skill.requiresDependency
        : 'needs a project dependency',
    );
  return parts.join(' · ');
}

// Piko-owned skills only; native CLI skills, plugins and MCP are managed by each CLI. The list
// is reloaded each time settings opens; a reply from before that reset is ignored.
export function createSkills({ api }: Options) {
  const state = reactive<State>({
    list: null,
    error: null,
    toggleError: null,
    loading: false,
    expanded: new Set(),
    saving: new Set(),
  });
  let generation = 0,
    disposed = false;

  function reset() {
    generation++;
    state.list = null;
    state.error = null;
    state.toggleError = null;
    state.loading = false;
  }
  function load() {
    if (disposed || state.list !== null || state.error || state.loading) return;
    const token = ++generation;
    state.loading = true;
    return api.skills().then(
      (list) => {
        if (token !== generation) return;
        state.list = list;
        state.loading = false;
      },
      (error) => {
        if (token !== generation) return;
        state.error = error.message;
        state.loading = false;
      },
    );
  }
  function toggle(skill: Skill) {
    if (disposed || state.saving.has(skill.id)) return;
    const token = generation;
    state.saving.add(skill.id);
    if (state.toggleError?.id === skill.id) state.toggleError = null;
    return api
      .toggleSkill(skill.id, !skill.enabled)
      .then(
        (list) => {
          if (!disposed && token === generation) state.list = list;
        },
        (error) => {
          if (!disposed && token === generation)
            state.toggleError = { id: skill.id, message: error.message };
        },
      )
      .finally(() => {
        state.saving.delete(skill.id);
      });
  }
  function toggleExpanded(id: string) {
    if (state.expanded.has(id)) state.expanded.delete(id);
    else state.expanded.add(id);
  }
  const footer = computed(() => {
    if (state.error) return { icon: 'error', status: 'Piko skills unavailable', hint: '' };
    if (state.list === null) return { icon: null, status: '', hint: '' };
    const count = state.list.length,
      enabled = state.list.filter((s) => s.enabled === true).length;
    return {
      icon: enabled ? 'check' : 'off',
      status: `${enabled}/${count} Piko skill${count === 1 ? '' : 's'} enabled · applies to new terminals`,
      hint: 'enter expand · [on]/[off] toggle',
    };
  });

  return {
    state,
    footer,
    reset,
    load,
    retry() {
      state.error = null;
      return load();
    },
    toggle,
    toggleExpanded,
    async add(content: string) {
      const token = generation;
      const list = await api.saveSkill({ content });
      if (!disposed && token === generation) state.list = list;
    },
    dispose() {
      disposed = true;
      generation++;
    },
  };
}
