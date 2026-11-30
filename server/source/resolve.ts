import { readFile, realpath, stat } from 'node:fs/promises';
import { sep, resolve, isAbsolute, relative } from 'node:path';
import { createHash } from 'node:crypto';
import {z} from 'zod';
const source=z.looseObject({file:z.string().optional(),line:z.number().nullish(),column:z.number().nullish(),projectId:z.string().optional(),contentHash:z.string().optional(),precision:z.string().optional(),localFile:z.string().nullish(),projectRelative:z.string().optional(),resolution:z.string().optional()});
const component=z.looseObject({owners:z.array(z.looseObject({name:z.string().optional(),source:source.nullish()})).optional()});
type Hint=z.output<typeof source>;
type Target=Hint & {exact:boolean;snippet?:string;name?:string};
type Component=z.output<typeof component> & {editTarget?:Target|null;sourceStatus?:string};
async function pathInside(root:string, path:string) {
  try {
    const lexical = relative(root, path);
    if (lexical === '..' || lexical.startsWith('..' + sep) || isAbsolute(lexical)) return false;
    const rel = relative(await realpath(root), await realpath(path));
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  } catch {
    return false;
  }
}
export async function resolveSourceHints(root:string, raw:unknown) {
  const result:Component=component.parse(raw);
  root = await realpath(root);
  const hash = (value:string) => createHash('sha256').update(value).digest('hex').slice(0, 20);
  const identity = hash(root);
  delete result.editTarget;
  let foreignMarker = false,
    matchedMarker = false;
  for (const owner of result.owners || []) {
    if (!owner.source || typeof owner.source !== 'object') continue;
    owner.source.localFile = null;
    delete owner.source.projectRelative;
    owner.source.resolution = 'unresolved';
    if (owner.source.projectId && owner.source.projectId !== identity) {
      owner.source.resolution = 'different-project';
      foreignMarker = true;
      continue;
    }
    const hint = owner.source?.file;
    if (typeof hint !== 'string' || hint.length > 2000) continue;
    // Resolve only explicit runtime paths. Never choose an arbitrary basename
    // match from another micro frontend, and never follow symlinks outside root.
    let path = hint
      .replace(/[?#].*$/, '')
      .replace(/^file:\/\//, '')
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/^\/\@fs\//, '/');
    try {
      path = decodeURIComponent(path);
    } catch {
      /* Preserve malformed runtime hints for an unresolved result. */
    }
    if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (path.startsWith('./')) path = path.slice(2);
    const candidates = isAbsolute(path) ? [path, resolve(root, '.' + path)] : [resolve(root, path)];
    owner.source.localFile = null;
    delete owner.source.projectRelative;
    owner.source.resolution = 'unresolved';
    for (const candidate of candidates) {
      if (!(await pathInside(root, candidate))) continue;
      try {
        if ((await stat(candidate)).isFile()) {
          owner.source.localFile = await realpath(candidate);
          owner.source.projectRelative = relative(root, owner.source.localFile);
          owner.source.resolution = 'verified-in-selected-project';
          if (owner.source.projectId) {
            const info = await stat(candidate);
            if (info.size > 2000000) {
              owner.source.resolution = 'source-too-large';
              break;
            }
            const source = await readFile(candidate, 'utf8');
            if (hash(source) !== owner.source.contentHash) {
              owner.source.resolution = 'stale-source-marker';
              break;
            }
            const line = owner.source.line,
              column = owner.source.column,
              lines = source.split('\n');
            if (
              typeof line!=='number' || typeof column!=='number' || !Number.isInteger(line) ||
              !Number.isInteger(column) ||
              line < 1 ||
              line > lines.length ||
              column < 1 ||
              column > lines[line - 1].length + 1
            ) {
              owner.source.resolution = 'invalid-source-location';
              break;
            }
            matchedMarker = true;
            owner.source.resolution = 'verified-template-location';
          }
          break;
        }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code==='ENOENT')) throw error;
      }
    }
  }
  // Prefer the nearest verified project template location, then component file.
  // A foreign marker must not be reinterpreted as a same-named file in this MFE.
  const eligible = (result.owners || []).filter(
    (o):o is typeof o & {source:Hint & {localFile:string}} =>
      !!o.source?.localFile && !o.source.projectRelative?.split(/[\\/]/).includes('node_modules'),
  );
  const target =
    eligible.find((o) => o.source.resolution === 'verified-template-location') ||
    (!(foreignMarker && !matchedMarker) &&
      eligible.find((o) => o.source.resolution === 'verified-in-selected-project'));
  result.editTarget = target
    ? {
        name: target.name,
        ...target.source,
        exact:
          target.source.resolution === 'verified-template-location' &&
          (target.source.precision === 'source-element' || target.source.precision === 'vue-template-element'),
      }
    : null;
  result.sourceStatus = target
    ? result.editTarget?.exact
      ? 'verified-template-location'
      : 'component-or-ancestor'
    : foreignMarker
      ? 'different-project'
      : 'unresolved';
  if (result.editTarget?.exact && result.editTarget.localFile && typeof result.editTarget.line==='number') {
    const source = await readFile(result.editTarget.localFile, 'utf8');
    if (hash(source) === result.editTarget.contentHash) {
      const lines = source.split('\n'),
        line = result.editTarget.line;
      result.editTarget.snippet = lines
        .slice(Math.max(0, line - 2), line + 3)
        .map((text, index) => `${Math.max(1, line - 1) + index}: ${text}`)
        .join('\n')
        .slice(0, 1500);
    } else {
      result.editTarget = null;
      result.sourceStatus = 'stale-source-marker';
    }
  }
  return result;
}
