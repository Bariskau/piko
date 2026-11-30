<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../stores/piko.js';
import { useMenu } from '../stores/menus.js';
import { SHORTCUTS } from '../lib/shortcuts.js';
import PopupMenu from './PopupMenu.vue';
import PixelIcon from './controls/PixelIcon.vue';

// New chat asks which provider to start every time; a choice always launches a new session of
// exactly that provider in the selected project and never reuses or resumes the shown one.
const { workspace, selectFolder, session, runner } = usePiko();
const { button, popup, isOpen, toggle } = useMenu('new-chat');
const title = `New chat (${SHORTCUTS.newChat})`;

const items = computed(() => {
  const p = workspace.project.value,
    busy = runner.isBusy('start'),
    preferred = workspace.state.boot?.settings?.defaultProvider;
  const providers = workspace.providers.value.map((x) => {
    const reason = !x.available
      ? x.error || `${x.name} is not installed. Set its path in Settings → General.`
      : !p
        ? 'Select a folder first.'
        : busy
          ? 'A chat is already starting.'
          : '';
    return {
      icon: 'terminal',
      label: x.name,
      hint: !x.available
        ? 'not installed'
        : !p
          ? 'folder required'
          : busy
            ? 'starting…'
            : x.id === preferred
              ? 'default'
              : '',
      disabled: !!reason,
      title: reason || `Start a new ${x.name} session in ${p?.name ?? ''}`,
      onSelect: () => p && session.startSession({ provider: x.id, projectId: p.id }),
    };
  });
  if (!workspace.state.boot) return [{ note: 'Not connected to Piko.' }];
  if (!providers.length) return [{ note: 'No CLI found. Set a path in Settings → General.' }];
  const head = !p
    ? [
        { note: 'Select a folder to start a chat.' },
        { icon: 'caret-right', label: 'Select folder', onSelect: selectFolder },
        { separator: true },
      ]
    : session.state.sessionId
      ? [{ note: `New session in ${p.name}; the current terminal keeps running.` }]
      : [{ note: `New session in ${p.name}` }];
  return [...head, ...providers];
});
</script>

<template>
  <div class="menu-anchor new-chat-anchor">
    <button
      id="new-chat-button"
      ref="button"
      class="new-chat"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="isOpen"
      aria-controls="new-chat-menu"
      aria-label="New chat"
      :title="title"
      @click="toggle"
    >
      <PixelIcon class="new-chat-icon" name="add" /><span class="new-chat-label">New chat</span
      ><PixelIcon class="muted" name="caret-down" />
    </button>
    <PopupMenu
      id="new-chat-menu"
      ref="popup"
      class="menu-right"
      label="New chat provider"
      :open="isOpen"
      :items="items"
    />
  </div>
</template>
