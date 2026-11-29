'use strict';

const { log } = require('./config');
const { sendRpc } = require('./acp-client');
const { setSessionModel } = require('./session-manager');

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

  setSessionModel(sessionId, fullModelId);

  // Send model and thought_level concurrently to eliminate sequential round-trip latency
  const p1 = sendRpc('session/set_config_option', {
    sessionId,
    configId: 'model',
    value: targetModel
  }, 10000).catch((err) => {
    log(`Warning: Failed to set model ${targetModel}:`, err.message);
  });

  const p2 = sendRpc('session/set_config_option', {
    sessionId,
    configId: 'thought_level',
    value: thoughtLevel
  }, 10000).catch(() => {});

  await Promise.all([p1, p2]);
  return fullModelId;
}

module.exports = {
  resolveTargetModelAndThought,
  setModel
};
