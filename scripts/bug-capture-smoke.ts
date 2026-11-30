/// <reference types="chrome" />
// Real Chrome debugger, packaged extension and service; synthetic site and PTY.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createApp } from '../server/main.ts';
import { bugReport } from '../server/bug-report.ts';

const scratch = await mkdtemp(join(tmpdir(), 'piko-bug-smoke-'));
const extension = join(import.meta.dirname, '../build/extension');
const writes: string[] = [];
const app = await createApp({
  storage: join(scratch, 'service'),
  createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
  spawnImpl: () => ({
    write: (s) => writes.push(s),
    onExit() {},
    onData() {},
    resize() {},
    kill() {},
  }),
});
const site = createServer((req, res) => {
  res.writeHead(req.url === '/' ? 200 : 422, { 'Content-Type': 'text/html' });
  res.end('Synthetic test page');
});
await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launchPersistentContext(join(scratch, 'profile'), {
  channel: 'chromium',
  headless: true,
  executablePath: process.env.PIKO_CHROME_PATH,
  args: [`--load-extension=${extension}`, `--disable-extensions-except=${extension}`],
});
try {
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + address.port);
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent('serviceworker'));
  await worker.evaluate(
    (pair) => {
      chrome.runtime.sendNativeMessage = async () => pair;
    },
    { origin: app.origin, token: app.token },
  );
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id,
    page.url(),
  );
  assert.ok(tabId);
  const panel = await browser.newPage();
  const panelUrl = 'chrome-extension://' + new URL(worker.url()).host + '/panel.html?tabId=' + tabId;
  await panel.goto(panelUrl);
  const deadline = Date.now()+10000;
  while (!app.browser.tabs.has(tabId) && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
  assert.ok(app.browser.tabs.has(tabId),'bind the tab before creating its terminal');
  const project = await app.store.addProject(scratch);
  const s = await app.sessions.create({
    provider: process.env.PIKO_SMOKE_PROVIDER === 'codex' ? 'codex' : 'claude',
    projectId: project.id,
    tabId,
  });
  await panel.addInitScript(
    ({ tabId, id }) => {
      localStorage.setItem('piko-next.tab.' + tabId + '.session', id);
    },
    { tabId, id: s.id },
  );
  await panel.reload();
  await panel.bringToFront();
  await panel.waitForFunction(() => {
    const pick = document.querySelector<HTMLButtonElement>('[data-browser="pick"]');
    return pick && !pick.disabled && pick.getBoundingClientRect().width > 0;
  });
  await panel.setViewportSize({ width: 320, height: 560 });
  const start = panel.getByRole('button', { name: 'Record a bug', exact: true }),
    stop = panel.getByRole('button', { name: 'Stop bug capture' });
  const tooltip = panel.getByRole('tooltip');
  for (const width of [320, 480]) {
    await panel.setViewportSize({width, height: 560});
    for (const [control, name] of [
      ['[data-browser="pick"]','Pick element'], ['[data-browser="grid"]','Page grid'],
      ['[data-browser="shot"]','Screenshot'], ['[data-browser="region"]','Region'],
      ['[data-browser="frames"]','Animation frames'], ['#file-button','Add files'],
      ['.bug-trigger','bug'], ['#stop-button','Stop'],
    ]) {
      const button = panel.locator(control);
      await button.waitFor({ state: 'visible' });
      await button.scrollIntoViewIfNeeded();
      const rect = await button.boundingBox();
      assert.ok(rect);
      // The toolbar explains disabled controls too, including Stop on an idle terminal.
      await button.hover({ force: true });
      await tooltip.filter({hasText:name}).waitFor();
      const box = await tooltip.boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= rect.y);
      assert.equal(await button.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
      if (name === 'Animation frames') {
        if (process.env.PIKO_SMOKE_SCREENSHOTS) await panel.screenshot({path:join(process.env.PIKO_SMOKE_SCREENSHOTS, 'toolbar-' + width + '.png')});
        await tooltip.hover();
        assert.ok(await tooltip.isVisible());
      }
    }
    await panel.keyboard.press('Escape');
    await tooltip.waitFor({state:'hidden'});
    await panel.locator('[data-browser="region"]').focus();
    await panel.keyboard.press('Tab');
    await tooltip.filter({hasText:'Animation frames'}).waitFor();
    assert.ok(await panel.locator('[data-browser="frames"]').evaluate(el => el === document.activeElement));
    await panel.keyboard.press('Escape');
    await tooltip.waitFor({state:'hidden'});
  }
  await panel.setViewportSize({width:320, height:560});
  for (const action of ['Discard', 'Add to chat']) {
    await start.click();
    await stop.waitFor();
    await page.evaluate(async () => {
      console.error('PRIVATE-SENTINEL');
      await (await fetch('/api/users/private-user?token=PRIVATE-SENTINEL')).text();
    });
    await stop.click();
    await panel.getByText('Review events', { exact: true }).click();
    await panel.getByText(/GET \/api\/users\/:… · 422/).waitFor();
    assert.ok(!(await panel.locator('.bug-card').innerText()).includes('PRIVATE-SENTINEL'));
    await panel.getByRole('button', { name: action, exact: true }).click();
    await panel.locator('.bug-card').waitFor({ state: 'hidden' });
    if (action === 'Discard') {
      assert.equal((await app.browser.selections(s.id)).length, 0);
      assert.deepEqual(writes, []);
    }
  }
  const [capture] = await app.browser.selections(s.id);
  assert.equal(capture.reference, '[Bug:1]');
  const parsed = bugReport.parse((await app.browser.selection(s.id,capture.id)).details);
  assert.ok(parsed.events.some((e) => e.kind === 'error' && e.category === 'Console error'));
  assert.ok(!JSON.stringify(capture).includes('private-user'));
  assert.deepEqual(writes, ['\x1b[200~ [Bug:1] \x1b[201~']);
  const wrongTab = await fetch(app.origin + '/api/browser/bug', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: s.id, tabId: tabId + 1, report: parsed }),
  });
  assert.equal(wrongTab.ok, false);
  await start.click();
  await stop.waitFor();
  await page.reload();
  await panel
    .locator('.bug-card')
    .getByText(/navigation/)
    .waitFor();
  await panel.getByRole('button', { name: 'Discard', exact: true }).click();
  assert.equal((await app.browser.selections(s.id)).length, 1);
  // A dashboard shortcut can consume keydown before the injected picker sees it.
  // Lose the HTTP disconnect fallback: panel cancellation must still remove the page overlay.
  const callTab = app.browser.callTab.bind(app.browser);
  app.browser.callTab = (tab,name,args) => name === 'cancel-pick'
    ? Promise.resolve({}) : callTab(tab,name,args);
  await page.evaluate(() => window.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true));
  await page.evaluate(() => {
    const target = document.createElement('button');
    target.id = 'after-cancel';
    target.textContent = 'Ordinary page action';
    target.onclick = () => { target.dataset.clicked = 'true'; };
    document.body.append(target);
  });
  for (const [width,action,where] of [[320,'pick','page'],[320,'pick','panel'],[480,'region','page'],[320,'region','button'],[480,'frames','panel']] as const) {
    await panel.setViewportSize({width,height:560});
    const tool = panel.locator('[data-browser="'+action+'"]');
    await tool.click();
    await page.locator('[data-piko-overlay]').waitFor();
    if (where === 'button') await tool.click();
    else await (where === 'panel' ? panel : page).keyboard.press('Escape');
    await page.locator('[data-piko-overlay]').waitFor({state:'detached'});
    await panel.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('[data-browser="shot"]')?.disabled);
    assert.equal(await tool.getAttribute('aria-pressed'),'false');
    const target = page.locator('#after-cancel');
    await target.hover();
    assert.equal(await page.locator('[data-piko-overlay]').count(),0,'Esc removes the picker before any click');
    await target.evaluate(el=>el.removeAttribute('data-clicked'));
    await target.click();
    assert.equal(await target.getAttribute('data-clicked'),'true');
    assert.equal(await page.locator('[data-piko-overlay]').count(),0);
    assert.equal((await app.browser.selections(s.id)).length,1,'no selection after cancelling');
    assert.equal(writes.length,1,'no draft insertion after cancelling');
  }
  await page.addStyleTag({content:'@keyframes sample { from { background:#e33 } to { background:#33e } } html { animation: sample 750ms linear infinite alternate }'});
  const frames = panel.locator('[data-browser="frames"]');
  await frames.click();
  await page.locator('[data-piko-overlay]').waitFor();
  await page.mouse.move(5,5); await page.mouse.down(); await page.mouse.move(185,125); await page.mouse.up();
  await panel.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('[data-browser="shot"]')?.disabled);
  const saved = (await app.browser.selections(s.id)).find(item => item.label==='Animation frames');
  assert.ok(saved);
  const sheet = await app.browser.selection(s.id,saved.id);
  assert.ok(sheet.image && sheet.image.mimeType==='image/jpeg');
  const colors=await panel.evaluate(async data=>{
    const image=new Image(); image.src='data:image/jpeg;base64,'+data; await image.decode();
    const canvas=document.createElement('canvas'); canvas.width=image.width; canvas.height=image.height;
    const ctx=canvas.getContext('2d')!; ctx.drawImage(image,0,0);
    return Array.from({length:6},(_,i)=>Array.from(ctx.getImageData((i%3)*180+90,Math.floor(i/3)*140+60,1,1).data).join(','));
  },sheet.image.data);
  assert.ok(new Set(colors).size>1,'the sheet shows changing pixels inside the selected region');
  const rpc = await fetch(app.origin+'/rpc',{method:'POST',headers:{Authorization:'Bearer '+app.sessions.get(s.id).token,'Content-Type':'application/json'},body:JSON.stringify({session:s.id,method:'capture_animation_frames',args:{region:{x:0,y:0,width:160,height:80},count:3,intervalMs:80}})});
  assert.equal(rpc.status,200);
  const result=await rpc.json();
  assert.equal(result.timesMs.length,3);
  assert.ok(result.image.data.length>100);
  // Reproduce 0.5.0's wire behaviour: ready without capabilities; no token on the
  // service-to-extension picker request. All selection and screenshot work stays real.
  await panel.route('**/api/browser/context',route=>route.fulfill({json:{ready:true,state:'ready'}}));
  app.browser.callTab=(id,name,args)=>callTab(id,name,name==='pick'||name==='region'?{}:args);
  const pick=panel.locator('[data-browser="pick"]');
  await pick.click();
  await page.locator('[data-piko-overlay]').waitFor();
  await page.locator('#after-cancel').click();
  await panel.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('[data-browser="shot"]')?.disabled);
  assert.ok(writes.at(-1)?.includes('[Element:'),'legacy Pick inserts a real attachment');
  const count=writes.length;
  for (const action of ['pick','region']) {
    await panel.locator('[data-browser="'+action+'"]').click();
    await page.locator('[data-piko-overlay]').waitFor();
    await panel.keyboard.press('Escape');
    await page.locator('[data-piko-overlay]').waitFor({state:'detached'});
    await page.locator('#after-cancel').hover();
    await panel.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('[data-browser="shot"]')?.disabled);
    assert.equal(writes.length,count);
  }
  console.log(
    'PASS: real 422 and console error, redaction, discard, draft-only attachment, tab binding and navigation stop.',
  );
} finally {
  await browser.close();
  site.close();
  await app.close();
}
