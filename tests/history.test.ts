import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import type { StoredState } from '../server/state-schema.ts';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  appendFile,
  open,
  stat,
  utimes,
  rename,
  rm,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { NativeHistory, createCodexConversation } from '../server/native-history.ts';
import { launchArguments } from '../server/cli.ts';
import { createApp } from '../server/main.ts';

class PTY extends EventEmitter {
  input: string[] = [];
  onData(fn: (data: string) => void) {
    this.on('data', fn);
  }
  onExit(fn: (event: { exitCode: number }) => void) {
    this.on('exit', fn);
  }
  write(value: string) {
    this.input.push(value);
  }
  resize() {}
  kill() {
    this.emit('exit', { exitCode: 0 });
  }
}

test('provider arguments resume one exact identity; generic history is rejected', () => {
  for (const provider of ['claude', 'codex'] as const) {
    assert.throws(
      () => launchArguments(provider, { id: randomUUID(), resume: true, projectPath: '/fixture', mcpPath: '/mcp.ts' }),
      /exact saved/,
    );
    const id = randomUUID(),
      nativeSessionId = randomUUID(),
      args = launchArguments(provider, {
        id,
        nativeSessionId,
        resume: true,
        projectPath: '/fixture',
        mcpPath: '/mcp.ts',
      });
    const index = args.indexOf(provider === 'claude' ? '--resume' : 'resume');
    assert.equal(args[index + 1], nativeSessionId);
    assert.ok(!args.includes('--last'));
    assert.ok(args.some((a) => a.includes(id))); // Piko MCP still uses its original ownership ID.
  }
});

const rpcRequest = z.object({ id: z.number().optional(), method: z.string(), params: z.unknown() });
type RpcRequest = z.infer<typeof rpcRequest>;
type SpawnAllocator = NonNullable<Parameters<typeof createCodexConversation>[0]['spawnImpl']>;

function allocatorProcess(handler: (message: RpcRequest) => object | null, requests: RpcRequest[]) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill() {
      child.emit('exit', 0);
      return true;
    },
  });
  const stdin = new Writable({
    write(chunk, _, done) {
      const message = rpcRequest.parse(JSON.parse(String(chunk)));
      requests.push(message);
      if (message.id) {
        const response = handler(message);
        if (response)
          setImmediate(() => child.stdout.write(JSON.stringify({ id: message.id, ...response }) + '\n'));
      }
      done();
    },
  });
  stdin.on('finish', () => child.emit('exit', 0));
  return Object.assign(child, { stdin });
}
test('Codex allocates and persists its ID without inference, native history scans, or config overrides', async () => {
  const id = randomUUID(),
    requests: RpcRequest[] = [];
  let invocation: Parameters<SpawnAllocator> | undefined;
  const identity = await createCodexConversation({
    executable: '/native/codex',
    projectPath: '/fixture',
    title: 'Piko fixture',
    spawnImpl: (...args) => {
      invocation = args;
      return allocatorProcess(
        (m) => ({
          result:
            m.method === 'thread/start' ? { thread: { id, path: '/owned/' + id + '.jsonl' } } : {},
        }),
        requests,
      );
    },
  });
  assert.equal(identity.nativeSessionId, id);
  assert.equal(identity.nativeInitialTitle, 'Piko fixture');
  assert.deepEqual(
    requests.map((r) => r.method),
    ['initialize', 'initialized', 'thread/start', 'thread/name/set'],
  );
  assert.deepEqual(requests.find((r) => r.method === 'thread/start')?.params, { cwd: '/fixture' });
  assert.deepEqual(requests.at(-1)?.params, { threadId: id, name: 'Piko fixture' });
  assert.ok(invocation);
  assert.deepEqual(invocation.slice(0, 2), [
    '/native/codex',
    ['app-server', '--listen', 'stdio://'],
  ]);
  assert.equal(invocation[2].env?.CLAUDECODE, undefined);
});
test('Codex allocation fails clearly on unsupported methods, invalid IDs and bounded timeout', async () => {
  for (const failure of ['rpc', 'id', 'timeout']) {
    const requests: RpcRequest[] = [];
    let child: ReturnType<typeof allocatorProcess> | undefined;
    const spawnImpl = () =>
      (child = allocatorProcess((m) => {
        if (failure === 'timeout') return null;
        if (m.method === 'thread/start')
          return failure === 'rpc'
            ? { error: { message: 'Unsupported thread API' } }
            : { result: { thread: { id: '--last' } } };
        return { result: {} };
      }, requests));
    await assert.rejects(
      () =>
        createCodexConversation({
          executable: '/codex',
          projectPath: '/fixture',
          spawnImpl,
          timeoutMs: 30,
        }),
      /Unsupported|valid conversation ID|timed out/,
    );
    assert.ok(child?.stdin.writableEnded);
    assert.ok(!requests.some((r) => r.method === 'turn/start'));
  }
});

