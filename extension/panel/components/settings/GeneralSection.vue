<script setup lang="ts">
import { computed } from 'vue';
import { usePiko } from '../../stores/piko.js';
import ProviderPathField from './ProviderPathField.vue';
import DefaultProviderSelect from './DefaultProviderSelect.vue';

const { workspace, runner } = usePiko();
const checking = computed(() => runner.isBusy('check'));
</script>

<template>
  <section class="group">
    <div class="split">
      <h3># CLI providers</h3>
      <button
        type="button"
        class="link"
        data-key="check"
        :disabled="checking"
        @click="runner.run('check', () => workspace.refresh(false, true))"
      >
        {{ checking ? 'checking…' : '[r] check again' }}
      </button>
    </div>
    <ProviderPathField v-for="p in workspace.providers.value" :key="p.id" :provider="p" />
    <p v-if="!workspace.providers.value.length" class="muted">Not connected to Piko.</p>
  </section>
  <section class="group">
    <h3># Default provider</h3>
    <DefaultProviderSelect />
    <span class="muted small"
      >Marked as default in New chat. Every new chat still asks for Claude or Codex.</span
    >
    <span class="dim small">checked locally · no sign-in check performed.</span>
  </section>
  <section class="group">
    <h3># Connection</h3>
    <span class="muted"
      >Sign in once using <span class="hi">claude login</span> or
      <span class="hi">codex login</span> in Terminal. Existing MCP settings are kept.</span
    >
    <span class="muted">Prompts and attached context go to your selected model provider.</span>
  </section>
</template>
