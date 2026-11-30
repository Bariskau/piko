// Actual native input survives narrow/wide terminal resizing; no model request.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
import { paste } from '../server/sessions.ts';
const root = await mkdtemp(join(tmpdir(), 'piko-next-resize-')),
  fixture = join(root, 'fixture');
await mkdir(fixture);
const app = await createApp({ storage: join(root, 'state') }),
  project = await app.store.addProject(fixture);
type LiveSession = ReturnType<typeof app.sessions.get>;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const screen = (s: LiveSession) =>
  Array.from(
    { length: s.screen.buffer.active.length },
    (_, i) => s.screen.buffer.active.getLine(i)?.translateToString(true) || '',
  ).join('\n');
const ref = 'piko://selection/01234567-89ab-cdef-0123-456789abcdef',
  results: { provider: string; passes: { cols: number; referencePreserved: boolean }[] }[] = [];
try {
  for (const provider of ['claude', 'codex'] as const) {
    const info = await app.sessions.create({
        provider,
        projectId: project.id,
        cols: 100,
        rows: 36,
      }),
      s = app.sessions.get(info.id);
    s.screen.onData((data) => s.term.write(data));
    let ready = false;
    for (let n = 0; n < 40; n++) {
      await wait(1000);
      const text = screen(s);
      if (/❯ No, exit/.test(text)) {
        s.term.write('\x1b[B');
        await wait(100);
        s.term.write('\r');
        continue;
      }
      if (/❯|›|Ask Codex/.test(text) && !text.includes('Quick safety check')) {
        ready = true;
        break;
      }
    }
    if (!ready) throw new Error(provider + ' prompt unavailable');
    await wait(1500);
    s.term.write(paste('Inspect ' + ref + ' when asked.'));
    await wait(1000);
    const passes: { cols: number; referencePreserved: boolean }[] = [];
    for (const cols of [44, 110, 36, 100]) {
      app.sessions.resize(info.id, cols, 36);
      await wait(1500);
      const text = screen(s);
      await writeFile(join(root, provider + '-' + cols + '.txt'), text, { mode: 0o600 });
      passes.push({ cols, referencePreserved: text.replace(/\s/g, '').includes(ref) });
    }
    results.push({ provider, passes });
    app.sessions.close(info.id);
  }
} finally {
  await app.close();
}
console.log(JSON.stringify({ results, artifacts: root }));
if (results.some((r) => r.passes.some((p) => !p.referencePreserved))) process.exitCode = 1;
