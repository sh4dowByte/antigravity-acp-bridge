'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planHistoryAppend, stableStringify } = require('../lib/conversation-history');

test('continues a conversation only when new messages extend the committed history', () => {
  const expected = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' }
  ];
  const plan = planHistoryAppend([
    ...expected,
    { role: 'user', content: 'next' }
  ], expected);
  assert.equal(plan.append, true);
  assert.deepEqual(plan.delta, [{ role: 'user', content: 'next' }]);
});

test('replays edited, reverted, branched, or identical retry histories', () => {
  const expected = [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi' }
  ];
  for (const changed of [
    [{ role: 'user', content: 'edited' }],
    [{ role: 'user', content: 'hello' }],
    [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'different' }],
    expected
  ]) {
    assert.equal(planHistoryAppend(changed, expected).append, false);
  }
});

test('history comparison ignores JSON object key order but preserves values', () => {
  assert.equal(
    stableStringify({ role: 'user', content: 'hello' }),
    stableStringify({ content: 'hello', role: 'user' })
  );
  assert.equal(
    planHistoryAppend(
      [{ content: 'hello', role: 'user' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'next' }],
      [{ role: 'user', content: 'hello' }, { content: 'hi', role: 'assistant' }]
    ).append,
    true
  );
});

test('continues tool-call history when transport-only fields and argument key order differ', () => {
  const expected = [
    { role: 'user', content: 'find a file' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{
        id: 'call_123',
        type: 'function',
        function: { name: 'shell', arguments: '{"command":"pwd","cwd":"/tmp"}' }
      }]
    }
  ];
  const current = [
    { role: 'user', content: 'find a file', metadata: { source: 'mobile' } },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: 'call_123',
        type: 'function',
        extra: 'ignored',
        function: { name: 'shell', arguments: '{"cwd":"/tmp","command":"pwd"}' }
      }],
      provider_metadata: { request_id: 'abc' }
    },
    { role: 'tool', tool_call_id: 'call_123', content: '/workspace' }
  ];

  const plan = planHistoryAppend(current, expected);
  assert.equal(plan.append, true);
  assert.deepEqual(plan.delta, [current[2]]);
});
