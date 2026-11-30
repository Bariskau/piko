<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue';
import { EditorState, Compartment } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { yaml } from '@codemirror/lang-yaml';
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

const props = defineProps<{ modelValue: string; disabled: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const host = ref<HTMLElement | null>(null);
const mode = new Compartment();
const permissions = () => [
  EditorState.readOnly.of(props.disabled),
  EditorView.editable.of(!props.disabled),
];
let view: EditorView | undefined;
onMounted(() => {
  if (!host.value) return;
  view = new EditorView({
    parent: host.value,
    doc: props.modelValue,
    selection: { anchor: props.modelValue.length },
    extensions: [
      yaml(),
      lineNumbers(),
      history(),
      EditorView.lineWrapping,
      indentUnit.of('  '),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      mode.of(permissions()),
      EditorView.contentAttributes.of({
        id: 'new-skill',
        'aria-label': 'Skill YAML',
        spellcheck: 'false',
      }),
      syntaxHighlighting(
        HighlightStyle.define([
          { tag: tags.propertyName, class: 'y-key' },
          { tag: tags.string, class: 'y-string' },
          { tag: tags.comment, class: 'y-comment' },
          { tag: tags.separator, class: 'y-punct' },
          { tag: tags.special(tags.string), class: 'y-indicator' },
        ]),
      ),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) emit('update:modelValue', update.state.doc.toString());
      }),
    ],
  });
  view.focus();
});
watch(
  () => props.disabled,
  () => view?.dispatch({ effects: mode.reconfigure(permissions()) }),
);
onBeforeUnmount(() => view?.destroy());
</script>

<template><div ref="host" class="yaml-editor" /></template>

<style scoped>
.yaml-editor {
  min-width: 0;
  background: var(--term-bg);
  color: var(--fg);
}
.yaml-editor :deep(.cm-scroller) {
  font-family: inherit;
  line-height: 1.65;
  max-height: min(40vh, 340px);
}
.yaml-editor :deep(.cm-content) {
  min-height: 8em;
  padding: 8px 0;
  caret-color: var(--accent);
}
.yaml-editor :deep(.cm-gutters) {
  background: var(--bar);
  color: var(--muted);
  border-color: var(--line);
}
.yaml-editor :deep(.cm-editor.cm-focused) {
  outline: none;
}
.yaml-editor:focus-within {
  outline: 1px solid var(--accent);
  outline-offset: 0;
}
</style>
