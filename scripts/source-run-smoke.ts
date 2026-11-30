import { errorMessage } from '../shared/value.ts';
import type { Page } from 'playwright';
// Opt-in real bundler check. Dependencies are supplied externally; never installs or touches user projects.
// PIKO_SOURCE_FIXTURE_DEPS=/path/to/node_modules npm run test:source
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { resolveSourceHints } from '../server/source/resolve.ts';
import { checkSourcePage, decodeSourceMarker } from '../server/source/source-check.ts';
const deps = process.env.PIKO_SOURCE_FIXTURE_DEPS;
if (!deps)
  throw new Error(
    'Set PIKO_SOURCE_FIXTURE_DEPS to an external node_modules containing Vite, Webpack, Vue, React, Svelte and their build plugins.',
  );
const exec = promisify(execFile),
  cli = fileURLToPath(new URL('../cli/piko.ts', import.meta.url));
// Place fixtures beside the supplied node_modules so normal package resolution applies.
const base = await mkdtemp(join(dirname(deps), 'piko-source-fixtures-'));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.PIKO_CHROME_PATH ? { executablePath: process.env.PIKO_CHROME_PATH } : {}),
});
const content = await readFile(new URL('../build/extension/content.js', import.meta.url), 'utf8');
type ContentListener = (
  message: { type: 'piko:source' },
  sender: { id: string },
  respond: (result: unknown) => void,
) => void;

declare global {
  interface Window {
    pikoRead?: ContentListener;
  }
}

