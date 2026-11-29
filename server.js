#!/usr/bin/env node

/**
 * Antigravity ACP HTTP Bridge & OpenAI-Compatible Router
 * Keeps the official Google Antigravity ACP agent (agy acp) warm 24/7.
 * Robust, production-grade, memory-leak-free, zero external npm dependencies.
 */

const http = require('http');
const { spawn } = require('child_process');
const readline = require('readline');
const os = require('os');
const path = require('path');
const fs = require('fs');

const PORT = parseInt(process.env.ACP_BRIDGE_PORT || '4141', 10);
const HOST = process.env.ACP_BRIDGE_HOST || '127.0.0.1';
const IS_WIN = process.platform === 'win32';
const DEFAULT_CWD = os.homedir();
const SESSION_TTL_MS = parseInt(process.env.ACP_SESSION_TTL_MS || String(2 * 60 * 60 * 1000), 10); // 2 hours
const MAX_STATEFUL_SESSIONS = parseInt(process.env.ACP_MAX_SESSIONS || '100', 10);
const MAX_CWD_SESSIONS = parseInt(process.env.ACP_MAX_CWD_SESSIONS || '50', 10);
const ACP_RPC_TIMEOUT_MS = parseInt(process.env.ACP_RPC_TIMEOUT_MS || '300000', 10); // 5 minutes
const MAX_BODY_SIZE = parseInt(process.env.ACP_MAX_BODY_SIZE || '52428800', 10); // 50MB
const AUTH_TOKEN = process.env.ACP_BRIDGE_TOKEN || null;

let agyProcess = null;
let rl = null;
let msgId = 1;
let defaultSessionId = null;
let isReady = false;
let isStarting = false;
let restartTimeout = null;
let availableModels = [];

const pendingRequests = new Map(); // id -> { resolve, reject, timer, time }
const sessionListeners = new Map(); // sessionId -> { onChunk, onTool }
const sessionQueues = new Map(); // sessionId -> Promise (serialization queue to prevent race conditions)
const sessionModels = new Map(); // sessionId -> activeModelId
const sessionsByCwd = new Map(); // cwd -> { sessionId, lastUsedAt }
const sessionsByKey = new Map(); // sessionKey -> { sessionId, cwd, model, lastUsedAt }

function log(...args) {
  console.log(`[${new Date().toISOString()}] [agy-acp-bridge]`, ...args);
}

function resolveAgyCommand() {
  if (process.env.AGY_PATH) return process.env.AGY_PATH;
  return 'agy';
}

function startAgyAcp() {
  if (isStarting) return;
  isStarting = true;

  if (restartTimeout) {
    clearTimeout(restartTimeout);
    restartTimeout = null;
  }

  const agyCmd = resolveAgyCommand();
  log(`Starting official agy acp process using '${agyCmd}'...`);
  isReady = false;
  defaultSessionId = null;

  try {
    agyProcess = spawn(agyCmd, ['acp', '--dangerously-skip-permissions'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: IS_WIN,
      env: { ...process.env, TERM: 'xterm-256color' }
    });
  } catch (err) {
    log('Failed to spawn agy process:', err.message);
    isStarting = false;
    restartTimeout = setTimeout(startAgyAcp, 2000);
    return;
  }

  agyProcess.on('error', (err) => {
    log('agyProcess encountered an error:', err.message);
  });

  if (agyProcess.stdin) {
    agyProcess.stdin.on('error', (err) => {
      log('agyProcess.stdin error (EPIPE/ignored):', err.message);
    });
  }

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
    isStarting = false;
    defaultSessionId = null;

    if (rl) {
      try { rl.close(); } catch (e) {}
      rl = null;
    }

    for (const [id, pending] of pendingRequests.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(`agy acp process exited (code=${code}, signal=${signal})`));
      pendingRequests.delete(id);
    }

    sessionListeners.clear();
    sessionQueues.clear();
    sessionModels.clear();
    sessionsByCwd.clear();
    sessionsByKey.clear();

    restartTimeout = setTimeout(startAgyAcp, 2000);
  });

  // Initialize ACP
  sendRpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'antigravity-acp-bridge', version: '1.1.0' }
  }, 30000).then((res) => {
    log('ACP Initialized successfully:', res.agentInfo?.name || 'Antigravity ACP Server');
    isStarting = false;
    return createNewSession(DEFAULT_CWD, { trackByCwd: true, isDefault: true });
  }).catch((err) => {
    log('ACP initialize failed:', err.message);
    isStarting = false;
  });
}

