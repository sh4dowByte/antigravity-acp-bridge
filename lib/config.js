'use strict';

const os = require('os');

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

const STATIC_MODELS = [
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

function log(...args) {
  console.log(`[${new Date().toISOString()}] [agy-acp-bridge]`, ...args);
}

module.exports = {
  PORT,
  HOST,
  IS_WIN,
  DEFAULT_CWD,
  SESSION_TTL_MS,
  MAX_STATEFUL_SESSIONS,
  MAX_CWD_SESSIONS,
  ACP_RPC_TIMEOUT_MS,
  MAX_BODY_SIZE,
  AUTH_TOKEN,
  STATIC_MODELS,
  log
};
