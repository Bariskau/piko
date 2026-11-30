/// <reference types="chrome" />
// Packaged extension panel + real HTTP/WebSocket/selection persistence in a disposable Chrome
// profile. PTYs, provider executables, page captures and the native-host handshake are synthetic;
// no model request, real Chrome profile or user data is touched.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { createApp } from '../server/main.ts';

declare global {
  interface Window {
    /** Terminal sockets opened by the panel under test, oldest first. */
    attachmentTestSockets: WebSocket[];
  }
}

const artifacts = await mkdtemp(join(tmpdir(), 'piko-attachment-smoke-'));
const extension = join(import.meta.dirname, '../build/extension');
const image = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
};
class EchoPTY extends EventEmitter {
  input: string[] = [];
  onData(fn: (data: string) => void) {
    this.on('data', fn);
  }
  onExit(fn: (event: { exitCode: number }) => void) {
    this.on('exit', fn);
  }
  resize() {}
  write(value: string) {
    this.input.push(value);
    this.emit('data', value.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
  }
  kill() {
    this.emit('exit', { exitCode: 0 });
  }
}
const ptys: EchoPTY[] = [];
const app = await createApp({
  storage: join(artifacts, 'state'),
  spawnImpl: () => {
    const pty = new EchoPTY();
    ptys.push(pty);
    return pty;
  },
  createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
});
const site = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html' });
  response.end('<!doctype html><title>Synthetic page</title><button>Synthetic element</button>');
});
await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
let browser: BrowserContext | undefined;
try {
  // The installed Node binary answers --version on every platform. Provider sessions are synthetic.
  Object.assign(app.store.data.settings, { claudePath: process.execPath, codexPath: process.execPath });
  await app.store.save();
  const projectPath = join(artifacts, 'project');
  await mkdir(projectPath);
  const project = await app.store.addProject(projectPath);
  app.browser.call = async (id, action) =>
    action === 'shot'
      ? { label: app.sessions.get(id).provider + ' synthetic screenshot', image }
      : { element: { tag: 'button', text: 'Synthetic element' } };
  browser = await chromium.launchPersistentContext(join(artifacts, 'profile'), {
    channel: 'chromium',
    headless: true,
    executablePath: process.env.PIKO_CHROME_PATH,
    args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
  });
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const target = await browser.newPage();
  await target.goto('http://127.0.0.1:' + address.port + '/');
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  await worker.evaluate(
    (pair) => {
      chrome.runtime.sendNativeMessage = async () => pair;
    },
    { origin: app.origin, token: app.token },
  );
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id,
    target.url(),
  );
  assert.ok(tabId);
  const panelUrl =
    'chrome-extension://' + new URL(worker.url()).host + '/panel.html?tabId=' + tabId;
  // Narrow for one provider and wider for the other, so both panel sizes are exercised.
  for (const [provider, width] of [
    ['claude', 320],
    ['codex', 480],
  ] as const) {
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.setViewportSize({ width, height: 700 });
    await page.goto(panelUrl);
    const deadline = Date.now() + 10000;
    while (!app.browser.tabs.has(tabId) && Date.now() < deadline)
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    assert.ok(app.browser.tabs.has(tabId), 'bind the tab before creating its terminal');
    const session = await app.sessions.create({
      provider,
      projectId: project.id,
      tabId,
      cols: 80,
      rows: 30,
    });
    const pty = ptys.at(-1);
    assert.ok(pty);
    pty.emit('data', 'Synthetic ' + provider + ' prompt\r\n> ');
    await page.addInitScript(
      ({ tabId, session }) => {
        localStorage.setItem('piko-next.tab.' + tabId + '.session', session);
        const NativeSocket = window.WebSocket;
        window.attachmentTestSockets = [];
        window.WebSocket = class extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            if (new URL(url).pathname === '/terminal') window.attachmentTestSockets.push(this);
          }
        };
      },
      { tabId, session: session.id },
    );
    await page.reload();
    await page.waitForFunction(() =>
      document.querySelector('.xterm-rows')?.textContent?.includes('Synthetic'),
    );
    const before = await page.locator('#terminal').boundingBox();
    await page.click('[data-browser="shot"]');
    await page.locator('.attachment-chip').first().waitFor({ state: 'attached' });
    assert.deepEqual(pty.input, ['\x1b[200~ [SS:1] \x1b[201~']);
    assert.equal(await page.locator('#elapsed').count(), 0);
    const saved = await app.browser.selections(session.id);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].reference, '[SS:1]');
    assert.deepEqual(await page.locator('#terminal').boundingBox(), before);
    const toast = await page.locator('#flash').boundingBox();
    assert.ok(toast && toast.x >= 0 && toast.x + toast.width <= width);
    await page.screenshot({ path: join(artifacts, provider + '-chip-toast.png') });
    await page.click('#flash-dismiss');
    const box = await page.locator('.attachment-chip').first().boundingBox();
    assert.ok(box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('#selection-dialog').waitFor({ state: 'visible' });
    await page.waitForFunction(() => {
      const preview = document.querySelector<HTMLImageElement>('img#selection-image');
      return preview?.complete && preview.naturalWidth === 1 && preview.naturalHeight === 1;
    });
    assert.ok(
      (await page.locator('#selection-dialog').innerText()).includes(
        provider + ' synthetic screenshot',
      ),
    );
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'the preview fits ' + width + 'px',
    );
    assert.equal(pty.input.length, 1, 'opening a preview writes nothing to the PTY');
    await page.keyboard.press('Escape');
    await page.reload();
    await page.locator('.attachment-chip').first().waitFor({ state: 'attached' });
    assert.equal(pty.input.length, 1, 'reload and replay must not reinsert the attachment');
    await page.click('[data-browser="pick"]');
    await page.waitForFunction(() =>
      document.querySelector('.xterm-rows')?.textContent?.includes('[Element:2]'),
    );
    await page.waitForFunction(() => document.querySelectorAll('.attachment-chip').length === 2);
    assert.deepEqual(pty.input, ['\x1b[200~ [SS:1] \x1b[201~', '\x1b[200~ [Element:2] \x1b[201~']);
    // A user may hover a restored reference before its selection list arrives. Loading the
    // list must make that same position clickable without requiring a move to another row.
    for (const reconnect of [false, true]) {
      const restoredBox = await page.locator('.attachment-chip').first().boundingBox();
      assert.ok(restoredBox);
      let release = () => {};
      const delayed = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route('**/api/selections', async (route) => {
        await delayed;
        await route.continue();
      });
      await page.reload();
      await page.waitForFunction(() =>
        document.querySelector('.xterm-rows')?.textContent?.includes('[SS:1]'),
      );
      await page.mouse.move(restoredBox.x + 1, restoredBox.y + restoredBox.height / 2);
      await page.mouse.move(
        restoredBox.x + restoredBox.width / 2,
        restoredBox.y + restoredBox.height / 2,
      );
      if (reconnect) {
        // Disconnect only this test panel's real socket; its synthetic PTY survives and replays.
        await page.evaluate(() => window.attachmentTestSockets.at(-1)?.close());
        await page.waitForFunction(
          () =>
            window.attachmentTestSockets.length === 2 &&
            window.attachmentTestSockets.at(-1)?.readyState === WebSocket.OPEN,
        );
        await page.waitForFunction(
          () =>
            document.querySelector<HTMLElement>('#term-status')?.hidden === true &&
            document.querySelector('.xterm-rows')?.textContent?.includes('[SS:1]'),
        );
      }
      release();
      await page.locator('.attachment-chip').first().waitFor({ state: 'attached' });
      await page.mouse.click(
        restoredBox.x + restoredBox.width / 2,
        restoredBox.y + restoredBox.height / 2,
      );
      await page.locator('#selection-dialog').waitFor({ state: 'visible' });
      assert.equal(
        pty.input.length,
        2,
        'late hydration/replay and preview must not type into the CLI',
      );
      await page.keyboard.press('Escape');
      await page.unroute('**/api/selections');
    }
    assert.deepEqual(errors, []);
    // The next provider gets the tab: end this terminal and its panel before continuing.
    app.sessions.close(session.id);
    await page.close();
  }
  console.log(
    JSON.stringify({
      passed: true,
      providers: ['claude', 'codex'],
      panelWidths: [320, 480],
      compiledExtension: true,
      realBackend: true,
      pty: 'synthetic echo',
      persistedReferences: true,
      artifacts,
    }),
  );
} catch (error) {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  console.error(message.replaceAll(app.token, '[test-token]'));
  process.exitCode = 1;
} finally {
  await browser?.close();
  site.close();
  await app.close();
}
