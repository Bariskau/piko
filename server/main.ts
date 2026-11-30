import { appData } from './storage-path.ts';
import http from 'node:http';
import {z} from 'zod';
import type {WebSocket} from 'ws';
import { writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Store, defaultStorage } from './store.ts';
import { Sessions } from './sessions.ts';
import { providers } from './cli.ts';
import { pick } from './picker.ts';
import { BrowserBridge } from './browser.ts';
import { FileWorkspaces } from './file-workspaces.ts';
import { SourceManager } from './source/source-manager.ts';
import { version, protocol } from './meta.ts';
import { Skills } from './skills.ts';
import { checkUpdate, stageUpdate } from '../cli/updates.ts';
import { FileDrags } from './file-paths.ts';

import { body, json, sameToken } from './http/responses.ts';
import { extensionOrigin } from './extension-origin.ts';
import { createApiRoutes } from './http/routes.ts';
import { createTransport } from './http/transport.ts';
import { createRpc } from './rpc.ts';
export { sameToken } from './http/responses.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
type SessionOptions=ConstructorParameters<typeof Sessions>[0];
type AppOptions=Pick<SessionOptions,'spawnImpl'|'createCodexImpl'|'history'> & {
  storage?:string;port?:number;onShutdown?:()=>void;nativeDragReader?:FileDrags['read'];
  pickImpl?:typeof pick;legacySkillsPath?:string|null;
};
const rpcRequest=z.object({session:z.string(),method:z.string(),args:z.record(z.string(),z.unknown()).optional()});