test('history reads only exact owned native files and refuses mismatched or missing transcripts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'piko-history-files-')),
    codexHome = join(root, 'codex'),
    claudeHome = join(root, 'claude'),
    project = { path: '/fixture' };
  await mkdir(codexHome);
  const history = new NativeHistory({ codexHome, claudeHome });
  const id = randomUUID(),
    other = randomUUID(),
    folder = join(claudeHome, 'projects', '-fixture');
  await mkdir(folder, { recursive: true });
  const file = join(folder, id + '.jsonl'),
    unrelated = join(folder, other + '.jsonl');
  await writeFile(
    file,
    JSON.stringify({ type: 'user', sessionId: id, message: { content: 'Build the chosen card' } }) +
      '\n',
  );
  await writeFile(unrelated, 'Unrelated CLI history must not be parsed');
  const detail = await history.describe({ provider: 'claude', nativeSessionId: id }, project);
  assert.equal(detail.canResume, true);
  assert.equal(detail.title, 'Build the chosen card');
  assert.deepEqual([...history.cache.keys()], [file]);
  assert.equal(
    (await history.describe({ provider: 'claude', nativeSessionId: randomUUID() }, project))
      .canResume,
    false,
  );
  assert.equal((await history.describe({ provider: 'codex' }, project)).canResume, false);
  await writeFile(file, JSON.stringify({ sessionId: other }));
  assert.equal(
    (await history.describe({ provider: 'claude', nativeSessionId: id }, project)).canResume,
    false,
  );
  const rollout = join(codexHome, id + '.jsonl');
  await writeFile(rollout, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
  const db = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  db.exec(
    'CREATE TABLE threads(id TEXT, name TEXT, title TEXT, first_user_message TEXT, rollout_path TEXT, archived INTEGER)',
  );
  db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    'Piko fixture',
    'Piko fixture',
    'My first real prompt',
    rollout,
    0,
  );
  assert.equal(
    (
      await history.describe(
        { provider: 'codex', nativeSessionId: id, nativeInitialTitle: 'Piko fixture' },
        project,
      )
    ).title,
    'My first real prompt',
  );
  db.prepare('UPDATE threads SET name = ? WHERE id = ?').run('Renamed Codex task', id);
  assert.equal(
    (await history.describe({ provider: 'codex', nativeSessionId: id }, project)).title,
    'Renamed Codex task',
  );
  db.prepare('UPDATE threads SET archived = 1 WHERE id = ?').run(id);
  db.close();
  assert.match(
    (await history.describe({ provider: 'codex', nativeSessionId: id }, project))
      .resumeUnavailableReason ?? '',
    /archived/,
  );
});

