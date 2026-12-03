'use strict';

const { spawn } = require('child_process');
const readline = require('readline');
const { IS_WIN, ACP_RPC_TIMEOUT_MS, log } = require('./config');

let agyProcess = null;
let rl = null;
let msgId = 1;
let isReady = false;
let isStarting = false;
let restartTimeout = null;
let activeHome = null;
let startOptions = {};

const pendingRequests = new Map(); // id -> { resolve, reject, timer, time }
const sessionListeners = new Map(); // sessionId -> { onChunk, onTool }
const sessionUsageMap = new Map(); // sessionId -> { used, size }

function resolveAgyCommand() {
  if (process.env.AGY_PATH) return process.env.AGY_PATH;
  return 'agy';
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
    if (update?.sessionUpdate === 'usage_update' && update.used !== undefined) {
      sessionUsageMap.set(sessionId, update);
    }
    const listener = sessionListeners.get(sessionId);
    if (!listener) return;

    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.text) {
      listener.onChunk(update.content.text);
    } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      log(`ACP tool update [${sessionId}]:`, JSON.stringify(update));
      if (listener.onTool) listener.onTool(update);
    } else {
      log(`ACP update [${sessionId}]:`, JSON.stringify(update));
    }
  }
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

function startAgyAcp(options = {}) {
  startOptions = options;
  activeHome = options.home || activeHome;
  const { onInitialize, onExit } = options;

  if (isStarting) return;
  isStarting = true;

  if (restartTimeout) {
    clearTimeout(restartTimeout);
    restartTimeout = null;
  }

  const agyCmd = resolveAgyCommand();
  log(`Starting official agy acp process using '${agyCmd}'...`);
  isReady = false;

  try {
    agyProcess = spawn(agyCmd, ['acp', '--dangerously-skip-permissions'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: IS_WIN,
      env: {
        ...process.env,
        ...(activeHome ? {
          HOME: activeHome,
          ...(IS_WIN ? { USERPROFILE: activeHome } : {})
        } : {}),
        TERM: 'xterm-256color'
      }
    });
  } catch (err) {
    log('Failed to spawn agy process:', err.message);
    isStarting = false;
    restartTimeout = setTimeout(() => startAgyAcp(options), 2000);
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
    sessionUsageMap.clear();

    if (typeof onExit === 'function') {
      try { onExit(code, signal); } catch (e) {}
    }

    restartTimeout = setTimeout(() => startAgyAcp(options), 2000);
  });

  // Initialize ACP
  sendRpc('initialize', {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'antigravity-acp-bridge', version: '1.1.0' }
  }, 30000).then(async (res) => {
    log('ACP Initialized successfully:', res.agentInfo?.name || 'Antigravity ACP Server');
    isStarting = false;
    if (typeof onInitialize === 'function') {
      await onInitialize(res);
    }
    isReady = true;
  }).catch((err) => {
    log('ACP initialize failed:', err.message);
    isStarting = false;
  });
}

function restartAgyAcp(options = {}) {
  activeHome = options.home || activeHome;
  if (restartTimeout) {
    clearTimeout(restartTimeout);
    restartTimeout = null;
  }
  const proc = agyProcess;
  if (!proc) {
    startAgyAcp(startOptions);
    return waitUntilReady();
  }
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      agyProcess?.removeListener('spawn', onSpawn);
      reject(new Error('Timeout saat me-restart agy ACP.'));
    }, 45000);
    const onSpawn = () => {
      clearTimeout(timeout);
      resolve();
    };
    // Resolve after ACP initialization, not merely process creation.
    const priorInitialize = startOptions.onInitialize;
    startOptions = {
      ...startOptions,
      onInitialize: async (...args) => {
        if (priorInitialize) await priorInitialize(...args);
        clearTimeout(timeout);
        resolve();
      }
    };
    proc.once('exit', () => {
      startAgyAcp(startOptions);
    });
    proc.kill();
  });
}

function waitUntilReady() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 45000;
    const check = () => {
      if (isReady) return resolve();
      if (Date.now() > deadline) return reject(new Error('Timeout menunggu agy ACP siap.'));
      setTimeout(check, 100);
    };
    check();
  });
}

function registerSessionListener(sessionId, listener) {
  sessionListeners.set(sessionId, listener);
}

function removeSessionListener(sessionId) {
  sessionListeners.delete(sessionId);
}

function getSessionUsage(sessionId) {
  return sessionUsageMap.get(sessionId) || null;
}

function setSessionUsage(sessionId, usage) {
  sessionUsageMap.set(sessionId, usage);
}

function deleteSessionUsage(sessionId) {
  sessionUsageMap.delete(sessionId);
}

function isProcessReady() {
  return isReady;
}

function setProcessReady(ready) {
  isReady = ready;
}

function killProcess() {
  if (restartTimeout) {
    clearTimeout(restartTimeout);
    restartTimeout = null;
  }
  if (agyProcess) {
    try { agyProcess.kill(); } catch (e) {}
  }
}

function getActiveListenersCount() {
  return sessionListeners.size;
}

module.exports = {
  startAgyAcp,
  restartAgyAcp,
  sendRpc,
  handleAcpMessage,
  registerSessionListener,
  removeSessionListener,
  getSessionUsage,
  setSessionUsage,
  deleteSessionUsage,
  isProcessReady,
  setProcessReady,
  killProcess,
  getActiveListenersCount
};
