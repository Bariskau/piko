import { invocation } from './platform.ts';
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { createReadStream, type Stats } from 'node:fs';
import { z } from 'zod';
import { createInterface } from 'node:readline';
import { open, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { cliEnvironment } from './cli.ts';
import { version } from './meta.ts';

export const isSessionId = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

interface AllocatorProcess extends Pick<ChildProcessWithoutNullStreams, 'stdin' | 'stdout' | 'stderr' | 'kill'> {
  once(event: 'error', listener: (error: Error) => void): void;
  once(event: 'exit', listener: () => void): void;
}
type SpawnAllocator = (file: string, args: string[], options: SpawnOptionsWithoutStdio) => AllocatorProcess;

// Allocate an exact native identity before opening the native TUI. No turn is
// started and no model request is sent. Never infer ownership from cwd/time or
// read/import the user's global session list.
export async function createCodexConversation({
  executable,
  projectPath,
  title = 'Piko conversation',
  spawnImpl = spawn,
  timeoutMs = 25000,
}: {executable:string; projectPath:string; title?:string; spawnImpl?:SpawnAllocator; timeoutMs?:number}) {
  const command = invocation(executable, ['app-server', '--listen', 'stdio://']);
  const child = spawnImpl(command.file, command.args, {
    cwd: projectPath,
    env: cliEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map<number,{resolve:(result:unknown)=>void; reject:(error:Error)=>void}>();
  let nextId = 0,
    finished = false,
    bytes = 0;
  const fail = (error: Error) => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const lines = createInterface({ input: child.stdout });
  child.stderr.resume(); // Provider logs may contain private data; don't relay them.
  child.once('error', fail);
  child.once('exit', () => {
    finished = true;
    fail(new Error('Codex closed before its conversation could be saved.'));
  });
  lines.on('line', (line) => {
    bytes += Buffer.byteLength(line);
    if (bytes > 8 * 1024 * 1024) {
      fail(new Error('Codex initialization response is too large.'));
      child.kill();
      return;
    }
    let message;
    try {
      message = rpcMessage.parse(JSON.parse(line));
    } catch {
      return;
    }
    const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined;
    if (!message.method && waiting && typeof message.id === 'number') {
      pending.delete(message.id);
      message.error
        ? waiting.reject(new Error(message.error.message || 'Codex initialization failed.'))
        : waiting.resolve(message.result);
    } else if (message.method && message.id != null)
      child.stdin.write(
        JSON.stringify({
          id: message.id,
          error: { code: -32601, message: 'Only conversation initialization is supported.' },
        }) + '\n',
      );
  });
  const request = (method:string, params:Record<string,unknown>) =>
    new Promise<unknown>((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n', (error) => {
        if (error) {
          pending.delete(id);
          reject(error);
        }
      });
    });
  const deadline = setTimeout(() => {
    fail(
      new Error(
        'Codex conversation initialization timed out. Try again after checking the native CLI.',
      ),
    );
    child.kill();
  }, timeoutMs);
  try {
    await request('initialize', { clientInfo: { name: 'piko', title: 'Piko', version } });
    child.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
    const created = threadResponse.safeParse(await request('thread/start', { cwd: projectPath }));
    if (!created.success || !isSessionId(created.data.thread.id))
      throw new Error('Codex did not return a valid conversation ID. Update the native Codex CLI.');
    const {thread} = created.data;
    // Empty threads are lazy-persisted. Naming this newly created thread saves
    // its native history without fabricating a user turn or model response.
    await request('thread/name/set', { threadId: thread.id, name: title });
    return {
      nativeSessionId: thread.id,
      nativeInitialTitle: title,
      ...(typeof thread.path === 'string' && isAbsolute(thread.path)
        ? { nativeHistoryPath: thread.path }
        : {}),
    };
  } finally {
    clearTimeout(deadline);
    lines.close();
    if (!child.stdin.destroyed) child.stdin.end();
    if (!finished)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill();
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
  }
}

const threadResponse = z.object({thread:z.object({id:z.string(),path:z.string().nullish()})});
const rpcMessage = z.object({id:z.union([z.number(),z.string()]).optional(),method:z.string().optional(),result:z.unknown(),error:z.object({message:z.string().optional()}).nullish()});
const transcript = z.object({
  type:z.string(),payload:z.object({id:z.string().optional()}).optional(),
  sessionId:z.string().optional(),isMeta:z.boolean().optional(),
  message:z.object({content:z.union([z.string(),z.array(z.object({type:z.string(),text:z.string().optional()}))]).optional()}).optional()
});
interface HistoryMeta { provider:string; nativeSessionId?:string; nativeHistoryPath?:string; nativeInitialTitle?:string; updatedAt?:string; createdAt?:string }
export interface HistoryDetails { canResume:boolean; title?:string; updatedAt?:string; nativeHistoryPath?:string; resumeUnavailableReason?:string }
interface Summary {id:string;mtime:number;size:number;dev:number;ino:number;matches:boolean;title:string;customTitle:string;aiTitle:string;titleOffset:number}
function titleText(value:unknown) {
  return typeof value === 'string'
    ? value
        .replace(/[\x00-\x1f\x7f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180)
    : '';
}
async function prefixRecords(path:string) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(2 * 1024 * 1024),
      { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    if (bytesRead === buffer.length) lines.pop();
    return lines.flatMap((line) => {
      try {
        const record = transcript.safeParse(JSON.parse(line));
        return record.success ? [record.data] : [];
      } catch {
        return [];
      }
    });
  } finally {
    await handle.close();
  }
}

// Titles can be appended anywhere in a long transcript, not only in its first/last 2 MB.
// Stream once, retaining only small title records. On append, revisit the final line (which
// may have been incomplete) and the new bytes. Never cache transcript text or edit the file.
async function claudeTitles(path:string, id:string, info:Stats, cached?:Summary) {
  const appended =
    cached?.id === id &&
    Number.isSafeInteger(cached.titleOffset) &&
    cached.dev === info.dev &&
    cached.ino === info.ino &&
    info.size > cached.size;
  const titles = {
    customTitle: appended ? cached.customTitle : '',
    aiTitle: appended ? cached.aiTitle : '',
    titleOffset: appended ? cached.titleOffset : 0,
  };
  if (titles.titleOffset >= info.size) return titles;
  const limit = 64 * 1024;
  let position = titles.titleOffset,
    line = Buffer.alloc(0),
    oversized = false;
  const accept = () => {
    if (oversized || !line.length) return;
    try {
      const record = JSON.parse(line.toString('utf8'));
      if (record?.sessionId !== id) return;
      const key =
        record.type === 'custom-title'
          ? 'customTitle'
          : record.type === 'ai-title'
            ? 'aiTitle'
            : null;
      const title = key && titleText(record[key]);
      if (title) titles[key] = title;
    } catch {
      // Ignore malformed/incomplete JSONL records, just like the prefix reader.
    }
  };
  for await (const chunk of createReadStream(path, {
    start: position,
    end: info.size - 1,
    highWaterMark: limit,
  })) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start),
        end = newline === -1 ? chunk.length : newline;
      if (!oversized) {
        oversized = line.length + end - start > limit;
        line = oversized ? Buffer.alloc(0) : Buffer.concat([line, chunk.subarray(start, end)]);
      }
      if (newline === -1) break;
      accept();
      line = Buffer.alloc(0);
      oversized = false;
      titles.titleOffset = position + newline + 1;
      start = newline + 1;
    }
    position += chunk.length;
  }
  accept(); // A complete final record is also valid without a trailing newline.
  return titles;
}

