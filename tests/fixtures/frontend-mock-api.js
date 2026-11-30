// MOCK API for the frontend smoke test only. Never served by Piko itself.
// No Docker, dev server or CLI is touched; source actions only record calls.
const now = Date.now();
const iso = (ms) => new Date(now - ms).toISOString();
// Sessions persist in localStorage so a reload or a second tab sees the same backend list.
const stored = JSON.parse(localStorage.getItem('mock.sessions') || 'null');
// Codex becomes available only when a test opts in (persisted so it survives a reload).
const codexAvailable = localStorage.getItem('mock.codex') === '1';
const data = {
  providers: [
    {
      id: 'claude',
      name: 'Claude Code',
      path: '/mock/bin/claude',
      version: '0.0.0-mock (Claude Code)',
      available: true,
    },
    codexAvailable
      ? {
          id: 'codex',
          name: 'codex',
          path: '/mock/bin/codex',
          version: '0.0.0-mock (codex)',
          available: true,
        }
      : {
          id: 'codex',
          name: 'codex',
          path: '',
          version: '',
          available: false,
          error: 'codex CLI not found. Install it and sign in in Terminal first.',
        },
  ],
  projects: [
    // A long name, so the smoke checks the top bar keeps it readable (ellipsized) at every width.
    {
      id: 'p1',
      name: 'mock-site-storefront-checkout',
      path: '/mock/projects/mock-site',
      kind: 'project',
    },
    { id: 'p2', name: 'landing.html', path: '/mock/imports/landing', kind: 'html' },
  ],
  // Only conversations Piko started: one with an exact resume link, one legacy row without it.
  sessions: stored || [
    {
      id: 'saved-1',
      provider: 'claude',
      projectId: 'p1',
      title: 'save-btn primary variant',
      status: 'exited',
      createdAt: iso(7200e3),
      updatedAt: iso(600e3),
      canResume: true,
    },
    {
      id: 'old-1',
      provider: 'claude',
      projectId: 'p1',
      title: 'claude · mock-site',
      status: 'exited',
      createdAt: iso(3600e3),
      canResume: false,
      resumeUnavailableReason: 'Started before Piko saved conversation links.',
    },
  ],
  settings: { defaultProvider: 'claude' },
  browser: { connected: false },
};
const saveSessions = () => localStorage.setItem('mock.sessions', JSON.stringify(data.sessions));
const containers = [
  { id: 'a'.repeat(64), name: 'mock-site-web-1', attached: false },
  { id: 'b'.repeat(64), name: 'mock-site-broken-1', attached: false },
];
const sourceState = { local: { running: false } };
const scripts = [
  { name: 'dev', command: 'vite --port 5173', hash: 'hash-dev' },
  { name: 'serve', command: 'vite preview', hash: 'hash-serve' },
];
// Piko-owned skills from Piko's skills.yaml; native CLI skills are never listed.
const skillsFile = '/mock/Library/Application Support/Piko Terminal Next/skills.yaml';
const pikoSkills = [
  {
    id: 'inspect-before-edit',
    name: 'Read and inspect before editing',
    path: skillsFile,
    scope: 'Piko',
    enabled: true,
    content:
      'id: inspect-before-edit\nname: Read and inspect before editing\nenabled: true\ninstructions: >\n  Inspect the selected project before changing files.\n  <b>not html</b>',
  },
  {
    id: 'sample-vue-conventions',
    name: 'Sample Vue component conventions',
    path: skillsFile,
    scope: 'Piko',
    enabled: false,
    projectFolder: 'sample-site',
    requiresDependency: 'vue',
    content:
      'id: sample-vue-conventions\nname: Sample Vue component conventions\nenabled: false\nproject: sample-site\ninstructions: >\n  Follow the Sample component conventions.',
  },
];
const listeners = new Set(),
  connections = new Map(),
  selections = new Map(JSON.parse(localStorage.getItem('mock.selections') || '[]'));
// Like the server: selections survive a reload or resume with the same references.
const saveSelections = () =>
  localStorage.setItem('mock.selections', JSON.stringify([...selections]));