const jsonl = (...records: unknown[]) => records.map((record) => JSON.stringify(record) + '\n').join('');
async function claudeFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'piko-history-titles-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const claudeHome = join(root, 'claude'),
    project = { path: '/fixture' },
    id = randomUUID(),
    folder = join(claudeHome, 'projects', '-fixture'),
    file = join(folder, id + '.jsonl'),
    meta = { provider: 'claude', nativeSessionId: id },
    history = new NativeHistory({ claudeHome });
  await mkdir(folder, { recursive: true });
  const record = (type: string, value: unknown) => ({
    type,
    sessionId: id,
    ...(type === 'user'
      ? { message: { content: value } }
      : { [type === 'custom-title' ? 'customTitle' : 'aiTitle']: value }),
  });
  await writeFile(file, jsonl(record('user', 'https://example.com/demo')));
  return { root, claudeHome, project, id, file, meta, history, record };
}

test('Claude uses the latest valid custom title, then AI title, then the first user message', async (t) => {
  const { history, meta, project, file, record } = await claudeFixture(t);
  assert.equal((await history.describe(meta, project)).title, 'https://example.com/demo');
  await appendFile(
    file,
    jsonl(record('ai-title', 'Old automatic title'), record('ai-title', 'Örnek sayfa başlığı')),
  );
  assert.equal((await history.describe(meta, project)).title, 'Örnek sayfa başlığı');
  await appendFile(
    file,
    jsonl(
      record('custom-title', 'Old manual title'),
      record('custom-title', '  Örnek\n\tbağlantı\u0000 düzenlemesi  '),
      record('ai-title', 'A later AI title must not replace the manual title'),
      record('custom-title', ''),
      record('custom-title', { unexpected: true }),
    ),
  );
  const detail = await history.describe(meta, project);
  assert.equal(detail.title, 'Örnek bağlantı düzenlemesi');
  assert.equal(detail.canResume, true);
  const cached = history.cache.get(file);
  assert.deepEqual(await history.describe(meta, project), detail);
  assert.equal(history.cache.get(file), cached, 'unchanged transcripts reuse their summary');
  await appendFile(file, jsonl(record('custom-title', 'x'.repeat(300))));
  assert.equal((await history.describe(meta, project)).title, 'x'.repeat(180));
});

test('Claude ignores foreign, malformed and embedded title records without altering the transcript', async (t) => {
  const { history, meta, project, file, record } = await claudeFixture(t);
  await appendFile(
    file,
    'null\n42\n[]\n{broken\n' +
      jsonl(
        { ...record('custom-title', 'Foreign title'), sessionId: randomUUID() },
        { type: 'ai-title', aiTitle: 'No identity' },
        { ...record('custom-title', 'Nested title'), type: 'assistant' },
        record('ai-title', ' \t\n'),
        record('custom-title', 123),
        record('user', JSON.stringify(record('custom-title', 'Embedded title'))),
      ),
  );
  const before = await readFile(file);
  const detail = await history.describe(meta, project);
  assert.equal(detail.title, 'https://example.com/demo');
  assert.equal(detail.canResume, true);
  assert.deepEqual(await readFile(file), before);
  await writeFile(
    file,
    jsonl({ ...record('custom-title', 'Wrong session'), sessionId: randomUUID() }),
  );
  assert.equal((await history.describe(meta, project)).canResume, false);
});

