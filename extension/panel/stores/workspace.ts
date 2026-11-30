import { computed, reactive } from 'vue';

import type {
  Bootstrap,
  BrowserState,
  PanelStorage,
  Project,
  ProviderId,
  Session,
  SettingsPatch,
  PreviewResult,
  ExportResult,
} from '../types.ts';
import type { createRunner } from './runner.ts';
import type { createFeedback } from './feedback.ts';
import type { createConfirm } from './confirm.ts';
interface Options {
  api: {
    bootstrap(history?: boolean, recheckProviders?: boolean): Promise<Bootstrap>;
    settings(patch: SettingsPatch): Promise<Bootstrap>;
    pickProject(mode?: 'html'): Promise<Project | null>;
    removeProject(id: string): Promise<unknown>;
    preview(id: string): Promise<PreviewResult>;
    exportWorkspace(id: string): Promise<ExportResult>;
  };
  storage: PanelStorage;
  /** Shared by every side panel tab; remembers only the folder used last. */
  shared?: PanelStorage;
  runner: ReturnType<typeof createRunner>;
  feedback: ReturnType<typeof createFeedback>;
  confirm: ReturnType<typeof createConfirm>;
}
interface State {
  boot: Bootstrap | null;
  connection: 'connecting' | 'connected' | 'failed';
  projectId: string | null;
  provider: ProviderId | null;
  exports: Map<string, string>;
}
// Server bootstrap (projects, providers, Piko sessions, settings, browser binding) and the
// project-level actions. The selected project is remembered per side panel tab; a tab that has
// none yet starts in the folder used last in any tab. Only the folder carries over: never a
// chat, a terminal or a browser link.
export function createWorkspace({ api, storage, shared, runner, feedback, confirm }: Options) {
  const state = reactive<State>({
    boot: null,
    connection: 'connecting',
    projectId: storage.get('project'),
    provider: null,
    exports: new Map(),
  });
  let fallback = state.projectId ? null : (shared?.get('project') ?? null);
  const providers = computed(() => state.boot?.providers || []);
  const projects = computed(() => state.boot?.projects || []);
  const sessions = computed(() => state.boot?.sessions || []);
  const project = computed(() => projects.value.find((p) => p.id === state.projectId) || null);
  const providerInfo = (id: string | null) => providers.value.find((p) => p.id === id) || null;
  const providerLabel = (id: string | null) => providerInfo(id)?.name || id || '';
  let refreshTimer: ReturnType<typeof setTimeout> | undefined,
    disposed = false;
  // Only the reply to the latest bootstrap or settings request applies; an older reply is
  // superseded even while the newer request is still pending. Nothing runs after dispose.
  let issued = 0;
  async function load(request: () => Promise<Bootstrap>) {
    if (disposed) return false;
    const sequence = ++issued;
    const boot = await request();
    if (disposed || sequence !== issued) return false;
    applyBoot(boot);
    return true;
  }

  function setProject(id: string | null) {
    state.projectId = id;
    storage.set('project', id);
    if (id) shared?.set('project', id);
  }
  function applyBoot(boot: Bootstrap) {
    if (disposed) return;
    state.boot = boot;
    state.connection = 'connected';
    if (!projects.value.some((p) => p.id === state.projectId)) state.projectId = null;
    if (!state.projectId && projects.value.some((p) => p.id === fallback))
      state.projectId = fallback;
    fallback = null;
    const available = providers.value.filter((p) => p.available);
    if (!providerInfo(state.provider)?.available)
      state.provider =
        (available.find((p) => p.id === boot.settings?.defaultProvider) || available[0])?.id ||
        boot.settings?.defaultProvider ||
        null;
    storage.set('project', state.projectId);
  }
  async function refresh(history = false, recheckProviders = false) {
    await load(() => api.bootstrap(history, recheckProviders));
  }
  function scheduleRefresh() {
    clearTimeout(refreshTimer);
    if (disposed) return;
    refreshTimer = setTimeout(() => refresh().catch(feedback.showError), 120);
  }
  function setBrowser(browser: BrowserState | null) {
    if (state.boot && !disposed) state.boot.browser = browser || { connected: false };
  }
  function upsertSession(created: Session) {
    if (!state.boot) throw new Error('Cannot register a session before bootstrap.');
    state.boot.sessions = [...sessions.value.filter((s) => s.id !== created.id), created];
  }
  function pickProject(select: (id: string) => void, mode?: 'html') {
    return runner.run('project', async () => {
      const added = await api.pickProject(mode);
      if (added) {
        await refresh();
        select(added.id);
        feedback.flash(`Project ${added.name} saved.`);
      }
    });
  }
  function saveSetting(patch: SettingsPatch, message: string) {
    return runner.run('settings', async () => {
      // The save itself succeeded even when a newer request supersedes its reply.
      await load(() => api.settings(patch));
      feedback.flash(message);
    });
  }
  function openPreview() {
    const p = project.value;
    if (!p) return;
    return runner.run('preview', async () => {
      const { url, opened } = await api.preview(p.id);
      if (!/^https?:\/\//.test(url || '')) throw new Error('Preview returned no URL.');
      if (opened) feedback.flash('Preview opened in the bound tab.');
      else if (!window.open(url, '_blank', 'noopener'))
        feedback.flash('Preview ready at ' + url + ' (pop-up blocked; open it manually).');
    });
  }
  function exportWorkspace(p: Project) {
    return runner.run('export:' + p.id, async () => {
      const { url } = await api.exportWorkspace(p.id);
      if (!/^https?:\/\//.test(url || '')) throw new Error('Export returned no download URL.');
      state.exports.set(p.id, url);
      feedback.flash('Export ready. Use “download ZIP”.');
    });
  }
  // Resolves true once the registration is gone; files on disk are never touched.
  async function removeProject(p: Project) {
    const ok = await confirm.confirm({
      title: `Remove ${p.name} from Piko?`,
      confirmLabel: 'remove',
      danger: true,
      lines: ['Only the registration is removed. Files on disk are not touched.'],
    });
    if (!ok) return false;
    let removed = false;
    await runner.run('remove', async () => {
      await api.removeProject(p.id);
      removed = true;
      await refresh();
    });
    return removed;
  }

  return {
    state,
    providers,
    projects,
    sessions,
    project,
    providerInfo,
    providerLabel,
    setProject,
    applyBoot,
    refresh,
    scheduleRefresh,
    setBrowser,
    upsertSession,
    pickProject,
    saveSetting,
    openPreview,
    exportWorkspace,
    removeProject,
    dispose() {
      disposed = true;
      clearTimeout(refreshTimer);
    },
  };
}
