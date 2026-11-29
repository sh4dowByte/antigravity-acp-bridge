'use strict';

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
    `You are an AI model running inside the OpenChamber execution harness. Tools are managed and executed exclusively by OpenChamber.\n` +
    `Available tools:\n\n` +
    toolDescs +
    `\n\n## INSTRUCTIONS FOR USING TOOLS:\n` +
    `1. Whenever you need to execute an action (e.g. check LXC, run SSH, inspect database, read/edit files), DO NOT attempt to execute commands locally.\n` +
    `2. You MUST invoke the corresponding tool by outputting a \`\`\`tool_call\`\`\` block:\n` +
    `\`\`\`tool_call\n` +
    `{\n` +
    `  "name": "<exact_tool_name>",\n` +
    `  "arguments": { <arguments_matching_schema> }\n` +
    `}\n` +
    `\`\`\`\n` +
    `3. OpenChamber will immediately intercept the block, render the native UI tool card, execute the tool in the container, and return the output to you.\n` +
    `4. Output ONLY the tool_call block without markdown logs or commentary when calling a tool.`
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
            id: 'call_' + Math.random().toString(36).substring(2, 11),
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
            id: 'call_' + Math.random().toString(36).substring(2, 11),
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

module.exports = {
  buildToolSystemPrompt,
  parseToolCallsFromText
};
