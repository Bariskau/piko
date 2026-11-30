// Shapes of the data the panel exchanges with the local Piko service (server/*.mjs).
// Fields the server can omit are optional.

export type ProviderId = 'claude' | 'codex';

/** One CLI as probed by the service (`server/cli.mjs` providers). */
export interface ProviderInfo {
  id: ProviderId;
  name: string;
  path: string;
  version: string;
  available: boolean;
  error?: string;
}

export type ProjectKind = 'project' | 'html';

export interface Project {
  id: string;
  name: string;
  path: string;
  kind: ProjectKind;
  /** Imported HTML copies only. */
  workspaceId?: string;
  owner?: string;
}

export type SessionStatus = 'live' | 'exited';

/** A Piko conversation as persisted by the service (`server/sessions.ts`). */
export interface Session {
  id: string;
  provider: ProviderId;
  projectId: string;
  title: string;
  status: SessionStatus;
  createdAt: string;
  startedAt?: string;
  updatedAt?: string;
  exitCode?: number;
  nativeSessionId?: string;
  nativeHistoryPath?: string;
  nativeInitialTitle?: string;
  pikoSkillIds?: string[];
  canResume?: boolean;
  resumeUnavailableReason?: string;
}

export interface Settings {
  defaultProvider: ProviderId;
  claudePath?: string;
  codexPath?: string;
}
export type SettingsPatch = Partial<Settings>;

/** A Chrome tab the extension allowed Piko to act on. */
export interface BrowserTab {
  id: number;
  title: string;
  url: string;
  boundOrigin?: string | null;
  pageVersion?: number;
}
/** The browser binding of this panel's tab: `connected` plus that tab's fields when bound. */
export interface BrowserState extends Partial<BrowserTab> {
  connected: boolean;
}

export interface Bootstrap {
  providers: ProviderInfo[];
  settings: Settings;
  projects: Project[];
  sessions: Session[];
  browser: BrowserState;
}

export type BrowserContextState =
  'unbound' | 'other-tab' | 'disconnected' | 'unsupported' | 'page-changed' | 'ready';
/** Read-only preflight: whether a conversation's own tab can be inspected from this panel. */
export interface BrowserContext {
  ready: boolean;
  state: BrowserContextState;
  canReconnect?: boolean;
  pickerCancel?: boolean;
  title?: string;
  message?: string;
}

export type SelectionKind = 'pick' | 'shot' | 'region' | 'grid' | 'bug';
export type BrowserAction = Exclude<SelectionKind, 'bug'> | 'frames' | 'refresh';

/** A captured image as the service stores it; the api turns one with `data` into a data URL. */
export interface SelectionImagePayload {
  mimeType: string;
  data?: string;
}

/** One immutable capture of a conversation (`server/selection-store.ts`). */
export interface Selection {
  id: string;
  kind: SelectionKind;
  label: string;
  createdAt: string;
  /** `[SS:1]`, `[Element:2]`, …; absent only on captures the service has not indexed. */
  reference?: string;
  details?: Record<string, unknown>;
  image?: string | SelectionImagePayload | null;
}

/** What a terminal reference in the buffer names: a short reference or a legacy selection id. */
export interface SelectionLink {
  id?: string;
  reference?: string;
}

export interface BrowserCaptureResult {
  selection?: Selection;
  message?: string;
}

export interface Skill {
  id: string;
  name: string;
  instructions: string;
  enabled: boolean;
  source?: string;
  projectFolder?: string;
  requiresDependency?: string;
  scope: string;
  path: string;
  /** YAML of this one skill entry. */
  content: string;
}
export interface SkillInput {
  /** The existing skill's id when editing; omitted when creating. */
  id?: string;
  /** YAML of one skill entry. */
  content: string;
}

