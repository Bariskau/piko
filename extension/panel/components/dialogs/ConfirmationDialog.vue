<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue';
import { usePiko } from '../../stores/piko.js';

// The in-page confirmation. Escape or cancel answers false; the native dialog is never used.
const { confirm } = usePiko();
const dialog = ref<HTMLDialogElement | null>(null),
  cancel = ref<HTMLButtonElement | null>(null);
const shown = shallowRef<typeof confirm.request.value>(null);

watch(
  confirm.request,
  (request) => {
    const element = dialog.value;
    if (!element) return;
    if (!request) {
      if (element.open) element.close();
      return;
    }
    shown.value = request;
    if (!element.open) element.showModal();
    cancel.value?.focus();
  },
  { flush: 'post' },
);
</script>

<template>
  <dialog
    id="confirm-dialog"
    ref="dialog"
    class="dialog"
    aria-labelledby="confirm-title"
    aria-describedby="confirm-body"
    @close="confirm.settle(false)"
  >
    <header class="dialog-head">
      <h2 id="confirm-title">{{ shown?.title }}</h2>
    </header>
    <div id="confirm-body" class="confirm-body">
      <p v-for="(line, index) in shown?.lines || []" :key="index">{{ line }}</p>
    </div>
    <div class="dialog-actions">
      <button
        id="confirm-cancel"
        ref="cancel"
        class="button"
        type="button"
        @click="confirm.settle(false)"
      >
        cancel <span class="muted">esc</span></button
      ><button
        id="confirm-ok"
        class="primary"
        :class="{ 'danger-fill': shown?.danger }"
        type="button"
        @click="confirm.settle(true)"
      >
        {{ shown?.confirmLabel }}
      </button>
    </div>
  </dialog>
</template>