test('Claude finds /rename after a 50 MB tool record and keeps it after it leaves the tail window', async (t) => {
  const { history, meta, project, file, record, claudeHome } = await claudeFixture(t);
  await appendFile(file, jsonl(record('ai-title', 'Automatic title in the prefix')));
  const handle = await open(file, 'a');
  try {
    await handle.write('{"type":"assistant","message":{"content":"');
    const block = Buffer.alloc(1024 * 1024, 'x');
    for (let i = 0; i < 50; i++) await handle.write(block);
    await handle.write('"}}\n');
  } finally {
    await handle.close();
  }
  await appendFile(file, jsonl(record('custom-title', 'Uzun sohbet')));
  assert.equal((await history.describe(meta, project)).title, 'Uzun sohbet');
  const scanned = history.cache.get(file);
  assert.ok(scanned);
  assert.equal(scanned.titleOffset, (await stat(file)).size);
  assert.ok(
    JSON.stringify(scanned).length < 1024,
    'the cache contains labels, not conversation text',
  );
  // The rename is now in neither the first nor last 2 MB. A fresh process must still find it.
  await appendFile(
    file,
    jsonl({ type: 'assistant', message: { content: 'x'.repeat(3 * 1024 * 1024) } }),
  );
  assert.equal((await history.describe(meta, project)).title, 'Uzun sohbet');
  assert.equal(
    (await new NativeHistory({ claudeHome }).describe(meta, project)).title,
    'Uzun sohbet',
  );
});

test('Claude handles split UTF-8 title records, partial appends and an EOF record without a newline', async (t) => {
  const { history, meta, project, file, record, claudeHome } = await claudeFixture(t);
  const title = Buffer.from(JSON.stringify(record('custom-title', 'Türkçe başlık 🎯')));
  const utf8Start = title.indexOf(Buffer.from('🎯'));
  const prefix = await readFile(file);
  const fillerLength = 64 * 1024 - prefix.length - utf8Start - 5;
  // Position the emoji across a 64 KB read boundary without padding the metadata record.
  await appendFile(file, JSON.stringify('x'.repeat(fillerLength)) + '\n');
  assert.equal((await stat(file)).size + utf8Start, 64 * 1024 - 2);
  await appendFile(file, title.subarray(0, utf8Start + 2));
  assert.equal((await history.describe(meta, project)).title, 'https://example.com/demo');
  await appendFile(file, title.subarray(utf8Start + 2));
  assert.equal((await history.describe(meta, project)).title, 'Türkçe başlık 🎯');
  assert.equal(
    (await new NativeHistory({ claudeHome }).describe(meta, project)).title,
    'Türkçe başlık 🎯',
  );
  await appendFile(file, '\n' + jsonl(record('ai-title', 'Later AI title')));
  assert.equal((await history.describe(meta, project)).title, 'Türkçe başlık 🎯');
});

test('Claude invalidates title summaries on size changes, truncation and file replacement', async (t) => {
  const { history, meta, project, file, record } = await claudeFixture(t);
  await appendFile(file, jsonl(record('custom-title', 'Original name')));
  assert.equal((await history.describe(meta, project)).title, 'Original name');
  const before = await stat(file);
  await appendFile(file, jsonl(record('custom-title', 'Renamed with the same mtime')));
  await utimes(file, before.atime, before.mtime);
  assert.equal((await history.describe(meta, project)).title, 'Renamed with the same mtime');
  await writeFile(file, jsonl(record('user', 'Rewritten first message')));
  assert.equal((await history.describe(meta, project)).title, 'Rewritten first message');
  await appendFile(file, jsonl(record('custom-title', 'Discard when file is replaced')));
  await history.describe(meta, project);
  const replacement = file + '.replacement';
  await writeFile(
    replacement,
    jsonl(record('user', 'Replacement first message'), record('ai-title', 'Replacement AI title'), {
      padding: 'x'.repeat(1000),
    }),
  );
  await rename(replacement, file);
  assert.equal((await history.describe(meta, project)).title, 'Replacement AI title');
});

