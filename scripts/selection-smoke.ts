// End-to-end native CLI -> invocation-scoped MCP -> immutable synthetic selection.
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.ts';
import { smokeProviders, type SmokeSession } from './smoke-providers.ts';
import { paste } from '../server/sessions.ts';
const root = await mkdtemp(join(tmpdir(), 'piko-next-resource-')),
  fixture = join(root, 'fixture');
await mkdir(fixture);
const app = await createApp({ storage: join(root, 'state') }),
  project = await app.store.addProject(fixture),
  results = [];
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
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
        cols: 120,
        rows: 42,
      }),
      s = app.sessions.get(info.id);
    s.screen.onData((data) => s.term.write(data));
    app.browser.call = async () => ({
      element: { tag: 'button', text: 'PIKO_SELECTION_71_OK' },
      url: 'https://synthetic.example.test',
    });
    const { selection } = await app.browser.capture(info.id, 'pick');
    if (!selection) throw new Error('Expected a picked element.');
    let submitted = false,
      pass = false,
      approvals = 0;
    for (let n = 0; n < 100; n++) {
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
          const reference =
            provider === 'claude'
              ? '@piko_terminal:piko://selection/' + selection.id
              : 'piko://selection/' + selection.id;
          s.term.write(
            paste(
              'Synthetic read-only MCP test. Read the exact Piko selection ' +
                reference +
                ' using piko_terminal get_selection if needed, then reply only with its element.text. Do not use other tools or read or change files.',
            ),
          );
          await wait(150);
          s.term.write('\r');
          submitted = true;
        }
      } else {
        // Approve only the scoped read of the synthetic selection, never other calls.
        if (
          approvals < 2 &&
          text.includes('Allow the piko_terminal MCP server to run tool "get_selection"?') &&
          text.includes(selection.id) &&
          /› 1\. Allow\s+Run the tool and continue/.test(text)
        ) {
          s.term.write('\r');
          approvals++;
          await wait(1200);
        }
        if (
          approvals < 2 &&
          /piko_terminal.*get_selection|get_selection.*piko_terminal/s.test(text) &&
          /Do you want to proceed|Would you like to|Allow this tool|Do you want to run/.test(
            text,
          ) &&
          /Yes|Allow once/.test(text)
        ) {
          s.term.write('\r');
          approvals++;
          await wait(1200);
        }
        if (text.includes('PIKO_SELECTION_71_OK')) {
          pass = true;
          break;
        }
      }
      if (s.status === 'exited') break;
    }
    await writeFile(join(root, provider + '.txt'), screen(s), { mode: 0o600 });
    results.push({ provider, submitted, readSelection: pass, approvals });
    app.sessions.close(info.id);
  }
} finally {
  await app.close();
}
console.log(JSON.stringify({ results, artifacts: root }));
if (results.some((r) => !r.readSelection)) process.exitCode = 1;
