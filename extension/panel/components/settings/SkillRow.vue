<script setup lang="ts">
import type { PropType } from 'vue';
import type { Skill } from '../../types.ts';
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { skillScope } from '../../stores/skills.js';
import PixelIcon from '../controls/PixelIcon.vue';
import YamlView from '../controls/YamlView.vue';

const props = defineProps({ skill: { type: Object as PropType<Skill>, required: true } });
const { skills } = usePiko();
const key = computed(() => 'skill:' + props.skill.id);
const open = computed(() => skills.state.expanded.has(key.value));
const on = computed(() => props.skill.enabled === true);
const saving = computed(() => skills.state.saving.has(props.skill.id));
const error = computed(() =>
  skills.state.toggleError?.id === props.skill.id ? skills.state.toggleError.message : null,
);
const file = computed(
  () =>
    `${
      String(props.skill.path || '')
        .split('/')
        .pop() || 'skills.yaml'
    } · ${props.skill.id}`,
);
</script>

<template>
  <div class="skill" :class="{ 'is-open': open }">
    <div class="skill-head">
      <button
        type="button"
        class="skill-row"
        :aria-expanded="open"
        :data-key="key"
        @click="skills.toggleExpanded(key)"
      >
        <PixelIcon class="chev muted" :name="open ? 'caret-down' : 'caret-right'" /><span
          class="skill-text"
          ><span :class="on ? 'hi' : 'muted'">{{ skill.name }}</span
          ><span class="muted small">{{ skillScope(skill) }}</span></span
        >
      </button>
      <!-- aria-disabled (not disabled) while saving keeps keyboard focus on the toggle. -->
      <button
        type="button"
        class="skill-toggle"
        :class="on ? 'accent' : 'muted'"
        :data-key="'toggle:' + skill.id"
        :aria-pressed="on"
        :aria-disabled="saving ? 'true' : undefined"
        :aria-label="`${on ? 'Disable' : 'Enable'} ${skill.name} for new terminals`"
        :title="
          saving
            ? 'Saving…'
            : `${on ? 'On' : 'Off'} for newly opened terminals. Running terminals keep the skills they started with.`
        "
        @click="skills.toggle(skill)"
      >
        {{ saving ? '[ … ]' : on ? '[on ]' : '[off]' }}
      </button>
    </div>
    <p v-if="error" class="err inline-error skill-error" role="alert">{{ error }}</p>
    <div v-if="open" class="skill-body">
      <YamlView
        :content="String(skill.content || '')"
        :file="file"
        :label="skill.name + ' Piko skill entry'"
      />
      <span class="muted small path" :title="skill.path">{{ skill.path }}</span>
    </div>
  </div>
</template>
