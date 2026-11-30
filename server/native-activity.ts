import { open } from 'node:fs/promises';
import { randomInt } from 'node:crypto';
interface Activity { canInterrupt: boolean; activityId: number }
interface ActivityOptions {
  provider: 'claude'|'codex'; id: string; path?: string | null;
  onChange?: (state: Activity) => void; interval?: number;
  onProgress?: () => void;
}
interface TranscriptEvent {
  type?: string; timestamp?: string; uuid?: string; sessionId?: string;
  subtype?: string; isMeta?: boolean; isSidechain?: boolean;
  payload?: {id?: string; type?: string; turn_id?: string};
  message?: {content?: string | {type?: string; text?: string}[]};
}

// Observe only the exact native conversation owned by this PTY. Terminal output
// is not a lifecycle signal: both CLIs hide their spinner while streaming text.
// Never infer activity from Enter, output frequency, assistant stop_reason,
// child-agent progress, or old records replayed on resume.
export class NativeActivity {
  provider: ActivityOptions['provider'];
  id: string;
  path?: string | null;
  onChange: (state: Activity) => void;
  interval: number;
  state: Activity;
  offset: number;
  fragment: Buffer;
  identity: string | null;
  closed: boolean;
  valid: boolean;
  pending: Promise<void>;
  turn: string | null;
  lastStarted: string | null;
  cancelledAt: number;
  timer?: NodeJS.Timeout;
  // Unknown transcript activity can be automation, even with no keyboard input.
  cleanupProtected = false;
  readonly onProgress: () => void;
  constructor({ provider, id, path, onChange = () => {}, onProgress = () => {}, interval = 150 }: ActivityOptions) {
    this.onProgress = onProgress;
    this.provider = provider;
    this.id = id;
    this.path = path;
    this.onChange = onChange;
    this.interval = interval;
    this.state = { canInterrupt: false, activityId: randomInt(1, 2 ** 40) };
    this.offset = 0;
    this.fragment = Buffer.alloc(0);
    this.identity = null;
    this.closed = false;
    this.valid = provider === 'claude';
    this.pending = Promise.resolve();
    this.turn = null;
    this.lastStarted = null;
    this.cancelledAt = 0;
  }
  async initialize() {
    if (!this.path) return;
    let file;
    try {
      file = await open(this.path, 'r');
      const info = await file.stat();
      if (!info.isFile()) {
        this.path = null;
        return;
      }
      this.identity = info.dev + ':' + info.ino;
      this.offset = info.size;
      if (this.provider === 'codex') {
        const bytes = Buffer.alloc(Math.min(info.size, 65536));
        await file.read(bytes, 0, bytes.length, 0);
        const first = JSON.parse(bytes.toString().split('\n')[0]);
        this.valid = first.type === 'session_meta' && first.payload?.id === this.id;
        if (!this.valid) this.path = null;
        const end = bytes.indexOf(10);
        if (info.size > bytes.length || (end >= 0 && end + 1 < info.size)) this.cleanupProtected = true;
      } else if (info.size) this.cleanupProtected = true;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.path = null;
    } finally {
      await file?.close();
    }
  }
  start() {
    if (this.path) {
      this.timer = setInterval(() => this.poll(), this.interval);
      this.timer.unref();
    }
  }
  publish(active: boolean, turn: string | null = null) {
    if (this.closed) return;
    const fresh = active && turn !== this.turn;
    if (fresh) this.state.activityId++;
    this.turn = active ? turn : null;
    if (this.state.canInterrupt !== active || fresh) {
      this.state = { canInterrupt: active, activityId: this.state.activityId };
      this.onChange(this.state);
    }
  }
  begin(turn: string, record: TranscriptEvent) {
    const timestamp = Date.parse(record.timestamp ?? '');
    if (
      turn === this.lastStarted ||
      (this.cancelledAt && Number.isFinite(timestamp) && timestamp <= this.cancelledAt)
    )
      return;
    this.lastStarted = turn;
    this.publish(true, turn);
  }
  consume(record: TranscriptEvent) {
    if (!(this.provider === 'codex' && record.type === 'session_meta' && record.payload?.id === this.id))
      this.cleanupProtected = true;
    if (this.provider === 'codex') {
      if (record.type === 'session_meta') {
        this.valid = record.payload?.id === this.id;
        return;
      }
      if (!this.valid || record.type !== 'event_msg') return;
      const p = record.payload;
      if (p?.type === 'task_started' && typeof p.turn_id === 'string' && p.turn_id)
        this.begin(p.turn_id, record);
      else if (p && ['task_complete', 'turn_aborted'].includes(p.type ?? '') && p.turn_id === this.turn)
        this.publish(false);
      return;
    }
    if (record.sessionId !== this.id || record.isSidechain) return;
    if (record.type === 'system' && record.subtype === 'turn_duration') {
      this.publish(false);
      return;
    }
    if (record.type !== 'user' || record.isMeta) return;
    const content = record.message?.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((c) => c.type === 'text')
              .map((c) => c.text || '')
              .join('\n')
          : '';
    if (/^\[Request interrupted by user/.test(text)) {
      this.publish(false);
      return;
    }
    // Tool results and slash-command bookkeeping are not new model turns.
    if (
      !text ||
      /^<(?:local-command|command-name|task-notification)/.test(text) ||
      (Array.isArray(content) && content.some((c) => c.type === 'tool_result'))
    )
      return;
    if (typeof record.uuid === 'string' && record.uuid) this.begin(record.uuid, record);
  }
  poll() {
    // Interrupt requests queue a fresh read after any in-flight poll, so a
    // completion already written to disk cannot be mistaken for active work.
    this.pending = this.pending
      .then(() => this.read())
      .catch(() => {
        this.cleanupProtected = true;
        this.publish(false);
      });
    return this.pending;
  }
  async read() {
    if (this.closed || !this.path) return;
    let file;
    try {
      file = await open(this.path, 'r');
      const info = await file.stat(),
        identity = info.dev + ':' + info.ino;
      if (!info.isFile()) throw new Error('Not a regular transcript');
      if (
        (this.identity && identity !== this.identity) ||
        info.size < this.offset ||
        info.size - this.offset > 4 * 1024 * 1024
      ) {
        this.cleanupProtected = true;
        this.identity = identity;
        this.offset = info.size;
        this.fragment = Buffer.alloc(0);
        if (this.provider === 'codex') this.valid = false;
        this.publish(false);
        return;
      }
      this.identity = identity;
      if (info.size === this.offset) return;
      this.onProgress();
      const bytes = Buffer.alloc(info.size - this.offset),
        { bytesRead } = await file.read(bytes, 0, bytes.length, this.offset);
      this.offset += bytesRead;
      const input = Buffer.concat([this.fragment, bytes.subarray(0, bytesRead)]);
      let start = 0,
        end;
      while ((end = input.indexOf(10, start)) !== -1) {
        if (this.closed) return;
        try {
          this.consume(JSON.parse(input.subarray(start, end).toString('utf8')));
        } catch {
          this.cleanupProtected = true;
          this.publish(false);
        }
        start = end + 1;
      }
      this.fragment = input.subarray(start);
      if (this.fragment.length > 2 * 1024 * 1024) {
        this.cleanupProtected = true;
        this.fragment = Buffer.alloc(0);
        this.publish(false);
      }
    } catch (error) {
      if (this.identity || !(error instanceof Error && 'code' in error && error.code === 'ENOENT')) this.cleanupProtected = true;
      this.publish(false);
    } finally {
      await file?.close();
    }
  }
  interrupted() {
    this.cleanupProtected = true;
    this.cancelledAt = Date.now();
    this.publish(false);
  }
  close() {
    this.publish(false);
    this.closed = true;
    clearInterval(this.timer);
    this.fragment = Buffer.alloc(0);
  }
}
