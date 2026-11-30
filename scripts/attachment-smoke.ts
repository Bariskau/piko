import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-file-'));
const fixture = join(storage, 'fixture');
await mkdir(fixture);
const image = join(storage, 'test pixel.png');
await writeFile(
  image,
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=',
    'base64',
  ),
);
const app = await createApp({ storage }),
  project = await app.store.addProject(fixture);
type LiveSession = ReturnType<typeof app.sessions.get>;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function screen(s: LiveSession) {
  return Array.from(
    { length: s.screen.buffer.active.length },
    (_, i) => s.screen.buffer.active.getLine(i)?.translateToString(true) || '',
  ).join('\n');
}
const results: { provider: string; ready: boolean; nativeImageChip: boolean }[] = [];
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
        await wait(150);
        s.term.write('\r');
        continue;
      }
      if (/❯|›|Ask Codex/.test(text) && !text.includes('Quick safety check')) {
        ready = true;
        break;
      }
    }
    if (ready) {
      await wait(2000);
      // Exact endpoint used for drag/drop; no provider requests are submitted.
      const response = await fetch(app.origin + '/api/files/drop', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + app.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: info.id,
          files: [
            {
              name: 'test pixel.png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=',
            },
          ],
        }),
      });
      if (!response.ok) throw new Error(await response.text());
      await wait(4000);
    }
    const text = screen(s);
    await writeFile(join(storage, provider + '.txt'), text, { mode: 0o600 });
    results.push({
      provider,
      ready,
      nativeImageChip: /\[Image|Image #|image attached|1 image/i.test(text),
    });
    app.sessions.close(info.id);
  }
} finally {
  await app.close();
}
console.log(JSON.stringify({ results, artifacts: storage }));
if (results.some((r) => !r.nativeImageChip)) process.exitCode = 1;
