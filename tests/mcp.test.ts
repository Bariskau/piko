import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createApp } from '../server/main.ts';
test('real stdio MCP handshake, tools and immutable selection resource', async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'piko-terminal-mcp-'));
  const app = await createApp({
    storage,
    spawnImpl: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }),
  });
  t.after(() => app.close());
  const project = await app.store.addProject(storage),
    session = await app.sessions.create({ provider: 'claude', projectId: project.id });
  const image = {
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  };
  app.browser.call = async () => ({ element: { tag: 'button', text: 'Save' }, image });
  const { selection } = await app.browser.capture(session.id, 'pick');
  assert.ok(selection);
  assert.equal(selection.reference, '[Element:1]');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../server/mcp.ts', import.meta.url))],
    env: {
      PIKO_NEXT_CONNECTION: join(storage, 'connection.json'),
      PIKO_NEXT_SESSION: session.id,
      PIKO_NEXT_TOKEN: app.sessions.get(session.id).token,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test', version: '1.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const callTool = async (request: Parameters<Client['callTool']>[0]) =>
    CallToolResultSchema.parse(await client.callTool(request));
  const textOf = (part: unknown) => z.object({ text: z.string() }).parse(part).text;
  const tools = (await client.listTools()).tools;
  const instructions = client.getInstructions();
  assert.ok(instructions);
  assert.match(instructions, /Piko skill snapshot/);
  assert.match(instructions, /Figma design reading/);
  assert.match(instructions, /\[frontend-design-brief\]/);
  assert.match(instructions, /\[frontend-interaction-states\]/);
  assert.match(instructions, /\[frontend-responsive-layout\]/);
  assert.match(instructions, /\[SS:1\]/);
  assert.equal(tools.find((t) => t.name === 'get_skills')?.annotations?.readOnlyHint, true);
  const frames = await callTool({ name:'capture_animation_frames',arguments:{region:{x:10,y:10,width:50,height:80},count:4,intervalMs:100} });
  assert.equal(frames.isError,undefined);
  assert.ok(Array.isArray(frames.content) && frames.content.some(item=>item.type === 'image'));
  const skills = await callTool({ name: 'get_skills', arguments: {} });
  assert.equal(textOf(skills.content[0]), client.getInstructions());
  const skillResource = await client.readResource({ uri: 'piko://skills' });
  assert.equal(textOf(skillResource.contents[0]), client.getInstructions());
  assert.equal(tools.find((t) => t.name === 'get_selection')?.annotations?.readOnlyHint, true);
  assert.ok(tools.find((t) => t.name === 'get_selection')?.inputSchema.properties?.reference);
  assert.equal(tools.find((t) => t.name === 'execute_js')?.annotations?.readOnlyHint, false);
  assert.equal(tools.find((t) => t.name === 'click_element')?.annotations?.destructiveHint, true);
  assert.equal((await client.listResources()).resources[0].uri, 'piko://selection/' + selection.id);
  const result = await client.readResource({ uri: 'piko://selection/' + selection.id });
  assert.match(textOf(result.contents[0]), /Save/);
  const byUri = await callTool({
    name: 'get_selection',
    arguments: { uri: 'piko://selection/' + selection.id },
  });
  assert.equal(byUri.isError, undefined);
  assert.match(textOf(byUri.content[0]), /Save/);
  const byReference = await callTool({
    name: 'get_selection',
    arguments: { reference: selection.reference },
  });
  assert.equal(byReference.isError, undefined);
  assert.equal(JSON.parse(textOf(byReference.content[0])).id, selection.id);
  assert.deepEqual(byReference.content[1], { type: 'image', ...image });
  const byId = await callTool({
    name: 'get_selection',
    arguments: { id: selection.id, reference: selection.reference },
  });
  assert.deepEqual(byId.content, byReference.content);
  const second = (await app.browser.capture(session.id, 'shot')).selection;
  assert.ok(second);
  for (const arguments_ of [
    { id: selection.id, reference: second.reference },
    { uri: 'piko://selection/' + selection.id, id: second.id },
    { reference: '[SS:999]' },
    { reference: '[SS:01]' },
    { reference: selection.reference, session: 'another-session' },
  ]) {
    const invalid = await callTool({ name: 'get_selection', arguments: arguments_ });
    assert.equal(invalid.isError, true);
    assert.equal(
      invalid.content.some((part) => part.type === 'image'),
      false,
    );
  }
  const wrongUri = await callTool({
    name: 'get_selection',
    arguments: { uri: 'https://example.test/' + selection.id },
  });
  assert.equal(wrongUri.isError, true);
  const status = await callTool({ name: 'get_status', arguments: {} });
  assert.equal(JSON.parse(textOf(status.content[0])).connected, false);
});