export async function createApp({
  storage = defaultStorage,
  port = 0,
  spawnImpl,
  createCodexImpl,
  history,
  onShutdown,
  nativeDragReader,
  pickImpl = pick,
  legacySkillsPath = storage === defaultStorage
    ? join(appData('Piko'), 'skills.yaml')
    : null,
}:AppOptions = {}) {
  const store = await new Store(storage).load(),
    token = randomBytes(32).toString('hex');
  const connectionPath = join(storage, 'connection.json');
  const skills = new Skills(storage, { legacyPath: legacySkillsPath });
  try {
    await skills.syncSeeds();
  } catch {
    // A broken or unwritable skill catalog must not prevent the CLI from starting.
    console.warn('Piko could not sync skill seeds. Check the skill catalog in Settings.');
  }
  const sessions = new Sessions({
    store,
    skills,
    mcpPath: join(root, 'server/mcp.ts'),
    connectionPath,
    spawnImpl,
    createCodexImpl,
    history,
  });
  sessions.on('error', (e) => console.error('Session persistence failed:', e.message));
  const browser = new BrowserBridge({ storage, sessions });
  const fileDrags = new FileDrags({ read: nativeDragReader });
  const workspaces = new FileWorkspaces(storage);
  const source = new SourceManager({ storage });
  const events = new Set<WebSocket>();
  let origin:string,
    providerCache:ReturnType<typeof providers>|null = null,
    closing:Promise<void>|undefined;
  const serviceStatus = () => ({
    running: true,
    version,
    protocol,
    runtimeRoot: root,
    browserConnected: browser.peer?.readyState === 1 && browser.tabs.size > 0,
    activeTerminals: [...sessions.live.values()].filter((s) => s.status === 'live').length,
    localServers: [...source.processes.values()].filter((s) => s.running).length,
  });
  const broadcast = (event:unknown) => {
    for (const ws of events) if (ws.readyState === 1) ws.send(JSON.stringify(event));
  };
  sessions.on('change', () => broadcast({ type: 'sessions' }));
  browser.on('change', () => broadcast({ type: 'browser', browser: browser.status() }));
  browser.on('selection', (value) => broadcast({ type: 'selection', ...value }));
  const bootstrap = async (refreshHistory = false) => ({
    providers: await (providerCache ??= providers({claudePath:store.data.settings.claudePath,codexPath:store.data.settings.codexPath})),
    ...store.data,
    sessions: refreshHistory ? await sessions.refreshHistory() : store.data.sessions,
    browser: browser.status(),
  });
  function assertPanelTab(id:string, tabId?:number|null) {
    const session = sessions.get(id);
    if (session.tabId !== null && (session.tabId < 0 || session.tabId !== tabId))
      throw Object.assign(
        new Error(
          'This terminal belongs to another Chrome tab. Open it there or start a new terminal here.',
        ),
        { code: 'other-tab' },
      );
  }
  const rpc = createRpc({ sessions, browser, store });
  const routes = createApiRoutes({
    store,
    sessions,
    browser,
    workspaces,
    source,
    skills,
    fileDrags,
    storage,
    pick,
    pickFiles: pickImpl,
    projectsChanged: () => broadcast({ type: 'projects' }),
    assertPanelTab,
    bootstrap,
    invalidateProviders: () => {
      providerCache = null;
    },
    close,
    onShutdown,
  });
  let staging = false, switching = false, mutations = 0;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers.host !== new URL(origin).host)
        return json(res, { error: 'Invalid host' }, 403);
      const url = new URL(req.url || '/', origin);
      const bearer = (req.headers.authorization || '').replace(/^Bearer /, '');
      if (url.pathname === '/rpc' && req.method === 'POST') {
        const data = rpcRequest.parse(await body(req, 50000)),
          s = sessions.get(data.session);
        if (!sameToken(bearer, s.token)) return json(res, { error: 'Unauthorized session' }, 403);
        s.used = true;
        s.idle.touch();
        return json(res, await rpc(data.session, data.method, data.args || {}));
      }
      if (!sameToken(bearer, token)) return json(res, { error: 'Unauthorized' }, 403);
      if (req.headers.origin && req.headers.origin !== origin && req.headers.origin !== extensionOrigin)
        return json(res, { error: 'Invalid origin' }, 403);
      if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
        if (url.searchParams.get('providers') === 'refresh') providerCache = null;
        const data = await bootstrap(url.searchParams.get('history') !== 'cached'),
          tab = browser.tabs.get(Number(url.searchParams.get('tabId')));
        if (url.searchParams.has('tabId'))
          data.browser = { connected: !!browser.peer && !!tab, ...tab };
        return json(res, data);
      }
      if (req.method === 'GET' && url.pathname === '/api/ping') return json(res, { ok: true });
      if (req.method === 'GET' && url.pathname === '/api/app-status')
        return json(res, serviceStatus());
      if (url.pathname === '/api/update/status' && (req.method==='GET'||req.method==='POST'))
        return json(res, await checkUpdate(version));
      if (req.method !== 'POST') return json(res, { error: 'Not found' }, 404);
      const d = z.record(z.string(),z.unknown()).parse(await body(req));
      if (switching) return json(res, {error:'Release switch in progress.'},409);
      if (url.pathname === '/api/update/apply') {
        if (staging) return json(res, {error:'Already preparing an update.'},409);
        staging = true;
        try {
          const activate = await stageUpdate(version);
          if (mutations || serviceStatus().activeTerminals)
            return json(res,{waiting:true,message:'Release downloaded. Finish live terminals, then choose Update again.'});
          switching = true;
          try { await activate(); } catch(error) { switching = false; throw error; }
          res.once('finish', () => setImmediate(() => close().then(() => onShutdown?.())));
          return json(res,{restarting:true});
        } finally { staging = false; }
      }
      const handle = routes.get(url.pathname);
      if (!handle) return json(res, { error: 'Not found' }, 404);
      if (url.pathname === '/api/shutdown' && d.confirm === true) {
        if (mutations || staging || serviceStatus().activeTerminals)
          return json(res,{error:'Finish live terminals and pending operations before stopping.'},409);
        switching = true;
      }
      mutations++;
      try { return await handle(d, res); } finally { mutations--; }
    } catch (e) {
      if (!res.headersSent) json(res, { error: e instanceof Error ? e.message : 'Invalid request' }, 400);
      else res.end();
    }
  });
  const wss = createTransport({
    server,
    getOrigin: () => origin,
    token,
    sessions,
    browser,
    events,
    assertPanelTab,
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address=server.address();
  if(!address||typeof address==='string') throw Error('Expected a loopback TCP listener.');
  origin = 'http://127.0.0.1:' + address.port;
  await writeFile(
    connectionPath,
    JSON.stringify({ origin, token, pid: process.pid, version, protocol, runtimeRoot: root }),
    { mode: 0o600 },
  );
  function close() {
    if (closing) return closing;
    closing = (async () => {
      // Stop accepting HTTP connections and upgrades before disconnecting the panel.
      // The extension can start its next connection as soon as the old socket closes.
      const httpClosed = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      wss.close();
      for (const client of wss.clients) client.terminate();
      fileDrags.close();
      source.close();
      sessions.dispose();
      for (const id of workspaces.servers.keys()) await workspaces.stop(id);
      await httpClosed;
      await store.pending;
    })();
    return closing;
  }
  return { origin, token, store, sessions, browser, server, close };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const app = await createApp({
    storage: process.env.PIKO_NEXT_STORAGE || defaultStorage,
    onShutdown: () => process.exit(0),
  });
  console.log('Piko ready at ' + app.origin + ' (open using the Chrome extension or menu-bar app)');
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
    process.exit();
  };
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}
