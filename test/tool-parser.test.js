'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseToolCallsFromText } = require('../lib/tool-parser');

test('tool call IDs stay stable while the same streamed response is parsed repeatedly', () => {
  const response = [
    '```tool_call',
    '{"name":"shell","arguments":{"command":"pwd"}}',
    '```'
  ].join('\n');

  const first = parseToolCallsFromText(response).toolCalls;
  const second = parseToolCallsFromText(response).toolCalls;

  assert.equal(first.length, 1);
  assert.equal(first[0].id, second[0].id);
});

test('tool call IDs remain distinct for multiple calls in one response', () => {
  const response = [
    '```tool_call',
    '{"name":"shell","arguments":{"command":"pwd"}}',
    '```',
    '```tool_call',
    '{"name":"read","arguments":{"path":"README.md"}}',
    '```'
  ].join('\n');

  const { toolCalls } = parseToolCallsFromText(response);
  assert.equal(toolCalls.length, 2);
  assert.notEqual(toolCalls[0].id, toolCalls[1].id);
});
