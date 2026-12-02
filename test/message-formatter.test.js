'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatMessagesAndExtractImages,
  getCalculatedUsage
} = require('../lib/message-formatter');

test('bridge instructions and tool schemas form a stable prompt prefix', async () => {
  const tools = [{
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } }
    }
  }];

  const first = await formatMessagesAndExtractImages(
    [{ role: 'user', content: 'first question' }], tools, process.cwd()
  );
  const second = await formatMessagesAndExtractImages(
    [{ role: 'user', content: 'different question' }], tools, process.cwd()
  );
  const marker = '[USER]:';

  assert.ok(first.promptText.indexOf('[SYSTEM]:') < first.promptText.indexOf(marker));
  assert.ok(first.promptText.indexOf('[SYSTEM MANDATE]') < first.promptText.indexOf(marker));
  assert.equal(
    first.promptText.slice(0, first.promptText.indexOf(marker)),
    second.promptText.slice(0, second.promptText.indexOf(marker))
  );
  assert.equal(first.promptText.includes('[SYSTEM MANDATE]', first.promptText.indexOf(marker)), false);
});

test('usage includes cached prompt tokens and supports ACP/OpenAI field names', () => {
  const usage = getCalculatedUsage(
    { inputTokens: 80, cachedReadTokens: 20, outputTokens: 7, totalTokens: 107 },
    'prompt',
    'answer'
  );
  assert.equal(usage.prompt_tokens, 100);
  assert.equal(usage.prompt_tokens_details.cached_tokens, 20);
  assert.equal(usage.total_tokens, 107);

  const alternate = getCalculatedUsage(
    { inputTokens: 12, cached_tokens: 5, outputTokens: 3 },
    'prompt',
    'answer'
  );
  assert.equal(alternate.prompt_tokens, 17);
  assert.equal(alternate.prompt_tokens_details.cached_tokens, 5);
});

test('usage falls back to estimated prompt/completion counts when ACP omits usage', () => {
  const usage = getCalculatedUsage(null, 'x'.repeat(38), 'y'.repeat(19));
  assert.equal(usage.prompt_tokens, 10);
  assert.equal(usage.completion_tokens, 5);
  assert.equal(usage.total_tokens, 15);
  assert.equal(usage.prompt_tokens_details.cached_tokens, 0);
});
