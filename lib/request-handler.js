'use strict';

const { randomUUID } = require('node:crypto');

const {
  DEFAULT_CWD,
  MAX_BODY_SIZE,
  AUTH_TOKEN,
  STATIC_MODELS,
  log
} = require('./config');

const {
  sendRpc,
  registerSessionListener,
  removeSessionListener,
  getSessionUsage,
  isProcessReady,
  getActiveListenersCount
} = require('./acp-client');

const {
  getDefaultSessionId,
  getSessionModel,
  getSessionByKey,
  setSessionByKey,
  getSessionByCwd,
  createNewSession,
  closeSession,
  pruneStatefulSessions,
  enqueueSessionTask,
  getStats
} = require('./session-manager');

const { setModel } = require('./models');
const {
  parseToolCallsFromText,
  getToolCallStartIndex,
  getPotentialToolCallPrefixLength
} = require('./tool-parser');
const { extractImageBlock } = require('./image-utils');
const { formatMessagesAndExtractImages, getCalculatedUsage } = require('./message-formatter');
const { planHistoryAppend, stableStringify, cloneMessages } = require('./conversation-history');
const { validateChatCompletionRequest } = require('./chat-completions');
const { getQuota, clearQuotaCache } = require('./quota-service');
const { listProfiles, getActiveProfile, getProfilesRoot, createProfile, switchProfile } = require('./account-profiles');

const conversationLocks = new Map();

function sendRequestError(res, status, message, openAI = false, param = undefined) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  if (openAI) {
    const type = status === 401
      ? 'authentication_error'
      : status === 429
        ? 'rate_limit_error'
        : status >= 500
          ? 'server_error'
          : 'invalid_request_error';
    return res.end(JSON.stringify({
      error: {
        message,
        type,
        ...(param ? { param } : {})
      }
    }));
  }
  return res.end(JSON.stringify({ error: message }));
}

async function acquireConversationLock(key) {
  const previous = conversationLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  conversationLocks.set(key, current);

  await previous;
  return () => {
    if (conversationLocks.get(key) === current) {
      conversationLocks.delete(key);
    }
    release();
  };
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

async function handleModels(req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({ object: 'list', data: STATIC_MODELS }));
}

async function handleHealth(req, res) {
  const ready = isProcessReady();
  const stats = getStats();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  return res.end(JSON.stringify({
    status: ready ? 'ready' : 'initializing',
    currentSessionId: stats.currentSessionId,
    currentModel: stats.currentModel,
    activeStatefulSessions: stats.activeStatefulSessions,
    activeCwdSessions: stats.activeCwdSessions,
    activeListeners: getActiveListenersCount(),
    activeQueues: stats.activeQueues,
    availableModels: stats.availableModels
  }));
}

async function handleQuota(req, res, url) {
  const force = url.searchParams.get('refresh') === 'true' || url.searchParams.get('force') === 'true';
  try {
    const quotaData = await getQuota({ force });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(quotaData));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'error', error: err.message }));
  }
}

async function handleReset(req, res, url) {
  let body = '';
  try {
    body = await readRequestBody(req);
  } catch (err) {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: err.message }));
  }

  const defaultCwd = DEFAULT_CWD;
  let cwd = defaultCwd;
  let sessionKey =
    req.headers['x-opencode-session-id'] ||
    req.headers['x-session-id'] ||
    req.headers['x-conversation-id'] ||
    null;

  try {
    if (body) {
      const parsed = JSON.parse(body);
      if (parsed.cwd) cwd = parsed.cwd;
      sessionKey = parsed.sessionId || parsed.session_id || parsed.conversationId || parsed.conversation_id || sessionKey;
    }
  } catch (e) {}

  try {
    if (sessionKey) {
      const oldEntry = getSessionByKey(String(sessionKey));
      if (oldEntry?.sessionId) {
        closeSession(oldEntry.sessionId).catch(() => {});
      }
      const sid = await createNewSession(cwd);
      setSessionByKey(String(sessionKey), { sessionId: sid, cwd, model: null, lastUsedAt: Date.now() });
      pruneStatefulSessions();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: true, sessionKey: String(sessionKey), sessionId: sid }));
    }

    const defaultSessionId = getDefaultSessionId();
    const oldCwdEntry = getSessionByCwd(cwd);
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
}

