/// <reference types="chrome" />
// Real-browser smoke test for the Piko side panel (npm run test:ui).
//   1. Builds the source adapter and the Chrome extension with the project's own build entry
//      points.
//   2. Loads the built extension in a disposable Chrome profile against an isolated local service
//      and checks home, menus, stray drops and settings at narrow and wide panel sizes.
//   3. Runs scripts/panel-smoke.ts for the reconnect, Source Link and HTML import/export flows.
// Only the native-host handshake and the provider executables are fixtures; no provider CLI is
// started and no user profile, storage or running service is touched.
// Optional PIKO_CHROME_PATH=<Chrome executable>. The panel ships only inside the extension, so
// the separate website's mock-API and --real modes no longer exist.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createApp } from '../server/main.ts';

if (process.argv.includes('--real')) {
  console.error(
    'tests/frontend-smoke.ts --real was removed with the chat website: the service no longer ' +
      'serves a page to load. Run it without arguments; it starts its own isolated service.',
  );
  process.exit(2);
}

// Vite sets NODE_ENV during its production build; keep it out of the dev-server fixture.
await promisify(execFile)(process.execPath, [join(import.meta.dirname, '../scripts/build.ts')]);
const extension = join(import.meta.dirname, '../build/extension');
const output = await mkdtemp(join(tmpdir(), 'piko-next-smoke-'));
const sizes = [
  [480, 820],
  [320, 700],
  [360, 780],
  [390, 780],
  [350, 700],
  [600, 820],
  [1280, 800],
] as const;
// Every primary top bar control stays visible, named and inside the panel.
const CONTROLS = [
  '#project-button',
  '#conversations-button',
  '#new-chat-button',
  '#settings-button',
];

const service = await createApp({ storage: join(output, 'service') });
// The installed Node binary answers --version on every platform. Provider sessions are synthetic.
Object.assign(service.store.data.settings, { claudePath: process.execPath, codexPath: process.execPath });
await service.store.save();
// A long folder name: the top bar and menus must hold it at 320 px.
const projectPath = join(output, 'a-rather-long-project-folder-name-for-a-narrow-side-panel');
await mkdir(projectPath);
const project = await service.store.addProject(projectPath);

