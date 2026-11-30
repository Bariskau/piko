import type { DropPathItem, MessageResult } from '../types.ts';
type Item =
  { name: string; kind: 'file'; file: File } | { name: string; kind: 'directory' | 'unknown' };
type Plan =
  | { action: 'none' }
  | { action: 'error'; message: string }
  | { action: 'paths'; token: string; items: DropPathItem[] }
  | { action: 'upload'; files: File[] };
type Gesture = {
  sessionId: string;
  startedAt: number;
  token: string | null;
  failed: unknown;
  ready: Promise<void>;
};
interface GestureOptions {
  prepare: (sessionId: string) => Promise<string>;
  now?: () => number;
  ttl?: number;
}
interface DropOptions extends GestureOptions {
  currentSession(): string | null;
  isLive(): boolean;
  canDrop(): boolean;
  isBusy(): boolean;
  run(task: () => Promise<void>): Promise<void>;
  flash(message: string): void;
  showError(error: unknown): void;
  focus(): void;
  prepareWait?: number;
  send: {
    paths(id: string, token: string, items: DropPathItem[]): Promise<MessageResult>;
    files(id: string, files: File[]): Promise<MessageResult>;
  };
}
export const DRAG_PREPARE_WAIT = 5000;

// Top-level dropped items, read synchronously during the drop event (entries are gone after it).
// Folders are never read or traversed: their absolute path comes only from the native drag pasteboard.
// An item that cannot be told apart from a folder is 'unknown' and is never uploaded.
export function dropDescriptors(transfer: DataTransfer | null): Item[] {
  const items = transfer?.items;
  if (!items || typeof items.length !== 'number')
    return [...(transfer?.files || [])].map((file) => ({ name: file.name, kind: 'file', file }));
  const list: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item?.kind !== 'file') continue;
    const entries = typeof item.webkitGetAsEntry === 'function',
      entry = entries ? item.webkitGetAsEntry() : null;
    if (entry?.isDirectory) {
      list.push({ name: entry.name, kind: 'directory' });
      continue;
    }
    const file = item.getAsFile?.() || null,
      name = entry?.name || file?.name || '';
    if (file && (entry?.isFile || !entries || (!entry && file.type)))
      list.push({ name, kind: 'file', file });
    else list.push({ name, kind: 'unknown' });
  }
  return list;
}

// With a native drag token every item goes in as its original absolute path. Without one, only
// plain files may fall back to the copy upload; folders and unknown items are refused.
export function planDrop(items: Item[], { token }: { token?: string | null } = {}): Plan {
  if (!items.length) return { action: 'none' };
  const unknown = items.find((item) => item.kind === 'unknown');
  if (unknown)
    return {
      action: 'error',
      message: `Piko could not tell whether ${unknown.name ? `“${unknown.name}”` : 'a dropped item'} is a file or a folder. Use + file to select it.`,
    };
  if (token)
    return {
      action: 'paths',
      token,
      items: items.flatMap(({ name, kind }) => (kind === 'unknown' ? [] : [{ name, kind }])),
    };
  if (items.some((item) => item.kind === 'directory'))
    return {
      action: 'error',
      message:
        'Piko could not read the folder path from this drag. Use + file to choose the folder.',
    };
  return {
    action: 'upload',
    files: items.flatMap((item) => (item.kind === 'file' ? [item.file] : [])),
  };
}

// One native prepare request per drag gesture over one terminal. take() hands the gesture to the
// drop exactly once; an expired gesture keeps its terminal but loses its token.
export function createDragGesture({ prepare, now = () => Date.now(), ttl = 55e3 }: GestureOptions) {
  let current: Gesture | null = null;
  const fresh = (g: Gesture) => now() - g.startedAt < ttl;
  return {
    over(sessionId: string | null) {
      if (!sessionId) return null;
      if (current && current.sessionId === sessionId && fresh(current)) return current;
      const g: Gesture = {
        sessionId,
        startedAt: now(),
        token: null,
        failed: null,
        ready: Promise.resolve(),
      };
      let pending;
      try {
        pending = Promise.resolve(prepare(sessionId));
      } catch (error) {
        pending = Promise.reject(error);
      }
      g.ready = pending.then(
        (token) => {
          if (typeof token === 'string' && token) g.token = token;
          else g.failed = new Error('No native drag token.');
        },
        (error) => {
          g.failed = error;
        },
      );
      current = g;
      return g;
    },
    take() {
      const g = current;
      current = null;
      if (!g) return null;
      return fresh(g)
        ? g
        : {
            sessionId: g.sessionId,
            startedAt: g.startedAt,
            token: null,
            failed: new Error('Drag expired.'),
            ready: Promise.resolve(),
          };
    },
    reset() {
      current = null;
    },
  };
}

// Paths go only to the terminal the drag was prepared over, and only while it is still the one shown.
// Enter is never sent. `run` wraps the insertion as the busy 'files' task.
export function createDropController({
  prepare,
  currentSession,
  isLive,
  canDrop,
  isBusy,
  run,
  send,
  flash,
  showError,
  focus,
  prepareWait = DRAG_PREPARE_WAIT,
  now,
  ttl,
}: DropOptions) {
  const gesture = createDragGesture({ prepare, now, ttl });
  function insert(taken: Gesture | null, items: Item[]) {
    const id = taken?.sessionId;
    if (!items.length) return;
    if (!id || id !== currentSession()) {
      showError(new Error('Drag the files or folders onto the terminal again.'));
      return;
    }
    if (isBusy()) {
      flash('The previous drop is still being added. Drop again when it finishes.');
      return;
    }
    return run(async () => {
      await Promise.race([taken.ready, new Promise((resolve) => setTimeout(resolve, prepareWait))]);
      const plan = planDrop(items, { token: taken.token });
      if (plan.action === 'none') return;
      if (plan.action === 'error') throw new Error(plan.message);
      if (currentSession() !== id || !isLive()) {
        flash(
          'Nothing was inserted: you switched to another terminal or this one is not live. Drop again in the terminal you want.',
        );
        return;
      }
      const result =
        plan.action === 'paths'
          ? await send.paths(id, plan.token, plan.items)
          : await send.files(id, plan.files);
      if (currentSession() !== id) {
        flash('Paths were added to the terminal you dropped them on.');
        return;
      }
      flash(result?.message || '');
      focus();
    });
  }
  return {
    canDrop,
    over: () => gesture.over(currentSession()),
    reset: () => gesture.reset(),
    drop: (items: Item[]) => insert(gesture.take(), items),
  };
}
