<script setup lang="ts">
import type { Selection } from '../../types.ts';
import { computed, ref, shallowRef, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';
import { selectionDetails } from '../../lib/selections.js';
import PixelIcon from '../controls/PixelIcon.vue';
import JsonTree from '../controls/JsonTree.vue';

const KIND_ICONS: Partial<Record<string, string>> = {
  element: 'pick',
  screenshot: 'shot',
  region: 'region',
  'page map': 'grid',
};
// Read-only details of a captured selection, opened from a piko://selection link. The capture
// is immutable: the dialog only shows it and can copy it as JSON.
const { session } = usePiko();
const dialog = ref<HTMLDialogElement | null>(null);
const shown = shallowRef<Selection | null>(null);
const view = computed(() => (shown.value ? selectionDetails(shown.value) : null));
const copyState = ref<{ ok: boolean; message: string } | null>(null);

watch(
  session.selection,
  (selection) => {
    if (!selection || !dialog.value) return;
    shown.value = selection;
    copyState.value = null;
    if (!dialog.value.open) dialog.value.showModal();
  },
  { flush: 'post' },
);

async function copyJson() {
  const captured = shown.value;
  if (!captured || !view.value) return;
  try {
    const text = JSON.stringify(view.value.details, null, 2);
    if (!globalThis.navigator?.clipboard?.writeText)
      throw new Error('the clipboard is not available here');
    await globalThis.navigator.clipboard.writeText(text);
    if (shown.value === captured) copyState.value = { ok: true, message: 'copied' };
  } catch (error) {
    if (shown.value === captured)
      copyState.value = {
        ok: false,
        message: 'Copy failed: ' + (error instanceof Error ? error.message : String(error)),
      };
  }
}
</script>

<template>
  <dialog
    id="selection-dialog"
    ref="dialog"
    class="dialog selection-dialog"
    aria-labelledby="selection-title"
    @close="session.closeSelection()"
  >
    <header class="dialog-head">
      <PixelIcon
        v-if="view"
        class="selection-kind-icon"
        :name="KIND_ICONS[view.kind] || 'terminal'"
      />
      <h2 id="selection-title" :title="view?.title">{{ view?.title }}</h2>
      <button
        id="selection-close"
        class="icon"
        type="button"
        aria-label="Close details"
        title="Close"
        @click="dialog?.close()"
      >
        <PixelIcon name="close" />
      </button>
    </header>
    <div class="selection-scroll">
      <p id="selection-meta" class="selection-meta">
        <span v-if="view?.reference" class="selection-ref">{{ view.reference }}</span>
        <span class="muted">{{ view?.kind }}</span>
        <span v-if="view?.time" class="dim">{{ view.time }}</span>
      </p>
      <figure v-if="view?.image" class="selection-shot">
        <img id="selection-image" :alt="`Captured image: ${view.title}`" :src="view.image" />
      </figure>
      <img v-else id="selection-image" alt="" hidden />
      <section class="selection-data" aria-labelledby="selection-data-title">
        <div class="selection-data-head">
          <h3 id="selection-data-title">captured details</h3>
          <span
            v-if="copyState"
            class="selection-copy-state"
            :class="copyState.ok ? 'accent' : 'err'"
            role="status"
            >{{ copyState.message }}</span
          >
          <button id="selection-copy" class="link" type="button" @click="copyJson()">
            copy JSON
          </button>
        </div>
        <div id="selection-details" class="selection-details">
          <JsonTree
            v-if="view"
            :value="view.details"
            :label="`Captured details of ${view.title}`"
          />
        </div>
      </section>
    </div>
  </dialog>
</template>
