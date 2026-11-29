#!/usr/bin/env node

/**
 * Antigravity ACP HTTP Bridge & OpenAI-Compatible Router
 * Keeps the official Google Antigravity ACP agent (agy acp) warm 24/7.
 * Zero external npm dependencies.
 */

const http = require('http');
const { spawn } = require('child_process');
const readline = require('readline');
const os = require('os');
const path = require('path');

const PORT = parseInt(process.env.ACP_BRIDGE_PORT || '4141', 10);
const HOST = process.env.ACP_BRIDGE_HOST || '127.0.0.1';
const IS_WIN = process.platform === 'win32';
const DEFAULT_CWD = os.homedir();

let agyProcess = null;
let rl = null;
let msgId = 1;
let currentSessionId = null;
let currentSessionCwd = DEFAULT_CWD;
let isReady = false;
let availableModels = [];
let currentModel = 'gemini-4-hydrogen';
const pendingRequests = new Map(); // id -> { resolve, reject, time }
const sessionListeners = new Map(); // sessionId -> { onChunk, onTool, onDone }
const sessionsByCwd = new Map(); // cwd -> sessionId

function log(...args) {
  console.log(`[${new Date().toISOString()}] [agy-acp-bridge]`, ...args);
}

function resolveAgyCommand() {
  if (process.env.AGY_PATH) return process.env.AGY_PATH;
  return 'agy';
}

function startAgyAcp() {
  const agyCmd = resolveAgyCommand();
  log(`Starting official agy acp process using '${agyCmd}'...`);
  isReady = false;
  currentSessionId = null;

  agyProcess = spawn(agyCmd, ['acp', '--dangerously-skip-permissions'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: IS_WIN,
    env: { ...process.env, TERM: 'xterm-256color' }
  });

  rl = readline.createInterface({ input: agyProcess.stdout });

  rl.on('line', (line) => {
    line = line.trim();
    if (!line) return;
    try {
      const msg = JSON.parse(line);
      handleAcpMessage(msg);
    } catch (e) {
      log('Failed to parse line:', line, e.message);
    }
  });

  agyProcess.stderr.on('data', (d) => {
    const txt = d.toString().trim();
    if (txt) log('[agy stderr]', txt);
  });

  agyProcess.on('exit', (code, signal) => {
    log(`agy acp process exited with code=${code}, signal=${signal}. Restarting in 2s...`);
    isReady = false;
    currentSessionId = null;
    setTimeout(startAgyAcp, 2000);
  });

  // Initialize ACP
  sendRpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'antigravity-acp-bridge', version: '1.0.0' }
  }).then((res) => {
    log('ACP Initialized successfully:', res.agentInfo?.name || 'Antigravity ACP Server');
    createNewSession(DEFAULT_CWD);
  }).catch((err) => {
    log('ACP initialize failed:', err.message);
  });
}

function sendRpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = msgId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    pendingRequests.set(id, { resolve, reject, time: Date.now() });
    try {
      agyProcess.stdin.write(JSON.stringify(payload) + '\n');
    } catch (err) {
      pendingRequests.delete(id);
      reject(err);
    }
  });
}

async function createNewSession(cwd = DEFAULT_CWD) {
  try {
    const res = await sendRpc('session/new', { cwd, mcpServers: [] });
    currentSessionId = res.sessionId;
    currentSessionCwd = cwd;
    sessionsByCwd.set(cwd, currentSessionId);
    if (res.models?.availableModels) {
      availableModels = res.models.availableModels;
    }
    isReady = true;
    log(`New session established: ${currentSessionId} (CWD: ${cwd})`);
    return currentSessionId;
  } catch (err) {
    log('Failed to create session:', err.message);
    throw err;
  }
}