// One positive serial per Piko conversation, across kinds.
const REFERENCE_KIND = { pick: 'Element', shot: 'SS', region: 'Region', grid: 'Map' };
// Per-session CLI activity: a live process starts idle; tests start/stop activity explicitly.
const activities = new Map();
let activitySeq = 0;
const activityOf = (id) => {
  if (!activities.has(id)) activities.set(id, { busy: false, activityId: 0 });
  return activities.get(id);
};
const liveState = (id) => {
  const a = activityOf(id);
  return { status: 'live', canInterrupt: a.busy, activityId: a.activityId };
};
const emitActivity = (id) => connections.get(id)?.state?.(liveState(id));
const calls = [];
// Mock native drag tokens: the real server reads the macOS drag pasteboard while the mouse is pressed.
const dragTokens = new Map();
let dragSeq = 0;
window.mockApi = {
  calls,
  data,
  connections,
  emit: (event) => listeners.forEach((cb) => cb(event)),
  // Start (new activityId) or finish the CLI's interruptible activity for a session.
  setActivity(id, busy, silent = false) {
    const a = activityOf(id);
    if (busy) {
      a.busy = true;
      a.activityId = ++activitySeq;
    } else a.busy = false;
    if (!silent) emitActivity(id);
    return a.activityId;
  },
  // An older server: live state without activity metadata.
  legacyState(id) {
    connections.get(id)?.state?.({ status: 'live' });
  },
  activity: (id) => ({ ...activityOf(id) }),
  // Read-only view of a session's captured selections (with their references).
  selectionsOf: (id) => structuredClone(selections.get(id) || []),
};
const delay = (value) =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), 5));
const fail = (message) => Promise.reject(new Error(message));
export const api = {
  bootstrap: () => {
    calls.push(['bootstrap']);
    return delay(data);
  },
  pickProject: () => {
    calls.push(['pickProject']);
    return delay(data.projects[0]);
  },
  removeProject: (id) => {
    calls.push(['removeProject', id]);
    data.projects = data.projects.filter((p) => p.id !== id);
    return delay({ ok: true });
  },
  settings: (patch) => {
    calls.push(['settings', patch]);
    Object.assign(data.settings, patch);
    return delay(data);
  },
  createSession: (options) => {
    calls.push(['createSession', options]);
    const now = new Date().toISOString();
    const s = {
      id: 'live-' + (data.sessions.length + 1),
      provider: options.provider,
      projectId: options.projectId,
      title: options.provider + ' · ' + data.projects.find((p) => p.id === options.projectId).name,
      status: 'live',
      createdAt: now,
      startedAt: now,
      canResume: true,
    };
    data.sessions.push(s);
    saveSessions();
    activities.delete(s.id);
    return delay(s);
  },
  resumeSession: (id, dimensions) => {
    calls.push(['resumeSession', id, dimensions]);
    const s = data.sessions.find((x) => x.id === id);
    if (!s || s.canResume === false)
      return fail(s?.resumeUnavailableReason || 'Unknown Piko conversation.');
    Object.assign(s, {
      status: 'live',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    saveSessions();
    // A relaunched CLI process starts idle.
    activities.delete(id);
    return delay(s);
  },
  closeSession: (id) => {
    calls.push(['closeSession', id]);
    const s = data.sessions.find((x) => x.id === id);
    s.status = 'exited';
    saveSessions();
    activities.delete(id);
    connections.get(id)?.exit();
    return delay({ ok: true });
  },
  // Like the server: a matching live activity is first published as not interruptible, then the
  // CLI's native Escape is sent (never Ctrl+C) and interrupted:true returned. Stale, duplicate or
  // idle requests send nothing and return interrupted:false.
  interrupt: (id, activityId) => {
    calls.push(['interrupt', id, activityId]);
    const latency = window.mockApi.interruptLatency ?? 5;
    if (window.mockApi.failInterrupt)
      return new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Piko could not reach the terminal.')), latency),
      );
    const a = activityOf(id);
    const answer = (interrupted) =>
      new Promise((resolve) => setTimeout(() => resolve({ ok: true, interrupted }), latency));
    if (!a.busy || a.activityId !== activityId) return answer(false);
    // The state change travels over the terminal socket, so the page sees it after the click handler.
    a.busy = false;
    setTimeout(() => {
      emitActivity(id);
      calls.push(['nativeEscape', id]);
    }, 0);
    return answer(true);
  },
  preview: (id) => {
    calls.push(['preview', id]);
    return delay({ url: 'http://127.0.0.1:1/mock-preview', opened: true });
  },
  exportWorkspace: (id) => {
    calls.push(['exportWorkspace', id]);
    return delay({ url: 'http://127.0.0.1:1/__piko_export/mock' });
  },
  source: (projectId, action, args = {}) => {
    calls.push(['source', projectId, action, args]);
    if (action === 'guide') return delay({
      cwd: '/mock/site', framework: 'unknown', bundler: 'vite', supported: true, reason: null,
      commands: [{ name: 'dev', usual: 'npm run dev', command: 'piko source run -- npm run dev' }],
      commandPrefix: 'piko source run --', shortPrefix: 'piko source run --',
      note: 'Reload the app after starting the dev server.', manual: { vite: '', webpack: '', note: '' },
    });
    if (action === 'check') return delay({ state: 'missing', message: 'No source markers on this fixture page.' });
    if (action === 'inspect')
      return delay({
        status: 'ready',
        scripts,
        docker: { containers },
        linking: { state: 'not-configured' },
        local: sourceState.local,
        terminal: 'cd /mock/projects/mock-site && npm run dev',
      });
    if (args.confirm !== true) return fail('Confirm the startup change in Piko first.');
    if (action === 'docker' && args.container === containers[1].id)
      return fail('Container changed or stopped. Analyze again.');
    if (action === 'docker')
      return delay({
        status: 'starting',
        message: 'Selected Compose service recreated with the external adapter.',
      });
    if (action === 'local') {
      sourceState.local = {
        running: true,
        manager: args.manager,
        script: args.script,
        output: 'VITE ready\n',
        exitCode: null,
      };
      return delay({ status: 'started', message: 'Dev command started (not yet verified ready).' });
    }
    if (action === 'stop') {
      sourceState.local = {
        running: false,
        manager: 'npm',
        script: 'dev',
        output: 'VITE ready\nstopped\n',
        exitCode: 0,
      };
      return delay({ status: 'stopped', message: 'Piko-launched dev server stopped.' });
    }
    return fail('Unknown source action.');
  },
  skills: () => {
    calls.push(['skills']);
    return delay(pikoSkills);
  },
  toggleSkill: (id, enabled) => {
    calls.push(['toggleSkill', id, enabled]);
    if (window.mockApi.failToggle) return fail('Could not save Piko skills. Try again.');
    const skill = pikoSkills.find((s) => s.id === id);
    if (!skill || typeof enabled !== 'boolean') return fail('Unknown Piko skill.');
    skill.enabled = enabled;
    skill.content = skill.content.replace(/enabled: (true|false)/, 'enabled: ' + enabled);
    return new Promise((resolve) => setTimeout(() => resolve(structuredClone(pikoSkills)), 60));
  },
  browserContext: (sessionId) => {
    calls.push(['browserContext', sessionId]);
    // Opt-in: window.mockApi.browserContext overrides the reply (e.g. another tab's binding).
    if (window.mockApi.browserContext) return delay(window.mockApi.browserContext);
    return delay(
      data.browser.connected
        ? { ready: true, state: 'ready', pickerCancel: true }
        : {
            ready: false,
            state: 'disconnected',
            message:
              'Chrome is not connected to this tab. Click the Piko icon in the Chrome toolbar on this page, then check again.',
          },
    );
  },
  browser: (action, sessionId) => {
    calls.push(['browser', action, sessionId]);
    if (!data.browser.connected)
      return fail(
        'No browser tab bound. Open Piko Terminal Next from the Chrome toolbar on your page.',
      );
    const selection = {
      id: crypto.randomUUID(),
      kind: action,
      label: 'button · Save',
      createdAt: new Date().toISOString(),
      // Opt-in: window.mockApi.captureDetails / captureImage make a large capture with an image.
      details: structuredClone(
        window.mockApi.captureDetails || { element: { tag: 'button', text: 'Save' } },
      ),
      ...(window.mockApi.captureImage ? { image: window.mockApi.captureImage } : {}),
    };
    const previous = selections.get(sessionId) || [];
    selection.reference = `[${REFERENCE_KIND[action]}:${previous.length + 1}]`;
    selections.set(sessionId, [...previous, selection]);
    saveSelections();
    // Like the server: the capture also emits a read-only selection event before the call returns.
    listeners.forEach((cb) =>
      cb({ type: 'selection', sessionId, selection: structuredClone(selection) }),
    );
    return new Promise((resolve) =>
      setTimeout(() => resolve({ selection }), window.mockApi.captureDelay || 5),
    );
  },
  selections: (id) => {
    calls.push(['selections', id]);
    // A slow list load (test opt-in) must never drop a selection captured meanwhile.
    const snapshot = structuredClone(selections.get(id) || []);
    return new Promise((resolve) =>
      setTimeout(() => resolve(snapshot), window.mockApi.selectionsDelay || 5),
    );
  },
  addSelection: (id, selectionId) => {
    calls.push(['addSelection', id, selectionId]);
    // The real server bracket-pastes the short reference for both providers; the CLI echoes it.
    const selection = (selections.get(id) || []).find((s) => s.id === selectionId);
    connections.get(id)?.output(' ' + selection.reference + ' ');
    return delay({ message: 'Selection reference inserted into the native prompt.' });
  },
  pickFiles: (id) => {
    calls.push(['pickFiles', id]);
    return delay({ message: 'File paths passed to the native CLI prompt.' });
  },
  dropFiles: (id, files) => {
    calls.push(['dropFiles', id, files.length]);
    return delay({ message: 'File paths passed to the native CLI prompt.' });
  },
  dragStart: (id) => {
    calls.push(['dragStart', id]);
    const latency = window.mockApi.dragStartLatency ?? 5;
    if (window.mockApi.failDragStart)
      return new Promise((_, reject) =>
        setTimeout(() => reject(new Error('No native drag in progress.')), latency),
      );
    const dragToken = 'mock-drag-' + ++dragSeq;
    dragTokens.set(dragToken, id);
    return new Promise((resolve) => setTimeout(() => resolve({ dragToken }), latency));
  },
  dropPaths: (id, dragToken, items) => {
    calls.push(['dropPaths', id, dragToken, structuredClone(items)]);
    if (dragTokens.get(dragToken) !== id)
      return fail('Drag token expired or used. Drag again from Finder.');
    dragTokens.delete(dragToken);
    // Like the server: quoted original absolute paths go into the draft; Enter is never sent.
    connections.get(id)?.output(items.map((item) => `'/mock/drop/${item.name}'`).join(' ') + ' ');
    return delay({
      message: `${items.length} path${items.length === 1 ? '' : 's'} added to the prompt. Press Enter in the terminal when ready.`,
    });
  },
  connect(id, { cols, rows, onOutput, onState }) {
    calls.push(['connect', id, cols, rows]);
    const conn = {
      inputs: [],
      resizes: [],
      disposed: false,
      output: onOutput,
      state: onState,
      exit() {
        onState({ status: 'exited', exitCode: 0 });
      },
      drop() {
        onState({ status: 'disconnected' });
        setTimeout(() => {
          onState({ status: 'connecting' });
          replay();
        }, 20);
      },
    };
    // The snapshot's live state carries the current activity, like the real server.
    const replay = () => {
      onState({ status: 'replaying' });
      onOutput('\x1b[1mMock CLI\x1b[0m \x1b[38;2;120;120;120m(mock transport)\x1b[0m\r\n❯ ');
      onState(liveState(id));
    };
    connections.set(id, conn);
    setTimeout(() => {
      onState({ status: 'connecting' });
      replay();
    }, 10);
    return {
      input: (d) => {
        conn.inputs.push(d);
        onOutput(d === '\r' ? '\r\n❯ ' : d);
      },
      resize: (c, r) => conn.resizes.push([c, r]),
      dispose: () => {
        conn.disposed = true;
      },
    };
  },
  subscribe(callback) {
    listeners.add(callback);
    return () => listeners.delete(callback);
  },
};
