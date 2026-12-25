// LOCKED: false
export const name = 'first-message-exception-routing';
export const inject = ['sessionQuery'];

export function resolveFirstMessageRoute(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('route input must be an object');
  const exceptionEnabled = input.exceptionEnabled;
  const firstMessageHandled = input.firstMessageHandled;
  const priorUserMessages = input.priorUserMessages;
  if (typeof exceptionEnabled !== 'boolean') throw new TypeError('exceptionEnabled must be a boolean');
  if (typeof firstMessageHandled !== 'boolean') throw new TypeError('firstMessageHandled must be a boolean');
  if (!Number.isInteger(priorUserMessages) || priorUserMessages < 0) throw new TypeError('priorUserMessages must be a non-negative integer');
  const isFirstMessage = !firstMessageHandled && priorUserMessages === 0;
  if (exceptionEnabled && isFirstMessage) {
    return {
      isFirstMessage: true,
      mode: 'custom-first-message',
      selectedSteps: ['first-message-prompt'],
      skipSteps: ['utterance-preprocessing', 'info-retrieval'],
      firstMessagePromptSelected: true,
      preprocessingSelected: false,
      markHandled: true
    };
  }
  return {
    isFirstMessage: isFirstMessage,
    mode: 'standard-multi-step',
    selectedSteps: ['utterance-preprocessing'],
    skipSteps: [],
    firstMessagePromptSelected: false,
    preprocessingSelected: true,
    markHandled: true
  };
}

export function renderFirstMessagePrompt(template, personality, vignette) {
  if (typeof template !== 'string' || template.length === 0) throw new TypeError('template must be a non-empty string');
  if (typeof personality !== 'string' || personality.length === 0) throw new TypeError('personality must be a non-empty string');
  if (typeof vignette !== 'string' || vignette.length === 0) throw new TypeError('vignette must be a non-empty string');
  if (!template.includes('{{personality}}')) throw new Error('template must include {{personality}}');
  if (!template.includes('{{vignette}}')) throw new Error('template must include {{vignette}}');
  return template.split('{{personality}}').join(personality).split('{{vignette}}').join(vignette);
}

function extractUserEntries(sessionRecord) {
  let source = null;
  if (Array.isArray(sessionRecord)) {
    source = sessionRecord;
  } else if (sessionRecord && typeof sessionRecord === 'object') {
    if (Array.isArray(sessionRecord.events)) source = sessionRecord.events;
    else if (Array.isArray(sessionRecord.messages)) source = sessionRecord.messages;
    else if (Array.isArray(sessionRecord.history)) source = sessionRecord.history;
  }
  if (source === null) return [];
  const result = [];
  for (const item of source) {
    if (!item || typeof item !== 'object') continue;
    const role = item.role !== undefined ? item.role : (item.data && typeof item.data === 'object' ? item.data.role : undefined);
    if (item.type === 'user/message' || role === 'user') result.push(item);
  }
  return result;
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') parts.push(part);
    else if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.length > 0 ? parts.join('') : null;
}

function messageText(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.text === 'string') return item.text;
  const data = item.data;
  if (data && typeof data === 'object') {
    if (typeof data.text === 'string') return data.text;
    const dataText = textFromContent(data.content);
    if (dataText !== null) return dataText;
    if (typeof data.message === 'string') return data.message;
    if (data.message && typeof data.message === 'object') {
      if (typeof data.message.text === 'string') return data.message.text;
      const nested = textFromContent(data.message.content);
      if (nested !== null) return nested;
    }
  }
  const direct = textFromContent(item.content);
  if (direct !== null) return direct;
  return null;
}

export function countUserMessages(sessionRecord) {
  return extractUserEntries(sessionRecord).length;
}

export function countPriorUserMessages(sessionRecord, pendingMessage) {
  const entries = extractUserEntries(sessionRecord);
  if (entries.length === 0) return 0;
  if (typeof pendingMessage === 'string') {
    const last = entries[entries.length - 1];
    if (messageText(last) === pendingMessage) return entries.length - 1;
  }
  return entries.length;
}