async function setModel(sessionId, modelName) {
  if (!modelName) return;

  let targetModel = 'gemini-4-hydrogen';
  let thoughtLevel = 'high';

  if (modelName.includes('gemini-3.8-flash')) {
    targetModel = 'gemini-3.8-flash';
  } else if (modelName.includes('gemini-4-hydrogen')) {
    targetModel = 'gemini-4-hydrogen';
  } else if (modelName.includes('claude-sonnet')) {
    targetModel = 'claude-sonnet-4-6';
  } else if (modelName.includes('claude-opus')) {
    targetModel = 'claude-opus-4-6-thinking';
  } else if (modelName.includes('gpt-oss')) {
    targetModel = 'gpt-oss-120b-medium';
  }

  if (modelName.includes('-medium')) {
    thoughtLevel = 'medium';
  } else if (modelName.includes('-low')) {
    thoughtLevel = 'low';
  } else if (modelName.includes('-xhigh')) {
    thoughtLevel = 'xhigh';
  } else if (modelName.includes('-high')) {
    thoughtLevel = 'high';
  }

  try {
    await sendRpc('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: targetModel
    });
    currentModel = targetModel;
    log(`Model changed to: ${targetModel}`);
  } catch (err) {
    log(`Warning: Failed to set model ${targetModel}:`, err.message);
  }

  try {
    await sendRpc('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: thoughtLevel
    });
    log(`Thought level changed to: ${thoughtLevel}`);
  } catch (err) {
    // Some models do not expose thought_level
  }
}

function handleAcpMessage(msg) {
  // 1. Response to request
  if (msg.id !== undefined && pendingRequests.has(msg.id)) {
    const { resolve, reject } = pendingRequests.get(msg.id);
    pendingRequests.delete(msg.id);
    if (msg.error) {
      reject(new Error(msg.error.message || JSON.stringify(msg.error)));
    } else {
      resolve(msg.result);
    }
    return;
  }

  // 2. Notifications (session/update)
  if (msg.method === 'session/update' && msg.params) {
    const { sessionId, update } = msg.params;
    const listener = sessionListeners.get(sessionId);
    if (!listener) return;

    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
      listener.onChunk(update.content.text);
    } else if (update?.sessionUpdate === 'tool_call') {
      if (listener.onTool) listener.onTool(update);
    }
  }
}

