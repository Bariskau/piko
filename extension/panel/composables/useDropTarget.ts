import type { Ref } from 'vue';
import type { createDropController } from '../lib/drop.ts';
import { onBeforeUnmount, ref } from 'vue';
import { dropDescriptors } from '../lib/drop.js';
import { useListener } from './useListener.js';

const hasFiles = (event: DragEvent) => [...(event.dataTransfer?.types || [])].includes('Files');

// Drops onto the terminal view go to `controller`; a file or folder dropped anywhere else must
// never navigate the panel to it. Returns whether the drop zone hint is shown.
export function useDropTarget({
  view,
  controller,
  onStrayDrop,
  doc = document,
}: {
  view: Ref<HTMLElement | null>;
  controller: ReturnType<typeof createDropController>;
  onStrayDrop: () => void;
  doc?: Document;
}) {
  const zone = ref(false);
  // dragover repeats while the pointer stays over the terminal; a pause after leaving ends the gesture.
  let leaveTimer: ReturnType<typeof setTimeout> | undefined;
  useListener(view, 'dragover', (event) => {
    if (!hasFiles(event) || !controller.canDrop()) return;
    event.preventDefault();
    clearTimeout(leaveTimer);
    zone.value = true;
    controller.over();
  });
  useListener(view, 'dragleave', (event) => {
    if (event.relatedTarget instanceof Node && view.value?.contains(event.relatedTarget)) return;
    zone.value = false;
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => controller.reset(), 300);
  });
  useListener(view, 'drop', (event) => {
    clearTimeout(leaveTimer);
    zone.value = false;
    if (!hasFiles(event)) return;
    if (!controller.canDrop()) {
      controller.reset();
      return;
    }
    event.preventDefault();
    controller.drop(dropDescriptors(event.dataTransfer));
  });
  useListener(doc, 'dragover', (event) => {
    if (!hasFiles(event) || event.defaultPrevented) return;
    event.preventDefault();
  });
  useListener(doc, 'drop', (event) => {
    if (!hasFiles(event) || event.defaultPrevented) return;
    event.preventDefault();
    zone.value = false;
    onStrayDrop();
  });
  onBeforeUnmount(() => clearTimeout(leaveTimer));
  return zone;
}
