// Only loaded in the process tree explicitly started with Piko. Never edits project files.
import fs from 'node:fs';
import path from 'node:path';
import NodeModule from 'node:module';

type LoadModule = (request: string, parent: NodeJS.Module | undefined, isMain: boolean) => unknown;
// Node's internal loader hooks are used only for the legacy CommonJS configuration path.
const Module = NodeModule as typeof NodeModule & {
  _load: LoadModule;
  _resolveFilename: LoadModule;
};
type LaunchSpec = {
  root: string;
  config?: string;
  kind: 'vite' | 'webpack' | 'vue-cli';
  projectId: string;
};
const spec = require('./launch.json') as LaunchSpec;
const root = fs.realpathSync(process.env.PIKO_SOURCE_ROOT || spec.root);
// Sibling files written by prepareSourceLaunch.
const runtime = require('./source-runtime.cjs') as typeof import('./source-runtime.ts');
const options = { root, kind: spec.kind, projectId: spec.projectId };

function wrapArguments(wrapper: string) {
  const index = process.argv.findIndex(
    (a, i) => i > 1 && (a === '--config' || a === '-c' || a.startsWith('--config=')),
  );
  if (index >= 0) {
    const arg = process.argv[index];
    const value = arg.startsWith('--config=')
      ? arg.slice('--config='.length)
      : process.argv[index + 1];
    if (!value || value.startsWith('-')) throw new Error('Piko: --config needs a file path.');
    const config = fs.realpathSync(path.resolve(process.cwd(), value));
    const rel = path.relative(root, config);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
      throw new Error('Piko: the selected config must be inside the source project.');
    process.env.PIKO_SOURCE_CONFIG = config;
    if (arg.startsWith('--config=')) process.argv[index] = '--config=' + wrapper;
    else process.argv.splice(index, 2, '--config', wrapper);
  } else process.argv.push('--config', wrapper);
}

if (process.env.NODE_ENV !== 'production') {
  // npm/pnpm/yarn commonly invoke the node_modules/.bin symlink, not the package entrypoint.
  const entry = process.argv[1];
  const executable = entry && fs.existsSync(entry) ? fs.realpathSync(entry) : '';
  if (spec.kind === 'vite' && /[/\\]vite[/\\]bin[/\\]vite\.js$/.test(executable)) {
    const args = process.argv.slice(2);
    if (!args.some((a) => ['build', 'preview'].includes(a))) {
      wrapArguments(path.join(__dirname, 'vite.config.mjs'));
      process.stderr.write(
        '[Piko] Vite source adapter enabled for this dev process. Check Source Link on your app page.\n',
      );
    }
  }
  if (
    spec.kind === 'webpack' &&
    /[/\\](webpack|webpack-cli)[/\\]bin[/\\](webpack|cli)\.js$/.test(executable)
  ) {
    wrapArguments(path.join(__dirname, 'webpack.config.cjs'));
    process.stderr.write(
      '[Piko] Webpack source adapter enabled for this process; markers are development-only.\n',
    );
  } else if (spec.kind !== 'vite' && spec.config) {
    // Vue CLI and explicit CommonJS API entrypoints load their own config.
    const config = path.resolve(root, spec.config);
    const original = Module._load;
    const wrapped = new WeakMap<object, unknown>();
    Module._load = function (this: typeof Module, request, parent, isMain) {
      const value = original.call(this, request, parent, isMain);
      let filename;
      try {
        filename = Module._resolveFilename(request, parent, isMain);
      } catch {
        return value;
      }
      if (
        filename !== config ||
        value === null ||
        (typeof value !== 'object' && typeof value !== 'function')
      )
        return value;
      if (!wrapped.has(value)) wrapped.set(value, runtime.wrapConfig(value, options));
      return wrapped.get(value);
    };
  }
}
