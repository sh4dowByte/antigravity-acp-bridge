'use strict';

const { createHash } = require('node:crypto');

function createToolCallId(rawJson, index) {
  const digest = createHash('sha256').update(`${index}:${rawJson}`).digest('hex').slice(0, 16);
  return `call_${digest}`;
}

function buildToolSystemPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';

  const toolDescs = tools.map((t) => {
    const fn = t.function || t;
    const name = fn.name || 'unnamed_tool';
    const desc = fn.description || '';
    const params = fn.parameters ? JSON.stringify(fn.parameters) : '{}';
    return `- Tool: \`${name}\`\n  Description: ${desc}\n  Schema: \`${params}\``;
  }).join('\n\n');

  return (
    `# HARNESS TOOLS SPECIFICATION\n` +
    `You are an AI model running inside the OpenChamber execution harness. Tools are managed and executed exclusively by the calling OpenChamber harness.\n\n` +
    `CRITICAL MANDATE FOR TOOL EXECUTION:\n` +
    `1. Built-in agy agent tools (including background run_command, local bash, and internal file operations) are STRICTLY FORBIDDEN and DISABLED.\n` +
    `2. ALL actions (running shell commands, SSH remote execution via mcp-multi-ssh, database operations via dbx, Cloudflare API, reading/writing files) MUST be executed through the calling OpenChamber harness.\n` +
    `3. When calling Code Mode MCP tools (e.g. mcp-multi-ssh, dbx, metabase, cloudflare), invoke the \`execute\` tool with JavaScript code calling \`await tools["<namespace>"].<function>(...)\`.\n` +
    `4. When calling bash/terminal commands, invoke the \`shell\` tool.\n` +
    `5. You MUST request tool execution by outputting a \`\`\`tool_call\`\`\` block in this EXACT format:\n` +
    `\`\`\`tool_call\n` +
    `{\n` +
    `  "name": "<exact_tool_name>",\n` +
    `  "arguments": { <arguments_matching_schema> }\n` +
    `}\n` +
    `\`\`\`\n` +
    `6. OpenChamber will intercept the block in real-time, render the native UI tool card, execute the tool in the container, and return the output to you.\n` +
    `7. Output ONLY the tool_call block without markdown logs or commentary when calling a tool.\n\n` +
    `Available harness tools:\n\n` +
    toolDescs
  );
}

function parseToolCallsFromText(text) {
  if (!text) return { cleanText: text || '', toolCalls: [] };

  const toolCalls = [];

  // Match ```tool_call ... ``` or ```json_tool_call ... ```
  const regexCodeBlock = /```(?:tool_call|json_tool_call)\s*([\s\S]*?)```/gi;
  let match;
  while ((match = regexCodeBlock.exec(text)) !== null) {
    const rawJson = match[1].trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        const name = parsed.name || parsed.tool_name || parsed.tool;
        const args = parsed.arguments !== undefined ? parsed.arguments : (parsed.args || parsed.parameters || {});
        if (name) {
          toolCalls.push({
            id: createToolCallId(rawJson, toolCalls.length),
            type: 'function',
            function: {
              name: String(name).trim(),
              arguments: typeof args === 'string' ? args : JSON.stringify(args)
            }
          });
        }
      }
    } catch (e) {}
  }

  // Match <tool_call> ... </tool_call>
  const regexTag = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  while ((match = regexTag.exec(text)) !== null) {
    const rawJson = match[1].trim();
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') {
        const name = parsed.name || parsed.tool_name || parsed.tool;
        const args = parsed.arguments !== undefined ? parsed.arguments : (parsed.args || parsed.parameters || {});
        if (name) {
          toolCalls.push({
            id: createToolCallId(rawJson, toolCalls.length),
            type: 'function',
            function: {
              name: String(name).trim(),
              arguments: typeof args === 'string' ? args : JSON.stringify(args)
            }
          });
        }
      }
    } catch (e) {}
  }

  let cleanText = text;
  if (toolCalls.length > 0) {
    cleanText = text
      .replace(/```(?:tool_call|json_tool_call)\s*[\s\S]*?```/gi, '')
      .replace(/<tool_call>\s*[\s\S]*?<\/tool_call>/gi, '')
      .replace(/>\s*🔧\s*\*\*Menjalankan tool:\*\*[\s\S]*?\n\n/gi, '')
      .replace(/>\s*✅\s*\*Selesai[^\n]*\n\n/gi, '')
      .trim();
  }

  return { cleanText, toolCalls };
}

function getToolCallStartIndex(text) {
  if (!text) return -1;
  const markers = ['```tool_call', '```json_tool_call', '<tool_call>'];
  let minIdx = -1;
  for (const m of markers) {
    const idx = text.indexOf(m);
    if (idx !== -1 && (minIdx === -1 || idx < minIdx)) {
      minIdx = idx;
    }
  }
  return minIdx;
}

function getPotentialToolCallPrefixLength(text) {
  if (!text) return 0;
  const candidates = ['```json_tool_call', '```tool_call', '<tool_call>'];
  let maxMatch = 0;
  for (const c of candidates) {
    for (let len = c.length; len >= 1; len--) {
      if (text.endsWith(c.slice(0, len))) {
        if (len > maxMatch) {
          maxMatch = len;
        }
        break;
      }
    }
  }
  return maxMatch;
}

module.exports = {
  buildToolSystemPrompt,
  parseToolCallsFromText,
  getToolCallStartIndex,
  getPotentialToolCallPrefixLength
};
