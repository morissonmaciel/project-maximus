export function emit(channel, type, payload = {}) {
  if (!channel || channel.readyState !== 1) return;
  channel.send(JSON.stringify({ type, ...payload }));
}

export function emitStreamStart(channel) {
  emit(channel, 'streamStart');
}

export function emitStreamChunk(channel, content) {
  emit(channel, 'streamChunk', { content });
}

export function emitStreamEnd(channel) {
  emit(channel, 'streamEnd');
}

export function emitSessionPatch(channel, patch) {
  emit(channel, 'sessionPatch', patch);
}

export function emitError(channel, message) {
  emit(channel, 'error', { message });
}