test('history refresh persists Claude renames for existing Piko conversations without starting a terminal', async (t) => {
  const { root, claudeHome, id } = await claudeFixture(t);
  const storage = join(root, 'piko');
  const app = await createApp({
    storage,
    history: new NativeHistory({ claudeHome }),
    spawnImpl: () => assert.fail('History refresh must not launch a CLI'),
  });
  t.after(() => app.close());
  const project = await app.store.addProject(root);
  const folder = join(claudeHome, 'projects', project.path.replace(/[^a-zA-Z0-9]/g, '-'));
  await mkdir(folder, { recursive: true });
  const file = join(folder, id + '.jsonl');
  await writeFile(
    file,
    jsonl(
      {
        type: 'user',
        sessionId: id,
        message: { content: 'https://example.com/demo' },
      },
      { type: 'ai-title', sessionId: id, aiTitle: 'Automatic demo title' },
    ),
  );
  const meta: StoredState['sessions'][number] = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    provider: 'claude',
    nativeSessionId: id,
    projectId: project.id,
    status: 'exited',
    title: 'Old first-message title',
  };
  app.store.data.sessions.push(meta);
  await app.sessions.refreshHistory();
  assert.equal(meta.title, 'Automatic demo title');
  await appendFile(
    file,
    jsonl({ type: 'custom-title', sessionId: id, customTitle: 'User-selected demo title' }),
  );
  const response = await fetch(app.origin + '/api/bootstrap', {
    headers: { Authorization: 'Bearer ' + app.token },
  });
  assert.equal(response.status, 200);
  const bootstrap = z.object({ sessions: z.array(z.object({ id: z.string(), title: z.string() })) }).parse(await response.json());
  assert.equal(bootstrap.sessions.find((s) => s.id === meta.id)?.title, 'User-selected demo title');
  const saved = JSON.parse(await readFile(join(storage, 'state.json'), 'utf8'));
  assert.equal(saved.sessions[0].title, 'User-selected demo title');
  assert.equal(saved.sessions[0].nativeSessionId, id);
  assert.equal(app.sessions.live.size, 0);
});

test('exact Piko resume preserves row and selection ownership, rotates token, serializes duplicate requests', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-history-resume-')),
    launches: { args: string[]; term: PTY }[] = [];
  const history = {
    describe: async (meta: Parameters<NativeHistory['describe']>[0]) => ({
      canResume: !!meta.nativeSessionId,
      resumeUnavailableReason: meta.nativeSessionId ? undefined : 'No native ID',
    }),
  };
  const app = await createApp({
    storage,
    history,
    createCodexImpl: async () => ({ nativeSessionId: randomUUID() }),
    spawnImpl: (file, args) => {
      const term = new PTY();
      launches.push({ args, term });
      return term;
    },
  });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  for (const provider of ['claude', 'codex'] as const) {
    const meta = await app.sessions.create({ provider, projectId: project.id, tabId: 42 }),
      id = meta.id,
      createdAt = meta.createdAt,
      nativeId = meta.nativeSessionId;
    const previous = app.sessions.get(id),
      token = previous.token;
    app.browser.call = async () => ({ element: { text: 'Original selection' } });
    const { selection } = await app.browser.capture(id, 'pick');
    assert.ok(selection);
    app.sessions.close(id);
    const count = launches.length;
    const [a, b] = await Promise.all([
      app.sessions.resume({ id, tabId: 42 }),
      app.sessions.resume({ id, tabId: 42 }),
    ]);
    assert.equal(a.id, id);
    assert.equal(b.id, id);
    assert.equal(launches.length, count + 1);
    assert.equal(a.nativeSessionId, nativeId);
    assert.equal(a.createdAt, createdAt);
    assert.ok(a.startedAt);
    assert.equal(app.store.data.sessions.filter((s) => s.id === id).length, 1);
    assert.notEqual(app.sessions.get(id).token, token);
    assert.equal(
      z.object({ element: z.object({ text: z.string() }) }).parse((await app.browser.selection(id, selection.id)).details).element.text,
      'Original selection',
    );
    assert.equal(selection.reference, '[Element:1]');
    assert.equal((await app.browser.selection(id, selection.reference)).id, selection.id);
    const args = launches.at(-1)?.args;
    assert.ok(args);
    assert.equal(args[args.indexOf(provider === 'claude' ? '--resume' : 'resume') + 1], nativeId);
    await assert.rejects(() => app.sessions.resume({ id, tabId: 99 }), /another Chrome tab/);
    assert.throws(() => app.sessions.command(id, 'resume'), /Piko History/);
    await assert.rejects(
      () => app.sessions.create({ provider, projectId: project.id, resume: true }),
      /History/,
    );
    const response = await fetch(app.origin + '/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ session: id, method: 'skills' }),
    });
    assert.equal(response.status, 403);
  }
  await assert.rejects(() => app.sessions.resume({ id: randomUUID() }), /not found/);
});