// HTTP Server
const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // Models List (OpenAI compatible)
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    const list = [
      { id: 'gemini-4-hydrogen-high', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-4-hydrogen-xhigh', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-4-hydrogen-medium', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-4-hydrogen-low', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-3.8-flash-high', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-3.8-flash-medium', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gemini-3.8-flash-low', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'claude-sonnet-4-6', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'claude-opus-4-6-thinking', object: 'model', created: 1700000000, owned_by: 'antigravity' },
      { id: 'gpt-oss-120b-medium', object: 'model', created: 1700000000, owned_by: 'antigravity' }
    ];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: list }));
  }

  // Health / Status check
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/status')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      status: isReady ? 'ready' : 'initializing',
      currentSessionId,
      currentModel,
      availableModels: availableModels.length ? availableModels : [
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-medium',
        'gemini-3.8-flash-high',
        'gemini-3.8-flash-medium',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking'
      ]
    }));
  }

  // Reset / New session
  if (req.method === 'POST' && url.pathname === '/reset') {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', async () => {
      let cwd = DEFAULT_CWD;
      try {
        if (body) {
          const parsed = JSON.parse(body);
          if (parsed.cwd) cwd = parsed.cwd;
        }
      } catch (e) {}
      try {
        const sid = await createNewSession(cwd);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, sessionId: sid }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // Prompt & Chat Completions Endpoint
  if (req.method === 'POST' && (url.pathname === '/prompt' || url.pathname === '/ask' || url.pathname === '/v1/chat/completions')) {
    let body = '';
    req.on('data', (c) => body += c);
    req.on('end', async () => {
      try {
        if (!isReady || !currentSessionId) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Antigravity ACP server is still initializing. Please retry in a few seconds.' }));
        }

        const data = JSON.parse(body || '{}');

        // Extract prompt
        let promptText = '';
        const isChatCompletion = url.pathname === '/v1/chat/completions';

        if (data.prompt) {
          promptText = typeof data.prompt === 'string' ? data.prompt : JSON.stringify(data.prompt);
        } else if (Array.isArray(data.messages)) {
          // OpenAI chat completion compatibility
          promptText = data.messages.map(m => {
            let text = '';
            if (typeof m.content === 'string') {
              text = m.content;
            } else if (Array.isArray(m.content)) {
              text = m.content.map(p => p.text || (p.type === 'text' ? p.text : '')).join('');
            }
            return `[${(m.role || 'user').toUpperCase()}]: ${text}`;
          }).join('\n\n');
        }

        if (!promptText.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Missing prompt text in request.' }));
        }

        const requestedModel = data.model;
        const cwd = data.cwd;
        const stream = data.stream === true;

        // Session selection:
        // For /v1/chat/completions, OpenCode sends full history every turn, so create fresh session
        // For /prompt (CLI / /agy), maintain conversation context per CWD
        const targetCwd = cwd || currentSessionCwd || DEFAULT_CWD;
        let targetSessionId = sessionsByCwd.get(targetCwd);

        if (isChatCompletion || !targetSessionId || data.newSession) {
          targetSessionId = await createNewSession(targetCwd);
        }

        if (requestedModel) {
          await setModel(targetSessionId, requestedModel);
        }

        const startTime = Date.now();
        let fullText = '';

        if (stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive'
          });

          if (isChatCompletion) {
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl-' + targetSessionId,
              object: 'chat.completion.chunk',
              created: Math.floor(startTime / 1000),
              model: currentModel,
              choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
            })}\n\n`);
          }
        }

        sessionListeners.set(targetSessionId, {
          onChunk: (chunk) => {
            fullText += chunk;
            if (stream) {
              if (isChatCompletion) {
                res.write(`data: ${JSON.stringify({
                  id: 'chatcmpl-' + targetSessionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: currentModel,
                  choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }]
                })}\n\n`);
              } else {
                res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
              }
            }
          },
          onTool: (toolUpdate) => {
            if (stream && !isChatCompletion) {
              res.write(`event: tool\ndata: ${JSON.stringify(toolUpdate)}\n\n`);
            }
          }
        });

        // Send session/prompt to ACP
        const rpcResult = await sendRpc('session/prompt', {
          sessionId: targetSessionId,
          prompt: [{ type: 'text', text: promptText }]
        });

        sessionListeners.delete(targetSessionId);
        const durationMs = Date.now() - startTime;

        if (stream) {
          if (isChatCompletion) {
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl-' + targetSessionId,
              object: 'chat.completion.chunk',
              created: Math.floor(startTime / 1000),
              model: currentModel,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
            })}\n\n`);
            res.write('data: [DONE]\n\n');
          } else {
            res.write(`event: done\ndata: ${JSON.stringify({ usage: rpcResult.usage, durationMs })}\n\n`);
          }
          return res.end();
        } else {
          if (isChatCompletion) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              id: 'chatcmpl-' + targetSessionId,
              object: 'chat.completion',
              created: Math.floor(startTime / 1000),
              model: currentModel,
              choices: [{
                index: 0,
                message: { role: 'assistant', content: fullText },
                finish_reason: 'stop'
              }],
              usage: {
                prompt_tokens: rpcResult.usage?.inputTokens || 0,
                completion_tokens: rpcResult.usage?.outputTokens || 0,
                total_tokens: rpcResult.usage?.totalTokens || 0
              }
            }));
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              success: true,
              text: fullText,
              usage: rpcResult.usage,
              model: currentModel,
              durationMs
            }));
          }
        }
      } catch (err) {
        log('Error processing prompt:', err.message);
        sessionListeners.delete(currentSessionId);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        } else {
          res.end();
        }
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint not found' }));
});

server.listen(PORT, HOST, () => {
  log(`Antigravity ACP Bridge listening on http://${HOST}:${PORT}`);
  startAgyAcp();
});

process.on('SIGINT', () => {
  if (agyProcess) agyProcess.kill();
  process.exit(0);
});
process.on('SIGTERM', () => {
  if (agyProcess) agyProcess.kill();
  process.exit(0);
});
