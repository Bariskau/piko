<script setup lang="ts">
import { computed, ref } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { useArrowList } from '../../composables/useArrowList.js';
import BrowserStatus from './BrowserStatus.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const { workspace, selectFolder, session, overlays, runner, menus } = usePiko();
const list = ref(null);
const SAVED_LIMIT = 5;
useArrowList(list, '.choice', { paused: menus.isOpen });

const connecting = computed(() => !workspace.state.boot && workspace.state.connection !== 'failed');
const subtitle = computed(() => {
  if (!workspace.state.boot)
    return workspace.state.connection === 'failed'
      ? 'Not connected to Piko.'
      : 'connecting to Piko…';
  const p = workspace.project.value;
  if (p) return `${p.name} · ${p.path}`;
  return workspace.projects.value.length
    ? 'Open a saved folder or select a new one.'
    : 'Select a local folder to start a chat.';
});

interface Choice {
  heading: string;
  sub: string;
  title?: string;
  disabled?: boolean;
  action: () => unknown;
}
const choices = computed<Choice[]>(() => {
  if (!workspace.state.boot) return [];
  const p = workspace.project.value;
  if (p) {
    const busy = runner.isBusy('start');
    const own = workspace.sessions.value.filter((s) => s.projectId === p.id).length;
    // One explicit choice per provider: a new chat never silently uses a default engine.
    const starts: Choice[] = workspace.providers.value.map((x) => {
      const reason = x.available
        ? ''
        : x.error || `${x.name} is not installed. Set its path in Settings → General.`;
      return {
        heading: `Start ${x.name} in ${p.name}`,
        sub: x.available ? 'New native terminal session' : 'Not installed',
        title: reason,
        disabled: !!reason || busy,
        action: () => session.startSession({ provider: x.id, projectId: p.id }),
      };
    });
    if (!starts.length)
      starts.push({
        heading: `Start a chat in ${p.name}`,
        sub: 'No CLI found. Set a path in Settings → General.',
        disabled: true,
        action: () => {},
      });
    return [
      ...starts,
      {
        heading: 'Resume a Piko conversation',
        sub: own
          ? `${own} conversation${own === 1 ? '' : 's'} started in Piko for this project`
          : 'No Piko conversations for this project yet',
        disabled: busy,
        action: () => overlays.open('sessions'),
      },
      workspace.projects.value.length > 1
        ? { heading: 'Switch folder', sub: `${workspace.projects.value.length} saved folders, or select a new one`, action: () => menus.toggle('project') }
        : { heading: 'Select folder', sub: 'Choose another local folder', action: selectFolder },
    ];
  }
  const busy = runner.isBusy('project');
  const saved = workspace.projects.value;
  return [
    ...saved.slice(0, SAVED_LIMIT).map((x) => ({
      heading: `Open ${x.name}`, sub: x.path, title: x.path, action: () => session.selectProject(x.id),
    })),
    ...(saved.length > SAVED_LIMIT ? [{
      heading: `All saved folders (${saved.length})`, sub: 'Choose from the full list', action: () => menus.toggle('project'),
    }] : []),
    {
      heading: saved.length ? 'Select another folder' : 'Select folder',
      sub: saved.length ? 'Add a local folder' : 'Open a local folder in Piko',
      disabled: busy,
      action: selectFolder,
    },
  ];
});
</script>

<template>
  <section id="home" class="view home" aria-label="Home">
    <BrowserStatus />
    <div class="hero">
      <img
        id="mascot"
        class="mascot"
        src="/piko-mascot.svg"
        alt=""
        width="72"
        height="54"
        decoding="async"
        draggable="false"
      />
      <div class="hero-text">
        <h1>Make it yours.</h1>
        <span class="lead">Pick an element or tell Piko what you'd like to change.</span>
        <span id="home-sub" class="dim"
          ><PixelIcon v-if="connecting" name="loading" />{{
            (connecting ? ' ' : '') + subtitle
          }}</span
        >
      </div>
    </div>
    <div class="choices">
      <span id="choices-title" class="choices-title">What would you like to edit?</span>
      <div id="choices" ref="list" class="choice-list" role="group" aria-labelledby="choices-title">
        <button
          v-for="(choice, index) in choices"
          :key="index"
          type="button"
          class="choice"
          :disabled="choice.disabled"
          :title="choice.title || undefined"
          @click="choice.action"
        >
          <PixelIcon class="choice-caret" name="caret-right" /><span class="choice-text"
            ><span class="choice-title">{{ `${index + 1}. ${choice.heading}` }}</span
            ><span class="choice-sub">{{ choice.sub }}</span></span
          >
        </button>
      </div>
    </div>
  </section>
</template>
