import { mkdir, readFile, writeFile, rename, realpath, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultStorage } from './storage-path.ts';
import { stateSchema, type StoredProject, type StoredState } from './state-schema.ts';
export { defaultStorage };
export class Store {
  directory: string;
  data: StoredState;
  pending: Promise<void>;
  constructor(directory = defaultStorage) {
    this.directory = directory;
    this.data = { settings: { defaultProvider: 'claude' }, projects: [], sessions: [] };
    this.pending = Promise.resolve();
  }
  async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try {
      const raw: unknown = JSON.parse(await readFile(join(this.directory, 'state.json'), 'utf8'));
      this.data = stateSchema.parse(raw);
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && e.code === 'ENOENT')) throw e;
    }
    for (const session of this.data.sessions) session.status = 'exited';
    return this;
  }
  save() {
    const contents = JSON.stringify(this.data, null, 2);
    const next = this.pending
      .catch(() => {})
      .then(async () => {
        const temp = join(this.directory, randomUUID() + '.tmp');
        await writeFile(temp, contents, { mode: 0o600 });
        await rename(temp, join(this.directory, 'state.json'));
      });
    this.pending = next;
    return next;
  }
  async addProject(path: string, extra: Partial<Pick<StoredProject, 'kind'|'workspaceId'|'owner'|'name'>> = {}) {
    path = await realpath(path);
    if (!(await stat(path)).isDirectory()) throw new Error('Choose a directory.');
    let project = this.data.projects.find((p) => p.path === path);
    if (!project) {
      project = { id: randomUUID(), name: basename(path), path, kind: 'project', ...extra };
      this.data.projects.push(project);
      await this.save();
    }
    return project;
  }
  project(id: string) {
    const p = this.data.projects.find((p) => p.id === id);
    if (!p) throw new Error('Project not found.');
    return p;
  }
}
