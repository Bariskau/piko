<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { useMenu } from '../../stores/menus.js';
import PopupMenu from '../PopupMenu.vue';
import PixelIcon from '../controls/PixelIcon.vue';

const { workspace } = usePiko();
const { button, popup, isOpen, toggle } = useMenu('default');
const current = computed(() => workspace.state.boot?.settings?.defaultProvider);
const items = computed(() =>
  workspace.providers.value.map((p) => ({
    label: p.id,
    hint: p.available ? p.name : 'not installed',
    selected: p.id === current.value,
    disabled: !p.available,
    title: p.available ? null : 'Install it or set its path first',
    onSelect: () => workspace.saveSetting({ defaultProvider: p.id }, `Default provider: ${p.id}.`),
  })),
);
</script>

<template>
  <div class="menu-anchor">
    <button
      ref="button"
      type="button"
      class="select"
      data-key="default"
      aria-haspopup="listbox"
      :aria-expanded="isOpen"
      aria-controls="default-menu"
      :aria-label="'Default provider: ' + (current || 'none')"
      @click="toggle"
    >
      <PixelIcon class="accent" name="terminal" /><span class="grow">{{ current || '—' }}</span
      ><PixelIcon class="muted" name="caret-down" />
    </button>
    <PopupMenu
      id="default-menu"
      ref="popup"
      role="listbox"
      label="Default provider"
      :open="isOpen"
      :items="items"
    />
  </div>
</template>
