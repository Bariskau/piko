import { constants } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {z} from 'zod';
import type {Dirent} from 'node:fs';
const selectionSchema=z.looseObject({
  id:z.string(),kind:z.enum(['pick','grid','region','shot','bug']),createdAt:z.string().optional(),
  details:z.unknown().optional(),label:z.string().optional(),reference:z.string().optional(),
  image:z.object({mimeType:z.string(),data:z.string()}).optional(),
});
const indexSchema=z.object({version:z.literal(1),next:z.number().int().positive(),entries:z.record(z.string(),z.string())});
type Selection=z.output<typeof selectionSchema>;
type Index=z.output<typeof indexSchema>;
function isMissingFile(error:unknown){return error instanceof Error && 'code' in error && error.code==='ENOENT';}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE = /^\[(SS|Element|Region|Map|Bug):([1-9][0-9]*)\]$/;
const PREFIX = { shot: 'SS', pick: 'Element', region: 'Region', grid: 'Map', bug: 'Bug' };
const readJson = async (path:string):Promise<unknown> =>
  JSON.parse(
    await readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }),
  );

function serial(reference:unknown) {
  const match = typeof reference === 'string' && REFERENCE.exec(reference);
  const number = match ? Number(match[2]) : NaN;
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error('Invalid Piko attachment reference.');
  return number;
}

// MCP and direct RPC share validation, including conflicting identifiers. UUID URIs remain
// supported for older prompts; short references resolve only inside the calling conversation.
export function selectionSelectors(args:unknown) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some((key) => !['id', 'uri', 'reference'].includes(key))
  )
    throw new Error('Pass a selection id, uri or reference.');
  const selectors = [];
  if ('id' in args && Object.hasOwn(args, 'id')) {
    if (typeof args.id !== 'string' || !UUID.test(args.id))
      throw new Error('Invalid selection UUID.');
    selectors.push(args.id.toLowerCase());
  }
  if ('uri' in args && Object.hasOwn(args, 'uri')) {
    const id =
      typeof args.uri === 'string' && args.uri.startsWith('piko://selection/')
        ? args.uri.slice('piko://selection/'.length)
        : '';
    if (!UUID.test(id)) throw new Error('Invalid Piko selection URI.');
    selectors.push(id.toLowerCase());
  }
  if ('reference' in args && Object.hasOwn(args, 'reference')) {
    serial(args.reference);
    if(typeof args.reference==='string') selectors.push(args.reference);
  }
  if (!selectors.length) throw new Error('Pass a selection id, uri or reference.');
  return [...new Set(selectors)];
}