function sendRpc(method, params, timeoutMs = ACP_RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!agyProcess || !agyProcess.stdin || !agyProcess.stdin.writable) {
      return reject(new Error('agy acp process is not available or stdin is closed'));
    }

    const id = msgId++;
    const payload = { jsonrpc: '2.0', id, method, params };

    const timer = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        reject(new Error(`RPC request '${method}' timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    pendingRequests.set(id, { resolve, reject, timer, time: Date.now() });

    try {
      agyProcess.stdin.write(JSON.stringify(payload) + '\n');
    } catch (err) {
      clearTimeout(timer);
      pendingRequests.delete(id);
      reject(err);
    }
  });
}

async function createNewSession(cwd = DEFAULT_CWD, options = {}) {
  const { trackByCwd = false, isDefault = false } = options;
  try {
    const res = await sendRpc('session/new', { cwd, mcpServers: [] });
    const sessionId = res.sessionId;
    if (isDefault || !defaultSessionId) {
      defaultSessionId = sessionId;
    }
    if (trackByCwd) {
      sessionsByCwd.set(cwd, { sessionId, lastUsedAt: Date.now() });
    }
    if (res.models?.availableModels) {
      availableModels = res.models.availableModels;
    }
    sessionModels.set(sessionId, 'gemini-4-hydrogen-high');
    isReady = true;
    log(`New session established: ${sessionId} (CWD: ${cwd}, trackByCwd: ${trackByCwd})`);
    return sessionId;
  } catch (err) {
    log('Failed to create session:', err.message);
    throw err;
  }
}

async function closeSession(sessionId) {
  if (!sessionId) return;
  if (sessionId === defaultSessionId) return; // Keep default session warm

  sessionListeners.delete(sessionId);
  sessionQueues.delete(sessionId);
  sessionModels.delete(sessionId);

  try {
    await sendRpc('session/close', { sessionId }, 10000);
    log(`Closed ACP session: ${sessionId}`);
  } catch (err) {
    // Ignore close errors if session already terminated
  }
}

async function pruneStatefulSessions() {
  const now = Date.now();
  for (const [key, entry] of sessionsByKey.entries()) {
    if (now - entry.lastUsedAt > SESSION_TTL_MS) {
      log(`Pruning expired stateful session: ${key} (${entry.sessionId})`);
      sessionsByKey.delete(key);
      closeSession(entry.sessionId).catch(() => {});
    }
  }
  while (sessionsByKey.size > MAX_STATEFUL_SESSIONS) {
    let oldestKey = null;
    let oldestTime = Infinity;
    for (const [key, entry] of sessionsByKey.entries()) {
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    const entry = sessionsByKey.get(oldestKey);
    sessionsByKey.delete(oldestKey);
    log(`Evicting oldest stateful session: ${oldestKey} (${entry.sessionId})`);
    closeSession(entry.sessionId).catch(() => {});
  }
}

async function pruneCwdSessions() {
  const now = Date.now();
  for (const [cwd, entry] of sessionsByCwd.entries()) {
    if (entry.sessionId === defaultSessionId) continue;
    if (now - entry.lastUsedAt > SESSION_TTL_MS) {
      log(`Pruning expired CWD session: ${cwd} (${entry.sessionId})`);
      sessionsByCwd.delete(cwd);
      closeSession(entry.sessionId).catch(() => {});
    }
  }
  while (sessionsByCwd.size > MAX_CWD_SESSIONS) {
    let oldestCwd = null;
    let oldestTime = Infinity;
    for (const [cwd, entry] of sessionsByCwd.entries()) {
      if (entry.sessionId === defaultSessionId) continue;
      if (entry.lastUsedAt < oldestTime) {
        oldestTime = entry.lastUsedAt;
        oldestCwd = cwd;
      }
    }
    if (!oldestCwd) break;
    const entry = sessionsByCwd.get(oldestCwd);
    sessionsByCwd.delete(oldestCwd);
    log(`Evicting oldest CWD session: ${oldestCwd} (${entry.sessionId})`);
    closeSession(entry.sessionId).catch(() => {});
  }
}

// Background cleanup every 10 minutes
setInterval(() => {
  pruneStatefulSessions().catch(() => {});
  pruneCwdSessions().catch(() => {});
}, 10 * 60 * 1000).unref();

function enqueueSessionTask(sessionId, taskFn) {
  const previous = sessionQueues.get(sessionId) || Promise.resolve();
  let taskResolve, taskReject;
  const taskPromise = new Promise((resolve, reject) => {
    taskResolve = resolve;
    taskReject = reject;
  });

  const chain = previous
    .catch(() => {})
    .then(async () => {
      try {
        const res = await taskFn();
        taskResolve(res);
      } catch (err) {
        taskReject(err);
      } finally {
        if (sessionQueues.get(sessionId) === chain) {
          sessionQueues.delete(sessionId);
        }
      }
    });

  sessionQueues.set(sessionId, chain);
  return taskPromise;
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
      try {
        if (fs.existsSync(filePath)) {
          const ext = path.extname(filePath).toLowerCase();
          const extMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
          const mime = extMap[ext] || 'image/png';
          const data = fs.readFileSync(filePath).toString('base64');
          return { type: 'image', data, mimeType: mime };
        }
      } catch (e) {
        log(`Warning: Failed to read local file (${filePath}):`, e.message);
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
      try {
        if (fs.existsSync(resolvedPath)) {
          const ext = path.extname(resolvedPath).toLowerCase();
          const extMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
          const mime = extMap[ext] || 'image/png';
          const data = fs.readFileSync(resolvedPath).toString('base64');
          return { type: 'image', data, mimeType: mime };
        }
      } catch (e) {
        log(`Warning: Failed to read relative file (${resolvedPath}):`, e.message);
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

function resolveTargetModelAndThought(modelName) {
  let targetModel = 'gemini-4-hydrogen';
  let thoughtLevel = 'high';

  if (!modelName) {
    return { targetModel, thoughtLevel, fullModelId: 'gemini-4-hydrogen-high' };
  }

  const name = String(modelName).toLowerCase();

  if (name.includes('gemini-3.8-flash')) {
    targetModel = 'gemini-3.8-flash';
  } else if (name.includes('gemini-4-hydrogen')) {
    targetModel = 'gemini-4-hydrogen';
  } else if (name.includes('claude-sonnet')) {
    targetModel = 'claude-sonnet-4-6';
  } else if (name.includes('claude-opus')) {
    targetModel = 'claude-opus-4-6-thinking';
  } else if (name.includes('gpt-oss')) {
    targetModel = 'gpt-oss-120b-medium';
  }

  if (name.includes('-medium')) {
    thoughtLevel = 'medium';
  } else if (name.includes('-low')) {
    thoughtLevel = 'low';
  } else if (name.includes('-xhigh')) {
    thoughtLevel = 'xhigh';
  } else if (name.includes('-high')) {
    thoughtLevel = 'high';
  }

  let fullModelId = targetModel;
  if (targetModel.startsWith('gemini-') && !targetModel.includes('-thinking')) {
    fullModelId = `${targetModel}-${thoughtLevel}`;
  }

  return { targetModel, thoughtLevel, fullModelId };
}

async function setModel(sessionId, modelName) {
  const { targetModel, thoughtLevel, fullModelId } = resolveTargetModelAndThought(modelName);

  try {
    await sendRpc('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: targetModel
    });
    sessionModels.set(sessionId, fullModelId);
    log(`Model set to: ${targetModel} (${thoughtLevel}) [session: ${sessionId}]`);
  } catch (err) {
    log(`Warning: Failed to set model ${targetModel}:`, err.message);
  }

  try {
    await sendRpc('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: thoughtLevel
    });
  } catch (err) {
    // Some models do not expose thought_level
  }

  return fullModelId;
}

function handleAcpMessage(msg) {
  // 1. Response to request
  if (msg.id !== undefined && pendingRequests.has(msg.id)) {
    const { resolve, reject, timer } = pendingRequests.get(msg.id);
    if (timer) clearTimeout(timer);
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

function readRequestBody(req, maxBytes = MAX_BODY_SIZE) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy(new Error(`Payload too large (limit is ${maxBytes} bytes)`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      reject(err);
    });
  });
}

function checkAuthorization(req) {
  if (!AUTH_TOKEN) return true;
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim() === AUTH_TOKEN;
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.searchParams.get('token') === AUTH_TOKEN) {
    return true;
  }
  return false;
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

  if (!checkAuthorization(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unauthorized: Invalid or missing bearer token.' }));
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
      currentModel: sessionModels.get(defaultSessionId) || 'gemini-4-hydrogen-high',
      activeStatefulSessions: sessionsByKey.size,
      activeCwdSessions: sessionsByCwd.size,
      activeListeners: sessionListeners.size,
      activeQueues: sessionQueues.size,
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
    try {
      body = await readRequestBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }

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
        const oldEntry = sessionsByKey.get(String(sessionKey));
        if (oldEntry?.sessionId) {
          closeSession(oldEntry.sessionId).catch(() => {});
        }
        const sid = await createNewSession(cwd);
        sessionsByKey.set(String(sessionKey), { sessionId: sid, cwd, model: null, lastUsedAt: Date.now() });
        pruneStatefulSessions();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, sessionKey: String(sessionKey), sessionId: sid }));
      }

      const oldCwdEntry = sessionsByCwd.get(cwd);
      if (oldCwdEntry?.sessionId && oldCwdEntry.sessionId !== defaultSessionId) {
        closeSession(oldCwdEntry.sessionId).catch(() => {});
      }
      const sid = await createNewSession(cwd, { trackByCwd: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, sessionId: sid }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // Prompt & Chat Completions Endpoint
  if (req.method === 'POST' && (url.pathname === '/prompt' || url.pathname === '/ask' || url.pathname === '/v1/chat/completions')) {
    let body = '';
    try {
      body = await readRequestBody(req);
    } catch (err) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }

    let targetSessionId = null;
    let isEphemeralSession = false;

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

      if (isChatCompletion) {
        // OpenAI Chat Completions standard: strictly stateless per completion turn.
        // Client (OpenCode, OpenChamber, Cursor) provides the full authoritative messages array.
        // Ensures instant and 100% accurate support for prompt reverts, edits, and conversation branching.
        targetSessionId = await createNewSession(targetCwd);
        isEphemeralSession = true;
      } else if (sessionKey) {
        statefulEntry = sessionsByKey.get(sessionKey);
        if (!statefulEntry || data.newSession) {
          if (statefulEntry?.sessionId) {
            closeSession(statefulEntry.sessionId).catch(() => {});
          }
          targetSessionId = await createNewSession(targetCwd);
          statefulEntry = { sessionId: targetSessionId, cwd: targetCwd, model: null, lastUsedAt: Date.now() };
          sessionsByKey.set(sessionKey, statefulEntry);
          pruneStatefulSessions();
        } else {
          targetSessionId = statefulEntry.sessionId;
          statefulEntry.lastUsedAt = Date.now();
        }
      } else {
        // /prompt or /ask without sessionKey: maintain conversational continuity per CWD
        let cwdEntry = sessionsByCwd.get(targetCwd);
        if (!cwdEntry || data.newSession) {
          if (cwdEntry?.sessionId && cwdEntry.sessionId !== defaultSessionId) {
            closeSession(cwdEntry.sessionId).catch(() => {});
          }
          targetSessionId = await createNewSession(targetCwd, { trackByCwd: true });
        } else {
          targetSessionId = cwdEntry.sessionId;
          cwdEntry.lastUsedAt = Date.now();
        }
      }

      // Extract prompt text & images
      let promptText = '';
      let promptImages = [];

      if (Array.isArray(data.messages)) {
        const extracted = await formatMessagesAndExtractImages(data.messages, targetCwd);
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
        if (isEphemeralSession) closeSession(targetSessionId).catch(() => {});
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing prompt text or images in request.' }));
      }

      let activeModel = statefulEntry?.model || sessionModels.get(targetSessionId) || 'gemini-4-hydrogen-high';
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

      // Client cancellation handler
      res.on('close', () => {
        if (!res.writableEnded && targetSessionId) {
          log(`Client disconnected prematurely. Cancelling ACP prompt for session: ${targetSessionId}`);
          sendRpc('session/cancel', { sessionId: targetSessionId }, 5000).catch(() => {});
          sessionListeners.delete(targetSessionId);
          if (isEphemeralSession) {
            closeSession(targetSessionId).catch(() => {});
          }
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

      // Execute prompt inside session queue to prevent race conditions on parallel requests to same session
      await enqueueSessionTask(targetSessionId, async () => {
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

        try {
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
                res.write(`event: done\ndata: ${JSON.stringify({ usage: rpcResult?.usage, durationMs })}\n\n`);
              }
              res.end();
            }
          } else {
            if (isChatCompletion) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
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
                  prompt_tokens: rpcResult?.usage?.inputTokens || 0,
                  completion_tokens: rpcResult?.usage?.outputTokens || 0,
                  total_tokens: rpcResult?.usage?.totalTokens || 0
                }
              }));
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                success: true,
                text: fullText,
                usage: rpcResult?.usage,
                model: activeModel,
                durationMs
              }));
            }
          }
        } finally {
          sessionListeners.delete(targetSessionId);
          if (isEphemeralSession) {
            closeSession(targetSessionId).catch(() => {});
          }
        }
      });
    } catch (err) {
      log('Error processing prompt:', err.message);
      if (targetSessionId) {
        sessionListeners.delete(targetSessionId);
        if (isEphemeralSession) {
          closeSession(targetSessionId).catch(() => {});
        }
      }
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint not found' }));
});

server.listen(PORT, HOST, () => {
  log(`Antigravity ACP Bridge listening on http://${HOST}:${PORT}`);
  startAgyAcp();
});

function handleShutdown() {
  log('Shutting down agy-acp-bridge...');
  server.close();
  if (agyProcess) {
    try { agyProcess.kill(); } catch (e) {}
  }
  process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