export class NativeHistory {
  codexHome:string;
  claudeHome:string;
  cache=new Map<string,Summary>();
  constructor({
    codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
    claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  } = {}) {
    this.codexHome=codexHome;
    this.claudeHome=claudeHome;
  }
  async activityPath(meta:HistoryMeta, project:{path:string}) {
    if (!isSessionId(meta.nativeSessionId)) return null;
    if (meta.provider === 'claude')
      return join(
        this.claudeHome,
        'projects',
        project.path.replace(/[^a-zA-Z0-9]/g, '-'),
        meta.nativeSessionId + '.jsonl',
      );
    return (await this.describe(meta, project)).nativeHistoryPath || null;
  }
  async describe(meta:HistoryMeta, project?:{path:string}):Promise<HistoryDetails> {
    const id = meta.nativeSessionId;
    if (!isSessionId(id))
      return {
        canResume: false,
        resumeUnavailableReason:
          'This older Piko terminal has no saved native conversation ID. Start a new Piko chat; its history will be resumable.',
      };
    let path = meta.nativeHistoryPath,
      title;
    if (meta.provider === 'codex') {
      let db;
      try {
        db = new DatabaseSync(join(this.codexHome, 'state_5.sqlite'), { readOnly: true });
        const row = db
          .prepare(
            'SELECT name, title, first_user_message, rollout_path, archived FROM threads WHERE id = ?',
          )
          .get(id);
        if (row?.archived)
          return {
            canResume: false,
            resumeUnavailableReason: 'This conversation was archived in Codex.',
          };
        if (row) {
          path = typeof row.rollout_path === 'string' ? row.rollout_path : undefined;
          title = titleText(
            row.name && row.name !== meta.nativeInitialTitle
              ? row.name
              : row.first_user_message || row.title,
          );
        }
      } catch {
      } finally {
        db?.close();
      }
    } else if (meta.provider === 'claude' && project) {
      path = join(
        this.claudeHome,
        'projects',
        project.path.replace(/[^a-zA-Z0-9]/g, '-'),
        id + '.jsonl',
      );
    }
    if (typeof path !== 'string' || !isAbsolute(path))
      return {
        canResume: false,
        resumeUnavailableReason:
          'The native conversation has not been saved yet. Send a message before closing this terminal.',
      };
    try {
      const info = await stat(path);
      if (!info.isFile())
        return {
          canResume: false,
          resumeUnavailableReason: 'The native conversation path is not a regular file.',
        };
      const cached = this.cache.get(path);
      let summary =
        cached?.mtime === info.mtimeMs &&
        cached.size === info.size &&
        cached.dev === info.dev &&
        cached.ino === info.ino &&
        cached.id === id
          ? cached
          : null;
      if (!summary) {
        const records = await prefixRecords(path);
        const matches =
          meta.provider === 'codex'
            ? records.some((r) => r.type === 'session_meta' && r.payload?.id === id)
            : records.some((r) => r.sessionId === id);
        const first = records.find(
          (r) =>
            r.type === 'user' &&
            !r.isMeta &&
            r.sessionId === id &&
            (typeof r.message?.content === 'string' ||
              r.message?.content?.some?.(
                (c) =>
                  c.type === 'text' &&
                  !/^<(?:local-command|command-name|task-notification)/.test(c.text || ''),
              )),
        );
        const content = first?.message?.content;
        const firstTitle = titleText(
          typeof content === 'string'
            ? content
            : content
                ?.filter((c) => c.type === 'text')
                .map((c) => c.text)
                .join(' '),
        );
        const titles =
          meta.provider === 'claude' && matches ? await claudeTitles(path, id, info, cached) : {customTitle:'',aiTitle:'',titleOffset:0};
        summary = {
          id,
          mtime: info.mtimeMs,
          size: info.size,
          dev: info.dev,
          ino: info.ino,
          matches,
          ...titles,
          title:
            titles.customTitle || titles.aiTitle || (firstTitle.startsWith('<') ? '' : firstTitle),
        };
        // Keep only a small derived label, never a copy of conversation history.
        this.cache.set(path, summary);
        const oldest = this.cache.keys().next();
        if (this.cache.size > 200 && !oldest.done) this.cache.delete(oldest.value);
      }
      if (!summary.matches)
        return {
          canResume: false,
          resumeUnavailableReason: 'The saved conversation does not match this Piko terminal.',
        };
      if (meta.provider === 'claude') title = summary.title;
      return {
        canResume: true,
        ...(title ? { title } : {}),
        nativeHistoryPath: path,
        ...(info.mtimeMs > (Date.parse(meta.updatedAt || meta.createdAt || '') || 0)
          ? { updatedAt: new Date(info.mtimeMs).toISOString() }
          : {}),
      };
    } catch (error) {
      return {
        canResume: false,
        resumeUnavailableReason:
          error instanceof Error && 'code' in error && error.code === 'ENOENT'
            ? 'The native conversation file is not saved yet or was removed.'
            : 'The native conversation file could not be read.',
      };
    }
  }
}
