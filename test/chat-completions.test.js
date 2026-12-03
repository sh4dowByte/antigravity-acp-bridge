'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateChatCompletionRequest } = require('../lib/chat-completions');

test('accepts basic messages, function tools, and default-compatible options', () => {
  assert.equal(validateChatCompletionRequest({
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{
      type: 'function',
      function: { name: 'shell', parameters: { type: 'object' } }
    }],
    temperature: 1,
    top_p: 1,
    n: 1,
    tool_choice: 'auto',
    stream_options: { include_usage: true }
  }), null);
});

test('rejects malformed messages and tool definitions with parameter details', () => {
  assert.equal(
    validateChatCompletionRequest({ messages: [] })?.param,
    'messages'
  );
  assert.equal(
    validateChatCompletionRequest({ messages: [{ role: 'unknown', content: 'x' }] })?.param,
    'messages'
  );
  assert.equal(
    validateChatCompletionRequest({
      messages: [{ role: 'user', content: 'x' }],
      tools: [{ type: 'function', function: {} }]
    })?.param,
    'tools'
  );
});

test('validates OpenAI assistant tool-call and tool-result message shapes', () => {
  const valid = {
    messages: [
      { role: 'assistant', content: null, tool_calls: [{
        id: 'call_123',
        type: 'function',
        function: { name: 'lookup', arguments: '{"id":1}' }
      }] },
      { role: 'tool', tool_call_id: 'call_123', content: 'result' }
    ]
  };
  assert.equal(validateChatCompletionRequest(valid), null);

  for (const message of [
    { role: 'assistant', tool_calls: [{ type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'assistant', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: {} } }] },
    { role: 'tool', content: 'result' }
  ]) {
    assert.equal(validateChatCompletionRequest({ messages: [message] })?.param, 'messages');
  }
});

test('rejects unsupported generation controls instead of silently ignoring them', () => {
  for (const [param, value] of [
    ['temperature', 0.2],
    ['top_p', 0.5],
    ['max_tokens', 100],
    ['stop', ['END']],
    ['tool_choice', 'required'],
    ['response_format', { type: 'json_object' }]
  ]) {
    const result = validateChatCompletionRequest({
      messages: [{ role: 'user', content: 'hello' }],
      [param]: value
    });
    assert.equal(result?.param, param);
  }
});

test('accepts OpenCode max_completion_tokens while validating its shape', () => {
  assert.equal(validateChatCompletionRequest({
    messages: [{ role: 'user', content: 'hello' }],
    max_completion_tokens: 4096
  }), null);
  assert.equal(validateChatCompletionRequest({
    messages: [{ role: 'user', content: 'hello' }],
    max_completion_tokens: 0
  })?.param, 'max_completion_tokens');
});
