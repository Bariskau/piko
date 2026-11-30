import { inject } from 'vue';
import { PIKO } from './keys.js';
import { createFeedback } from './feedback.js';
import { createConfirm } from './confirm.js';
import { createRunner } from './runner.js';
import { createMenus } from './menus.js';
import { createOverlays } from './overlays.js';
import { createWorkspace } from './workspace.js';
import { createSession } from './session.js';
import { createSkills } from './skills.js';
import { createSource } from './source.js';

import type { Api } from '../api.ts';
import type { PanelStorage } from '../types.ts';
import type { ViewOptions } from '../terminal.ts';
export { PIKO };

// Wires the stores for one panel. `xterm` holds the Terminal and FitAddon classes.
export function createPiko({
  api,
  storage,
  shared,
  xterm,
  doc = globalThis.document,
}: {
  api: Api;
  storage: PanelStorage;
  shared?: PanelStorage;
  xterm: Pick<ViewOptions, 'Terminal' | 'FitAddon'>;
  doc?: Document;
}) {
  const feedback = createFeedback();
  const runner = createRunner(feedback);
  const confirm = createConfirm();
  const menus = createMenus(doc);
  const overlays = createOverlays({
    menus,
    doc,
    restoreFocus: () => session.focusShownTerminal(),
  });
  const workspace = createWorkspace({ api, storage, shared, runner, feedback, confirm });
  const session = createSession({
    api,
    storage,
    xterm,
    workspace,
    runner,
    feedback,
    confirm,
    overlays,
  });
  const skills = createSkills({ api });
  const source = createSource({ api, confirm, feedback, workspace, overlays });
  let unsubscribe: (() => void) | null = null,
    disposed = false;

  async function start() {
    try {
      await workspace.refresh();
    } catch (error) {
      workspace.state.connection = 'failed';
      feedback.showError(
        new Error(
          (error instanceof Error ? error.message : String(error)) +
            '. Is Piko running? Reopen the side panel.',
        ),
      );
    }
    if (disposed) return;
    unsubscribe = api.subscribe(session.handleEvent);
    const previous = storage.get('session');
    if (previous && workspace.sessions.value.some((s) => s.id === previous && s.status === 'live'))
      session.openSession(previous);
  }
  // A real unmount: sockets, listeners and timers end; every PTY keeps running on the server.
  function dispose() {
    disposed = true;
    unsubscribe?.();
    unsubscribe = null;
    session.dispose();
    confirm.dispose();
    skills.dispose();
    source.dispose();
    overlays.dispose();
    runner.dispose();
    workspace.dispose();
    feedback.dispose();
    menus.dispose();
  }

  return {
    feedback,
    runner,
    confirm,
    menus,
    overlays,
    workspace,
    session,
    skills,
    importHtml: () => workspace.pickProject(session.selectProject, 'html'),
    selectFolder: () => workspace.pickProject(session.selectProject),
    source,
    start,
    dispose,
  };
}

export const usePiko = () => {
  const store = inject<ReturnType<typeof createPiko>>(PIKO);
  if (!store) throw Error('Piko components must be mounted inside a connected panel.');
  return store;
};
