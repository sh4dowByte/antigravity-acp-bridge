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
const SESSION_TTL_MS = parseInt(process.env.ACP_SESSION_TTL_MS || String(2 * 60 * 60 * 1000), 10); // 2 hours
const MAX_STATEFUL_SESSIONS = parseInt(process.env.ACP_MAX_SESSIONS || '100', 10);

let agyProcess = null;
let rl = null;
let msgId = 1;
let defaultSessionId = null;
let isReady = false;
let availableModels = [];
let lastModel = 'gemini-4-hydrogen';
const pendingRequests = new Map(); // id -> { resolve, reject, time }
const sessionListeners = new Map(); // sessionId -> { onChunk, onTool, onDone }
const sessionsByCwd = new Map(); // cwd -> sessionId (used by /prompt and /ask)
const sessionsByKey = new Map(); // sessionKey -> { sessionId, cwd, model, lastUsedAt } (used by stateful /v1/chat/completions)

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
  defaultSessionId = null;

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
    defaultSessionId = null;
    for (const [id, pending] of pendingRequests.entries()) {
      pending.reject(new Error(`agy acp process exited (code=${code}, signal=${signal})`));
      pendingRequests.delete(id);
    }
    sessionListeners.clear();
    sessionsByCwd.clear();
    sessionsByKey.clear();
    setTimeout(startAgyAcp, 2000);
  });

  // Initialize ACP
  sendRpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'antigravity-acp-bridge', version: '1.0.0' }
  }).then((res) => {
    log('ACP Initialized successfully:', res.agentInfo?.name || 'Antigravity ACP Server');
    createNewSession(DEFAULT_CWD, { trackByCwd: true, isDefault: true });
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

async function createNewSession(cwd = DEFAULT_CWD, options = {}) {
  const { trackByCwd = false, isDefault = false } = options;
  try {
    const res = await sendRpc('session/new', { cwd, mcpServers: [] });
    if (isDefault || !defaultSessionId) {
      defaultSessionId = res.sessionId;
    }
    if (trackByCwd) {
      sessionsByCwd.set(cwd, res.sessionId);
    }
    if (res.models?.availableModels) {
      availableModels = res.models.availableModels;
    }
    isReady = true;
    log(`New session established: ${res.sessionId} (CWD: ${cwd}, trackByCwd: ${trackByCwd})`);
    return res.sessionId;
  } catch (err) {
    log('Failed to create session:', err.message);
    throw err;
  }
}

function pruneStatefulSessions() {
  const now = Date.now();
  for (const [key, entry] of sessionsByKey.entries()) {
    if (now - entry.lastUsedAt > SESSION_TTL_MS) {
      sessionsByKey.delete(key);
    }
  }
  while (sessionsByKey.size > MAX_STATEFUL_SESSIONS) {
    // Evict oldest-used entry
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [key, entry] of sessionsByKey.entries()) {
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    sessionsByKey.delete(oldestKey);
  }
}

function normalizeImageMimeType(mime) {
  if (!mime) return 'image/png';
  let m = mime.toLowerCase().trim();
  if (m === 'image/jpg') m = 'image/jpeg';
  return m;
}

async function extractImageBlock(part, baseCwd) {
  if (!part) return null;

  // 1. Direct ACP / standard image object: { type: 'image', data, mimeType }
  if (part.type === 'image' && typeof part.data === 'string') {
    const mime = normalizeImageMimeType(part.mimeType || part.media_type);
    return { type: 'image', data: part.data, mimeType: mime };
  }

  // 2. Anthropic format: { type: 'image', source: { type: 'base64', media_type, data } }
  if (part.type === 'image' && part.source && part.source.type === 'base64' && typeof part.source.data === 'string') {
    const mime = normalizeImageMimeType(part.source.media_type);
    return { type: 'image', data: part.source.data, mimeType: mime };
  }

  // 3. OpenAI / AI SDK format: { type: 'image_url', image_url: ... } or { type: 'image', image: ... }
  let url = '';
  if (part.type === 'image_url') {
    if (typeof part.image_url === 'string') {
      url = part.image_url;
    } else if (part.image_url && typeof part.image_url.url === 'string') {
      url = part.image_url.url;
    }
  } else if (part.type === 'image' && typeof part.image === 'string') {
    url = part.image;
  } else if (typeof part === 'string' && (part.startsWith('data:image/') || part.startsWith('http://') || part.startsWith('https://'))) {
    url = part;
  }

  if (url) {
    if (url.startsWith('data:')) {
      const match = url.match(/^data:([^;]+);base64,(.+)$/s);
      if (match) {
        const mime = normalizeImageMimeType(match[1]);
        return { type: 'image', data: match[2], mimeType: mime };
      }
    } else if (url.startsWith('file://')) {
      const filePath = url.replace(/^file:\/\//, '');
      if (fs.existsSync(filePath)) {
        const ext = path.extname(filePath).toLowerCase();
        const extMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
        const mime = extMap[ext] || 'image/png';
        const data = fs.readFileSync(filePath).toString('base64');
        return { type: 'image', data, mimeType: mime };
      }
    } else if (url.startsWith('http://') || url.startsWith('https://')) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (resp.ok) {
          const arrayBuffer = await resp.arrayBuffer();
          const data = Buffer.from(arrayBuffer).toString('base64');
          const mime = normalizeImageMimeType(resp.headers.get('content-type')?.split(';')[0]);
          return { type: 'image', data, mimeType: mime };
        }
      } catch (err) {
        log(`Warning: Failed to fetch image URL (${url}):`, err.message);
      }
    } else if (baseCwd) {
      const resolvedPath = path.isAbsolute(url) ? url : path.join(baseCwd, url);
      if (fs.existsSync(resolvedPath)) {
        const ext = path.extname(resolvedPath).toLowerCase();
        const extMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
        const mime = extMap[ext] || 'image/png';
        const data = fs.readFileSync(resolvedPath).toString('base64');
        return { type: 'image', data, mimeType: mime };
      }
    }
  }

  return null;
}

async function formatMessagesAndExtractImages(messages, baseCwd) {
  const images = [];
  const formattedLines = [];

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
    formattedLines.push(`[${(m.role || 'user').toUpperCase()}]: ${text}`);
  }

  return { promptText: formattedLines.join('\n\n'), images };
}

function extractIncrementalMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'assistant') {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx >= 0 && lastAssistantIdx < messages.length - 1) {
    return messages.slice(lastAssistantIdx + 1);
  }
  return [messages[messages.length - 1]];
}

async function setModel(sessionId, modelName) {
  if (!modelName) return lastModel;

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
    lastModel = targetModel;
    log(`Model changed to: ${targetModel} (session: ${sessionId})`);
  } catch (err) {
    log(`Warning: Failed to set model ${targetModel}:`, err.message);
  }

  try {
    await sendRpc('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: thoughtLevel
    });
    log(`Thought level changed to: ${thoughtLevel} (session: ${sessionId})`);
  } catch (err) {
    // Some models do not expose thought_level
  }

  return targetModel;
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id, X-Conversation-Id');
  res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id, X-ACP-Session-Id');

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
      currentSessionId: defaultSessionId,
      currentModel: lastModel,
      activeStatefulSessions: sessionsByKey.size,
      activeCwdSessions: sessionsByCwd.size,
      activeListeners: sessionListeners.size,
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
      let sessionKey = req.headers['x-session-id'] || req.headers['x-conversation-id'] || null;
      try {
        if (body) {
          const parsed = JSON.parse(body);
          if (parsed.cwd) cwd = parsed.cwd;
          sessionKey = parsed.sessionId || parsed.session_id || parsed.conversationId || parsed.conversation_id || sessionKey;
        }
      } catch (e) {}
      try {
        if (sessionKey) {
          const sid = await createNewSession(cwd);
          sessionsByKey.set(String(sessionKey), { sessionId: sid, cwd, model: null, lastUsedAt: Date.now() });
          pruneStatefulSessions();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, sessionKey: String(sessionKey), sessionId: sid }));
        }
        const sid = await createNewSession(cwd, { trackByCwd: true });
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
      let targetSessionId = null;
      try {
        if (!isReady || !defaultSessionId) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Antigravity ACP server is still initializing. Please retry in a few seconds.' }));
        }

        const data = JSON.parse(body || '{}');
        const isChatCompletion = url.pathname === '/v1/chat/completions';
        const requestedModel = data.model;
        const targetCwd = data.cwd || DEFAULT_CWD;
        const stream = data.stream === true;

        // Optional stateful session key (header or body)
        const rawSessionKey =
          req.headers['x-session-id'] ||
          req.headers['x-conversation-id'] ||
          data.conversation_id ||
          data.session_id ||
          null;
        const sessionKey = rawSessionKey ? String(rawSessionKey).trim() : null;

        let statefulEntry = null;
        let isReusedStatefulSession = false;

        if (sessionKey) {
          statefulEntry = sessionsByKey.get(sessionKey);
          if (!statefulEntry || data.newSession) {
            targetSessionId = await createNewSession(targetCwd);
            statefulEntry = { sessionId: targetSessionId, cwd: targetCwd, model: null, lastUsedAt: Date.now() };
            sessionsByKey.set(sessionKey, statefulEntry);
            pruneStatefulSessions();
          } else {
            targetSessionId = statefulEntry.sessionId;
            statefulEntry.lastUsedAt = Date.now();
            isReusedStatefulSession = true;
          }
        } else if (isChatCompletion) {
          // Stateless OpenAI-compatible turn: fresh ephemeral session, never overwrites sessionsByCwd
          targetSessionId = await createNewSession(targetCwd);
        } else {
          // /prompt or /ask without explicit sessionKey: maintain context per CWD
          targetSessionId = sessionsByCwd.get(targetCwd);
          if (!targetSessionId || data.newSession) {
            targetSessionId = await createNewSession(targetCwd, { trackByCwd: true });
          }
        }

        // Extract prompt & images
        let promptText = '';
        let promptImages = [];

        if (Array.isArray(data.messages)) {
          const msgsToSend = isReusedStatefulSession
            ? extractIncrementalMessages(data.messages)
            : data.messages;
          const extracted = await formatMessagesAndExtractImages(msgsToSend, targetCwd);
          promptText = extracted.promptText;
          promptImages = extracted.images;
        } else if (data.prompt) {
          promptText = typeof data.prompt === 'string' ? data.prompt : JSON.stringify(data.prompt);
        }

        if (Array.isArray(data.images)) {
          for (const item of data.images) {
            const imgBlock = await extractImageBlock(item, targetCwd);
            if (imgBlock) promptImages.push(imgBlock);
          }
        }

        const promptBlocks = [];
        if (promptText.trim()) {
          promptBlocks.push({ type: 'text', text: promptText.trim() });
        }
        for (const img of promptImages) {
          promptBlocks.push(img);
        }

        if (promptBlocks.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Missing prompt text or images in request.' }));
        }

        let activeModel = statefulEntry?.model || lastModel;
        if (requestedModel) {
          activeModel = await setModel(targetSessionId, requestedModel);
          if (statefulEntry) {
            statefulEntry.model = activeModel;
          }
        }

        const startTime = Date.now();
        let fullText = '';

        res.setHeader('X-ACP-Session-Id', targetSessionId);
        if (sessionKey) {
          res.setHeader('X-Session-Id', sessionKey);
        }

        res.on('close', () => {
          if (!res.writableEnded && targetSessionId) {
            sessionListeners.delete(targetSessionId);
          }
        });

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
              model: activeModel,
              choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
            })}\n\n`);
          }
        }

        sessionListeners.set(targetSessionId, {
          onChunk: (chunk) => {
            fullText += chunk;
            if (stream && !res.writableEnded) {
              if (isChatCompletion) {
                res.write(`data: ${JSON.stringify({
                  id: 'chatcmpl-' + targetSessionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }]
                })}\n\n`);
              } else {
                res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
              }
            }
          },
          onTool: (toolUpdate) => {
            if (stream && !isChatCompletion && !res.writableEnded) {
              res.write(`event: tool\ndata: ${JSON.stringify(toolUpdate)}\n\n`);
            }
          }
        });

        // Send session/prompt to ACP
        const rpcResult = await sendRpc('session/prompt', {
          sessionId: targetSessionId,
          prompt: promptBlocks
        });

        sessionListeners.delete(targetSessionId);
        const durationMs = Date.now() - startTime;

        if (stream) {
          if (!res.writableEnded) {
            if (isChatCompletion) {
              res.write(`data: ${JSON.stringify({
                id: 'chatcmpl-' + targetSessionId,
                object: 'chat.completion.chunk',
                created: Math.floor(startTime / 1000),
                model: activeModel,
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
              })}\n\n`);
              res.write('data: [DONE]\n\n');
            } else {
              res.write(`event: done\ndata: ${JSON.stringify({ usage: rpcResult.usage, durationMs })}\n\n`);
            }
            res.end();
          }
          return;
        } else {
          if (isChatCompletion) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              id: 'chatcmpl-' + targetSessionId,
              object: 'chat.completion',
              created: Math.floor(startTime / 1000),
              model: activeModel,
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
              model: activeModel,
              durationMs
            }));
          }
        }
      } catch (err) {
        log('Error processing prompt:', err.message);
        if (targetSessionId) {
          sessionListeners.delete(targetSessionId);
        }
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        } else if (!res.writableEnded) {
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
