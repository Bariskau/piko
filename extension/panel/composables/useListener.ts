import { onBeforeUnmount, onMounted, unref, type MaybeRef } from 'vue';

interface ListenerTarget {
  addEventListener<K extends keyof GlobalEventHandlersEventMap>(
    type: K,
    listener: (event: GlobalEventHandlersEventMap[K]) => void,
    options?: AddEventListenerOptions | boolean,
  ): void;
  removeEventListener<K extends keyof GlobalEventHandlersEventMap>(
    type: K,
    listener: (event: GlobalEventHandlersEventMap[K]) => void,
    options?: EventListenerOptions | boolean,
  ): void;
}
// Adds an event listener while the component is mounted. `target` may be a ref.
export function useListener<K extends keyof GlobalEventHandlersEventMap>(
  target: MaybeRef<ListenerTarget | null>,
  type: K,
  handler: (event: GlobalEventHandlersEventMap[K]) => void,
  options?: AddEventListenerOptions | boolean,
) {
  let bound: ListenerTarget | null = null;
  onMounted(() => {
    bound = unref(target);
    bound?.addEventListener(type, handler, options);
  });
  onBeforeUnmount(() => {
    bound?.removeEventListener(type, handler, options);
    bound = null;
  });
}