// Immutable snapshot files plus an atomic, conversation-local reference index. Index entries
// are never removed or reused, even if a snapshot disappears. Legacy files gain a sidecar
// mapping, not rewritten contents. The single Piko service serializes operations per session.
export class SelectionStore {
  storage:string;
  pending=new Map<string,Promise<unknown>>();
  constructor(storage:string) {
    this.storage = storage;
  }
  directory(session:string) {
    if (typeof session !== 'string' || !UUID.test(session)) throw new Error('Invalid session.');
    return join(this.storage, 'selections', session.toLowerCase());
  }
  enqueue<T>(session:string, work:(folder:string)=>Promise<T>) {
    const folder = this.directory(session);
    const previous = this.pending.get(folder) || Promise.resolve();
    const operation = previous.catch(() => {}).then(() => work(folder));
    this.pending.set(folder, operation);
    const release = () => {
      if (this.pending.get(folder) === operation) this.pending.delete(folder);
    };
    operation.then(release, release);
    return operation;
  }
  async record(folder:string, id:string) {
    const value = selectionSchema.parse(await readJson(join(folder, id + '.json')));
    if (value?.id !== id || !Object.hasOwn(PREFIX, value.kind))
      throw new Error('Invalid stored Piko selection.');
    return value;
  }
  async writeIndex(folder:string, index:Index) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temp = join(folder, randomUUID() + '.tmp');
    await writeFile(temp, JSON.stringify(index), { flag: 'wx', mode: 0o600 });
    await rename(temp, join(folder, 'references.json'));
  }
  async index(folder:string) {
    let index:Index;
    try {
      const parsed=indexSchema.safeParse(await readJson(join(folder, 'references.json')));
      if (!parsed.success) throw Error('Invalid Piko attachment index.');
      index = parsed.data;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      index = { version: 1, next: 1, entries: {} };
    }
    if (
      index?.version !== 1 ||
      !Number.isSafeInteger(index.next) ||
      index.next < 1 ||
      !index.entries ||
      typeof index.entries !== 'object' ||
      Array.isArray(index.entries)
    )
      throw new Error('Invalid Piko attachment index.');
    const used = new Set();
    for (const [id, reference] of Object.entries(index.entries)) {
      if (!UUID.test(id) || id !== id.toLowerCase())
        throw new Error('Invalid indexed selection UUID.');
      const number = serial(reference);
      if (number >= index.next || used.has(number))
        throw new Error('Conflicting Piko attachment references.');
      used.add(number);
    }
    let files:Dirent[];
    try {
      files = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      files = [];
    }
    const ids = files
      .filter(
        (file) => file.isFile() && file.name.endsWith('.json') && UUID.test(file.name.slice(0, -5)),
      )
      .map((file) => file.name.slice(0, -5));
    const missing = await Promise.all(
      ids.filter((id) => !Object.hasOwn(index.entries, id)).map((id) => this.record(folder, id)),
    );
    // New snapshots also carry their reference, allowing recovery of a missing index without
    // renumbering them. Conflicts or malformed metadata fail rather than silently reassign.
    for (const item of missing) {
      if (item.reference === undefined) continue;
      const number = serial(item.reference);
      if (
        !item.reference.startsWith('[' + PREFIX[item.kind] + ':') ||
        used.has(number) ||
        !Number.isSafeInteger(number + 1)
      )
        throw new Error('Conflicting Piko attachment references.');
      used.add(number);
      index.entries[item.id] = item.reference;
      index.next = Math.max(index.next, number + 1);
    }
    const legacy = missing
      .filter((item) => item.reference === undefined)
      .sort(
        (a, b) =>
          String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id),
      );
    for (const item of legacy) index.entries[item.id] = this.allocate(index, item.kind);
    if (missing.length) await this.writeIndex(folder, index);
    return { index, ids };
  }
  allocate(index:Index, kind:Selection['kind']) {
    if (!Object.hasOwn(PREFIX, kind) || !Number.isSafeInteger(index.next + 1))
      throw new Error('Cannot allocate Piko attachment reference.');
    return `[${PREFIX[kind]}:${index.next++}]`;
  }
  attach(record:Selection, index:Index) {
    const reference = index.entries[record.id];
    if (
      !reference ||
      !reference.startsWith('[' + PREFIX[record.kind] + ':') ||
      (record.reference !== undefined && record.reference !== reference)
    )
      throw new Error('Stored Piko attachment reference does not match its snapshot.');
    return { ...record, reference };
  }
  save(session:string, selection:Selection) {
    return this.enqueue(session, async (folder) => {
      if (
        typeof selection?.id !== 'string' ||
        !UUID.test(selection.id) ||
        selection.id !== selection.id.toLowerCase() ||
        !Object.hasOwn(PREFIX, selection.kind)
      )
        throw new Error('Invalid selection.');
      const { index } = await this.index(folder);
      if (Object.hasOwn(index.entries, selection.id)) throw new Error('Selection already exists.');
      const reference = this.allocate(index, selection.kind);
      index.entries[selection.id] = reference;
      // Reserve before publishing the snapshot. A failed write may leave a gap, never a reused id.
      await this.writeIndex(folder, index);
      const saved = selectionSchema.parse({ ...selection, reference });
      await writeFile(join(folder, saved.id + '.json'), JSON.stringify(saved), {
        flag: 'wx',
        mode: 0o600,
      });
      return saved;
    });
  }
  list(session:string) {
    return this.enqueue(session, async (folder) => {
      const { index, ids } = await this.index(folder);
      return Promise.all(ids.map(async (id) => this.attach(await this.record(folder, id), index)));
    });
  }
  async get(session:string, selector:string) {
    const id = typeof selector === 'string' && UUID.test(selector) ? selector.toLowerCase() : null;
    if (!id) serial(selector);
    return this.enqueue(session, async (folder) => {
      const { index, ids } = await this.index(folder);
      const target =
        id || Object.keys(index.entries).find((key) => index.entries[key] === selector);
      if (!target || !ids.includes(target))
        throw new Error('Piko attachment not found in this conversation.');
      return this.attach(await this.record(folder, target), index);
    });
  }
}
