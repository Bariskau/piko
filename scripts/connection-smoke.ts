/// <reference types="chrome" />
// Packaged extension + real local service in a disposable Chrome profile. Only the native-host
// handshake is a fixture; no native CLI is started and no user profile or storage is touched.
// A dropped bridge and an unchanged connection keep the same chat; a restarted service (new
// token on the same loopback port) rebuilds it exactly once.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext } from 'playwright';
import { createApp } from '../server/main.ts';

type App = Awaited<ReturnType<typeof createApp>>;
const root = fileURLToPath(new URL('..', import.meta.url));
const extension = join(root, 'build/extension');
const artifacts = await mkdtemp(join(tmpdir(), 'piko-connection-smoke-'));
const MARKER = 'data-connection-smoke';
const apps: App[] = [];
let browser: BrowserContext | undefined;

async function until(ready: () => boolean, message: string, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

try {
  // Fails with a clear reason when the extension has not been built (npm run build).
  await readFile(join(extension, 'manifest.json'), 'utf8');
  const first = await createApp({ storage: join(artifacts, 'service-one') });
  apps.push(first);
  const address = first.server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  browser = await chromium.launchPersistentContext(join(artifacts, 'profile'), {
    channel: 'chromium',
    headless: true,
    executablePath: process.env.PIKO_CHROME_PATH,
    args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
  });
  browser.setDefaultTimeout(20000);
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  const pairWith = (app: App) =>
    worker.evaluate(
      (pair) => {
        chrome.runtime.sendNativeMessage = async () => pair;
      },
      { origin: app.origin, token: app.token },
    );
  console.log('Extension worker ready. Connecting the panel.');
  await pairWith(first);
  await browser.newPage();
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id,
  );
  assert.ok(tabId);
  const panel = await browser.newPage();
  panel.setDefaultTimeout(20000);
  const errors: string[] = [];
  panel.on('pageerror', (error) => errors.push(error.message));
  // Refused sockets while the service restarts are expected; a CSP violation never is.
  panel.on('console', (message) => {
    if (message.type() === 'error' && /content security policy/i.test(message.text()))
      errors.push(message.text());
  });
  await panel.setViewportSize({ width: 480, height: 820 });
  await panel.goto(
    'chrome-extension://' + new URL(worker.url()).host + '/panel.html?tabId=' + tabId,
  );
  const chat = panel.locator('#app');
  const ready = async () => {
    await panel.locator('.offline').waitFor({ state: 'detached' });
    await panel.locator('#app[data-view="home"]').waitFor();
    await panel.locator('#choices .choice').first().waitFor();
  };
  const mark = () => chat.evaluate((element, name) => element.setAttribute(name, 'kept'), MARKER);
  await ready();
  await until(() => first.browser.tabs.has(tabId), 'The panel did not bind its tab.');
  await mark();

  // The bridge drops and returns with the same origin and token: the user sees the reconnecting
  // notice with a retry, at narrow and wide widths, and gets the very same chat back.
  const dropBridge = async (app: App, width: number) => {
    await panel.setViewportSize({ width, height: 820 });
    const peer = app.browser.peer;
    assert.ok(peer, 'the extension bridge is connected');
    const notice = panel.getByRole('heading', { name: 'Reconnecting…' }).waitFor();
    peer.close();
    await notice;
    assert.ok(
      await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'the reconnecting notice fits ' + width + 'px',
    );
    await until(
      () => !!app.browser.peer && app.browser.peer !== peer && app.browser.tabs.has(tabId),
      'The extension bridge did not reconnect.',
    );
    await ready();
  };
  for (const width of [320, 480]) {
    await dropBridge(first, width);
    assert.equal(
      await chat.getAttribute(MARKER),
      'kept',
      'status updates and an unchanged connection never rebuild the chat',
    );
    assert.equal(await chat.count(), 1);
  }

  // A real service restart on the same loopback port rotates its authentication token.
  // The panel page survives; only the chat reconnects, exactly once.
  console.log('Bridge reconnects at both panel widths. Restarting the service.');
  await first.close();
  console.log('Original listener closed. Reopening its port.');
  const second = await createApp({ storage: join(artifacts, 'service-two'), port });
  apps.push(second);
  assert.notEqual(second.token, first.token);
  assert.equal(second.origin, first.origin);
  await pairWith(second);
  await until(() => second.browser.tabs.has(tabId), 'The panel did not reach the new service.');
  await panel.locator('#app:not([' + MARKER + '])').waitFor();
  await ready();
  assert.equal(await chat.count(), 1, 'a genuinely changed connection rebuilds one chat');
  await mark();
  await dropBridge(second, 480);
  assert.equal(await chat.getAttribute(MARKER), 'kept', 'the rebuilt chat is stable again');
  assert.equal(await panel.locator('iframe').count(), 0, 'the panel is not an iframe-hosted chat');
  assert.deepEqual(errors, [], 'compiled scripts execute under the MV3 content security policy');
  assert.ok(
    apps.every((app) => app.sessions.live.size === 0),
    'no native CLI is started',
  );
  await panel.screenshot({ path: join(artifacts, 'compiled-extension-panel.png') });
  console.log(
    JSON.stringify({
      passed: true,
      compiledExtension: true,
      realBackend: true,
      nativeHandshake: 'fixture',
      contentSecurityPolicy: true,
      stablePanel: true,
      connectionChange: true,
      artifacts,
    }),
  );
} catch (error) {
  let message = error instanceof Error ? error.stack || error.message : String(error);
  for (const app of apps) message = message.replaceAll(app.token, '[test-token]');
  console.error(message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  for (const app of apps) await app.close();
}
