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

function planHistoryAppend(currentMessages, expectedMessages) {
  if (!Array.isArray(currentMessages) || !Array.isArray(expectedMessages)) {
    return { append: false, delta: currentMessages || [] };
  }

  // Equal history is a retry, not a new turn. Replay it in a fresh session.
  if (currentMessages.length <= expectedMessages.length) {
    return { append: false, delta: currentMessages };
  }

  for (let i = 0; i < expectedMessages.length; i++) {
    if (stableStringify(currentMessages[i]) !== stableStringify(expectedMessages[i])) {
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
