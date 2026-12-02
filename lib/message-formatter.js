'use strict';

const { extractImageBlock } = require('./image-utils');
const { buildToolSystemPrompt } = require('./tool-parser');

async function formatMessagesAndExtractImages(messages, tools, baseCwd, options = {}) {
  const images = [];
  const formattedLines = [];
  const systemInstructions = [];
  const { includeSystemInstructions = true } = options;

  // Keep all bridge-owned, mostly stable instructions at the very start of the
  // prompt. This gives providers that implement automatic prefix caching the
  // best chance of reusing the same prefix across stateless REST requests.
  if (includeSystemInstructions && Array.isArray(tools) && tools.length > 0) {
    systemInstructions.push(buildToolSystemPrompt(tools));
    systemInstructions.push(
      `[SYSTEM MANDATE]: Remember, you are running in the OpenChamber execution harness. ` +
      `Built-in agy agent tools are strictly disabled. If you need to perform an action ` +
      `(such as executing an MCP tool like mcp-multi-ssh, SSH to a container/server, or ` +
      `running a terminal command), you MUST output a \`\`\`tool_call\`\`\` block for ` +
      `OpenChamber to execute in the container harness.`
    );
  }

  for (const m of messages) {
    if (!m) continue;
    let text = '';
    if (typeof m.content === 'string') {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      const textParts = [];
      for (const p of m.content) {
        if (!p) continue;
        if (typeof p === 'string') {
          textParts.push(p);
        } else if (p.type === 'text' && typeof p.text === 'string') {
          textParts.push(p.text);
        } else if (p.type === 'image_url' || p.type === 'image') {
          const imgBlock = await extractImageBlock(p, baseCwd);
          if (imgBlock) {
            images.push(imgBlock);
            textParts.push('[image]');
          }
        }
      }
      text = textParts.join('');
    }

    const role = (m.role || 'user').toUpperCase();

    if (role === 'TOOL') {
      const toolId = m.tool_call_id ? ` [call_id: ${m.tool_call_id}]` : '';
      formattedLines.push(`[TOOL RESULT${toolId}]:\n${text}`);
    } else if (role === 'ASSISTANT' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const callsText = m.tool_calls.map(tc => {
        const fnName = tc.function?.name || 'tool';
        const fnArgs = tc.function?.arguments || '{}';
        return `\`\`\`tool_call\n{\n  "name": "${fnName}",\n  "arguments": ${fnArgs}\n}\n\`\`\``;
      }).join('\n');
      formattedLines.push(`[ASSISTANT]:\n${text ? text + '\n\n' : ''}${callsText}`);
    } else {
      formattedLines.push(`[${role}]: ${text}`);
    }
  }

  if (systemInstructions.length > 0) {
    formattedLines.unshift(`[SYSTEM]:\n${systemInstructions.join('\n\n')}`);
  }

  return { promptText: formattedLines.join('\n\n'), images };
}

function getCalculatedUsage(rpcUsage, promptText, fullText, sessionUsageData) {
  const cachedTokens = rpcUsage?.cachedReadTokens ??
    rpcUsage?.cached_tokens ??
    rpcUsage?.cachedTokens ??
    rpcUsage?.prompt_tokens_details?.cached_tokens ??
    0;
  const reasoningTokens = rpcUsage?.thoughtTokens || 0;

  let promptTokens = rpcUsage?.inputTokens;
  if (promptTokens !== undefined && promptTokens !== null) {
    // OpenAI standard: prompt_tokens is total input tokens (non-cached + cached)
    promptTokens = promptTokens + cachedTokens;
  } else if (sessionUsageData?.used) {
    promptTokens = sessionUsageData.used;
  } else {
    promptTokens = Math.max(1, Math.ceil((promptText || '').length / 3.8));
  }

  let completionTokens = rpcUsage?.outputTokens;
  if (!completionTokens) {
    completionTokens = Math.max(1, Math.ceil((fullText || '').length / 3.8));
  }

  const totalTokens = rpcUsage?.totalTokens || (promptTokens + completionTokens);

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    prompt_tokens_details: {
      cached_tokens: cachedTokens
    },
    completion_tokens_details: {
      reasoning_tokens: reasoningTokens
    }
  };
}

module.exports = {
  formatMessagesAndExtractImages,
  getCalculatedUsage
};
