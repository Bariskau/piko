import test from 'node:test';
import assert from 'node:assert/strict';
import { capture, event, terminalMessage } from '../extension/panel/wire.ts';

test('a capture looks the same over HTTP and over the session event stream', () => {
  const selection = {
    id: 'test-id',
    kind: 'shot',
    label: 'Screenshot',
    reference: '[SS:1]',
    createdAt: '2026-11-18T12:00:00Z',
    details: { source: 'page' },
    image: { mimeType: 'image/png', data: 'YQ==' },
  };
  const result = capture.parse({ selection });
  const notification = event.parse({ type: 'selection', sessionId: 'test-session', selection });
  assert.equal(notification.type, 'selection');
  assert.deepEqual(notification.selection, result.selection);
  assert.equal(result.selection?.image, 'data:image/png;base64,YQ==');
});

test('terminal frames reject malformed payloads before they reach xterm', () => {
  assert.equal(terminalMessage.safeParse({ type: 'output', data: {} }).success, false);
  assert.equal(
    terminalMessage.safeParse({ type: 'state', status: 'live', canInterrupt: 'true' }).success,
    false,
  );
  assert.equal(
    terminalMessage.safeParse({ type: 'state', status: 'live', canInterrupt: true, activityId: 12 })
      .success,
    true,
  );
});
