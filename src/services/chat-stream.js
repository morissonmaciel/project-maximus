/**
 * Messaging Stream Orchestration
 *
 * Responsibilities:
 * - Orchestrate streaming between providers and the event transport
 * - Send streaming events (streamStart, streamChunk, streamEnd)
 * - Normalize provider responses to consistent format
 */

import * as providers from '../providers/index.js';
import { emitError, emitStreamChunk, emitStreamEnd, emitStreamStart } from '../events/protocol.js';

/**
 * Stream Anthropic response
 * @param {Object} client - Anthropic SDK client
 * @param {Object} ws - Event channel sink
 * @param {Object} params - Pre-built payload
 * @returns {Promise<{finalMessage: Object, rateLimits: Object|null}>}
 */
export async function streamAnthropicResponse(client, ws, params) {
  return providers.anthropic.streamChat({ client, payload: params, ws });
}

/**
 * Stream Ollama response
 * @param {Object} client - Ollama SDK client
 * @param {Object} ws - Event channel sink
 * @param {Object} params - Pre-built payload
 * @returns {Promise<{toolCalls: Array, assistantText: string, usage: Object}>}
 */
export async function streamOllamaResponse(client, ws, params) {
  return providers.ollama.streamChat({ client, payload: params, ws });
}

/**
 * Stream OpenAI Codex response
 * @param {Object} ws - Event channel sink
 * @param {Object} params - Payload with model, messages, system, credentials
 * @returns {Promise<{content: Array, toolCalls: Array, usage: Object}>}
 */
export async function streamCodexResponse(ws, params) {
  const { model, messages, system, credentials } = params;

  emitStreamStart(ws);

  try {
    const { content, toolCalls, usage, limits } = await providers.openaiCodex.streamChat({
      model,
      messages,
      systemPrompt: system,
      tools: params.tools || [],
      credentials,
      onEvent: (event) => {
        if (event.type === 'text' && event.delta) {
          emitStreamChunk(ws, event.delta);
        }
      }
    });

    emitStreamEnd(ws);

    return { content, toolCalls, usage, limits };
  } catch (err) {
    emitError(ws, err.message);
    throw err;
  }
}

