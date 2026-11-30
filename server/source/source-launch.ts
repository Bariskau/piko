import { isErrno } from '../../shared/value.ts';
import { readProjectPackage } from './project.ts';
import type { SourceConfigOptions } from './source-integration.ts';

export const sourceAdapterDirectory = new URL('../../build/source-adapter/', import.meta.url);

export type SourceLaunch = Awaited<ReturnType<typeof prepareSourceLaunch>>;
import { mkdir, readFile, writeFile, realpath, rename } from 'node:fs/promises';
import { sep, join, relative, isAbsolute } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { findSourceConfig, inspectSourceIntegration } from './source-integration.ts';
const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 20);
async function save(path: string, value: string | Buffer, options: { mode: number }) {
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  try {
    if ((await readFile(path)).equals(bytes)) return;
  } catch (e) {
    if (!isErrno(e, 'ENOENT')) throw e;
  }
  const temporary = path + '.' + randomUUID();
  await writeFile(temporary, bytes, { ...options, flag: 'wx' });
  await rename(temporary, path);
}
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export async function prepareSourceLaunch(
  root: string,
  storage: string,
  options: SourceConfigOptions = {},
) {
  root = await realpath(root);
  const legacy = await inspectSourceIntegration(root, options);
  if (legacy.status === 'installed')
    throw new Error(
      'Legacy config integration exists. Remove it explicitly before preparing the no-edit launcher.',
    );
  const { path, kind } = await findSourceConfig(root, options);
  let esm = false;
  if (kind !== 'vite' && path) {
    const pkg = await readProjectPackage(root, true);
    esm = path.endsWith('.mjs') || (path.endsWith('.js') && pkg.type === 'module');
    if (!/\.(cjs|mjs|js)$/.test(path) || (kind === 'vue-cli' && esm))
      throw new Error(
        'This config format needs a supported adapter (Vue CLI CommonJS; Webpack JS/CJS/ESM; Vite JS/TS). No project files changed.',
      );
  }
  const folder = join(
    storage,
    'source-launchers',
    options.config || options.bundler ? hash(root + JSON.stringify(options)) : hash(root),
  );
  const planned = relative(root, folder);
  if (!planned || (!planned.startsWith('..' + sep) && !isAbsolute(planned)))
    throw new Error('Piko launch files must be outside the selected project.');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const canonical = await realpath(folder),
    rel = relative(root, canonical);
  if (!rel || (!rel.startsWith('..' + sep) && !isAbsolute(rel)))
    throw new Error('Piko launch files must be outside the selected project.');
  const spec = {
    root,
    config: path ? relative(root, path) : null,
    kind,
    esm,
    projectId: hash(root),
  };
  for (const [from, to] of [
    ['source-runtime.cjs', 'source-runtime.cjs'],
    ['source-loader.cjs', 'source-loader.cjs'],
    ['source-preload.cjs', 'register.cjs'],
  ])
    await save(join(folder, to), await readFile(new URL(from, sourceAdapterDirectory)), {
      mode: 0o644,
    });
  await save(join(folder, 'launch.json'), JSON.stringify(spec), { mode: 0o644 });
  await save(
    join(folder, 'webpack.config.cjs'),
    `const path = require('node:path'), {pathToFileURL} = require('node:url');
const spec = require('./launch.json'), root = process.env.PIKO_SOURCE_ROOT || spec.root;
const config = process.env.PIKO_SOURCE_CONFIG || spec.config;
module.exports = (config ? import(pathToFileURL(path.resolve(root,config)).href).then(m => m.default) : Promise.resolve({})).then(c => require('./source-runtime.cjs').wrapConfig(c,{root,kind:'webpack',projectId:spec.projectId}));
`,
    { mode: 0o644 },
  );
  await save(
    join(folder, 'vite.config.mjs'),
    `import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
const require = createRequire(import.meta.url), spec = require('./launch.json');
const root = process.env.PIKO_SOURCE_ROOT || spec.root;
const projectRequire = createRequire(path.join(root, 'package.json'));
export default async env => {
  const vite = await import(pathToFileURL(projectRequire.resolve('vite')).href);
  const config = process.env.PIKO_SOURCE_CONFIG || spec.config;
  const load = vite.loadConfigFromFile || vite.default?.loadConfigFromFile;
  const original = config ? await load(env, path.resolve(root,config), root) : null;
  if (config && !original) throw new Error('Piko could not load the original Vite config');
  return require('./source-runtime.cjs').wrapConfig(original?.config || {}, {root,kind:'vite',projectId:spec.projectId});
};
`,
    { mode: 0o644 },
  );
  return { folder, ...spec, register: join(folder, 'register.cjs') };
}
export function sourceEnvironment(
  launch: Pick<SourceLaunch, 'root' | 'register'>,
  environment: NodeJS.ProcessEnv,
  root = launch.root,
  register = launch.register,
): NodeJS.ProcessEnv & { PIKO_SOURCE_ROOT: string; NODE_OPTIONS: string } {
  if (/[\r\n"]/.test(register)) throw new Error('Unsupported launcher path.');
  return {
    ...environment,
    PIKO_SOURCE_ROOT: root,
    NODE_OPTIONS: [environment.NODE_OPTIONS, `--require "${register.split(sep).join('/')}"`].filter(Boolean).join(' '),
  };
}
