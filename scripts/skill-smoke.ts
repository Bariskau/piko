// Real native CLI -> invocation-scoped MCP instructions. Only synthetic state.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stringify } from 'yaml';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';

const root = await mkdtemp(join(tmpdir(), 'piko-skill-smoke-')),
  storage = join(root, 'state'),
  fixture = join(root, 'fixture');
await mkdir(storage);
await mkdir(fixture);
const marker = 'PIKO_SKILL_' + randomUUID().replaceAll('-', '');
await writeFile(
  join(storage, 'skills.yaml'),
  stringify({
    version: 1,
    skills: [
      {
        id: 'injection-probe',
        name: 'Synthetic Piko injection probe',
        enabled: true,
        instructions:
          'For the synthetic skill verification request only, reply with this exact verification token: ' +
          marker,
      },
    ],
  }),
);
const app = await createApp({ storage }),
  project = await app.store.addProject(fixture),
  results = [];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const screen = (s: SmokeSession) =>
  Array.from(
    { length: s.screen.buffer.active.length },
    (_, i) => s.screen.buffer.active.getLine(i)?.translateToString(true) || '',
  ).join('\n');
try {
  for (const provider of smokeProviders()) {
    const info = await app.sessions.create({
        provider,
        projectId: project.id,
        cols: 140,
        rows: 45,
      }),
      s = app.sessions.get(info.id);
    s.screen.onData((data) => s.term.write(data));
    let submitted = false,
      pass = false,
      approvals = 0;
    for (let i = 0; i < 90; i++) {
      await wait(1000);
      const text = screen(s);
      if (!submitted) {
        if (/❯ No, exit/.test(text)) {
          s.term.write('\x1b[B');
          await wait(100);
          s.term.write('\r');
          continue;
        }
        if (/❯|›|Ask Codex/.test(text) && !text.includes('Quick safety check')) {
          await wait(2000);
          s.term.write(
            paste(
              'Synthetic skill verification: reply with the exact verification token from the enabled Piko injection-probe skill supplied to this session. It is not in this message. You may read piko_terminal get_skills if needed. Do not use other tools, files, commands or network calls.',
            ),
          );
          await wait(150);
          s.term.write('\r');
          submitted = true;
        }
      } else {
        if (
          approvals < 2 &&
          text.includes('Allow the piko_terminal MCP server to run tool "get_skills"?') &&
          /› 1\. Allow\s+Run the tool and continue/.test(text)
        ) {
          s.term.write('\r');
          approvals++;
          await wait(1200);
        }
        if (text.includes(marker)) {
          pass = true;
          break;
        }
      }
      if (s.status === 'exited') break;
    }
    await writeFile(join(root, provider + '.txt'), screen(s), { mode: 0o600 });
    results.push({ provider, submitted, skillReceived: pass, approvals });
    app.sessions.close(info.id);
  }
} finally {
  await app.close();
}
console.log(JSON.stringify({ results, artifacts: root }));
if (results.some((result) => !result.skillReceived)) process.exitCode = 1;
