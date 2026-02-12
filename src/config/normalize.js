import {
  DEFAULT_OLLAMA_HOST
} from './constants.js';

export function normalizeConfig(config = {}) {
  const result = {
    provider: null,
    anthropicCredentials: null,
    claudeCodeCredentials: null,
    openaiCodexCredentials: null,
    ollamaConfig: {
      host: DEFAULT_OLLAMA_HOST,
      model: null
    },
    lastSessionId: null,
    systemConfig: {}
  };

  if (config.credentials) {
    // Legacy config migration
    result.anthropicCredentials = config.credentials;
    result.provider = config.provider || null;
  } else {
    result.anthropicCredentials = config.anthropic?.credentials || null;
    result.provider = config.provider || null;
  }

  result.anthropicPreferredModel = config.anthropic?.preferredModel || null;
  result.claudeCodeCredentials = config.claudeCode?.credentials || null;
  result.claudeCodePreferredModel = config.claudeCode?.preferredModel || null;
  result.openaiCodexCredentials = config.openaiCodex?.credentials || null;
  result.openaiCodexPreferredModel = config.openaiCodex?.preferredModel || null;

  result.ollamaConfig = {
    host: config.ollama?.host || DEFAULT_OLLAMA_HOST,
    model: config.ollama?.model || null
  };

  result.lastSessionId = config.lastSessionId || null;
  result.systemConfig = config.system || {};
  result.currentModel = config.currentModel || null;

  return result;
}
