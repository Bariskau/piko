<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';
import { usePiko } from './stores/piko.js';
import { useShortcuts } from './composables/useShortcuts.js';
import TopBar from './components/TopBar.vue';
import ErrorBar from './components/ErrorBar.vue';
import FlashNotice from './components/FlashNotice.vue';
import HomeView from './components/home/HomeView.vue';
import HomeHints from './components/home/HomeHints.vue';
import TerminalPane from './components/terminal/TerminalPane.vue';
import BrowserToolbar from './components/terminal/BrowserToolbar.vue';
import BrowserNotice from './components/terminal/BrowserNotice.vue';
import ConversationsDrawer from './components/conversations/ConversationsDrawer.vue';
import SettingsDrawer from './components/settings/SettingsDrawer.vue';
import SelectionDialog from './components/dialogs/SelectionDialog.vue';
import ConfirmationDialog from './components/dialogs/ConfirmationDialog.vue';

const piko = usePiko();
const { overlays, session } = piko;
useShortcuts(piko);

const view = computed(() => session.state.view);
// Toolbar and cards stay in place (no terminal resize) but act only on the visible terminal;
// errors and notices stay visible and dismissible above Conversations and Settings.
const anyOverlay = computed(() => !!overlays.state.current);

onMounted(() => piko.start());
onBeforeUnmount(() => piko.dispose());
</script>

<template>
  <div
    id="app"
    class="app"
    :data-view="view"
    :data-session="session.state.sessionId || ''"
    :data-overlay="overlays.state.current || ''"
  >
    <TopBar :inert="anyOverlay" />
    <ErrorBar />
    <main class="stage">
      <HomeView :hidden="view !== 'home'" :inert="anyOverlay" />
      <TerminalPane :hidden="view !== 'terminal'" :inert="anyOverlay" />
    </main>
    <div class="notice-stack">
      <BrowserNotice />
      <FlashNotice />
    </div>
    <BrowserToolbar :hidden="view !== 'terminal'" :inert="anyOverlay" />
    <HomeHints :hidden="view === 'terminal'" :inert="anyOverlay" />
    <ConversationsDrawer />
    <SettingsDrawer />
    <SelectionDialog />
    <ConfirmationDialog />
  </div>
</template>
