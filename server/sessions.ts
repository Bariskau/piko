import { invocation } from './platform.ts';
import { spawn } from 'node-pty';
import headless from '@xterm/headless';
import { randomUUID, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { findCLI, cliEnvironment, launchArguments, nativeCommands, supportsCodexNoDaemon } from './cli.ts';
import { Skills, pikoInstructions } from './skills.ts';
import { NativeHistory, createCodexConversation, isSessionId } from './native-history.ts';
import { NativeActivity } from './native-activity.ts';
import { DetachedIdle } from './detached-idle.ts';
import { ScreenSnapshot } from './terminal-snapshot.ts';
import type {Store} from './store.ts';
import type {StoredState} from './state-schema.ts';
type Meta=StoredState['sessions'][number];
type Provider=Meta['provider'];
interface Dimensions {cols?:number;rows?:number;tabId?:number|null}
interface Launch extends Dimensions {projectId:string;provider:Provider;resume?:boolean}
interface Pty {write(data:string):void;resize(cols:number,rows:number):void;kill():void;onData(fn:(s:string)=>void):void;onExit(fn:(event:{exitCode:number;signal?:number})=>void):void}
type SpawnPty=(path:string,args:string[],options:Parameters<typeof spawn>[2])=>Pty;
type Identity=Pick<Meta,'nativeSessionId'|'nativeHistoryPath'|'nativeInitialTitle'>;
type CreateIdentity=(input:{executable:string;projectPath:string;title:string})=>Promise<Identity>;
type History=Pick<NativeHistory,'describe'> & Partial<Pick<NativeHistory,'activityPath'>>;
interface Options {store:Store;skills?:Skills;mcpPath:string;connectionPath:string;spawnImpl?:SpawnPty;createCodexImpl?:CreateIdentity;history?:History}
type Live=Meta & {meta:Meta;closing:boolean;idle:DetachedIdle;used:boolean;skills:Awaited<ReturnType<Skills['snapshot']>>;term:Pty;screen:headless.Terminal;serialize:ScreenSnapshot;token:string;activity:NativeActivity;tabId:number|null;write:Promise<void>};

const spawnTerminal: SpawnPty = (file, args, options) => {
  const terminal = spawn(file, args, options);
  if (process.platform === 'win32') {
    // node-pty 1.1.0 can leave its console-output worker listening when a PTY
    // closes without a final data event. Retire it once all output has drained.
    const { _agent } = terminal as typeof terminal & {
      _agent: { _conoutSocketWorker: { dispose(): void } };
    };
    terminal.onExit(() => _agent._conoutSocketWorker.dispose());
  }
  return terminal;
};

function closeTerminal(session: Live) {
  if (session.status !== 'live' || session.closing) return;
  session.closing = true;
  try {
    session.term.kill();
  } catch (error) {
    session.closing = false;
    throw error;
  }
}

export function size(cols?:number, rows?:number) {
  return {
    cols: typeof cols==='number' && Number.isFinite(cols) ? Math.max(20, Math.min(400, Math.round(cols))) : 80,
    rows: typeof rows==='number' && Number.isFinite(rows) ? Math.max(5, Math.min(200, Math.round(rows))) : 30,
  };
}
export function paste(data:string) {
  return '\x1b[200~' + data.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') + '\x1b[201~';
}

export class Sessions extends EventEmitter {
  store:Store; skills:Skills; mcpPath:string; connectionPath:string; spawnImpl:SpawnPty; createCodexImpl:CreateIdentity; history:History;
  live=new Map<string,Live>();
  launchQueue:Promise<unknown>=Promise.resolve();
  disposed=false;
  historyTimer:NodeJS.Timeout;
  refreshing:Promise<Meta[]>|null=null;
  refreshingAll=false;
  constructor({
    store,
    skills = new Skills(store.directory),
    mcpPath,
    connectionPath,
    spawnImpl = spawnTerminal,
    createCodexImpl = createCodexConversation,
    history = new NativeHistory(),
  }:Options) {
    super();
    this.store=store; this.skills=skills; this.mcpPath=mcpPath; this.connectionPath=connectionPath;
    this.spawnImpl=spawnImpl; this.createCodexImpl=createCodexImpl; this.history=history;
    this.historyTimer = setInterval(
      () => { if (this.live.size) this.refreshHistory('live').catch((e) => this.emit('error', e)); },
      5000,
    );
    this.historyTimer.unref();
  }
  enqueue<T>(work:()=>Promise<T>) {
    const next = this.launchQueue.catch(() => {}).then(work);
    this.launchQueue = next;
    return next;
  }
  create(options:Launch) {
    if (options.resume)
      return Promise.reject(
        new Error('Choose a saved Piko conversation from History to resume it.'),
      );
    return this.enqueue(() => this.launch(options));
  }
  resume({ id, cols, rows, tabId }:Dimensions & {id:string}) {
    return this.enqueue(async () => {
      await this.refreshHistory();
      const meta = this.store.data.sessions.find((s) => s.id === id);
      if (!meta) throw new Error('Piko conversation not found.');
      const live = this.live.get(id);
      if (live?.status === 'live') {
        if (live.tabId !== null && live.tabId !== tabId)
          throw new Error('This terminal belongs to another Chrome tab. Open it there.');
        live.idle.touch();
        return meta;
      }
      const project = this.store.project(meta.projectId),
        details = await this.history.describe(meta, project);
      if (!details.canResume) throw new Error(details.resumeUnavailableReason);
      return this.launch(
        { provider: meta.provider, projectId: meta.projectId, cols, rows, tabId },
        meta,
      );
    });
  }
  async launch({ provider, projectId, cols, rows, tabId }:Launch, existing:Meta|null = null) {
    if (this.disposed) throw new Error('Piko is shutting down.');
    if (!['claude', 'codex'].includes(provider)) throw new Error('Choose Claude or Codex.');
    if ([...this.live.values()].filter((s) => s.status === 'live').length >= 12)
      throw new Error('Close a terminal before opening another (12 active sessions maximum).');
    const project = this.store.project(projectId);
    const executable = await findCLI(provider, this.store.data.settings[provider==='claude'?'claudePath':'codexPath']);
    const skills = await this.skills.snapshot(project);
    const id = existing?.id || randomUUID(),
      dimensions = size(cols, rows),
      token = randomBytes(32).toString('hex');
    const title = existing?.title || `${provider} · ${project.name}`;
    const identity:Identity =
      existing ||
      (provider === 'claude'
        ? { nativeSessionId: id }
        : await this.createCodexImpl({ executable, projectPath: project.path, title }));
    if (this.disposed) throw new Error('Piko is shutting down.');
    if (!isSessionId(identity.nativeSessionId))
      throw new Error('The native conversation ID is invalid.');
    const now = new Date().toISOString();
    const meta:Meta = existing || {
      id,
      provider,
      projectId,
      title,
      createdAt: now,
      status:'exited',
      nativeSessionId: identity.nativeSessionId,
      ...(identity.nativeHistoryPath ? { nativeHistoryPath: identity.nativeHistoryPath } : {}),
      ...(identity.nativeInitialTitle ? { nativeInitialTitle: identity.nativeInitialTitle } : {}),
    };
    // Persist the exact identity before spawning. A failed launch can be retried
    // from History without allocating or guessing a different conversation.
    if (!existing) {
      meta.status = 'exited';
      this.store.data.sessions.push(meta);
      await this.store.save();
    }
    const activity = new NativeActivity({
      provider,
      id: identity.nativeSessionId,
      path: await this.history.activityPath?.(meta, project),
      onProgress: () => this.live.get(id)?.idle.touch(),
      onChange: (state) => {
        const live = this.live.get(id);
        if (live && live.activity === activity) {
          if (state.canInterrupt) live.used = true;
          live.idle.touch();
          this.emit('activity', id, state);
        }
      },
    });
    await activity.initialize();
    const screen = new headless.Terminal({
      ...dimensions,
      scrollback: 5000,
      allowProposedApi: true,
    });
    const serialize = new ScreenSnapshot(screen);
    let term;
    try {
      const program = invocation(executable, launchArguments(provider, {
          id,
          mcpPath: this.mcpPath,
          nativeSessionId: identity.nativeSessionId,
          resume: !!existing || provider === 'codex',
          projectPath: project.path,
          instructions: pikoInstructions(skills),
          codexNoDaemon: provider === 'codex' && await supportsCodexNoDaemon(executable),
        }));
      term = this.spawnImpl(program.file, program.args,
        {
          ...dimensions,
          cwd: project.path,
          name: 'xterm-256color',
          // The bundled Windows console can close a PTY without racing a helper that reattaches to it.
          useConptyDll: process.platform === 'win32',
          env: {
            ...cliEnvironment(),
            PIKO_NEXT_CONNECTION: this.connectionPath,
            PIKO_NEXT_TOKEN: token,
          },
        },
      );
    } catch (error) {
      activity.close();
      screen.dispose();
      this.emit('change');
      throw error;
    }
    const previous = this.live.get(id);
    if (previous) await previous.write;
    Object.assign(meta, {
      status: 'live',
      startedAt: now,
      updatedAt: now,
      pikoSkillIds: skills.map((skill) => skill.id),
    });
    delete meta.exitCode;
    const s:Live = {
      ...meta,
      meta,
      used: !!existing,
      closing: false,
      idle: new DetachedIdle(async () => {
        await activity.poll();
        if (this.live.get(id) !== s || s.status !== 'live' || activity.state.canInterrupt ||
          activity.cleanupProtected || activity.fragment.length || !activity.path) return false;
        return !s.used && !activity.lastStarted;
      }, () => closeTerminal(s)),
      skills,
      term,
      screen,
      serialize,
      token,
      activity,
      tabId: typeof tabId==='number' && Number.isInteger(tabId) ? tabId : null,
      write: Promise.resolve(),
    };
    this.live.set(id, s);
    s.idle.touch();
    activity.start();
    term.onData((data) => {
      s.idle.touch();
      // Serialize screen updates to establish an exact snapshot/live boundary.
      s.write = s.write.then(
        () =>
          new Promise<void>((resolve) =>
            screen.write(data, () => {
              this.emit('output', id, data);
              resolve();
            }),
          ),
      );
    });
    term.onExit(({ exitCode, signal }) => {
      if (this.live.get(id) !== s) return;
      s.status = meta.status = 'exited';
      s.idle.dispose();
      meta.exitCode = exitCode;
      activity.close();
      meta.updatedAt = new Date().toISOString();
      s.write.then(() => {
        if (this.live.get(id) === s) {
          this.live.delete(id);
          this.emit('exit', id, { exitCode, signal });
          s.screen.dispose();
        }
      });
      this.store.save().catch((e) => this.emit('error', e));
      this.emit('change');
    });
    await this.store.save();
    this.emit('change');
    return meta;
  }
  async refreshHistory(scope:'all'|'live'='all'):Promise<Meta[]> {
    if (this.refreshing) {
      if (scope === 'live' || this.refreshingAll) return this.refreshing;
      await this.refreshing;
      return this.refreshHistory(scope);
    }
    this.refreshingAll = scope === 'all';
    const rows = scope === 'all' ? this.store.data.sessions : [...this.live.values()]
      .filter(s => s.status === 'live').map(s => s.meta);
    this.refreshing = (async () => {
      let changed = false;
      for (const meta of rows) {
        const project = this.store.data.projects.find((p) => p.id === meta.projectId);
        // Older new Claude terminals already used --session-id=<Piko id>.
        // Recover only if that exact file exists and confirms that same UUID.
        // Old generic resume rows and Codex rows are never guessed from cwd/time.
        if (
          project &&
          meta.provider === 'claude' &&
          !meta.nativeSessionId &&
          isSessionId(meta.id)
        ) {
          const recovered = await this.history.describe(
            { ...meta, nativeSessionId: meta.id },
            project,
          );
          if (recovered.canResume) {
            meta.nativeSessionId = meta.id;
            changed = true;
          }
        }
        const details = project
          ? await this.history.describe(meta, project)
          : {
              canResume: false,
              resumeUnavailableReason: 'Add this project again before resuming its conversation.',
            };
        for (const key of [
          'title',
          'updatedAt',
          'nativeHistoryPath',
          'canResume',
          'resumeUnavailableReason',
        ] as const) {
          const next = details[key];
          if (next === undefined && key !== 'resumeUnavailableReason') continue;
          if (meta[key] !== next) {
            if (next === undefined) delete meta[key];
            else Object.assign(meta,{[key]:next});
            changed = true;
          }
        }
      }
      if (changed) {
        await this.store.save();
        this.emit('change');
      }
      return this.store.data.sessions;
    })();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = null;
    }
  }
  get(id:string) {
    const s = this.live.get(id);
    if (!s)
      throw new Error(
        'Terminal is no longer running. Reopen its saved conversation from Piko History.',
      );
    return s;
  }
  input(id:string, data:unknown) {
    const s = this.get(id);
    if (s.status !== 'live') throw new Error('Terminal exited.');
    if (typeof data !== 'string' || data.length > 256000) throw new Error('Input too large.');
    // Early native Escape can restore a draft without writing a turn-duration
    // event. Clear our affordance on that direct key too; arrow/CSI sequences
    // and bracketed pastes must not be mistaken for a cancel key.
    if (data === '\x1b' || data === '\x03') s.activity.interrupted();
    // xterm sends native focus/blur reports through onData too. Every other
    // nonempty input (including paste, IME and control keys) may be user work.
    if (data && data !== '\x1b[I' && data !== '\x1b[O') s.used = true;
    s.idle.touch();
    s.term.write(data);
  }
  resize(id:string, cols:number, rows:number) {
    const s = this.get(id),
      d = size(cols, rows);
    if (s.screen.cols === d.cols && s.screen.rows === d.rows) return;
    if (s.status === 'live') s.term.resize(d.cols, d.rows);
    s.screen.resize(d.cols, d.rows);
  }
  async snapshot(id:string, deliver:(data:string,status:Meta['status'],activity:NativeActivity['state'])=>void) {
    const s = this.get(id);
    await s.activity.poll();
    // Queue capture with writes; caller attaches its output listener synchronously inside deliver.
    if (this.live.get(id) !== s || s.status !== 'live') throw new Error('Terminal exited.');
    await (s.write = s.write.then(() =>
      deliver(s.serialize.serialize({ scrollback: 5000 }), s.status, s.activity.state),
    ));
  }
  async interrupt(id:string, activityId:unknown) {
    const s = this.live.get(id);
    if (!s || s.status !== 'live') return false;
    await s.activity.poll();
    if (
      this.live.get(id) !== s ||
      s.status !== 'live' ||
      !Number.isSafeInteger(activityId) ||
      activityId !== s.activity.state.activityId ||
      !s.activity.state.canInterrupt
    )
      return false;
    // Escape is the native cancel-current-work key, not Ctrl+C (which can
    // terminate an idle CLI). Consume the activity before writing, atomically,
    // so duplicate/stale clicks cannot affect a later response or an idle draft.
    s.activity.interrupted();
    s.term.write('\x1b');
    return true;
  }
  close(id:string) {
    closeTerminal(this.get(id));
  }
  command(id:string, action:string) {
    if (action === 'resume')
      throw new Error('Use Piko History to reopen a specific Piko conversation.');
    const s = this.get(id),
      command = Object.entries(nativeCommands[s.provider]).find(([name])=>name===action)?.[1];
    if (!command)
      throw new Error(
        'Codex Remote Control requires its shared daemon. This isolated terminal does not advertise a remote connection. Use native Codex Remote Control separately for now.',
      );
    // Do not send Enter automatically: a user's existing draft must never be submitted.
    this.input(id, paste(command));
    return {
      message: `${command} inserted. Press Enter in an empty, idle prompt to open the native menu.`,
    };
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.historyTimer);
    for (const s of this.live.values()) {
      s.idle.dispose();
      s.activity.close();
      closeTerminal(s);
      s.write.then(() => s.screen.dispose());
    }
    this.live.clear();
  }
}
