/// <reference types="chrome" />
// Screenshots of the built side panel (home and settings) at wide and narrow widths. Uses the
// packaged extension in a disposable Chrome profile and an isolated local service; only the
// native-host handshake is a fixture. Never reads the user's storage or a running service.
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server/main.ts';

const scratch = await mkdtemp(join(tmpdir(), 'piko-visual-'));
const extension = join(import.meta.dirname, '../build/extension');
const out = join(import.meta.dirname, '../build/visual');
await mkdir(out, { recursive: true });
const app = await createApp({ storage: join(scratch, 'service') });
const browser = await chromium.launchPersistentContext(join(scratch, 'profile'), {
  channel: 'chromium',
  headless: true,
  executablePath: process.env.PIKO_CHROME_PATH,
  args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
});
const errors: string[] = [];
let overflow = false;
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  await worker.evaluate(
    (pair) => {
      chrome.runtime.sendNativeMessage = async () => pair;
    },
    { origin: app.origin, token: app.token },
  );
  await browser.newPage();
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id,
  );
  if (!tabId) throw new Error('No tab to bind the panel to.');
  const page = await browser.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 480, height: 820 });
  await page.goto(
    'chrome-extension://' + new URL(worker.url()).host + '/panel.html?tabId=' + tabId,
  );
  await page.waitForSelector('#home:not([hidden])');
  await page.locator('#choices .choice').first().waitFor();
  const capture = async (name: string) => {
    await page.waitForTimeout(300);
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth))
      overflow = true;
    await page.screenshot({ path: join(out, name + '.png') });
  };
  await capture('home-480');
  await page.setViewportSize({ width: 320, height: 680 });
  await capture('home-320');
  await page.setViewportSize({ width: 480, height: 820 });
  await page.locator('#settings-button').click();
  await page.locator('#settings:not([hidden])').waitFor();
  await capture('settings-480');
  await page.setViewportSize({ width: 350, height: 680 });
  await capture('settings-350');
  await page.setViewportSize({ width: 320, height: 680 });
  await capture('settings-320');
  await page.keyboard.press('Escape');
} finally {
  await browser.close();
  await app.close();
}
console.log(JSON.stringify({ errors, overflow, output: out }));
if (errors.length || overflow) process.exitCode = 1;
