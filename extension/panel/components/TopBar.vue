<script setup lang="ts">
import { usePiko } from '../stores/piko.js';
import { SHORTCUTS } from '../lib/shortcuts.js';
import ProjectMenu from './ProjectMenu.vue';
import NewChatMenu from './NewChatMenu.vue';
import SessionMenu from './SessionMenu.vue';
import SourceBadge from './SourceBadge.vue';
import PixelIcon from './controls/PixelIcon.vue';

// One compact row: Conversations, project and its source link on the left; New chat, settings
// and the terminal's overflow menu on the right. The browser tab already names Piko.
const { overlays } = usePiko();
const conversationsTitle = `Conversations (${SHORTCUTS.conversations})`;
</script>

<template>
  <header class="topbar">
    <button
      id="conversations-button"
      class="conversations-trigger"
      :class="{ 'is-open': overlays.state.current === 'sessions' }"
      type="button"
      aria-haspopup="dialog"
      :aria-expanded="overlays.state.current === 'sessions'"
      aria-controls="sessions"
      aria-label="Conversations"
      :title="conversationsTitle"
      @click="overlays.toggleConversations()"
    >
      <PixelIcon class="conversations-icon" name="conversations" /><span class="conversations-label"
        >Conversations</span
      >
    </button>
    <ProjectMenu />
    <SourceBadge />
    <span class="topbar-spacer"></span>
    <NewChatMenu />
    <span class="icon-group">
      <button
        id="settings-button"
        class="icon"
        type="button"
        aria-label="Settings"
        :title="`Settings (${SHORTCUTS.settings})`"
        @click="overlays.open('settings')"
      >
        <PixelIcon name="settings" />
      </button>
      <SessionMenu />
    </span>
  </header>
</template>