export function createRoutingEngine(options = {}) {
  const readSession = options ? options.readSession : undefined;
  const initialEnabled = options && options.exceptionEnabled !== undefined ? options.exceptionEnabled : true;
  if (typeof readSession !== 'function') throw new TypeError('readSession must be a function');
  if (typeof initialEnabled !== 'boolean') throw new TypeError('exceptionEnabled must be a boolean');
  let exceptionEnabled = initialEnabled;
  const sessions = new Map();

  async function routeTurn(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'invalid-input', issues: ['input'] };
    }
    const issues = [];
    if (typeof input.sessionId !== 'string' || input.sessionId.length === 0) issues.push('sessionId');
    if (typeof input.message !== 'string' || input.message.length === 0) issues.push('message');
    const optionalStrings = ['customFirstPromptTemplate', 'personality', 'vignette', 'preprocessingEntry', 'retrievalEntry'];
    for (const field of optionalStrings) {
      if (input[field] !== undefined && typeof input[field] !== 'string') issues.push(field);
    }
    if (issues.length > 0) return { ok: false, error: 'invalid-input', issues: issues };
    const sessionId = input.sessionId;
    let state = sessions.get(sessionId);
    if (state === undefined) {
      let record;
      try {
        record = await readSession(sessionId);
      } catch (error) {
        return {
          ok: false,
          sessionId: sessionId,
          error: 'session-read-failed',
          message: error && typeof error.message === 'string' ? error.message : String(error)
        };
      }
      const priorUserMessages = countPriorUserMessages(record, input.message);
      state = { firstMessageHandled: priorUserMessages > 0 };
      sessions.set(sessionId, state);
    }
    const decision = resolveFirstMessageRoute({
      exceptionEnabled: exceptionEnabled,
      firstMessageHandled: state.firstMessageHandled,
      priorUserMessages: 0
    });
    const preprocessingRef = typeof input.preprocessingEntry === 'string' && input.preprocessingEntry.length > 0 ? input.preprocessingEntry : 'utterance-preprocessing';
    const retrievalRef = typeof input.retrievalEntry === 'string' && input.retrievalEntry.length > 0 ? input.retrievalEntry : 'info-retrieval';
    if (decision.mode === 'custom-first-message') {
      const missing = [];
      const template = input.customFirstPromptTemplate;
      const personality = input.personality;
      const vignette = input.vignette;
      if (typeof template !== 'string' || template.length === 0) missing.push('customFirstPromptTemplate');
      if (typeof personality !== 'string' || personality.length === 0) missing.push('personality');
      if (typeof vignette !== 'string' || vignette.length === 0) missing.push('vignette');
      if (typeof template === 'string' && template.length > 0) {
        if (!template.includes('{{personality}}')) missing.push('customFirstPromptTemplate.{{personality}}');
        if (!template.includes('{{vignette}}')) missing.push('customFirstPromptTemplate.{{vignette}}');
      }
      if (missing.length > 0) {
        return {
          ok: false,
          sessionId: sessionId,
          error: 'missing-first-message-config',
          missing: missing,
          sessionState: { firstMessageHandled: state.firstMessageHandled }
        };
      }
      const rendered = renderFirstMessagePrompt(template, personality, vignette);
      state.firstMessageHandled = true;
      return {
        ok: true,
        sessionId: sessionId,
        mode: decision.mode,
        isFirstMessage: true,
        controlFlow: {
          mode: decision.mode,
          firstMessagePromptText: rendered,
          selectedSteps: ['first-message-prompt'],
          skipSteps: ['utterance-preprocessing', 'info-retrieval'],
          steps: [
            { step: 'first-message-prompt', action: 'select' },
            { step: 'utterance-preprocessing', action: 'skip', reason: 'first-message-exception', entryRef: preprocessingRef },
            { step: 'info-retrieval', action: 'skip', reason: 'first-message-exception', entryRef: retrievalRef }
          ]
        },
        sessionState: { firstMessageHandled: state.firstMessageHandled }
      };
    }
    state.firstMessageHandled = true;
    return {
      ok: true,
      sessionId: sessionId,
      mode: decision.mode,
      isFirstMessage: decision.isFirstMessage,
      controlFlow: {
        mode: decision.mode,
        firstMessagePromptText: null,
        selectedSteps: ['utterance-preprocessing'],
        skipSteps: [],
        steps: [
          { step: 'utterance-preprocessing', action: 'enter', entryRef: preprocessingRef }
        ]
      },
      sessionState: { firstMessageHandled: state.firstMessageHandled }
    };
  }

  function getSessionState(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId must be a non-empty string');
    const state = sessions.get(sessionId);
    return { firstMessageHandled: state ? state.firstMessageHandled : false };
  }

  function setEnabled(value) {
    if (typeof value !== 'boolean') throw new TypeError('exceptionEnabled must be a boolean');
    const previous = exceptionEnabled;
    exceptionEnabled = value;
    return { exceptionEnabled: exceptionEnabled, previous: previous };
  }

  function dispose() {
    sessions.clear();
  }

  return {
    routeTurn: routeTurn,
    getSessionState: getSessionState,
    setEnabled: setEnabled,
    dispose: dispose
  };
}

export function apply(ctx, config = {}) {
  const enabled = config && config.exceptionEnabled !== undefined ? config.exceptionEnabled : true;
  if (typeof enabled !== 'boolean') throw new Error('config.exceptionEnabled must be a boolean');
  const engine = createRoutingEngine({
    exceptionEnabled: enabled,
    readSession: (sessionId) => ctx.sessionQuery.readSession(sessionId)
  });
  ctx.provide('firstMessageExceptionRouting', {
    routeTurn: engine.routeTurn,
    getSessionState: engine.getSessionState,
    setEnabled: engine.setEnabled
  });
  ctx.effect(() => () => {
    engine.dispose();
  });
}