const browser = await chromium.launchPersistentContext(join(output, 'profile'), {
  channel: 'chromium',
  headless: true,
  executablePath: process.env.PIKO_CHROME_PATH,
  args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
});
const errors: string[] = [];
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  await worker.evaluate(
    (pair) => {
      chrome.runtime.sendNativeMessage = async () => pair;
    },
    { origin: service.origin, token: service.token },
  );
  await browser.newPage();
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id,
  );
  assert.ok(tabId);
  const page = await browser.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => {
    errors.push('native dialog used: ' + d.message());
    void d.dismiss();
  });
  await page.setViewportSize({ width: 480, height: 820 });
  await page.goto(
    'chrome-extension://' + new URL(worker.url()).host + '/panel.html?tabId=' + tabId,
  );
  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  async function layout(name: string, controls: readonly string[] = []) {
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await settle();
      const m = await page.evaluate(
        (selectors) => ({
          sw: document.documentElement.scrollWidth,
          w: window.innerWidth,
          controls: selectors.map((selector) => {
            const node = document.querySelector(selector),
              r = node?.getBoundingClientRect();
            return {
              selector,
              visible: !!r && r.width > 0 && r.height > 0,
              inside: !!r && r.left >= 0 && r.right <= window.innerWidth + 0.5,
              name: (node?.getAttribute('aria-label') || node?.textContent || '').trim(),
            };
          }),
        }),
        [...controls],
      );
      assert.ok(m.sw <= m.w, `${name}@${width}: no horizontal overflow (${m.sw}>${m.w})`);
      for (const c of m.controls) {
        assert.ok(c.visible && c.inside, `${name}@${width}: ${c.selector} visible in the panel`);
        assert.ok(c.name, `${name}@${width}: ${c.selector} has a name`);
      }
      assert.equal(await page.locator('iframe').count(), 0, 'the panel hosts no iframe');
      await page.screenshot({ path: join(output, `${name}-${width}x${height}.png`) });
    }
    await page.setViewportSize({ width: 480, height: 820 });
    await settle();
  }

  // Home: connected, bootstrapped and listing the saved folder.
  await page.locator('#app[data-view="home"]').waitFor();
  await page
    .locator('#choices .choice')
    .filter({ hasText: 'Open ' + project.name })
    .waitFor();
  assert.equal(await page.locator('#error').isVisible(), false, 'bootstrap succeeds');
  await layout('home', CONTROLS);

  // The decorative home mascot is a packaged image that actually loads.
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>('#home img#mascot');
    return !!img && img.complete && img.naturalWidth > 0;
  });
  assert.equal(await page.locator('#home img#mascot').getAttribute('alt'), '');

  // A file dropped outside a live terminal never navigates the panel and explains why.
  const homeUrl = page.url();
  const homeDrop = await page.evaluate((selector) => {
    const target = document.querySelector(selector);
    if (!target) return null;
    const transfer = new DataTransfer();
    transfer.items.add(new File(['hello'], 'note.txt', { type: 'text/plain' }));
    const fire = (type: string) => {
      const event = new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    return { over: fire('dragover'), drop: fire('drop'), href: location.href };
  }, '#home');
  assert.ok(homeDrop?.over && homeDrop.drop, 'dragover and drop are cancelled on home');
  assert.equal(homeDrop.href, homeUrl);
  assert.match(await page.locator('#error-text').innerText(), /Start a terminal first/);
  await page.click('#error-dismiss');
  await page.locator('#error').waitFor({ state: 'hidden' });

  // Escape closes a menu and returns focus to its button.
  await page.click('#new-chat-button');
  await page.locator('#new-chat-menu').waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await page.locator('#new-chat-menu').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'new-chat-button');

  // The long folder name fits the project menu at both ends of the supported widths.
  for (const width of [320, 480]) {
    await page.setViewportSize({ width, height: 700 });
    await page.click('#project-button');
    await page.getByRole('menuitem', { name: project.name }).first().waitFor();
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      `project menu@${width}: no horizontal overflow`,
    );
    await page.keyboard.press('Escape');
    await page.locator('#project-menu').waitFor({ state: 'hidden' });
  }
  await page.setViewportSize({ width: 480, height: 820 });

  // With the long-named folder selected, the top bar still shows every primary control and
  // home offers one explicit start per provider. Nothing is started.
  await page
    .locator('#choices .choice')
    .filter({ hasText: 'Open ' + project.name })
    .click();
  await page
    .locator('#choices .choice')
    .filter({ hasText: 'in ' + project.name })
    .first()
    .waitFor();
  await layout('home-project', CONTROLS);

  // Settings tabs render; Escape returns to home.
  await page.click('#settings-button');
  await page.locator('#settings').waitFor({ state: 'visible' });
  await page.click('#tab-general');
  await page.locator('#settings-panel [data-key="check"]').waitFor();
  await layout('settings-general');
  await page.click('#tab-skills');
  assert.equal(await page.locator('#tab-skills').getAttribute('aria-selected'), 'true');
  await layout('settings-skills');
  await page.click('#tab-projects');
  await page.locator('.project-row').filter({ hasText: project.name }).waitFor();
  await layout('settings-projects');
  await page.locator('#tab-projects').focus();
  await page.keyboard.press('Escape');
  await page.locator('#settings').waitFor({ state: 'hidden' });

  assert.equal(service.sessions.live.size, 0, 'no native CLI is started');
  assert.deepEqual(errors, [], 'no page errors or native dialogs');
  console.log('PASS: home, menus, stray drop and settings at ' + sizes.length + ' panel sizes.');
  console.log('screenshots in', output);
} finally {
  await browser.close();
  await service.close();
}

// The connection, Source Link and HTML import/export flows of the same built extension.
await import('../scripts/panel-smoke.ts');
