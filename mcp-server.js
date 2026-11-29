#!/usr/bin/env node

/**
 * Antigravity MCP Server (Stdio)
 * Zero external dependencies. Connects to agy-acp-bridge at http://127.0.0.1:4141
 */

const http = require('http');
const readline = require('readline');

const BRIDGE_HOST = process.env.ACP_BRIDGE_HOST || '127.0.0.1';
const BRIDGE_PORT = parseInt(process.env.ACP_BRIDGE_PORT || '4141', 10);
const TIMEOUT_MS = parseInt(process.env.ACP_MCP_TIMEOUT_MS || '300000', 10); // 5 minutes

function callBridgePrompt(prompt, model, resetContext, cwd) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      prompt,
      model,
      cwd: cwd || process.cwd(),
      newSession: resetContext === true,
      stream: false
    });

    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload)
    };

    if (process.env.ACP_BRIDGE_TOKEN) {
      headers['Authorization'] = `Bearer ${process.env.ACP_BRIDGE_TOKEN}`;
    }

    const req = http.request({
      hostname: BRIDGE_HOST,
      port: BRIDGE_PORT,
      path: '/prompt',
      method: 'POST',
      headers,
      timeout: TIMEOUT_MS
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `HTTP ${res.statusCode}: ${body}`));
          }
        } catch (e) {
          reject(new Error(`Invalid JSON response from bridge: ${body}`));
        }
      });
    });

    req.on('error', (err) => {
      reject(new Error(`Failed to connect to agy-acp-bridge on port ${BRIDGE_PORT}. Pastikan service agy-acp-bridge aktif: ${err.message}`));
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to agy-acp-bridge timed out (${TIMEOUT_MS / 1000}s)`));
    });

    req.write(payload);
    req.end();
  });
}

function sendResponse(id, result) {
  const msg = { jsonrpc: '2.0', id, result };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendError(id, code, message) {
  const msg = { jsonrpc: '2.0', id, error: { code, message } };
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const TOOLS = [
  {
    name: 'antigravity_ask',
    description: 'Kirim prompt/tugas delegasi ke Antigravity AI (Google Pro) sebagai sub-agent. Mendukung Gemini 4 Hydrogen, Gemini 3.8 Flash, Claude Sonnet 4.6 Thinking, Claude Opus 4.6 Thinking, dan GPT-OSS 120B dengan context window besar dan riwayat sesi.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Instruksi, pertanyaan, atau tugas coding lengkap yang akan dikerjakan oleh Antigravity'
        },
        model: {
          type: 'string',
          description: "Model Antigravity yang dipilih. Default: 'gemini-4-hydrogen-high'. Pilihan: gemini-4-hydrogen-high, gemini-4-hydrogen-medium, gemini-3.8-flash-high, gemini-3.8-flash-medium, claude-sonnet-4-6, claude-opus-4-6-thinking, gpt-oss-120b-medium",
          enum: [
            'gemini-4-hydrogen-high',
            'gemini-4-hydrogen-xhigh',
            'gemini-4-hydrogen-medium',
            'gemini-4-hydrogen-low',
            'gemini-3.8-flash-high',
            'gemini-3.8-flash-medium',
            'gemini-3.8-flash-low',
            'claude-sonnet-4-6',
            'claude-opus-4-6-thinking',
            'gpt-oss-120b-medium'
          ]
        },
        reset_context: {
          type: 'boolean',
          description: 'Set true jika ingin menghapus riwayat percakapan sebelumnya dan memulai sesi topik baru dari nol. Default: false'
        }
      },
      required: ['prompt']
    }
  }
];

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false
});

rl.on('line', async (line) => {
  line = line.trim();
  if (!line) return;

  let request;
  try {
    request = JSON.parse(line);
  } catch (e) {
    return;
  }

  const { id, method, params } = request;

  // Notification (no ID)
  if (id === undefined) {
    return;
  }

  switch (method) {
    case 'initialize':
      sendResponse(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: 'antigravity-mcp',
          version: '1.1.0'
        }
      });
      break;

    case 'ping':
      sendResponse(id, {});
      break;

    case 'tools/list':
      sendResponse(id, { tools: TOOLS });
      break;

    case 'tools/call':
      if (params?.name === 'antigravity_ask') {
        const prompt = params.arguments?.prompt;
        const model = params.arguments?.model || 'gemini-4-hydrogen-high';
        const resetContext = params.arguments?.reset_context === true;

        if (!prompt) {
          sendResponse(id, {
            content: [{ type: 'text', text: 'Error: Parameter prompt wajib diisi.' }],
            isError: true
          });
          break;
        }

        try {
          const res = await callBridgePrompt(prompt, model, resetContext);
          sendResponse(id, {
            content: [
              {
                type: 'text',
                text: res.text || '(Tidak ada output teks dari Antigravity)'
              }
            ],
            isError: false
          });
        } catch (err) {
          sendResponse(id, {
            content: [
              {
                type: 'text',
                text: `Error memanggil Antigravity ACP: ${err.message}`
              }
            ],
            isError: true
          });
        }
      } else {
        sendError(id, -32601, `Tool not found: ${params?.name}`);
      }
      break;

    default:
      sendError(id, -32601, `Method not found: ${method}`);
      break;
  }
});
