// LOCKED: false
export const name = 'wakeword-activation-control';
export const inject = [];

const OBJECT_QUERY_EVENT = 'medWkActivation/object-query';
const WAKE_RE = /(^|[^A-Za-z0-9_'’])pal(?=$|[^A-Za-z0-9_'’])/i;
const EDGE_PUNCT_RE = /^[\s,.;:!?…—–-]+|[\s,.;:!?…—–-]+$/g;

export function parseWakeword(text) {
  if (typeof text !== 'string') {
    throw new Error('voice input text must be a string');
  }
  const match = text.match(WAKE_RE);
  if (!match) {
    return { wakeword: false, query: '' };
  }
  const start = match.index + match[1].length;
  const withoutWakeword = text.slice(0, start) + ' ' + text.slice(start + 3);
  const query = withoutWakeword
    .replace(/\s+/g, ' ')
    .trim()
    .replace(EDGE_PUNCT_RE, '')
    .trim();
  return { wakeword: true, query };
}

export function evaluateVoiceInput(previousState, text) {
  if (previousState !== 'standby' && previousState !== 'active') {
    throw new Error('previous state must be standby or active');
  }
  const wake = parseWakeword(text);
  if (!wake.wakeword) {
    return {
      wakeword: false,
      query: '',
      fromState: previousState,
      toState: previousState,
      activated: false,
      routed: false
    };
  }
  const routed = wake.query.length > 0;
  return {
    wakeword: true,
    query: wake.query,
    fromState: previousState,
    toState: 'active',
    activated: previousState === 'standby',
    routed
  };
}

export function parseHostVoiceEvent(event) {
  if (!event || typeof event !== 'object') {
    return null;
  }
  const data = event.data && typeof event.data === 'object'
    ? event.data
    : (event.payload && typeof event.payload === 'object' ? event.payload : {});
  const type = typeof event.type === 'string' ? event.type : '';
  const voiceTag = event.modality ?? data.modality ?? data.inputMode ?? data.inputType ?? data.channel;
  const voiceMeta = voiceTag === 'voice'
    || (data.source && data.source.kind === 'voice')
    || (event.source && event.source.kind === 'voice');
  const voiceType = type === 'voice/input' || type === 'voice/query';
  if (!voiceType && !(type === 'user/message' && voiceMeta)) {
    return null;
  }
  const direct = [data.text, event.text, data.query, event.query];
  for (const candidate of direct) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return { text: candidate.trim() };
    }
  }
  const blocks = Array.isArray(data.content)
    ? data.content
    : (Array.isArray(event.content) ? event.content : []);
  const joined = blocks
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ');
  if (joined.trim().length > 0) {
    return { text: joined.trim() };
  }
  return null;
}

export function isSessionEndEvent(event) {
  const type = event && typeof event.type === 'string' ? event.type : '';
  return type === 'session/end' || type === 'session/close' || type === 'session/dispose';
}

export function apply(ctx, config = {}) {
  const states = new Map();

  const getState = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionId must be a non-empty string');
    }
    return states.get(sessionId) ?? 'standby';
  };

  const clearSession = (sessionId) => {
    if (typeof sessionId === 'string') {
      states.delete(sessionId);
    }
  };

  const handleVoiceInput = (sessionId, text, meta = {}) => {
    const fromState = getState(sessionId);
    const decision = evaluateVoiceInput(fromState, text);
    if (decision.toState === 'active') {
      states.set(sessionId, 'active');
    } else {
      states.delete(sessionId);
    }
    const source = meta && typeof meta.source === 'string' ? meta.source : 'voice';
    const result = {
      sessionId,
      wakeword: decision.wakeword,
      activated: decision.activated,
      routed: decision.routed,
      query: decision.query,
      state: decision.toState,
      source
    };
    if (decision.routed) {
      ctx.emit(OBJECT_QUERY_EVENT, {
        sessionId,
        query: decision.query,
        state: decision.toState,
        source
      });
    }
    return result;
  };

  ctx.provide('medWkActivationControl', Object.freeze({
    getState,
    clearSession,
    handleVoiceInput
  }));

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) {
      return;
    }
    if (isSessionEndEvent(event)) {
      clearSession(session.id);
      return;
    }
    const voice = parseHostVoiceEvent(event);
    if (!voice) {
      return;
    }
    handleVoiceInput(session.id, voice.text, { source: 'session/event' });
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
  });
}