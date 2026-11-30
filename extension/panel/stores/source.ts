import { errorMessage } from '../../../shared/value.ts';
import type { SourceGuide, SourceCheck } from '../../../shared/source.ts';
import { effectScope, reactive, watch } from 'vue';

import type { Api } from '../api.ts';
import type {
  Project,
  SourceInspection,
  SourceManager,
  SourceScript,
  SourceLocal,
  SourceActionResult,
  SourceContainer,
} from '../types.ts';
import type { createWorkspace } from './workspace.ts';
import type { createConfirm } from './confirm.ts';
import type { createOverlays } from './overlays.ts';
import type { createFeedback } from './feedback.ts';
type Confirm = ReturnType<typeof createConfirm>;
interface Options {
  api: Pick<Api, 'source'>;
  confirm: Confirm;
  feedback: ReturnType<typeof createFeedback>;
  workspace?: ReturnType<typeof createWorkspace>;
  overlays?: ReturnType<typeof createOverlays>;
}
type Choice = { script?: string; manager?: SourceManager; container?: string };
type Mode = 'docker' | 'local';
export interface Entry {
  data?: SourceInspection;
  loading?: boolean;
  error?: string | null;
  failed?: boolean;
}
type Badge = {
  kind: string;
  icon: string;
  text: string;
  short: string;
  cls: string;
  title?: string;
  attention?: boolean;
};
interface State {
  guides: Map<string, { data?: SourceGuide; loading?: boolean; error?: string | null }>;
  checks: Map<string, { data?: SourceCheck; loading?: boolean; error?: string | null }>;
  entries: Map<string, Entry>;
  mode: Map<string, Mode>;
  pick: Map<string, Choice>;
  busy: Set<string>;
  expanded: Set<string>;
  reveal: string | null;
}
const OPEN = ' Click to open its Source Link settings.';
const VERIFY =
  'Refresh your app page in the bound tab, then pick an element: only a verified element confirms source links.';
// What the backend's inspection says about a local project. An attached adapter (or a running
// Piko dev server, or the older in-project adapter) is never a verified link: that needs a picked
// element on the refreshed page, which this inspection does not report.
function describe(d: SourceInspection): Badge {
  if (d.legacy)
    return {
      kind: 'pending',
      icon: 'link',
      text: 'in-project adapter · verify',
      short: 'verify',
      cls: 'accent',
      title: 'In-project source adapter installed, not verified yet. ' + VERIFY,
    };
  if (d.local?.running)
    return {
      kind: 'pending',
      icon: 'link',
      text: 'dev server running · verify',
      short: 'verify',
      cls: 'accent',
      title: 'Piko-launched dev server running with the adapter, not verified yet. ' + VERIFY,
    };
  const linking = d.linking;
  const badges: Record<string, Badge> = {
    'browser-only': {
      kind: 'browser-only', icon: 'link', text: 'browser inspection', short: 'browser', cls: 'dim',
      title: 'Browser tools work on the bound page. Exact source locations require matching source information.',
    },
    enabled: {
      kind: 'pending',
      icon: 'link',
      text: 'adapter attached · verify',
      short: 'verify',
      cls: 'accent',
      title: 'Source adapter attached, not verified yet. ' + VERIFY,
    },
    'not-configured': {
      kind: 'not-linked',
      icon: 'unlink',
      text: 'source not linked',
      short: 'not linked',
      cls: 'warn',
      attention: true,
      title: 'Source not linked: Piko cannot map picked page elements to this project’s files.',
    },
    stopped: {
      kind: 'stopped',
      icon: 'warning',
      text: 'source container stopped',
      short: 'stopped',
      cls: 'warn',
      attention: true,
    },
    'needs-repair': {
      kind: 'repair',
      icon: 'error',
      text: 'source needs repair',
      short: 'repair',
      cls: 'err',
      attention: true,
    },
    unavailable: {
      kind: 'docker-unavailable',
      icon: 'warning',
      text: 'Docker unavailable',
      short: 'docker off',
      cls: 'warn',
      attention: true,
    },
  };
  const known = (linking && badges[linking.state]) || {
    kind: 'attention',
    icon: 'warning',
    text: 'needs attention',
    short: 'check',
    cls: 'warn',
    attention: true,
  };
  return {
    ...known,
    title: known.title || linking?.message || 'Source linking ' + (linking?.state || 'unknown'),
  };
}

