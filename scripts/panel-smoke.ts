/// <reference types="chrome" />
// The packaged extension and real local service with a synthetic site, picker and native handshake.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server/main.ts';

const scratch = await mkdtemp(join(tmpdir(), 'piko-panel-test-'));
const extension = join(import.meta.dirname, '../build/extension');
const browser = await chromium.launchPersistentContext(join(scratch, 'profile'), {
  channel: 'chromium',
  headless: true,
  executablePath: process.env.PIKO_CHROME_PATH,
  args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
});
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  const extensionUrl = 'chrome-extension://' + new URL(worker.url()).host;
  await worker.evaluate(() => {
    chrome.runtime.sendNativeMessage = async () => {
      throw new Error('Native host has exited.');
    };
  });
  const target = await browser.newPage();
  const projectRoot = join(scratch, 'sample-site');
  await mkdir(projectRoot);
  const pageFile = join(projectRoot, 'index.html');
  const html = '<h1>Project page</h1>';
  await writeFile(pageFile, html);
  const runtime: typeof import('../server/source/source-runtime.ts') = createRequire(
    import.meta.url,
  )('../build/source-adapter/source-runtime.cjs');
  const rendered = runtime.transformSource(html, pageFile, projectRoot);
  assert.ok(rendered);
  await target.route('http://piko.test/', (route) =>
    route.fulfill({ contentType: 'text/html', body: rendered.code }),
  );
  await target.goto('http://piko.test/');
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id,
  );
  assert.ok(tabId);
  const panel = await browser.newPage(),
    errors: string[] = [];
  panel.on('pageerror', (error) => errors.push(error.message));
  await panel.goto(extensionUrl + '/panel.html?tabId=' + tabId);
  await panel.getByRole('heading', { name: 'Bridge unavailable' }).waitFor();
  assert.equal(
    await panel.locator('code').innerText(),
    process.env.PIKO_DEV === '1' ? 'npm run dev' : 'piko',
  );
  await panel.setViewportSize({ width: 320, height: 640 });
  assert.ok(await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.equal(await panel.locator('iframe').count(), 0);
  const service = await createApp({ storage: join(scratch, 'service') });
  try {
    await worker.evaluate(
      (pair) => {
        chrome.runtime.sendNativeMessage = async () => pair;
      },
      { origin: service.origin, token: service.token },
    );
    await panel.getByRole('button', { name: 'Retry' }).click();
    await panel.locator('#app[data-view="home"]').waitFor();
    await panel.locator('#choices .choice').first().waitFor();
    await panel.locator('#settings-button').click();
    await panel.getByRole('tab', {name:'General'}).click();
    for (const id of ['claude','codex']) {
      assert.equal(await panel.getByRole('textbox', {name:id + ' CLI path'}).inputValue(), '');
    }
    const recheck = panel.waitForRequest(req => new URL(req.url()).searchParams.get('providers') === 'refresh');
    await panel.locator('[data-key="check"]').click();
    await recheck;
    const pathField = panel.getByRole('textbox', {name:'claude CLI path'});
    const editPath = async (value: string) => {
      const reply = panel.waitForResponse(res => new URL(res.url()).pathname === '/api/settings');
      await pathField.fill(value);
      await pathField.press('Enter');
      assert.ok((await reply).ok());
      assert.equal(service.store.data.settings.claudePath, value);
    };
    await editPath(join(scratch, 'missing executable'));
    await panel.getByText('CLI executable not found at the configured path.').waitFor();
    await editPath('');
    await panel.getByText('CLI executable not found at the configured path.').waitFor({state:'hidden'});
    assert.equal(await pathField.inputValue(), '');
    await panel.locator('#settings-close').click();
    // Register from a real terminal working directory while the panel is open.
    const cli = join(import.meta.dirname, '../cli/piko.ts');
    const register = () => promisify(execFile)(process.execPath, [cli, '.'], {
      cwd: projectRoot,
      env: { ...process.env, PIKO_NEXT_STORAGE: join(scratch, 'service') },
      timeout: 10000,
    });
    await register();
    await register();
    assert.equal(service.store.data.projects.length, 1);
    const [saved] = service.store.data.projects;
    await panel.locator('#choices .choice').filter({ hasText: 'Open ' + saved.name }).waitFor();
    for (const width of [320, 480]) {
      await panel.setViewportSize({ width, height: 640 });
      await panel.locator('#project-button').click();
      await panel.getByRole('menuitem', { name: saved.name, exact: false }).first().waitFor();
      assert.ok(
        await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
      await panel.keyboard.press('Escape');
    }
    await panel
      .locator('#choices .choice')
      .filter({ hasText: 'Open ' + saved.name })
      .click();
    assert.equal(
      await panel.evaluate(() => localStorage.getItem('piko-next.shared.project')),
      saved.id,
    );
    await panel.locator('#source-badge').click();
    await panel.getByRole('group', { name: 'Run guide · ' + saved.name }).waitFor();
    for (const width of [320, 480]) {
      await panel.setViewportSize({ width, height: 740 });
      assert.ok(
        await panel.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      );
    }

    const check = panel.locator('[data-key="check:' + saved.id + '"]');
    await check.click();
    await panel
      .locator('.sl-result[data-state="connected"]')
      .waitFor({ timeout: 8000 })
      .catch(async () => {
        throw Error('Expected verified source: ' + (await panel.locator('.sl-result').innerText()));
      });
    await writeFile(pageFile, '<h1>Changed on disk</h1>');
    await check.click();
    await panel.locator('.sl-result[data-state="not-found"]').waitFor();

    // Only the native picker dialog is simulated; exercise the production import, preview
    // navigation, asset copy and export through the actual extension.
    const original = join(scratch, 'landing.html');
    const picker = join(scratch, 'choose-html');
    await writeFile(original, '<h1>Original page</h1>');
    await writeFile(picker, '#!/bin/sh\n[ "$1" = html ] || exit 1\necho "$PIKO_SMOKE_HTML"\n', {
      mode: 0o755,
    });
    process.env.PIKO_PROJECT_PICKER = picker;
    process.env.PIKO_SMOKE_HTML = JSON.stringify([original]);
    await panel.locator('[data-key="import-html"]').click();
    const imported = panel.locator('.project-row').filter({ hasText: 'landing.html' });
    await imported.waitFor();
    await imported.click();
    const project = service.store.data.projects.find((p) => p.kind === 'html');
    assert.ok(project);
    await writeFile(join(project.path, 'landing.html'), '<h1>Edited copy</h1>');
    await panel.getByRole('button', { name: 'preview', exact: true }).click();
    await target.getByRole('heading', { name: 'Edited copy' }).waitFor();
    assert.equal(await readFile(original, 'utf8'), '<h1>Original page</h1>');
    await panel.getByRole('button', { name: 'export ZIP' }).click();
    const download = panel.getByRole('link', { name: 'download ZIP' });
    await download.waitFor();
    const exported = await browser.request.get((await download.getAttribute('href'))!);
    assert.ok(exported.ok());
    assert.equal((await exported.body()).subarray(0, 2).toString(), 'PK');
    assert.equal(await panel.locator('iframe').count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      'PASS: panel reconnects; Source Link verifies the bound page, rejects stale files and fits 320/480px; imported HTML opens, edits and exports as an independent copy.',
    );
  } finally {
    await service.close();
  }
} finally {
  await browser.close();
}