test('exit drains pending output, releases each screen and leaves saved chats out of idle refresh', async t => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-exit-perf-'));
  const seen: string[] = [];
  const app = await createApp({
    storage,
    spawnImpl: () => new PTY(),
    history: { describe: async meta => {
      if (meta.nativeSessionId) seen.push(meta.nativeSessionId);
      return { canResume: true };
    } },
  });
  t.after(async () => { await app.close(); await rm(storage, {recursive:true, force:true}); });
  const project = await app.store.addProject(storage);
  const events: string[] = [];
  app.sessions.on('output', (_id, data) => events.push(data));
  app.sessions.on('exit', () => events.push('exit'));
  for (let i = 0; i < 15; i++) {
    const meta = await app.sessions.create({ provider:'claude', projectId:project.id });
    const live = app.sessions.get(meta.id);
    assert.ok(live.term instanceof PTY);
    live.term.emit('data', 'last line');
    app.sessions.close(meta.id);
    await live.write;
    assert.equal(app.sessions.live.size, 0);
    assert.deepEqual(events.splice(0), ['last line', 'exit']);
  }
  const headers = { Authorization:'Bearer ' + app.token };
  await app.sessions.refreshHistory('live');
  const cached = await fetch(app.origin + '/api/bootstrap?history=cached', {headers});
  assert.equal((await cached.json()).sessions.length, 15);
  assert.deepEqual(seen, []);
  const active = await app.sessions.create({provider:'claude', projectId:project.id});
  await app.sessions.refreshHistory('live');
  assert.deepEqual(seen.splice(0), [active.nativeSessionId]);
  const full = await fetch(app.origin + '/api/bootstrap?history=refresh', {headers});
  assert.equal((await full.json()).sessions.length, 16);
  assert.equal(new Set(seen).size, 16);
});

test('legacy Claude recovery confirms exact UUID and persisted history contains only Piko rows', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-history-legacy-')),
    known = randomUUID(),
    unknown = randomUUID();
  const history = {
    describe: async (meta: Parameters<NativeHistory['describe']>[0]) => ({
      canResume: meta.nativeSessionId === known,
      resumeUnavailableReason:
        meta.nativeSessionId === known ? undefined : 'No exact saved conversation',
    }),
  };
  const app = await createApp({ storage, history, spawnImpl: () => new PTY() });
  t.after(() => app.close());
  const project = await app.store.addProject(storage);
  app.store.data.sessions.push(
    {
      id: known,
      provider: 'claude',
      projectId: project.id,
      status: 'exited',
      title: 'Known Piko chat',
      createdAt: new Date().toISOString(),
    },
    {
      id: unknown,
      provider: 'codex',
      projectId: project.id,
      status: 'exited',
      title: 'Legacy Piko chat',
      createdAt: new Date().toISOString(),
    },
  );
  await app.sessions.refreshHistory();
  assert.equal(app.store.data.sessions.length, 2);
  assert.equal(app.store.data.sessions[0].nativeSessionId, known);
  assert.equal(app.store.data.sessions[1].canResume, false);
  await assert.rejects(() => app.sessions.resume({ id: unknown }), /No exact/);
  const saved = JSON.parse(await readFile(join(storage, 'state.json'), 'utf8'));
  assert.deepEqual(
    z.array(z.object({ id: z.string() })).parse(saved.sessions).map((s) => s.id),
    [known, unknown],
  );
});