// Source linking for local project folders. Inspection runs on expand or refresh, and for the
// selected local project when it changes, the server connects, the browser binding changes or
// Settings opens (never per message, no polling). Every startup change goes through the in-page
// confirmation and sends confirm:true.
export function createSource({ api, confirm, feedback, workspace, overlays }: Options) {
  const state = reactive<State>({
    entries: new Map(),
    guides: new Map(),
    checks: new Map(),
    mode: new Map(),
    pick: new Map(),
    busy: new Set(),
    expanded: new Set(),
    // A project whose Source Link area Settings should scroll to and focus once shown.
    reveal: null,
  });
  // The newest inspection per project; replies from a superseded or forgotten one are dropped.
  const tokens = new Map<string, symbol>();
  const guideTokens = new Map<string, object>();
  const checkTokens = new Map<string, object>();
  let disposed = false;

  // A fresh inspection supersedes one still in flight (its late reply is dropped) instead of
  // being deduplicated into it: after a startup change the older answer may predate it.
  function inspect(projectId: string, { fresh = false } = {}) {
    if (disposed) return;
    const entry = state.entries.get(projectId);
    if (entry?.loading && !fresh) return;
    const token = Symbol();
    tokens.set(projectId, token);
    state.entries.set(projectId, { ...entry, loading: true, error: null, failed: false });
    return api.source(projectId, 'inspect').then(
      (data) => {
        if (tokens.get(projectId) === token)
          state.entries.set(projectId, { data, loading: false, error: null, failed: false });
      },
      (error) => {
        if (tokens.get(projectId) === token)
          state.entries.set(projectId, {
            data: state.entries.get(projectId)?.data,
            loading: false,
            error: error.message,
            failed: true,
          });
      },
    );
  }
  function loadGuide(projectId: string) {
    if (disposed || state.guides.get(projectId)?.loading) return;
    const token = {};
    guideTokens.set(projectId, token);
    state.guides.set(projectId, {
      loading: true,
      error: null,
      data: state.guides.get(projectId)?.data,
    });
    return api.source(projectId, 'guide').then(
      (data) => {
        if (!disposed && guideTokens.get(projectId) === token)
          state.guides.set(projectId, { loading: false, error: null, data });
      },
      (error) => {
        if (!disposed && guideTokens.get(projectId) === token)
          state.guides.set(projectId, { data: state.guides.get(projectId)?.data, loading: false, error: errorMessage(error) });
      },
    );
  }
  function check(projectId: string) {
    if (disposed || state.checks.get(projectId)?.loading) return;
    const token = {};
    checkTokens.set(projectId, token);
    state.checks.set(projectId, { loading: true, error: null });
    return api.source(projectId, 'check').then(
      (data) => {
        if (!disposed && checkTokens.get(projectId) === token)
          state.checks.set(projectId, {
            loading: false,
            error: null,
            data: ['connected', 'missing', 'unavailable'].includes(data?.state)
              ? data
              : { state: 'unavailable', message: 'Source check is unavailable.' },
          });
      },
      (error) => {
        if (!disposed && checkTokens.get(projectId) === token)
          state.checks.set(projectId, {
            loading: false,
            error: null,
            data: { state: 'unavailable', message: errorMessage(error) },
          });
      },
    );
  }
  function invalidateCheck(projectId: string) {
    checkTokens.delete(projectId);
    state.checks.delete(projectId);
  }
  function forget(projectId: string) {
    tokens.delete(projectId);
    state.entries.delete(projectId);
    guideTokens.delete(projectId);
    state.guides.delete(projectId);
    invalidateCheck(projectId);
  }
  function toggleExpanded(p: Project) {
    if (state.expanded.has(p.id)) state.expanded.delete(p.id);
    else {
      state.expanded.add(p.id);
      if (p.kind !== 'html' && !state.entries.has(p.id)) inspect(p.id);
    }
  }

  async function sourceAction(
    p: Project,
    confirmation: Parameters<Confirm['confirm']>[0],
    call: () => Promise<SourceActionResult>,
  ) {
    if (!(await confirm.confirm(confirmation))) return;
    const key = p.id;
    if (disposed || state.busy.has(key)) return;
    state.busy.add(key);
    invalidateCheck(key);
    try {
      const result = await call();
      feedback.flash(result?.message || '');
      state.busy.delete(key);
      inspect(p.id, { fresh: true });
    } catch (error) {
      state.busy.delete(key);
      state.entries.set(p.id, {
        ...state.entries.get(p.id),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  function activateDocker(p: Project, container: SourceContainer) {
    return sourceAction(
      p,
      {
        title: `Restart ${container.name}?`,
        confirmLabel: 'restart container',
        danger: true,
        lines: [
          `Piko recreates only this local Compose service (${container.name}) with its source adapter mounted read-only.`,
          'The container restarts: its dev server is briefly unavailable and in-memory state is lost.',
          'Project files, Git and your Compose files are not changed.',
        ],
      },
      () => api.source(p.id, 'docker', { container: container.id, confirm: true }),
    );
  }
  function startLocal(p: Project, script: SourceScript, manager: SourceManager) {
    return sourceAction(
      p,
      {
        title: `Start ${manager} run ${script.name}?`,
        confirmLabel: 'start dev server',
        lines: [
          `Runs in ${p.path}: ${script.command}`,
          'Piko loads its source adapter through NODE_OPTIONS for this process only. No project files change.',
          'It keeps running until you stop it here. Servers you already run are not stopped; a busy port makes it fail.',
        ],
      },
      () =>
        api.source(p.id, 'local', {
          manager,
          script: script.name,
          hash: script.hash,
          confirm: true,
        }),
    );
  }
  function stopLocal(p: Project, local: SourceLocal) {
    return sourceAction(
      p,
      {
        title: 'Stop the Piko-launched dev server?',
        confirmLabel: 'stop server',
        danger: true,
        lines: [
          `Stops ${local.manager || ''} run ${local.script || ''}, which Piko started.`.replace(
            '  ',
            ' ',
          ),
          'Servers you started yourself are not touched.',
        ],
      },
      () => api.source(p.id, 'stop', { confirm: true }),
    );
  }

  function summary(p: Project) {
    if (p.kind === 'html') return { icon: null, text: 'imported copy', cls: 'dim' };
    const entry = state.entries.get(p.id),
      d = entry?.data;
    if (entry?.failed || (!d && entry?.error))
      return { icon: 'error', text: 'status unavailable', cls: 'err', attention: true };
    if (!d)
      return entry?.loading
        ? { icon: 'loading', text: 'checking…', cls: 'dim' }
        : { icon: null, text: 'local folder', cls: 'dim' };
    return describe(d);
  }
  // The top-bar indicator for the selected project: none for no project or an imported HTML copy.
  // Before the first answer it says checking; a failed check says unknown, never "not linked" and
  // never the older answer. A recheck in flight keeps showing the last answer.
  function status(p: Project | null): Badge | null {
    if (!p || p.kind === 'html') return null;
    const checked = state.checks.get(p.id)?.data;
    if (checked?.state === 'connected') return {kind: 'connected', icon: 'link', text: 'page source verified', short: 'linked', cls: 'accent', title: checked.message + OPEN};
    const entry = state.entries.get(p.id),
      d = entry?.data;
    if (entry?.failed || (!d && entry?.error))
      return {
        kind: 'unavailable',
        icon: 'error',
        text: 'source status unavailable',
        short: 'unknown',
        cls: 'err',
        attention: true,
        title:
          `Source status unavailable: ${entry.error}.` +
          (d ? ` Last known: ${describe(d).text}.` : '') +
          OPEN,
      };
    if (d) {
      const s = describe(d);
      return { ...s, title: s.title + OPEN };
    }
    return {
      kind: 'checking',
      icon: 'loading',
      text: 'checking source link',
      short: 'checking',
      cls: 'dim',
      title: 'Checking this project’s source link…' + OPEN,
    };
  }
  // Opens Settings → Projects with this project's card expanded (never toggled closed) and its
  // Source Link area revealed. The selected project, terminal and PTY stay as they are.
  function revealSource(p: Project | null) {
    if (disposed || !p || p.kind === 'html') return;
    state.expanded.add(p.id);
    if (!state.entries.get(p.id)?.loading) inspect(p.id);
    state.reveal = p.id;
    overlays?.openSettings('projects');
  }
  // The runtime tab shown for a project: the user's choice, else Docker when a container exists.
  function mode(p: Project, containers: SourceContainer[]) {
    return state.mode.get(p.id) || (containers.length ? 'docker' : 'local');
  }
  function choose(p: Project, patch: Choice) {
    state.pick.set(p.id, { ...state.pick.get(p.id), ...patch });
  }

  const scope = effectScope();
  if (workspace)
    scope.run(() => {
      const selected = () => {
        const p = workspace.project.value;
        return p && p.kind !== 'html' ? p.id : null;
      };
      watch(
        [selected, () => workspace.state.connection, () => workspace.state.boot?.browser?.connected,
          () => workspace.state.boot?.browser?.url, () => workspace.state.boot?.browser?.pageVersion],
        () => { checkTokens.clear(); state.checks.clear(); },
      );
      watch(
        [
          selected,
          () => workspace.state.connection === 'connected',
          () => !!workspace.state.boot?.browser?.connected,
        ],
        ([id, connected]) => {
          if (id && connected) inspect(id);
        },
        { immediate: true },
      );
      if (overlays)
        watch(
          () => overlays.state.current === 'settings',
          (open) => {
            const id = selected();
            if (open && id && workspace.state.connection === 'connected') inspect(id);
          },
        );
    });

  return {
    state,
    inspect,
    loadGuide,
    check,
    forget,
    toggleExpanded,
    activateDocker,
    startLocal,
    stopLocal,
    summary,
    status,
    revealSource,
    mode,
    setMode: (p: Project, value: Mode) => state.mode.set(p.id, value),
    picked: (p: Project) => state.pick.get(p.id) || {},
    choose,
    isBusy: (p: Project) => state.busy.has(p.id),
    dispose() {
      disposed = true;
      scope.stop();
      tokens.clear();
      guideTokens.clear();
      checkTokens.clear();
    },
  };
}
