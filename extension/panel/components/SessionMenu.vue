<script setup lang="ts">
import { computed, watch } from 'vue';
import { usePiko } from '../stores/piko.js';
import { useMenu } from '../stores/menus.js';
import PopupMenu from './PopupMenu.vue';
import PixelIcon from './controls/PixelIcon.vue';

// The shown terminal's less frequent actions, behind one overflow button so the destructive Exit
// never looks like a panel close. Exit still asks in the confirm dialog before ending the CLI.
const { session, workspace, menus } = usePiko();
const { button, popup, isOpen, toggle } = useMenu('session');
const open = computed(() => !!session.state.sessionId);
const title = computed(() =>
  open.value ? 'Terminal actions' : 'Terminal actions (no terminal open)',
);
// A terminal that goes away while the menu is open closes it, so keys return to the page.
watch(open, (now) => {
  if (!now && isOpen.value) menus.close({ focus: false });
});

const items = computed(() => {
  const s = session.session.value;
  const name = s ? workspace.providerLabel(s.provider) : 'CLI';
  if (!session.isLive())
    return [
      { note: `${name} is not running.` },
      {
        id: 'close-button',
        icon: 'back',
        label: 'Leave terminal',
        title: 'Back to home',
        onSelect: session.closeSession,
      },
    ];
  return [
    {
      note: 'Stop interrupts the current work. Exit ends the CLI; the conversation stays resumable.',
    },
    {
      id: 'close-button',
      icon: 'exit',
      label: 'Exit CLI…',
      danger: true,
      title: `Exit ${name} (asks first)`,
      onSelect: session.closeSession,
    },
  ];
});
</script>

<template>
  <div class="menu-anchor session-anchor">
    <button
      id="more-button"
      ref="button"
      class="icon"
      type="button"
      aria-haspopup="menu"
      :aria-expanded="isOpen"
      aria-controls="session-menu"
      aria-label="Terminal actions"
      :title="title"
      :disabled="!open"
      @click="toggle"
    >
      <PixelIcon name="more" />
    </button>
    <PopupMenu
      id="session-menu"
      ref="popup"
      class="menu-right"
      label="Terminal actions"
      :open="isOpen"
      :items="items"
    />
  </div>
</template>
