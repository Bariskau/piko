<script setup lang="ts">
import { inject, provide } from 'vue';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import App from './App.vue';
import { openPanelApi } from './connection-key.ts';
import { PIKO, createPiko } from './stores/piko.ts';
import { createScopedStorage, storageScope } from './lib/storage.ts';
const openApi = inject(openPanelApi);
if (!openApi) throw new Error('The chat needs a connected Piko panel.');
provide(
  PIKO,
  createPiko({
    api: openApi(),
    storage: createScopedStorage(storageScope(location.search), () => localStorage),
    shared: createScopedStorage('shared', () => localStorage),
    xterm: { Terminal, FitAddon },
  }),
);
</script>
<template><App /></template>
