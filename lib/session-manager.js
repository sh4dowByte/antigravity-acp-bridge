'use strict';

const { DEFAULT_CWD, SESSION_TTL_MS, MAX_STATEFUL_SESSIONS, MAX_CWD_SESSIONS, log } = require('./config');
const { sendRpc, removeSessionListener, deleteSessionUsage } = require('./acp-client');

let defaultSessionId = null;
let availableModels = [];

const sessionModels = new Map(); // sessionId -> activeModelId
const sessionQueues = new Map(); // sessionId -> Promise (serialization queue)
const sessionsByCwd = new Map(); // cwd -> { sessionId, lastUsedAt }
const sessionsByKey = new Map(); // sessionKey -> { sessionId, cwd, model, lastUsedAt }

function getDefaultSessionId() {
  return defaultSessionId;
}

function setDefaultSessionId(id) {
  defaultSessionId = id;
}

function getAvailableModels() {
  return availableModels;
}

function setAvailableModels(models) {
  if (Array.isArray(models)) {
    availableModels = models;
  }
}

function getSessionModel(sessionId) {
  return sessionModels.get(sessionId);
}

function setSessionModel(sessionId, modelId) {
  sessionModels.set(sessionId, modelId);
}

function deleteSessionModel(sessionId) {
  sessionModels.delete(sessionId);
}

function getSessionByKey(key) {
  return sessionsByKey.get(key);
}

function setSessionByKey(key, entry) {
  sessionsByKey.set(key, entry);
}

function deleteSessionByKey(key) {
  sessionsByKey.delete(key);
}

function getSessionByCwd(cwd) {
  return sessionsByCwd.get(cwd);
}

function setSessionByCwd(cwd, entry) {
  sessionsByCwd.set(cwd, entry);
}

function deleteSessionByCwd(cwd) {
  sessionsByCwd.delete(cwd);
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

  removeSessionListener(sessionId);
  sessionQueues.delete(sessionId);
  sessionModels.delete(sessionId);
  deleteSessionUsage(sessionId);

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

function clearAllSessions() {
  defaultSessionId = null;
  sessionQueues.clear();
  sessionModels.clear();
  sessionsByCwd.clear();
  sessionsByKey.clear();
}

function getStats() {
  return {
    currentSessionId: defaultSessionId,
    currentModel: sessionModels.get(defaultSessionId) || 'gemini-4-hydrogen-high',
    activeStatefulSessions: sessionsByKey.size,
    activeCwdSessions: sessionsByCwd.size,
    activeQueues: sessionQueues.size,
    availableModels: availableModels.length ? availableModels : [
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-medium',
      'gemini-3.8-flash-high',
      'gemini-3.8-flash-medium',
      'claude-sonnet-4-6',
      'claude-opus-4-6-thinking'
    ]
  };
}

// Background cleanup every 10 minutes
setInterval(() => {
  pruneStatefulSessions().catch(() => {});
  pruneCwdSessions().catch(() => {});
}, 10 * 60 * 1000).unref();

module.exports = {
  getDefaultSessionId,
  setDefaultSessionId,
  getAvailableModels,
  setAvailableModels,
  getSessionModel,
  setSessionModel,
  deleteSessionModel,
  getSessionByKey,
  setSessionByKey,
  deleteSessionByKey,
  getSessionByCwd,
  setSessionByCwd,
  deleteSessionByCwd,
  createNewSession,
  closeSession,
  pruneStatefulSessions,
  pruneCwdSessions,
  enqueueSessionTask,
  clearAllSessions,
  getStats
};
