import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

test('macOS uses system picker modes and reads only file URLs from an active drag', {
  skip: process.platform !== 'darwin',
}, async () => {
  const bridge = await readFile(new URL('../native/macos-files.js', import.meta.url), 'utf8');
  // Exercise AppKit through the same runtime as the service, on a private pasteboard.
  const probe = `globalThis.run = function () {
    const modes = ['project', 'files', 'html'].map(mode => {
      const panel = $.NSOpenPanel.openPanel;
      configurePicker(panel, mode);
      return [panel.canChooseDirectories, panel.canChooseFiles, panel.allowsMultipleSelection];
    });
    const board = $.NSPasteboard.pasteboardWithUniqueName;
    try {
      board.clearContents;
      const empty = readDrag(board, 'capture', true);
      const items = $.NSMutableArray.alloc.init;
      items.addObject($.NSURL.fileURLWithPath('/tmp/piko folder'));
      items.addObject($.NSURL.fileURLWithPath('/tmp/piko 日本.txt'));
      items.addObject($.NSURL.URLWithString('https://example.invalid'));
      board.writeObjects(items);
      const active = readDrag(board, 'capture', true);
      const status = readDrag(board, 'status', true);
      const released = readDrag(board, 'capture', false);
      return JSON.stringify({ modes, empty, active, status, released });
    } finally { board.releaseGlobally; }
  };`;
  const { stdout } = await promisify(execFile)('/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', bridge, '-e', probe], { timeout: 15000 });
  const result = JSON.parse(stdout);
  assert.deepEqual(result.modes, [[true, false, false], [true, true, true], [true, true, false]]);
  assert.deepEqual(result.empty.paths, []);
  assert.deepEqual(result.active.paths, ['/tmp/piko folder', '/tmp/piko 日本.txt']);
  assert.equal(result.active.changeCount, result.status.changeCount);
  assert.deepEqual(result.status.paths, []);
  assert.deepEqual(result.released.paths, []);
});