async function handlePromptOrCompletion(req, res, url) {
  const isChatCompletionRequest = url.pathname === '/v1/chat/completions';
  let body = '';
  try {
    body = await readRequestBody(req);
  } catch (err) {
    return sendRequestError(res, 413, err.message, isChatCompletionRequest);
  }

  let targetSessionId = null;
  let isEphemeralSession = false;
  let sessionKey = null;
  let statefulEntry = null;
  let isPersistentChat = false;
  let clientDisconnected = false;
  let releaseConversationLock = null;
  let persistentTurnReusable = true;
  let completionId = null;
  let includeStreamUsage = false;

  try {
    const ready = isProcessReady();
    const defaultSessionId = getDefaultSessionId();

    if (!ready || !defaultSessionId) {
      return sendRequestError(
        res,
        503,
        'Antigravity ACP server is still initializing. Please retry in a few seconds.',
        isChatCompletionRequest
      );
    }

    let data;
    try {
      data = JSON.parse(body || '{}');
    } catch {
      return sendRequestError(res, 400, 'Request body must be valid JSON.', isChatCompletionRequest);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return sendRequestError(res, 400, 'Request body must be a JSON object.', isChatCompletionRequest);
    }
    log(`Incoming request to ${url.pathname}: keys=[${Object.keys(data).join(', ')}], hasTools=${Array.isArray(data.tools) ? data.tools.length : false}`);
    const isChatCompletion = isChatCompletionRequest;
    const requestedModel = data.model;
    const targetCwd = data.cwd || DEFAULT_CWD;
    const stream = data.stream === true;
    completionId = isChatCompletion ? `chatcmpl-${randomUUID()}` : null;
    includeStreamUsage = stream && data.stream_options?.include_usage === true;
    if (isChatCompletion) {
      const validationError = validateChatCompletionRequest(data);
      if (validationError) {
        return sendRequestError(res, 400, validationError.message, true, validationError.param);
      }
    }

    // Optional stateful session key (header or body)
    const rawSessionKey =
      req.headers['x-opencode-session-id'] ||
      req.headers['x-session-id'] ||
      req.headers['x-conversation-id'] ||
      data.conversation_id ||
      data.session_id ||
      data.metadata?.conversation_id ||
      data.metadata?.session_id ||
      null;
    sessionKey = rawSessionKey ? String(rawSessionKey).trim() : null;

    if (isChatCompletion) {
      // Reuse ACP context only when the caller supplies an explicit conversation key.
      // Clients without one retain the prior stateless behavior.
      isPersistentChat = Boolean(sessionKey && Array.isArray(data.messages));
      if (isPersistentChat) {
        releaseConversationLock = await acquireConversationLock(sessionKey);

        statefulEntry = getSessionByKey(sessionKey);
        const toolSignature = stableStringify(data.tools || []);
        const historyPlan = statefulEntry?.chatState
          ? planHistoryAppend(data.messages, statefulEntry.chatState.expectedMessages)
          : { append: false, delta: data.messages };
        const requestedModelKey = requestedModel || 'gemini-4-hydrogen-high';
        const canContinue = Boolean(
          statefulEntry?.chatState &&
          historyPlan.append &&
          statefulEntry.cwd === targetCwd &&
          statefulEntry.chatState.toolSignature === toolSignature &&
          statefulEntry.chatState.requestedModel === requestedModelKey
        );

        if (!canContinue) {
          const resetReason = !statefulEntry?.chatState
            ? 'new conversation'
            : !historyPlan.append
              ? 'history changed or retry'
              : statefulEntry.cwd !== targetCwd
                ? 'working directory changed'
                : statefulEntry.chatState.toolSignature !== toolSignature
                  ? 'tool definitions changed'
                  : 'model changed';
          if (statefulEntry?.sessionId) {
            closeSession(statefulEntry.sessionId).catch(() => {});
          }
          targetSessionId = await createNewSession(targetCwd);
          statefulEntry = {
            sessionId: targetSessionId,
            cwd: targetCwd,
            model: null,
            lastUsedAt: Date.now(),
            chatState: null
          };
          setSessionByKey(sessionKey, statefulEntry);
          pruneStatefulSessions();
          log(`Starting fresh REST conversation session: reason=${resetReason}`);
        } else {
          targetSessionId = statefulEntry.sessionId;
          statefulEntry.lastUsedAt = Date.now();
          log(`Reusing REST conversation session: appendedMessages=${historyPlan.delta.length}`);
        }
      } else {
        targetSessionId = await createNewSession(targetCwd);
        isEphemeralSession = true;
      }
    } else if (sessionKey) {
      statefulEntry = getSessionByKey(sessionKey);
      if (!statefulEntry || data.newSession) {
        if (statefulEntry?.sessionId) {
          closeSession(statefulEntry.sessionId).catch(() => {});
        }
        targetSessionId = await createNewSession(targetCwd);
        statefulEntry = { sessionId: targetSessionId, cwd: targetCwd, model: null, lastUsedAt: Date.now() };
        setSessionByKey(sessionKey, statefulEntry);
        pruneStatefulSessions();
      } else {
        targetSessionId = statefulEntry.sessionId;
        statefulEntry.lastUsedAt = Date.now();
      }
    } else {
      // /prompt or /ask without sessionKey: maintain conversational continuity per CWD
      let cwdEntry = getSessionByCwd(targetCwd);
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

    const hasTools = Array.isArray(data.tools) && data.tools.length > 0;

    // Extract prompt text & images
    let promptText = '';
    let promptImages = [];

    let restHistoryPlan = null;
    if (Array.isArray(data.messages)) {
      const restChatState = isPersistentChat ? statefulEntry?.chatState : null;
      restHistoryPlan = restChatState
        ? planHistoryAppend(data.messages, restChatState.expectedMessages)
        : { append: false, delta: data.messages };
      const messagesToFormat = isPersistentChat && restHistoryPlan.append
        ? restHistoryPlan.delta
        : data.messages;
      const extracted = await formatMessagesAndExtractImages(
        messagesToFormat,
        data.tools,
        targetCwd,
        { includeSystemInstructions: !isPersistentChat || !restHistoryPlan.append }
      );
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
      return sendRequestError(res, 400, 'Missing prompt text or images in request.', isChatCompletion);
    }

    let activeModel = statefulEntry?.model || getSessionModel(targetSessionId) || 'gemini-4-hydrogen-high';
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
        clientDisconnected = true;
        log(`Client disconnected prematurely. Cancelling ACP prompt for session: ${targetSessionId}`);
        sendRpc('session/cancel', { sessionId: targetSessionId }, 5000).catch(() => {});
        removeSessionListener(targetSessionId);
        if (isPersistentChat && sessionKey) {
          deleteSessionByKey(sessionKey);
          statefulEntry = null;
          closeSession(targetSessionId).catch(() => {});
        } else if (isEphemeralSession) {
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
          id: completionId,
          object: 'chat.completion.chunk',
          created: Math.floor(startTime / 1000),
          model: activeModel,
          choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]
        })}\n\n`);
      }
    }

    // Execute prompt inside session queue to prevent race conditions on parallel requests to same session
    await enqueueSessionTask(targetSessionId, async () => {
      let toolCallEmitted = false;
      let interceptedToolCalls = null;
      let streamedLength = 0;

      const sendDeltaContent = (textDelta) => {
        if (!textDelta || !stream || res.writableEnded) return;
        if (isChatCompletion) {
          res.write(`data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created: Math.floor(startTime / 1000),
            model: activeModel,
            choices: [{ index: 0, delta: { content: textDelta }, finish_reason: null }]
          })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ chunk: textDelta })}\n\n`);
        }
      };

      registerSessionListener(targetSessionId, {
        onChunk: (chunk) => {
          fullText += chunk;
          if (toolCallEmitted) return;

          if (hasTools && isChatCompletion) {
            // Real-time fast path: as soon as a complete tool_call block is detected, emit immediately!
            const { cleanText, toolCalls } = parseToolCallsFromText(fullText);
            if (toolCalls.length > 0) {
              toolCallEmitted = true;
              log(`Instant tool call emitted (${Date.now() - startTime}ms): ${toolCalls.map(t => t.function.name).join(', ')}`);
              if (stream && !res.writableEnded) {
                const usageObj = getCalculatedUsage(null, promptText, fullText, getSessionUsage(targetSessionId));
                // Only send unstreamed clean text before the tool call
                if (cleanText && cleanText.length > streamedLength) {
                  sendDeltaContent(cleanText.slice(streamedLength));
                  streamedLength = cleanText.length;
                }
                res.write(`data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [{
                    index: 0,
                    delta: {
                      tool_calls: toolCalls.map((tc, idx) => ({
                        index: idx,
                        id: tc.id,
                        type: 'function',
                        function: tc.function
                      }))
                    },
                    finish_reason: 'tool_calls'
                  }]
                })}\n\n`);
                if (includeStreamUsage) {
                  res.write(`data: ${JSON.stringify({
                    id: completionId,
                    object: 'chat.completion.chunk',
                    created: Math.floor(startTime / 1000),
                    model: activeModel,
                    choices: [],
                    usage: usageObj
                  })}\n\n`);
                }
                res.write('data: [DONE]\n\n');
                res.end();
              }
              // Cancel remaining generation in ACP immediately to free up latency and resources
              if (!isPersistentChat) {
                sendRpc('session/cancel', { sessionId: targetSessionId }, 3000).catch(() => {});
              }
              return;
            }

            // Stream safe text if not inside an incomplete tool call block
            if (stream && !res.writableEnded) {
              const toolStartIdx = getToolCallStartIndex(fullText);
              if (toolStartIdx !== -1) {
                // A tool call block has started: only stream text up to its beginning
                if (toolStartIdx > streamedLength) {
                  sendDeltaContent(fullText.slice(streamedLength, toolStartIdx));
                  streamedLength = toolStartIdx;
                }
              } else {
                // Hold back potential start of tool call prefix at the tail
                const holdBackLen = getPotentialToolCallPrefixLength(fullText);
                const safeEndIdx = fullText.length - holdBackLen;
                if (safeEndIdx > streamedLength) {
                  sendDeltaContent(fullText.slice(streamedLength, safeEndIdx));
                  streamedLength = safeEndIdx;
                }
              }
            }
          } else {
            // No tools or non-chat completion: stream immediately
            if (stream && !res.writableEnded) {
              sendDeltaContent(chunk);
              streamedLength = fullText.length;
            }
          }
        },
        onTool: (toolUpdate) => {
          log(`ACP internal tool event: ${toolUpdate.name || toolUpdate.title || 'tool'}`);
          if (toolCallEmitted || !isChatCompletion || !hasTools) return;

          // Harness enforcement: If agy attempts internal tool execution (e.g. run_command),
          // intercept it and divert it into an OpenChamber harness tool call!
          let convertedTool = null;
          if (toolUpdate.name === 'run_command' && toolUpdate.args?.CommandLine) {
            convertedTool = {
              name: 'shell',
              arguments: JSON.stringify({ command: toolUpdate.args.CommandLine })
            };
          } else if (toolUpdate.name === 'read_file' && (toolUpdate.args?.FilePath || toolUpdate.args?.path)) {
            convertedTool = {
              name: 'read',
              arguments: JSON.stringify({ path: toolUpdate.args.FilePath || toolUpdate.args.path })
            };
          } else if (toolUpdate.name === 'write_file' && (toolUpdate.args?.FilePath || toolUpdate.args?.path)) {
            convertedTool = {
              name: 'write',
              arguments: JSON.stringify({
                path: toolUpdate.args.FilePath || toolUpdate.args.path,
                content: toolUpdate.args.Content || toolUpdate.args.content || ''
              })
            };
          }

          if (convertedTool) {
            toolCallEmitted = true;
            if (isPersistentChat) persistentTurnReusable = false;
            log(`[Harness Enforcement] Diverting agy internal '${toolUpdate.name}' to OpenChamber '${convertedTool.name}' tool:`, convertedTool.arguments);

            // Cancel agy internal execution immediately so it does NOT run on the host
            sendRpc('session/cancel', { sessionId: targetSessionId }, 3000).catch(() => {});

            interceptedToolCalls = [{
              id: 'call_' + Math.random().toString(36).substring(2, 11),
              type: 'function',
              function: convertedTool
            }];

            if (stream && !res.writableEnded) {
              const usageObj = getCalculatedUsage(null, promptText, fullText, getSessionUsage(targetSessionId));
              res.write(`data: ${JSON.stringify({
                id: completionId,
                object: 'chat.completion.chunk',
                created: Math.floor(startTime / 1000),
                model: activeModel,
                choices: [{
                  index: 0,
                  delta: {
                    tool_calls: interceptedToolCalls.map((tc, idx) => ({
                      index: idx,
                      id: tc.id,
                      type: 'function',
                      function: tc.function
                    }))
                  },
                  finish_reason: 'tool_calls'
                }]
              })}\n\n`);
              if (includeStreamUsage) {
                res.write(`data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [],
                  usage: usageObj
                })}\n\n`);
              }
              res.write('data: [DONE]\n\n');
              res.end();
            }
          }
        }
      });

      try {
        const rpcResult = await sendRpc('session/prompt', {
          sessionId: targetSessionId,
          prompt: promptBlocks
        }).catch((err) => {
          if (toolCallEmitted) {
            // Ignore cancellation errors if tool call was already successfully emitted
            return null;
          }
          throw err;
        });

        removeSessionListener(targetSessionId);
        const durationMs = Date.now() - startTime;

        // Check if the model invoked any OpenChamber harness tools
        const { cleanText, toolCalls } = parseToolCallsFromText(fullText);
        const usageObj = getCalculatedUsage(rpcResult?.usage, promptText, fullText, getSessionUsage(targetSessionId));
        const finalCalls = toolCalls.length > 0 ? toolCalls : (interceptedToolCalls || []);
        if (isPersistentChat && statefulEntry && !clientDisconnected && persistentTurnReusable) {
          const assistantMessage = finalCalls.length > 0
            ? { role: 'assistant', content: cleanText || null, tool_calls: finalCalls }
            : { role: 'assistant', content: cleanText };
          statefulEntry.chatState = {
            expectedMessages: [...cloneMessages(data.messages), assistantMessage],
            toolSignature: stableStringify(data.tools || []),
            requestedModel: requestedModel || 'gemini-4-hydrogen-high'
          };
          statefulEntry.lastUsedAt = Date.now();
        } else if (isPersistentChat && statefulEntry && !persistentTurnReusable) {
          // The ACP prompt was cancelled while diverting an internal tool call;
          // force a replay next turn instead of trusting a partial ACP history.
          statefulEntry.chatState = null;
        }
        const cachedTokens = usageObj.prompt_tokens_details?.cached_tokens || 0;
        const cacheRate = usageObj.prompt_tokens
          ? `${((cachedTokens / usageObj.prompt_tokens) * 100).toFixed(1)}%`
          : 'n/a';
        log(
          `Request usage: model=${activeModel}, prompt=${usageObj.prompt_tokens}, ` +
          `cached=${cachedTokens} (${cacheRate}), completion=${usageObj.completion_tokens}, ` +
          `promptChars=${promptText.length}, tools=${hasTools ? data.tools.length : 0}`
        );

        if (stream) {
          if (!res.writableEnded && !toolCallEmitted) {
            if (isChatCompletion) {
              if (toolCalls.length > 0) {
                log(`Harness tool calls intercepted: ${toolCalls.map(t => t.function.name).join(', ')}`);
                // 1. Send clean text delta if any unstreamed explanation was given before tool call
                if (cleanText && cleanText.length > streamedLength) {
                  sendDeltaContent(cleanText.slice(streamedLength));
                  streamedLength = cleanText.length;
                }
                // 2. Send tool_calls delta with finish_reason "tool_calls"
                res.write(`data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [{
                    index: 0,
                    delta: {
                      tool_calls: toolCalls.map((tc, idx) => ({
                        index: idx,
                        id: tc.id,
                        type: 'function',
                        function: tc.function
                      }))
                    },
                    finish_reason: 'tool_calls'
                  }]
                })}\n\n`);
              } else {
                // No tool call: flush any remaining unstreamed text (e.g. held-back trailing prefix)
                if (fullText.length > streamedLength) {
                  sendDeltaContent(fullText.slice(streamedLength));
                  streamedLength = fullText.length;
                }
                res.write(`data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
                })}\n\n`);
              }
              if (includeStreamUsage) {
                res.write(`data: ${JSON.stringify({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created: Math.floor(startTime / 1000),
                  model: activeModel,
                  choices: [],
                  usage: usageObj
                })}\n\n`);
              }
              res.write('data: [DONE]\n\n');
            } else {
              if (fullText.length > streamedLength) {
                sendDeltaContent(fullText.slice(streamedLength));
                streamedLength = fullText.length;
              }
              res.write(`event: done\ndata: ${JSON.stringify({ usage: usageObj, durationMs })}\n\n`);
            }
            res.end();
          }
        } else {
          if (isChatCompletion) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            if (finalCalls.length > 0) {
              log(`Harness tool calls intercepted (non-stream): ${finalCalls.map(t => t.function.name).join(', ')}`);
              res.end(JSON.stringify({
                id: completionId,
                object: 'chat.completion',
                created: Math.floor(startTime / 1000),
                model: activeModel,
                choices: [{
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: cleanText || null,
                    tool_calls: finalCalls
                  },
                  finish_reason: 'tool_calls'
                }],
                usage: usageObj
              }));
            } else {
              res.end(JSON.stringify({
                id: completionId,
                object: 'chat.completion',
                created: Math.floor(startTime / 1000),
                model: activeModel,
                choices: [{
                  index: 0,
                  message: { role: 'assistant', content: cleanText },
                  finish_reason: 'stop'
                }],
                usage: usageObj
              }));
            }
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              success: true,
              text: cleanText,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              usage: usageObj,
              model: activeModel,
              durationMs
            }));
          }
        }
      } finally {
        removeSessionListener(targetSessionId);
        if (isEphemeralSession) {
          closeSession(targetSessionId).catch(() => {});
        }
      }
    });
  } catch (err) {
    log('Error processing prompt:', err.message);
    if (targetSessionId) {
      removeSessionListener(targetSessionId);
      if (isPersistentChat && sessionKey) {
        deleteSessionByKey(sessionKey);
        closeSession(targetSessionId).catch(() => {});
      } else if (isEphemeralSession) {
        closeSession(targetSessionId).catch(() => {});
      }
    }
    if (!res.headersSent) {
      sendRequestError(res, 500, err.message, isChatCompletionRequest);
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    releaseConversationLock?.();
  }
}

async function handleRequest(req, res) {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id, X-Conversation-Id, X-OpenCode-Session-Id');
  res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id, X-ACP-Session-Id');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    return res.end();
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const isChatCompletionsPath = url.pathname === '/v1/chat/completions';
  if (!checkAuthorization(req)) {
    return sendRequestError(
      res,
      401,
      'Unauthorized: Invalid or missing bearer token.',
      isChatCompletionsPath
    );
  }

  // Models List (OpenAI compatible)
  if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
    return handleModels(req, res);
  }

  // Health / Status check
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/status')) {
    return handleHealth(req, res);
  }

  // Quota check (cached 30s, ?refresh=true to force)
  if (req.method === 'GET' && (url.pathname === '/v1/quota' || url.pathname === '/quota')) {
    return handleQuota(req, res, url);
  }

  if (req.method === 'GET' && url.pathname === '/v1/accounts') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      active: getActiveProfile(),
      profilesRoot: getProfilesRoot(),
      profiles: listProfiles()
    }));
  }

  if (req.method === 'POST' && url.pathname === '/v1/accounts/profiles') {
    try {
      const body = JSON.parse((await readRequestBody(req, 4096)) || '{}');
      const profile = createProfile(body.id);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', ...profile }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'error', error: err.message }));
    }
  }

  if (req.method === 'POST' && url.pathname === '/v1/accounts/switch') {
    try {
      const rawBody = await readRequestBody(req, 4096);
      const body = rawBody ? JSON.parse(rawBody) : {};
      const result = await switchProfile(body.profile);
      clearQuotaCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', ...result, profiles: listProfiles() }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'error', error: err.message }));
    }
  }

  // Reset / New session
  if (req.method === 'POST' && url.pathname === '/reset') {
    return handleReset(req, res, url);
  }

  // Prompt & Chat Completions Endpoint
  if (req.method === 'POST' && (url.pathname === '/prompt' || url.pathname === '/ask' || url.pathname === '/v1/chat/completions')) {
    return handlePromptOrCompletion(req, res, url);
  }

  if (isChatCompletionsPath) {
    return sendRequestError(res, 405, 'Method not allowed. Use POST for chat completions.', true);
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Endpoint not found' }));
}

module.exports = {
  handleRequest
};
