export const configState = {
  provider: null,
  currentModel: null,
  anthropicCredentials: null,
  anthropicPreferredModel: null,
  claudeCodeCredentials: null,
  claudeCodePreferredModel: null,
  openaiCodexCredentials: null,
  openaiCodexPreferredModel: null,
  ollamaConfig: { host: null, model: null },
  lastSessionId: null,
  systemConfig: {},
  
  // Runtime clients
  anthropicClient: null,
  claudeCodeClient: null,
  ollamaClient: null
};
