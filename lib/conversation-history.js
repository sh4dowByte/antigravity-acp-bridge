'use strict';

function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableStringify(value[key])}`
    ).join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeToolArguments(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function normalizeMessage(message) {
  if (!message || typeof message !== 'object') return message;

  const normalized = { role: message.role };
  if (message.content !== undefined) {
    normalized.content = message.content == null || message.content === ''
      ? null
      : message.content;
  }
  if (message.name !== undefined) normalized.name = message.name;
  if (message.tool_call_id !== undefined) normalized.tool_call_id = message.tool_call_id;
  if (Array.isArray(message.tool_calls)) {
    normalized.tool_calls = message.tool_calls.map((toolCall) => ({
      id: toolCall.id,
      type: toolCall.type,
      function: {
        name: toolCall.function?.name,
        arguments: normalizeToolArguments(toolCall.function?.arguments)
      }
    }));
  }
  return normalized;
}

function planHistoryAppend(currentMessages, expectedMessages) {
  if (!Array.isArray(currentMessages) || !Array.isArray(expectedMessages)) {
    return { append: false, delta: currentMessages || [] };
  }

  // Equal history is a retry, not a new turn. Replay it in a fresh session.
  if (currentMessages.length <= expectedMessages.length) {
    return { append: false, delta: currentMessages };
  }

  for (let i = 0; i < expectedMessages.length; i++) {
    if (stableStringify(normalizeMessage(currentMessages[i])) !== stableStringify(normalizeMessage(expectedMessages[i]))) {
      return { append: false, delta: currentMessages };
    }
  }

  return {
    append: true,
    delta: currentMessages.slice(expectedMessages.length)
  };
}

function cloneMessages(messages) {
  return JSON.parse(JSON.stringify(messages || []));
}

module.exports = { stableStringify, planHistoryAppend, cloneMessages };
