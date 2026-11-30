import { sourceCheckSchema, sourceGuideSchema, type SourceCheck, type SourceGuide } from '../../shared/source.ts';
import { z } from 'zod';
import * as wire from './wire.ts';
import type {
  BrowserAction,
  CreateSessionOptions,
  DropPathItem,
  ServerEvent,
  SettingsPatch,
  SourceActionResult,
  SourceChangeAction,
  SourceChangeArgs,
  SourceInspection,
  TerminalSize,
  TerminalConnectOptions,
  SkillInput,
} from './types.ts';
import type { ServiceConnection } from '../messages.ts';
export type Api = ReturnType<typeof createApi>;
export function createApi({ origin, token }: ServiceConnection, tabId: number) {
  async function request<T>(schema: z.ZodType<T>, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetch(origin + '/api/' + path, {
      signal,
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const result: unknown = await response.json();
    if (!response.ok)
      throw new Error(
        z.object({ error: z.string() }).safeParse(result).data?.error || 'Piko request failed',
      );
    return schema.parse(result);
  }
  function parseFrame(data: unknown): unknown {
    if (typeof data !== 'string') return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }
  function source(projectId: string, action: 'guide'): Promise<SourceGuide>;
  function source(projectId: string, action: 'check'): Promise<SourceCheck>;
  function source(projectId: string, action: 'inspect'): Promise<SourceInspection>;
  function source(
    projectId: string,
    action: SourceChangeAction,
    args: SourceChangeArgs,
  ): Promise<SourceActionResult>;
  function source(
    projectId: string,
    action: 'guide' | 'check' | 'inspect' | SourceChangeAction,
    args?: SourceChangeArgs,
  ) {
    if (action === 'guide') return request(sourceGuideSchema, 'source', { projectId, action });
    if (action === 'check') return request(sourceCheckSchema, 'source', { projectId, action, ...(tabId > 0 ? { tabId } : {}) });
    return action === 'inspect'
      ? request(wire.inspection, 'source', { projectId, action })
      : request(wire.change, 'source', { projectId, action, ...args });
  }
  function socket(path: string) {
    return new WebSocket(
      origin.replace('http:', 'ws:') + path + '?token=' + encodeURIComponent(token),
    );
  }
  const api = {
    bootstrap: (history = false, recheckProviders = false) =>
      request(wire.bootstrap, 'bootstrap?tabId=' + tabId + '&history=' + (history ? 'refresh' : 'cached') +
        (recheckProviders ? '&providers=refresh' : '')),
    pickProject: (mode?: 'html') => request(wire.project.nullable(), 'projects/pick', { mode }),
    removeProject: (id: string) => request(wire.ok, 'projects/remove', { id }),
    settings: (patch: SettingsPatch) => request(wire.bootstrap, 'settings', patch),
    createSession: (options: CreateSessionOptions) =>
      request(wire.session, 'sessions/create', {
        ...options,
        ...(Number.isInteger(tabId) && tabId > 0 ? { tabId } : {}),
      }),
    resumeSession: (id: string, { cols, rows }: Partial<TerminalSize> = {}) =>
      request(wire.session, 'sessions/resume', {
        id,
        cols,
        rows,
        ...(Number.isInteger(tabId) && tabId > 0 ? { tabId } : {}),
      }),
    closeSession: (id: string) => request(wire.ok, 'sessions/close', { id }),
    reconnectSession: (id:string, startedAt:string) => request(wire.ok,'sessions/reconnect',{id,tabId,startedAt}),
    interrupt: (id: string, activityId: number) =>
      request(wire.interrupted, 'sessions/interrupt', { id, activityId }),
    preview: (projectId: string) =>
      request(wire.preview, 'preview', {
        projectId,
        ...(Number.isInteger(tabId) && tabId > 0 ? { tabId } : {}),
      }),
    skills: () => request(wire.skills, 'skills', {}),
    toggleSkill: (id: string, enabled: boolean) =>
      request(wire.skills, 'skills/toggle', { id, enabled: enabled === true }),
    source,
    saveSkill: (entry: SkillInput) => request(wire.skills, 'skills/save', entry),
    deleteSkill: (id: string) => request(wire.skills, 'skills/delete', { id }),
    exportWorkspace: (projectId: string) => request(wire.preview, 'export', { projectId }),
    // Whether this conversation's own tab can be inspected from this panel; it never rebinds.
    browserContext: (sessionId: string) =>
      request(wire.context, 'browser/context', { sessionId, tabId }),
    prepareLegacy: async (action:'pick'|'region',token:string) => {
      const reply: unknown=await chrome.runtime.sendMessage({type:'panel:prepare-legacy',tabId,token,action});
      if(!z.object({ok:z.literal(true)}).safeParse(reply).success) throw Error('Finish the current page selection, then try again.');
    },
    releaseLegacy: (token:string) => chrome.runtime.sendMessage({type:'panel:release-legacy',tabId,token}).catch(()=>{}),
    cancelSelection: async (token: string) => {
      const reply: unknown = await chrome.runtime.sendMessage({type:'panel:cancel-selection',tabId,token});
      return z.object({removed:z.boolean()}).parse(reply).removed;
    },
    browser: (action: BrowserAction, sessionId: string, signal?: AbortSignal, pickerToken?: string) =>
      request(wire.capture, 'browser', { action, sessionId, tabId, pickerToken }, signal),
    selections: (sessionId: string) => request(wire.selection.array(), 'selections', { sessionId }),
    saveBug: (sessionId:string, report:import('../../server/bug-report.ts').BugReport) =>
      request(wire.selection, 'browser/bug', {sessionId,tabId,report}),
    addSelection: (id: string, selectionId: string) =>
      request(wire.message, 'selections/add', { id, selectionId }),
    pickFiles: (id: string) => request(wire.message, 'files/pick', { id }),
    // The drag token names the native drag pasteboard; folders are never read in the page.
    dragStart: (id: string) => request(wire.drag, 'files/drag-start', { id, tabId }),
    dropPaths: (id: string, dragToken: string, items: DropPathItem[]) =>
      request(wire.message, 'files/drop-paths', { id, tabId, dragToken, items }),
    async dropFiles(id: string, files: File[]) {
      if (files.reduce((sum, f) => sum + f.size, 0) > 16 * 1024 * 1024)
        throw new Error('Drop up to 16 MB, or use + file to pass larger files directly.');
      const data = await Promise.all(
        [...files].map(async (file) => ({
          name: file.name,
          data: await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          }),
        })),
      );
      return request(wire.message, 'files/drop', { id, files: data });
    },
    connect(id: string, { cols, rows, onOutput, onState, onError }: TerminalConnectOptions) {
      let ws: WebSocket,
        timer: ReturnType<typeof setTimeout> | undefined,
        disposed = false,
        delay = 500;
      function start() {
        if (disposed) return;
        onState?.({ status: 'connecting' });
        ws = socket('/terminal');
        ws.onopen = () => {
          delay = 500;
          ws.send(JSON.stringify({ type: 'attach', id, cols, rows, tabId }));
        };
        ws.onmessage = (event) => {
          const parsed = wire.terminalMessage.safeParse(parseFrame(event.data));
          if (!parsed.success) {
            onError?.(new Error('Invalid Piko terminal message.'));
            return;
          }
          const m = parsed.data;
          if (m.type === 'output') onOutput?.(m.data);
          else if (m.type === 'state') onState?.(m);
          else if (m.type === 'error')
            onError?.(Object.assign(new Error(m.message), m.code ? { code: m.code } : {}));
        };
        ws.onclose = () => {
          if (disposed) return;
          onState?.({ status: 'disconnected' });
          timer = setTimeout(start, delay);
          delay = Math.min(delay * 2, 5000);
        };
      }
      start();
      const send = (m: { type: 'input'; data: string } | ({ type: 'resize' } & TerminalSize)) => {
        if (ws?.readyState === 1) ws.send(JSON.stringify(m));
      };
      return {
        input: (data: string) => send({ type: 'input', data }),
        resize: (c: number, r: number) => {
          cols = c;
          rows = r;
          send({ type: 'resize', cols, rows });
        },
        dispose: () => {
          disposed = true;
          clearTimeout(timer);
          ws?.close();
        },
      };
    },
    subscribe(callback: (event: ServerEvent) => void) {
      let ws: WebSocket,
        timer: ReturnType<typeof setTimeout> | undefined,
        disposed = false;
      const connect = () => {
        if (disposed) return;
        ws = socket('/events');
        ws.onmessage = async (e) => {
          const parsed = wire.event.safeParse(parseFrame(e.data));
          if (!parsed.success) return;
          const event = parsed.data;

          if (event.type === 'browser') {
            try {
              event.browser = (await api.bootstrap()).browser;
            } catch {
              return;
            }
          }
          if (!disposed) callback(event);
        };
        ws.onclose = () => {
          if (!disposed) timer = setTimeout(connect, 1500);
        };
      };
      connect();
      return () => {
        disposed = true;
        clearTimeout(timer);
        ws.close();
      };
    },
  };
  return api;
}