export interface SourceScript {
  name: string;
  command: string;
  hash: string;
}
export interface SourceContainer {
  id: string;
  name: string;
  attached: boolean;
  mount?: { source: string; destination: string; projectDirectory: string };
  compose?: { service: string; project: string; directory: string; files: string[] } | null;
}
export interface SourceDocker {
  containers: SourceContainer[];
  unavailable?: string;
}
export interface SourceLocal {
  running: boolean;
  script?: string;
  manager?: string;
  output?: string;
  exitCode?: number | null;
}
export type SourceLinkingState =
  'browser-only' | 'not-configured' | 'unavailable' | 'stopped' | 'enabled' | 'needs-repair';
export interface SourceLinking {
  state: SourceLinkingState;
  message?: string;
}
/** `source` action `inspect` (`server/source/source-manager.ts` inspectProject). */
export interface SourceInspection {
  status: 'ready' | 'installed' | 'disabled';
  bundler?: string;
  config?: string | null;
  configChanged?: boolean;
  changes?: string[];
  /** An older in-project adapter is installed; `linking` and `terminal` are then absent. */
  legacy?: boolean;
  scripts: SourceScript[];
  docker: SourceDocker;
  linking?: SourceLinking;
  local: SourceLocal;
  terminal?: string | null;
}
export type SourceManager = 'npm' | 'pnpm' | 'yarn';
export type SourceChangeAction = 'docker' | 'local' | 'stop';
/** Arguments of a startup change; every one is sent with `confirm: true`. */
export interface SourceChangeArgs {
  confirm: true;
  container?: string;
  manager?: string;
  script?: string;
  hash?: string;
}
export interface SourceActionResult {
  status?: string;
  message?: string;
  local?: SourceLocal;
}

export interface TerminalSize {
  cols: number;
  rows: number;
}

export type TerminalStatusName =
  | 'connecting'
  | 'disconnected'
  | 'replaying'
  | 'live'
  | 'exited'
  // Shown by the panel itself, never sent by the service.
  | 'starting'
  | 'error';
/** A terminal's state: the `/terminal` socket's `state` messages and the panel's own states. */
export interface TerminalStatus {
  status: TerminalStatusName;
  /** Live states of a service that reports CLI activity. */
  canInterrupt?: boolean;
  activityId?: number;
  /** Exited states. */
  exitCode?: number;
  signal?: number;
  /** Panel-made `starting` and `error` states. */
  message?: string;
  code?: string;
}
export type TerminalError = Error & { code?: string };

/** Messages of the `/terminal` socket, service to panel. */
export type TerminalSocketMessage =
  | { type: 'output'; data: string }
  | ({ type: 'state' } & TerminalStatus)
  | { type: 'error'; message: string; code?: string };

export interface TerminalConnectOptions extends TerminalSize {
  onOutput?: (data: string) => void;
  onState?: (state: TerminalStatus) => void;
  onError?: (error: TerminalError) => void;
}
/** The handle `api.connect` returns for one attached terminal. */
export interface TerminalConnection {
  input(data: string): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
}

/** Messages of the `/events` socket, as the api hands them to its subscriber. */
export type ServerEvent =
  | { type: 'sessions' }
  | { type: 'projects' }
  | { type: 'browser'; browser: BrowserState }
  | { type: 'selection'; sessionId: string; selection: Selection };

export interface CreateSessionOptions extends Partial<TerminalSize> {
  provider: ProviderId;
  projectId: string;
}

/** A top-level dropped item named to the service; its path comes from the native drag. */
export interface DropPathItem {
  name: string;
  kind: 'file' | 'directory';
}

export interface OkResult {
  ok: true;
}
export interface MessageResult {
  message?: string;
}
export interface InterruptResult {
  ok: true;
  interrupted: boolean;
}
export interface DragStartResult {
  dragToken: string;
}
export interface PreviewResult {
  url: string;
  opened?: boolean;
}
export interface ExportResult {
  url: string;
}

/** Per-tab remembered values (`lib/storage.ts` createScopedStorage). */
export interface PanelStorage {
  get(name: string): string | null;
  set(name: string, value: string | null): void;
}
