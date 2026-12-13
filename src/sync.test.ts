import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { inlineJson, normalizeEol, ownEditTracker } from './sync';

test('normalizeEol: CRLF document text matches the LF text the webview sent', () => {
  assert.equal(normalizeEol('a\r\nb\r\n'), 'a\nb\n');
});

test('inlineJson: "</script>" cannot end the inline script, and round-trips', () => {
  const text = '## free text: </script><script>alert(1)</script>\u2028';
  const js = inlineJson(text);
  assert.ok(!js.includes('<'));
  assert.ok(!js.includes('\u2028'));
  assert.equal(JSON.parse(js), text);
});

test('ownEditTracker: two in-flight edits are both recognised as ours, in order', () => {
  const t = ownEditTracker();
  t.sent('A\n');
  t.sent('B\n');
  assert.equal(t.isOwn('A\r\n'), true); // CRLF document
  assert.equal(t.isOwn('B\r\n'), true);
  assert.equal(t.isOwn('B\n'), false); // e.g. an undo landing on the same text later
});

test('ownEditTracker: an external change clears in-flight edits', () => {
  const t = ownEditTracker();
  t.sent('A');
  assert.equal(t.isOwn('X'), false);
  assert.equal(t.isOwn('A'), false);
});

test('ownEditTracker: idle only when no edit is waiting for its change event', () => {
  const t = ownEditTracker();
  assert.equal(t.idle(), true);
  t.sent('A');
  assert.equal(t.idle(), false);
  t.isOwn('A');
  assert.equal(t.idle(), true);
});

test('ownEditTracker: the same text in flight twice is recognised twice', () => {
  const t = ownEditTracker();
  t.sent('A');
  t.sent('B');
  t.sent('A');
  assert.equal(t.isOwn('A'), true);
  assert.equal(t.isOwn('B'), true);
  assert.equal(t.isOwn('A'), true);
  assert.equal(t.idle(), true);
});
