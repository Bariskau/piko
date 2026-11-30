import { stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const execute = promisify(execFile);
const retry = 'Drop the items again from Finder, or use + file to choose files or folders.';
type NativeItem = { name:string; kind:'file'|'directory'; path:string };
interface NativeDrag { changeCount:number; mouseDown?:boolean; paths?:string[] }
type ReadDrag = (mode:'capture'|'status') => Promise<NativeDrag>;
interface Capture { id:string; tabId:number; epoch?:string; items:NativeItem[]; expires:number; changeCount:number }
export async function validatePaths(paths: unknown): Promise<NativeItem[]> {
  if (!Array.isArray(paths) || paths.length > 20)
    throw new Error('Choose up to 20 files or folders.');
  return Promise.all(
    paths.map(async (path) => {
      if (
        typeof path !== 'string' ||
        !isAbsolute(path) ||
        path.length > 4096 ||
        /[\x00-\x1f\x7f]/.test(path)
      )
        throw new Error('Invalid file or folder path.');
      const info = await stat(path);
      if (!info.isFile() && !info.isDirectory())
        throw new Error('Choose regular files or folders.');
      return { path, name: basename(path), kind: info.isDirectory() ? 'directory' : 'file' };
    }),
  );
}
async function readNativeDrag(mode: 'capture'|'status'): Promise<NativeDrag> {
  if (process.platform !== 'darwin')
    throw new Error('Original Finder drag paths require macOS.');
  const script = fileURLToPath(new URL('../native/macos-files.js', import.meta.url));
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', script, mode], { timeout: 3000, maxBuffer: 200000 });
  const result = JSON.parse(stdout);
  if (!result || !Number.isInteger(result.changeCount) || typeof result.mouseDown !== 'boolean' ||
      !Array.isArray(result.paths) || !result.paths.every((path: unknown) => typeof path === 'string'))
    throw new Error('Invalid Finder drag response.');
  return result;
}

// A physical drag yields one short-lived opaque ticket for one terminal and tab.
// No paths are disclosed to the browser until a matching top-level drop occurs.
export class FileDrags {
  read: ReadDrag;
  now: () => number;
  pending: Map<string,Capture>;
  generations: Map<string,number>;
  constructor({ read = readNativeDrag, now = Date.now }: {read?:ReadDrag;now?:()=>number} = {}) {
    this.read = read;
    this.now = now;
    this.pending = new Map();
    this.generations = new Map();
  }
  prune() {
    for (const [id, item] of this.pending) if (item.expires <= this.now()) this.pending.delete(id);
  }
  async prepare(id: string, tabId: number, epoch?: string) {
    this.prune();
    const generation = (this.generations.get(id) || 0) + 1;
    this.generations.set(id, generation);
    for (const [token, item] of this.pending) if (item.id === id) this.pending.delete(token);
    const snapshot = await this.read('capture');
    if (!snapshot?.mouseDown || !Number.isInteger(snapshot.changeCount) || !snapshot.paths?.length)
      throw new Error('Original paths are unavailable for this drag. ' + retry);
    const items = await validatePaths(snapshot.paths);
    if (this.generations.get(id) !== generation)
      throw new Error('A newer drag replaced this one. ' + retry);
    if (this.pending.size >= 64) throw new Error('Too many pending drags. ' + retry);
    const dragToken = randomUUID();
    this.pending.set(dragToken, {
      id,
      tabId,
      epoch,
      items,
      changeCount: snapshot.changeCount,
      expires: this.now() + 60000,
    });
    return { dragToken };
  }
  async consume(id: string, tabId: number, dragToken: string, items: unknown, epoch?: string) {
    this.prune();
    const capture = this.pending.get(dragToken);
    if (!capture || capture.id !== id || capture.tabId !== tabId || capture.epoch !== epoch)
      throw new Error('The file drag expired or belongs to another terminal. ' + retry);
    this.pending.delete(dragToken); // Single-use even when verification fails.
    if (
      !Array.isArray(items) ||
      items.length !== capture.items.length ||
      items.some(
        (item) =>
          !item || typeof item.name !== 'string' || !['file', 'directory'].includes(item.kind),
      )
    )
      throw new Error('The dropped items do not match the native drag. ' + retry);
    const key = (item: Pick<NativeItem,'name'|'kind'>) => JSON.stringify([item.name.normalize('NFC'), item.kind]);
    const expected = capture.items.map(key).sort(),
      actual = items.map(key).sort();
    if (expected.some((value, i) => value !== actual[i]))
      throw new Error('The dropped items do not match the native drag. ' + retry);
    const current = await this.read('status');
    if (current?.changeCount !== capture.changeCount || capture.expires <= this.now())
      throw new Error('The native drag changed before the drop. ' + retry);
    const paths = capture.items.map((item) => item.path);
    const checked = await validatePaths(paths);
    if (checked.some((item, i) => key(item) !== key(capture.items[i])))
      throw new Error('A dropped item changed before insertion. ' + retry);
    return paths;
  }
  close() {
    this.pending.clear();
    this.generations.clear();
  }
}
