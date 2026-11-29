#!/usr/bin/env node

/**
 * Antigravity ACP HTTP Bridge & OpenAI-Compatible Router
 * Keeps the official Google Antigravity ACP agent (agy acp) warm 24/7.
 * Robust, production-grade, memory-leak-free, zero external npm dependencies.
 */

'use strict';

const http = require('http');
const { PORT, HOST, DEFAULT_CWD, log } = require('./lib/config');
const { startAgyAcp, killProcess } = require('./lib/acp-client');
const {
  createNewSession,
  setAvailableModels,
  clearAllSessions
} = require('./lib/session-manager');
const { handleRequest } = require('./lib/request-handler');

// Create standard HTTP server
const server = http.createServer(handleRequest);

// Start server and initialize ACP bridge
server.listen(PORT, HOST, () => {
  log(`Antigravity ACP Bridge listening on http://${HOST}:${PORT}`);
  startAgyAcp({
    onInitialize: async (res) => {
      if (res.models?.availableModels) {
        setAvailableModels(res.models.availableModels);
      }
      await createNewSession(DEFAULT_CWD, { trackByCwd: true, isDefault: true });
    },
    onExit: () => {
      clearAllSessions();
    }
  });
});

// Graceful shutdown
function handleShutdown() {
  log('Shutting down agy-acp-bridge...');
  server.close();
  killProcess();
  process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
