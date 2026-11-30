/// <reference types="chrome" />
// Packaged extension in an isolated Chrome profile against a real local service. The native-host
// handshake, provider executables and PTY are synthetic, so no provider CLI runs; all browser
// traffic after pairing uses the real extension and server. Never the user's Chrome.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { z } from 'zod';
import { createApp } from '../server/main.ts';
import { FileWorkspaces } from '../server/file-workspaces.ts';

const root = await mkdtemp(join(tmpdir(), 'piko-next-extension-')),
  projectPath = join(root, 'smoke-fixture-app');
await mkdir(projectPath);
await writeFile(join(projectPath, 'README.md'), 'Synthetic browser smoke fixture.');
const app = await createApp({
  storage: join(root, 'state'),
  createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
  spawnImpl: () => ({ write() {}, onExit() {}, onData() {}, resize() {}, kill() {} }),
});
// The installed Node binary answers --version on every platform. Provider sessions are synthetic.
Object.assign(app.store.data.settings, { claudePath: process.execPath, codexPath: process.execPath });
await app.store.save();
const project = await app.store.addProject(projectPath);
const site = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end('<!doctype html><button id="save">Save fixture</button><p>Piko browser smoke</p>');
});
await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
const extension = join(import.meta.dirname, '../build/extension');
const context = await chromium.launchPersistentContext(join(root, 'chrome'), {
  channel: 'chromium',
  headless: true,
  executablePath: process.env.PIKO_CHROME_PATH,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
const errors: string[] = [];
const pageMap = z.object({
  elements: z.array(z.object({ label: z.string().optional(), text: z.string().optional() })),
});
const screenshot = z.object({ image: z.object({ data: z.string().min(1) }) });
const evaluated = z.object({ value: z.unknown() });
async function until(ready: () => boolean, message: string, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(
    (data) => {
      chrome.runtime.sendNativeMessage = async () => data;
    },
    { origin: app.origin, token: app.token },
  );
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:' + address.port + '/');
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id,
    page.url(),
  );
  assert.ok(tabId);
  const panel = await context.newPage();
  panel.on('pageerror', (e) => errors.push(e.message));
  await panel.setViewportSize({ width: 480, height: 820 });
  await panel.goto(`chrome-extension://${extensionId}/panel.html?tabId=${tabId}`);
  await panel.locator('#choices .choice').first().waitFor();
  await until(() => app.browser.tabs.has(tabId), 'The panel did not bind its tab.');
  await panel.locator('#project-button').click();
  await panel.getByRole('menuitem', { name: project.name }).first().click();
  await panel
    .locator('#choices .choice')
    .filter({ hasText: 'Start Claude Code in ' + project.name })
    .click();
  await panel.locator('#app[data-view="terminal"]').waitFor();
  await until(() => app.sessions.live.size === 1, 'No terminal created');
  const session = [...app.sessions.live.values()][0];
  assert.equal(session.tabId, tabId, 'the terminal belongs to the panel’s own tab');
  await panel.locator('[data-browser="shot"]:not([disabled])').waitFor();
  const map = pageMap.parse(await app.browser.call(session.id, 'grid'));
  if (!map.elements.some((e) => e.text?.includes('Save') || e.label?.includes('Save')))
    throw new Error('Expected fixture element not found');
  screenshot.parse(await app.browser.call(session.id, 'shot'));
  const js = evaluated.parse(
    await app.browser.call(session.id, 'execute_js', {
      code: 'return document.querySelector("#save").textContent;',
    }),
  );
  if (js.value !== 'Save fixture') throw new Error('execute_js result mismatch');
  // A command for any tab other than the bound one is refused, never redirected.
  await assert.rejects(Promise.resolve().then(() => app.browser.callTab(tabId + 1, 'grid')));
  await app.browser.call(session.id, 'refresh');
  await page.waitForLoadState();
  if (session.status !== 'live') throw new Error('Reload killed native terminal');
  await panel.reload();
  await panel.locator('#terminal-view:not([hidden])').waitFor();
  if ([...app.sessions.live.values()].length !== 1)
    throw new Error('Panel reload created another CLI');
  await panel.locator('#toolbar').waitFor({ state: 'visible' });
  const measure = () =>
    panel.locator('#app').evaluate((el) => ({
      apps: document.querySelectorAll('#app').length,
      height: el.getBoundingClientRect().height,
      viewport: window.innerHeight,
      toolbarBottom: document.querySelector('#toolbar')?.getBoundingClientRect().bottom ?? null,
      fitsWidth: document.documentElement.scrollWidth <= window.innerWidth,
    }));
  let geometry = await measure();
  for (const width of [480, 320]) {
    await panel.setViewportSize({ width, height: 820 });
    await panel.waitForTimeout(600);
    geometry = await measure();
    if (
      geometry.apps !== 1 ||
      geometry.toolbarBottom === null ||
      geometry.toolbarBottom > geometry.viewport + 1 ||
      !geometry.fitsWidth
    )
      throw new Error('Terminal chrome overflow at ' + width + 'px: ' + JSON.stringify(geometry));
    await panel.screenshot({ path: join(root, 'terminal-panel-' + width + '.png') });
  }
  // A copied HTML workspace can replace a blank bound tab without losing the CLI.
  const htmlPath = join(root, 'html');
  await mkdir(htmlPath);
  await writeFile(
    join(htmlPath, 'index.html'),
    '<h1>Copied HTML fixture</h1><script src="app.js"></script>',
  );
  await writeFile(join(htmlPath, 'app.js'), 'document.body.dataset.ready="yes"');
  const importer = new FileWorkspaces(join(root, 'state'));
  const workspace = await importer.import('smoke', htmlPath);
  await importer.close();
  const htmlProject = await app.store.addProject(workspace.path, {
    kind: 'html',
    workspaceId: workspace.id,
    owner: 'smoke',
    name: workspace.name,
  });
  await page.goto('about:blank');
  const preview = await fetch(app.origin + '/api/preview', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectId: htmlProject.id, tabId }),
  });
  if (!preview.ok) throw new Error('HTML preview failed: ' + (await preview.text()));
  await page.locator('h1').filter({ hasText: 'Copied HTML fixture' }).waitFor();
  const htmlJs = evaluated.parse(
    await app.browser.call(session.id, 'execute_js', {
      code: 'return document.body.dataset.ready;',
    }),
  );
  if (htmlJs.value !== 'yes' || session.status !== 'live')
    throw new Error('Copied HTML was not bound to the live terminal');
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(
    JSON.stringify({
      extensionLoaded: true,
      browserMap: true,
      screenshot: true,
      executeJs: true,
      wrongTabRefused: true,
      reloadPreservesSession: true,
      panelRestore: true,
      htmlPreviewFromBlank: true,
      pty: 'synthetic',
      geometry,
      errors,
      artifacts: root,
    }),
  );
} finally {
  await context.close();
  await app.close();
  await new Promise((r) => site.close(r));
}
