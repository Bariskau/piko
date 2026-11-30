import { readdir, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { detectProject, developmentScripts, readProjectPackage } from './project.ts';
import { shellQuote, sourceAdapterDirectory } from './source-launch.ts';

// Pure discovery: no launcher preparation, Docker inspection, config execution or file writes.
export async function sourceGuide(root: string) {
  root = await realpath(root);
  const detected = await detectProject(root);
  const pkg = await readProjectPackage(root, true);
  const files = await readdir(root);
  const configured = typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : '';
  const manager = ['npm', 'pnpm', 'yarn', 'bun'].includes(configured)
    ? configured
    : files.includes('pnpm-lock.yaml')
      ? 'pnpm'
      : files.includes('yarn.lock')
        ? 'yarn'
        : files.some((n) => ['bun.lock', 'bun.lockb'].includes(n))
          ? 'bun'
          : 'npm';
  const entry = fileURLToPath(new URL('../../cli/piko.ts', import.meta.url));
  // The full command also works before the CLI is on PATH.
  const quote = process.platform === 'win32' ? (s: string) => "'" + s.replaceAll("'", "''") + "'" : shellQuote;
  const commandPrefix = (process.platform === 'win32' ? '& ' : '') + [process.execPath, entry].map(quote).join(' ') + ' source run --';
  const commands = developmentScripts(pkg).map(([name]) => ({
    name,
    usual: `${manager} run ${quote(name)}`,
    command: `${commandPrefix} ${manager} run ${quote(name)}`,
  }));
  const runtime = fileURLToPath(new URL('source-runtime.cjs', sourceAdapterDirectory));
  const options = `{ root: ${JSON.stringify(root)}, kind: ${JSON.stringify('webpack')} }`;
  return {
    cwd: root,
    ...detected,
    manager,
    commands,
    commandPrefix,
    shortPrefix: 'piko source run --',
    note: 'Keep the terminal open. Reload your app page, then check Source Link here.',
    supported: ['vite', 'webpack'].includes(detected.bundler),
    reason: ['vite', 'webpack'].includes(detected.bundler)
      ? null
      : 'Open the app in Chrome for browser inspection. Custom compilers can load PIKO_SOURCE_ADAPTER in development to supply exact locations.',
    manual: {
      vite: `import { createRequire } from 'node:module';\nconst { vitePlugin } = createRequire(import.meta.url)(${JSON.stringify(runtime)});\n// Add to your existing Vite plugins array:\nvitePlugin(${JSON.stringify(root)})`,
      webpack: `const { wrapConfig } = require(${JSON.stringify(runtime)});\n// Wrap your existing Webpack config export:\nmodule.exports = wrapConfig(existingConfig, ${options});`,
      note: 'For custom programmatic dev servers, add the adapter to the config that the server actually loads. These local paths are for this machine; Docker needs its own mounted paths. Config changes require restarting the dev server.',
    },
  };
}
