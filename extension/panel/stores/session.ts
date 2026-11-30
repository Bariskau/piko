import { computed, nextTick, reactive, ref, shallowRef } from 'vue';
import { createInterruptController } from '../lib/stop.js';
import { createDropController } from '../lib/drop.js';
import { createSelections } from '../lib/selections.js';
import { createTerminalSlot } from './terminal.js';

import type { createWorkspace } from './workspace.ts';
import type { createRunner } from './runner.ts';
import type { createConfirm } from './confirm.ts';
import type { createFeedback } from './feedback.ts';
import type { createOverlays } from './overlays.ts';
import type { Api } from '../api.ts';
import type { ViewOptions, chipBoxes } from '../terminal.ts';
import type {
  PanelStorage,
  Selection,
  Session,
  TerminalStatus,
  TerminalSize,
  ProviderId,
  BrowserAction,
  ServerEvent,
} from '../types.ts';
interface Options {
  api: Api;
  storage: PanelStorage;
  xterm: Pick<ViewOptions, 'Terminal' | 'FitAddon'>;
  workspace: ReturnType<typeof createWorkspace>;
  runner: ReturnType<typeof createRunner>;
  feedback: ReturnType<typeof createFeedback>;
  confirm: ReturnType<typeof createConfirm>;
  overlays: ReturnType<typeof createOverlays>;
}
interface State {
  sessionId: string | null;
  termStatus: TerminalStatus | null;
  view: 'home' | 'terminal';
}
// The terminal shown in this side panel: which Piko session it is attached to, its live status,
// Stop, drops, captures and selection details. The active chat is remembered per tab.
export function createSession({
  api,
  storage,
  xterm,
  workspace,
  runner,
  feedback,
  confirm,
  overlays,
}: Options) {
  const state = reactive<State>({ sessionId: null, termStatus: null, view: 'home' });
  const selection = shallowRef<Selection | null>(null);
  // Why this conversation's browser tools cannot act from this panel, from the server's own
  // binding of this session (never the latest global browser status). Shown only after a tool,
  // "check again" or a refused attach asked; the server still enforces the tab on every action.
  const browserIssue = shallowRef<{
    sessionId: string;
    canReconnect: boolean;
    state: string;
    title: string | null;
    message: string;
  } | null>(null);
  // Pixel boxes of the known references on screen; only the chip overlay reads them.
  const chips = shallowRef<ReturnType<typeof chipBoxes>>([]);
  // Whether the reader scrolled above the latest output; only "Jump to latest" reads it.
  const scrolledUp = ref(false);
  // Whether the shown normal buffer has scrollback; keeps xterm's own scrollbar visible.
  const hasScrollback = ref(false);
  const session = computed(
    () => workspace.sessions.value.find((s) => s.id === state.sessionId) || null,
  );
  const activeProvider = computed(() => session.value?.provider || workspace.state.provider);
  const isLive = () => state.termStatus?.status === 'live';
  // After a real unmount nothing is shown: pending captures, drops, launches and replies
  // resolve into nothing. The stored chat stays, so a reload restores it; the PTY keeps running.
  let disposed = false;
  const shownId = () => (disposed ? null : state.sessionId);
  // Stop's own record is not reactive; this counter re-reads it whenever it changes.
  const stopVersion = ref(0);

  const terminal = createTerminalSlot({
    api,
    xterm,
    // Activity-only updates arrive as live states: they only re-render labels, never the terminal.
    onStatus: (status) => {
      state.termStatus = status;
      interrupts.settle(status);
      stopVersion.value++;
    },
    onError: (error) => {
      const otherTab = error.code === 'other-tab';
      state.termStatus = {
        status: 'error',
        message: error.message,
        ...(otherTab ? { code: error.code } : {}),
      };
      // The attach stays refused; the read-only preflight only names the linked tab.
      const id = shownId();
      if (otherTab && id) runner.run('browser', () => browserReady(id));
    },
    onSelectionLink: (id) => selections.openById(id),
    resolveReference: (link) => selections.resolve(link),
    referencesReady: () => selections.ready,
    onChips: (boxes) => {
      if (!disposed || !boxes.length) chips.value = boxes;
    },
    onScrollState: ({ behind }) => {
      scrolledUp.value = !disposed && behind;
    },
    onScrollback: (scrollback) => {
      hasScrollback.value = !disposed && scrollback;
    },
  });
  const interrupts = createInterruptController({
    current: () => ({ sessionId: shownId(), status: state.termStatus }),
    interrupt: (id, activityId) => api.interrupt(id, activityId),
    render: () => stopVersion.value++,
    onAnswered: () => terminal.focus(),
    onFailed: (error) =>
      feedback.showError(
        new Error(
          'Stop failed: ' +
            (error instanceof Error ? error.message : String(error)) +
            ' You can press Stop again.',
        ),
      ),
  });
  const stop = computed(() => {
    void stopVersion.value;
    return interrupts.availability();
  });
  const drops = createDropController({
    prepare: (id) => api.dragStart(id).then((result) => result?.dragToken),
    currentSession: shownId,
    isLive,
    canDrop: () => !!shownId() && isLive() && !overlays.state.current,
    isBusy: () => runner.isBusy('files'),
    run: (task) => runner.run('files', task),
    send: {
      paths: (id, token, items) => api.dropPaths(id, token, items),
      files: (id, files) => api.dropFiles(id, files),
    },
    flash: feedback.flash,
    showError: feedback.showError,
    focus: () => terminal.focus(),
  });
  const selections = createSelections({
    api,
    currentSession: shownId,
    isLive,
    showError: feedback.showError,
    show: (shown) => {
      if (!disposed) selection.value = shown;
    },
    onChange: () => {
      if (!selections.list.length) terminal.clearChips();
      terminal.refreshReferences();
    },
  });

  function clearStop() {
    interrupts.clear();
    stopVersion.value++;
  }
  function openSession(id: string) {
    if (id !== state.sessionId) cancelPicker();
    if (disposed) return;
    const switching = state.sessionId !== id;
    if (switching) {
      clearStop();
      drops.reset();
      browserIssue.value = null;
    }
    const target = workspace.sessions.value.find((s) => s.id === id);
    if (target) workspace.setProject(target.projectId);
    overlays.close();
    if (switching) {
      selections.reset();
      state.termStatus = { status: 'connecting' };
    }
    state.sessionId = id;
    storage.set('session', id);
    state.view = 'terminal';
    // xterm measures its cells, so it attaches once the terminal view is visible.
    nextTick(() => {
      if (shownId() !== id) return;
      try {
        terminal.ensure().attach(id);
        terminal.focus();
      } catch (error) {
        feedback.showError(error);
      }
    });
    selections.load(id);
  }
  // Shared launch flow for a new chat or an exact resume; the terminal element is reused, never rebuilt.
  function launchSession(message: string, launch: (dimensions: TerminalSize) => Promise<Session>) {
    return runner.run('start', async () => {
      overlays.close();
      clearStop();
      drops.reset();
      const previous = state.sessionId;
      state.sessionId = null;
      browserIssue.value = null;
      selections.reset();
      state.termStatus = { status: 'starting', message };
      // The view must be visible before the terminal is created so xterm can measure cells.
      state.view = 'terminal';
      await nextTick();
      try {
        if (disposed) return;
        const view = terminal.ensure();
        view.detach();
        const created = await launch(view.fit());
        if (disposed) return;
        // A new or relaunched process draws a new screen; an older reading position is dropped.
        view.forgetScroll(created.id);
        workspace.upsertSession(created);
        openSession(created.id);
      } catch (error) {
        if (disposed) return;
        state.termStatus = null;
        if (previous && workspace.sessions.value.some((s) => s.id === previous))
          openSession(previous);
        else state.view = 'home';
        throw error;
      }
    });
  }
  // Always a new session of exactly the chosen provider, even when it matches the shown one;
  // an existing session is never resumed or reused here.
  function startSession({
    provider,
    projectId = workspace.state.projectId,
  }: { provider?: ProviderId; projectId?: string | null } = {}) {
    if (disposed) return;
    const p = workspace.projects.value.find((x) => x.id === projectId);
    if (!p) {
      feedback.showError(new Error('Choose a project first.'));
      return;
    }
    if (!provider) {
      feedback.showError(new Error('Choose Claude or Codex for the new chat.'));
      return;
    }
    if (!workspace.providerInfo(provider)?.available) {
      feedback.showError(
        new Error(
          `${workspace.providerLabel(provider) || 'The CLI'} is not available. Set its path in Settings → General.`,
        ),
      );
      return;
    }
    return launchSession(`starting ${provider} in ${p.name}…`, ({ cols, rows }) =>
      api.createSession({ provider, projectId: p.id, cols, rows }),
    );
  }
  // Reopens exactly this Piko conversation; never the provider's generic history picker.
  function resumeSession(saved: Session | null) {
    if (!saved) return;
    if (saved.status === 'live') return openSession(saved.id);
    if (saved.canResume === false) {
      feedback.showError(
        new Error(saved.resumeUnavailableReason || 'This conversation cannot be resumed.'),
      );
      return;
    }
    return launchSession(`resuming ${saved.title || saved.provider}…`, (dimensions) =>
      api.resumeSession(saved.id, dimensions),
    );
  }
  function leaveSession() {
    cancelPicker();
    clearStop();
    drops.reset();
    terminal.detach();
    browserIssue.value = null;
    state.sessionId = null;
    state.termStatus = null;
    selections.reset();
    storage.set('session', null);
    state.view = 'home';
  }
  async function closeSession() {
    const s = session.value;
    if (!state.sessionId) return;
    if (!s || (!isLive() && state.termStatus?.code !== 'other-tab')) {
      leaveSession();
      return;
    }
    const ok = await confirm.confirm({
      title: `Exit ${workspace.providerLabel(s.provider)}?`,
      lines: [
        'The CLI process ends. Running tasks and unsent drafts will be lost.',
        s.canResume === true ? 'You can resume the saved conversation from Conversations.' : 'Piko has not verified that this conversation can be resumed.',
        'Use Stop instead to interrupt only the current work.',
      ],
      confirmLabel: 'exit CLI',
      danger: true,
    });
    if (!ok || disposed || shownId() !== s.id) return;
    await runner.run('close', async () => {
      await api.closeSession(s.id);
      if (state.termStatus?.code === 'other-tab') leaveSession();
      feedback.flash('Terminal closed.');
    });
  }
  function selectProject(id: string | null) {
    if (id === workspace.state.projectId) return;
    workspace.setProject(id);
    if (state.sessionId && session.value?.projectId !== id) leaveSession();
  }
  const INSTRUCTIONS: Partial<Record<BrowserAction, [string, string]>> = {
    pick: ['Click an element on the page. Press Esc to cancel.', 'pick'],
    region: ['Drag over a region on the page. Press Esc to cancel.', 'region'],
    frames: ['Drag over the animation to sample it. Esc cancels selection.', 'region'],
  };
  async function browserReady(id: string) {
    const context = await api.browserContext(id);
    if (disposed || shownId() !== id) return null;
    if (context?.ready === true) {
      browserIssue.value = null;
      return context;
    }
    browserIssue.value = {
      sessionId: id,
      state: context?.state || 'unknown',
      canReconnect: context?.canReconnect === true,
      title: typeof context?.title === 'string' ? context.title : null,
      message: context?.message || 'Browser tools are not available for this conversation here.',
    };
    // A stale "Click an element…" must never stay up beside the explanation.
    feedback.dismissNotice();
    return false;
  }
  // Capture, then append its immutable reference to the same terminal's draft exactly once.
  // Enter is never sent; if the user switched terminals or this one exited, nothing is inserted.
  // Instructions appear only once the server confirms this conversation's tab can be inspected.
  let picker: AbortController | undefined;
  let token: string | undefined;
  let cancellation: Promise<boolean> | undefined;
  const activePicker = ref<BrowserAction | null>(null);
  function cancelPicker() {
    if (!picker) return false;
    if (!cancellation) {
      const controller=picker;
      cancellation = (token ? api.cancelSelection(token).catch(()=>false) : Promise.resolve(true))
        .finally(()=>controller.abort());
    }
    return true;
  }
  function browserAction(action: BrowserAction) {
    const id = shownId();
    if (!id) return;
    return runner.run('browser', async () => {
      picker = action === 'pick' || action === 'region' || action === 'frames' ? new AbortController() : undefined;
      activePicker.value = picker ? action : null;
      const signal = picker?.signal;
      const [instruction, icon] = INSTRUCTIONS[action] || [];
      let result;
      let reservation:string | undefined;
      try {
        const context=await browserReady(id);
        if (!context) return;
        if(action==='frames' && !context.pickerCancel) throw Error('Animation frames require the newer Piko service. Pick and Region still work.');
        signal?.throwIfAborted();
        if (instruction) feedback.flash(instruction, { icon });
        token = picker ? crypto.randomUUID() : undefined;
        if(token && !context.pickerCancel && (action==='pick' || action==='region')) {
          reservation=token;
          await api.prepareLegacy(action,token);
          signal?.throwIfAborted();
        }
        // Legacy HTTP disconnects do not cancel the page operation. Keep the
        // reservation until the worker has consumed the request, even on Escape.
        result = await api.browser(action, id, reservation ? undefined : signal, token);
      } catch (error) {
        if (!disposed && instruction && feedback.notice.value === instruction)
          feedback.dismissNotice();
        if (!cancellation) throw error;
      } finally {
        if (cancellation) {
          const removed = await cancellation;
          if (!disposed) feedback.flash(removed ? 'Selection cancelled.' : 'Page did not confirm cancellation. Refresh the page; restart the idle Piko service if this repeats.', {tone: removed ? 'info' : 'warn'});
        }
        if(reservation) await api.releaseLegacy(reservation);
        cancellation = undefined;
        token = undefined;
        picker = undefined;
        activePicker.value = null;
      }
      if (signal?.aborted) return;
      const captured = result?.selection;
      if (disposed) return;
      if (!captured) {
        feedback.flash(result?.message || 'Nothing captured.');
        return;
      }
      if (shownId() === id) selections.remember(captured);
      const exited =
        shownId() === id &&
        (state.termStatus?.status === 'exited' || session.value?.status === 'exited');
      if (shownId() !== id || exited) {
        feedback.flash(
          `Captured ${captured.label}, but ${exited ? 'this terminal has exited' : 'you switched to another terminal'}. Nothing was inserted; capture again in the terminal you want.`,
          { tone: 'warn' },
        );
        return;
      }
      await api.addSelection(id, captured.id);
      if (disposed) return;
      feedback.flash(
        `${captured.label} added to the prompt. Review it and press Enter in the terminal when ready.`,
        { tone: 'success' },
      );
      if (shownId() === id) terminal.focus();
    });
  }
  function recheckBrowser() {
    const id = shownId();
    if (!id) return;
    return runner.run('browser', async () => {
      if (await browserReady(id)) feedback.flash('Browser tools are ready for this conversation.');
    });
  }
  function pickFiles() {
    const id = shownId();
    if (!id) return;
    return runner.run('files', async () => {
      const result = await api.pickFiles(id);
      if (disposed) return;
      feedback.flash(result?.message || '');
      terminal.focus();
    });
  }
  function strayDrop() {
    feedback.showError(
      new Error(
        state.sessionId && isLive()
          ? 'Drop files or folders onto the terminal to pass their paths to the CLI prompt.'
          : 'Start a terminal first. Dropped files and folders go to a live CLI prompt.',
      ),
    );
  }
  // Server events: list refreshes, browser binding and read-only selection bookkeeping
  // (insertion happens once, from the capture call).
  function handleEvent(event: ServerEvent) {
    if (disposed) return;
    if (event.type === 'sessions' || event.type === 'projects') workspace.scheduleRefresh();
    else if (event.type === 'browser') workspace.setBrowser(event.browser);
    else if (event.type === 'selection' && event.sessionId === state.sessionId && event.selection)
      selections.remember(event.selection);
  }

  return {
    state,
    session,
    selection,
    chips,
    scrolledUp,
    hasScrollback,
    activeProvider,
    stop,
    terminal,
    drops,
    isLive,
    openSession,
    startSession,
    resumeSession,
    leaveSession,
    closeSession,
    async reconnectSession() {
      const s = session.value;
      if (!s?.startedAt || state.termStatus?.code !== 'other-tab') return;
      const ok = await confirm.confirm({title:'Continue in this tab?',lines:[
        'Keep this running terminal and its draft. Browser tools for this conversation will use this tab.',
      ],confirmLabel:'continue here'});
      if (!ok || shownId() !== s.id) return;
      await runner.run('reconnect',async () => {
        await api.reconnectSession(s.id,s.startedAt!);
        if (shownId() !== s.id) return;
        terminal.detach();
        browserIssue.value = null;
        openSession(s.id);
      });
    },
    selectProject,
    browserAction,
    activePicker,
    cancelPicker,
    browserReady,
    async attachBug(id:string,report:import('../../../server/bug-report.ts').BugReport) {
      if(shownId()!==id || !isLive())throw Error('Conversation changed.');
      const saved=await api.saveBug(id,report);
      if(disposed || shownId()!==id || !isLive())return;
      selections.remember(saved);
      await api.addSelection(id,saved.id);
      feedback.flash('Bug capture added to your draft.',{tone:'success'});
      terminal.focus();
    },
    browserIssue,
    recheckBrowser,
    dismissBrowserIssue() {
      browserIssue.value = null;
    },
    pickFiles,
    strayDrop,
    handleEvent,
    requestStop: () => interrupts.request(),
    jumpToLatest() {
      terminal.scrollToBottom();
      terminal.focus();
    },
    closeSelection() {
      selection.value = null;
    },
    focusShownTerminal() {
      // Never behind Conversations or Settings: the terminal is obscured there.
      if (!shownId() || state.view !== 'terminal' || overlays.state.current) return false;
      terminal.focus();
      return true;
    },
    dispose() {
      disposed = true;
      cancelPicker();
      interrupts.clear();
      drops.reset();
      selections.reset();
      selection.value = null;
      browserIssue.value = null;
      chips.value = [];
      scrolledUp.value = false;
      hasScrollback.value = false;
      terminal.unmount();
    },
  };
}
