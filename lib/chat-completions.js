'use strict';

const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

function validateChatCompletionRequest(data) {
  if (!Array.isArray(data.messages) || data.messages.length === 0) {
    return { message: '\'messages\' must be a non-empty array.', param: 'messages' };
  }

  for (let i = 0; i < data.messages.length; i++) {
    const message = data.messages[i];
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return { message: `messages[${i}] must be an object.`, param: 'messages' };
    }
    if (!MESSAGE_ROLES.has(message.role)) {
      return { message: `messages[${i}].role is not supported.`, param: 'messages' };
    }
    if (
      message.content !== undefined &&
      message.content !== null &&
      typeof message.content !== 'string' &&
      !Array.isArray(message.content)
    ) {
      return { message: `messages[${i}].content must be a string, array, or null.`, param: 'messages' };
    }

    if (message.role === 'tool' && (typeof message.tool_call_id !== 'string' || !message.tool_call_id.trim())) {
      return { message: `messages[${i}].tool_call_id is required for tool messages.`, param: 'messages' };
    }

    if (message.tool_calls !== undefined) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) {
        return { message: `messages[${i}].tool_calls must be an array on assistant messages.`, param: 'messages' };
      }
      for (let j = 0; j < message.tool_calls.length; j++) {
        const call = message.tool_calls[j];
        if (
          !call ||
          typeof call !== 'object' ||
          Array.isArray(call) ||
          (typeof call.id !== 'string' || !call.id.trim()) ||
          call.type !== 'function' ||
          !call.function ||
          typeof call.function !== 'object' ||
          typeof call.function.name !== 'string' ||
          !call.function.name.trim() ||
          typeof call.function.arguments !== 'string'
        ) {
          return {
            message: `messages[${i}].tool_calls[${j}] must be a function tool call with a name and string arguments.`,
            param: 'messages'
          };
        }
      }
    }
  }

  if (data.tools !== undefined) {
    if (!Array.isArray(data.tools)) {
      return { message: '\'tools\' must be an array.', param: 'tools' };
    }
    for (let i = 0; i < data.tools.length; i++) {
      const tool = data.tools[i];
      if (
        !tool ||
        tool.type !== 'function' ||
        !tool.function ||
        typeof tool.function.name !== 'string' ||
        !tool.function.name.trim()
      ) {
        return { message: `tools[${i}] must be a function tool with a name.`, param: 'tools' };
      }
    }
  }

  const unsupportedNonDefault = [
    ['temperature', 1],
    ['top_p', 1],
    ['presence_penalty', 0],
    ['frequency_penalty', 0],
    ['n', 1]
  ];
  for (const [param, supportedValue] of unsupportedNonDefault) {
    if (data[param] !== undefined && data[param] !== supportedValue) {
      return {
        message: `The ACP backend does not support a non-default '${param}' value.`,
        param
      };
    }
  }

  for (const param of [
    'max_tokens',
    'stop',
    'logit_bias',
    'logprobs',
    'top_logprobs',
    'seed'
  ]) {
    if (data[param] !== undefined && data[param] !== null) {
      return {
        message: `The ACP backend does not support '${param}'.`,
        param
      };
    }
  }

  // OpenCode sends this field routinely. Validate its shape for interoperability,
  // but ACP has no per-prompt output-token limit to which it can be mapped.
  if (
    data.max_completion_tokens !== undefined &&
    (!Number.isInteger(data.max_completion_tokens) || data.max_completion_tokens < 1)
  ) {
    return {
      message: '\'max_completion_tokens\' must be a positive integer.',
      param: 'max_completion_tokens'
    };
  }

  if (data.response_format !== undefined && data.response_format?.type !== 'text') {
    return {
      message: 'The ACP backend supports only the default text response format.',
      param: 'response_format'
    };
  }

  if (data.tool_choice !== undefined && data.tool_choice !== 'auto') {
    return {
      message: 'The ACP backend supports only automatic tool selection.',
      param: 'tool_choice'
    };
  }

  if (
    data.stream_options !== undefined &&
    (!data.stream_options || typeof data.stream_options !== 'object' || Array.isArray(data.stream_options) ||
      (data.stream_options.include_usage !== undefined && typeof data.stream_options.include_usage !== 'boolean'))
  ) {
    return { message: '\'stream_options.include_usage\' must be a boolean.', param: 'stream_options' };
  }

  return null;
}

module.exports = { validateChatCompletionRequest };
