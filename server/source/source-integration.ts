import { isErrno, isRecord } from '../../shared/value.ts';
export type SourceConfigOptions = { bundler?: string; config?: string };
import { readFile, lstat, realpath, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { detectProject, projectScripts, readProjectPackage } from './project.ts';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

async function localFile(root: string, path: string) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile())
    throw new Error('Source setup will not modify symlinked or non-file configs.');
  const rel = relative(root, await realpath(path));
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('Bundler config must be inside the selected project.');
  if (info.size > 1000000) throw new Error('Bundler config is too large for automatic setup.');
}
export async function findSourceConfig(root: string, options: SourceConfigOptions = {}) {
  const project = await detectProject(root);
  const bundler = options.bundler || project.bundler;
  if (bundler !== 'vite' && bundler !== 'webpack' && bundler !== 'vue-cli')
    throw new Error(
      'Cannot choose between bundlers automatically. Keep runtime source detection or configure one explicitly.',
    );
  const files = await readdir(root);
  const patterns =
    bundler === 'vite'
      ? /^vite\.config\.(js|mjs|ts|mts|cjs|cts)$/
      : /^(webpack\.config|vue\.config)\.(js|cjs|mjs|ts|cts|mts)$/;
  const candidates = files.filter((f) => patterns.test(f));
  // Follow explicit local --config only; never execute scripts to discover config.
  const pkg = await readProjectPackage(root, true);
  const explicit = projectScripts(pkg)
    .filter(
      ([name, script]) =>
        typeof script === 'string' &&
        /dev|serve|start/.test(name) &&
        new RegExp(bundler).test(script),
    )
    .flatMap(([, script]) =>
      [...script.matchAll(/--config(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g)].map(
        (m) => m[1] || m[2] || m[3],
      ),
    );
  const unique = options.config
    ? [options.config]
    : [...new Set(explicit.length ? explicit : candidates)];
  if (!unique.length && ['vite', 'webpack'].includes(bundler)) return { path: null, kind: bundler };
  if (unique.length !== 1)
    throw new Error(
      'A single existing Vite/Webpack/Vue CLI config is required for automatic setup. No config was changed.',
    );
  const path = resolve(root, unique[0]);
  await localFile(root, path);
  return {
    path,
    kind: basename(unique[0]).startsWith('vue.config.') ? 'vue-cli' : bundler,
  };
}
async function stateAt(root: string) {
  const folder = join(root, '.piko-source');
  try {
    if (!(await lstat(folder)).isDirectory() || (await lstat(folder)).isSymbolicLink())
      throw new Error('Unsafe .piko-source folder.');
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return null;
    throw e;
  }
  const path = join(folder, 'state.json');
  try {
    await localFile(root, path);
    const state: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(state)) throw new Error('Invalid legacy source state.');
    return state;
  } catch (e) {
    if (isErrno(e, 'ENOENT'))
      throw new Error('Existing .piko-source is not managed by Piko; no files changed.');
    throw e;
  }
}
export async function inspectSourceIntegration(root: string, options: SourceConfigOptions = {}) {
  root = await realpath(root);
  const state = await stateAt(root);
  const found = await findSourceConfig(root, options);
  const original = found.path ? await readFile(found.path, 'utf8') : '';
  return {
    status: state?.disabled ? 'disabled' : state ? 'installed' : 'ready',
    bundler: found.kind,
    config: found.path ? relative(root, found.path) : null,
    configChanged: !!state && !state.disabled && digest(original) !== state.installedHash,
    changes: [
      'Wrap the existing bundler config (original saved locally).',
      'Add portable .piko-source compiler/loader files; no project dependency install.',
      'Restart the selected dev server to activate; production builds are not instrumented.',
    ],
  };
}