async function injectContent(page: Page) {
  await page.evaluate(() => {
    Object.assign(window, {
      chrome: {
        runtime: {
          id: 'piko-fixture',
          onMessage: {
            addListener(listener: ContentListener) {
              window.pikoRead = listener;
            },
          },
          sendMessage: async () => {},
        },
      },
    });
  });
  await page.addScriptTag({ content });
}
const frameworkSource = {
  html: '<button id="target">Before</button>',
  vue: '<template><button id="target">Before</button></template>',
  react:
    'import React from "react"; export default function App(){return <button id="target">Before</button>}',
  svelte: '<button id="target">Before</button>',
};
// A compiler for a template language unknown to Piko supplies its own AST location.
async function checkCustomCompiler() {
  const root = join(base, 'esbuild-custom');
  await mkdir(root);
  await writeFile(join(root, 'welcome.view'), 'page Welcome\n  heading Hello');
  await writeFile(
    join(root, 'main.js'),
    "import html from './welcome.view'; document.body.innerHTML = html;",
  );
  const esbuild = fileURLToPath(import.meta.resolve('esbuild'));
  await writeFile(
    join(root, 'build.cjs'),
    `
    const fs = require('node:fs');
    const adapter = process.env.PIKO_SOURCE_ADAPTER && require(process.env.PIKO_SOURCE_ADAPTER);
    require(${JSON.stringify(esbuild)}).build({
      entryPoints: ['main.js'], outfile: 'bundle.js', bundle: true,
      plugins: [{ name: 'view', setup(build) {
        build.onLoad({filter: /\\.view$/}, ({path}) => {
          const source = fs.readFileSync(path, 'utf8');
          const marker = adapter && adapter.createSourceMarker(process.cwd(), path, source)(2, 3, 'h1');
          const attribute = marker ? ' data-piko-source="' + marker + '"' : '';
          const heading = source.split('heading ')[1];
          return {contents: '<h1' + attribute + '>' + heading + '</h1>', loader: 'text'};
        });
      }}],
    }).catch(() => process.exitCode = 1);
  `,
  );
  const run = (mode: string) =>
    exec(process.execPath, [cli, 'source', 'run', '--', process.execPath, 'build.cjs'], {
      cwd: root,
      env: { ...process.env, NODE_ENV: mode, PIKO_NEXT_STORAGE: join(base, 'storage') },
    });
  await run('development');
  const page = await browser.newPage();
  try {
    await page.addScriptTag({ path: join(root, 'bundle.js') });
    const heading = page.getByRole('heading', { name: 'Hello' });
    const owner = decodeSourceMarker(await heading.getAttribute('data-piko-source'));
    assert.ok(owner);
    const { editTarget } = await resolveSourceHints(root, { owners: [owner] });
    assert.ok(editTarget?.exact);
    assert.equal(editTarget.projectRelative, 'welcome.view');
    assert.equal(editTarget.line, 2);
    assert.equal(editTarget.column, 3);
  } finally {
    await page.close();
  }
  await run('production');
  assert.ok(!(await readFile(join(root, 'bundle.js'), 'utf8')).includes('data-piko-source'));
  console.log(
    'PASS esbuild + custom template: DOM -> exact original position; production has no markers',
  );
}
try {
  await checkCustomCompiler();
  for (const bundler of ['vite', 'webpack'])
    for (const framework of ['html', 'vue', 'react', 'svelte'] as const) {
      const root = join(base, `${bundler}-${framework}`);
      await mkdir(root);
      const ext = { html: 'html', vue: 'vue', react: 'jsx', svelte: 'svelte' }[framework],
        component = framework === 'html' && bundler === 'vite' ? 'index.html' : `App.${ext}`;
      await writeFile(join(root, component), frameworkSource[framework]);
      const entry =
        framework === 'html'
          ? `import html from './App.html';document.body.insertAdjacentHTML('beforeend',html);`
          : framework === 'vue'
            ? `import {createApp} from 'vue';import App from './${component}';createApp(App).mount('#app');`
            : framework === 'react'
              ? `import React from 'react';import {createRoot} from 'react-dom/client';import App from './${component}';createRoot(document.getElementById('app')).render(React.createElement(App));`
              : `import {mount} from 'svelte';import App from './${component}';mount(App,{target:document.getElementById('app')});`;
      await writeFile(join(root, 'main.js'), entry);
      if (component !== 'index.html')
        await writeFile(
          join(root, 'index.html'),
          `<!doctype html><div id="app"></div><script ${bundler === 'vite' ? 'type="module"' : ''} src="${bundler === 'vite' ? '/main.js' : '/bundle.js'}"></script>`,
        );
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          type: 'module',
          dependencies: {
            ...(framework === 'html' ? {} : { [framework]: 'fixture' }),
            [bundler]: 'fixture',
          },
          scripts: { dev: bundler === 'vite' ? 'vite' : 'webpack serve' },
        }),
      );
      let configName, config;
      if (bundler === 'vite') {
        configName = 'vite.config.mjs';
        config =
          framework === 'html'
            ? ''
            : framework === 'vue'
              ? `import plugin from '@vitejs/plugin-vue';export default {plugins:[plugin()]};`
              : framework === 'react'
                ? `import plugin from '@vitejs/plugin-react';export default {plugins:[plugin()]};`
                : `import {svelte} from '@sveltejs/vite-plugin-svelte';export default {plugins:[svelte()]};`;
      } else {
        configName = 'webpack.config.cjs';
        const rule =
          framework === 'html'
            ? "{test:/\\.html$/,type:'asset/source'}"
            : framework === 'vue'
              ? `{test:/\\.vue$/,loader:require.resolve('vue-loader')}`
              : framework === 'react'
                ? `{test:/\\.jsx$/,exclude:/node_modules/,use:{loader:require.resolve('babel-loader'),options:{presets:[[require.resolve('@babel/preset-react'),{runtime:'automatic'}]]}}}`
                : `{test:/\\.svelte$/,use:{loader:require.resolve('svelte-loader'),options:{compilerOptions:{dev:true,css:'injected'}}}}`;
        config = `const path=require('node:path');module.exports={mode:'development',entry:'./main.js',output:{path:path.join(__dirname,'dist'),filename:'bundle.js'},module:{rules:[${rule}]},resolve:{extensions:['.js','.jsx','.vue','.svelte'],conditionNames:['svelte','browser','import','default']},plugins:[${framework === 'vue' ? "new (require('vue-loader').VueLoaderPlugin)()" : ''}],devServer:{static:__dirname,hot:true}};`;
      }
      if (config) await writeFile(join(root, configName), config);
      const binary =
        bundler === 'vite' ? join(deps, 'vite/bin/vite.js') : join(deps, 'webpack-cli/bin/cli.js');
      // Allocate a port through the OS, then let the fixture dev server claim it.
      const { createServer } = await import('node:net');
      const reserved = createServer();
      await new Promise<void>((r) => reserved.listen(0, '127.0.0.1', r));
      const address = reserved.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture port.');
      const port = address.port;
      await new Promise((r) => reserved.close(r));
      const command = ['npm', 'run', 'dev', '--', '--host', '127.0.0.1', '--port', String(port)];
      const child = spawn(process.execPath, [cli, 'source', 'run', '--', ...command], {
        cwd: root,
        env: { ...process.env, PIKO_NEXT_STORAGE: join(base, 'storage') },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (v) => (output += v));
      child.stderr.on('data', (v) => (output += v));
      const page = await browser.newPage();
      try {
        const url = `http://127.0.0.1:${port}/`;
        let ready = false;
        for (let i = 0; i < 150; i++) {
          if (child.exitCode !== null) throw new Error(output);
          try {
            const r = await fetch(url);
            if (r.ok) {
              ready = true;
              break;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!ready) throw new Error(`Dev server did not become ready: ${output}`);
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(url);
        await page.locator('#target').waitFor();
        assert.equal(await page.locator('#target').innerText(), 'Before');
        await injectContent(page);
        const tab = { url, boundOrigin: new URL(url).origin };
        const bridge = {
          peer: {},
          tabs: new Map([[7, tab]]),
          callTab: async () => {
            // As in the extension, re-inject after a full page reload.
            if (!(await page.evaluate(() => !!window.pikoRead))) {
              await injectContent(page);
            }
            return page.evaluate(
              () =>
                new Promise<unknown>((resolve, reject) => {
                  if (!window.pikoRead)
                    return reject(new Error('Missing fixture content listener.'));
                  window.pikoRead({ type: 'piko:source' }, { id: 'piko-fixture' }, resolve);
                }),
            );
          },
        };
        const checked = await checkSourcePage(bridge, root, 7);
        assert.equal(checked.state, 'connected', JSON.stringify(checked));
        const firstMarker = await page.locator('#target').getAttribute('data-piko-source');
        await writeFile(
          join(root, component),
          frameworkSource[framework].replace('Before', 'After'),
        );
        await page.waitForFunction(
          () => document.querySelector('#target')?.textContent === 'After',
        );
        assert.notEqual(
          await page.locator('#target').getAttribute('data-piko-source'),
          firstMarker,
        );
        let refreshed;
        for (let i = 0; i < 10; i++) {
          refreshed = await checkSourcePage(bridge, root, 7);
          if (refreshed.state !== 'unavailable') break;
          await page.waitForTimeout(100);
        }
        assert.equal(refreshed?.state, 'connected', JSON.stringify(refreshed));
        assert.deepEqual(errors, [], JSON.stringify(errors));
        if (config)
          assert.equal(
            await readFile(join(root, configName), 'utf8'),
            config,
            'project config remains unchanged',
          );
        assert.ok(!(await readdir(root)).includes('.piko-source'));
        console.log(
          `PASS ${framework} + ${bundler}: CLI -> real build -> DOM marker -> local-file verification -> HMR`,
        );
      } catch (error) {
        throw new Error(`${bundler}/${framework}: ${errorMessage(error)}\n${output}`);
      } finally {
        await page.close();
        try {
          if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
            if (process.platform === 'win32') await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']);
            else process.kill(-child.pid, 'SIGTERM');
          }
        } catch {}
        if (child.exitCode === null && child.signalCode === null)
          await new Promise<void>((r) => child.once('exit', () => r()));
      }
      const buildArgs = bundler === 'vite' ? ['build'] : ['--mode', 'production'];
      await exec(
        process.execPath,
        [cli, 'source', 'run', '--', process.execPath, binary, ...buildArgs],
        {
          cwd: root,
          env: { ...process.env, PIKO_NEXT_STORAGE: join(base, 'storage') },
          timeout: 90000,
          maxBuffer: 2e6,
        },
      );
      const walk = async (dir: string) => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const p = join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (/\.(html|js)$/.test(e.name))
            assert.ok(
              !(await readFile(p, 'utf8')).includes('data-piko-source'),
              p + ' production marker leak',
            );
        }
      };
      await walk(join(root, 'dist'));
      console.log(`PASS ${framework} + ${bundler}: production contains no Piko markers`);
    }
} finally {
  await browser.close();
  await rm(base, { recursive: true, force: true });
}
