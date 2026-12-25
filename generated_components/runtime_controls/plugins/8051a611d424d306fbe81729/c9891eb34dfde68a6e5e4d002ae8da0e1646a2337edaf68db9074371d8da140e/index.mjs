// LOCKED: false
export const name = 'calibration-memory-writeback';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'calibrationMemoryWritebackSubmit';

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidPattern(entry) {
  return entry !== null && typeof entry === 'object' && isText(entry.site) && isText(entry.pattern);
}

function patternKey(entry) {
  return entry.site + String.fromCharCode(0) + entry.pattern;
}

function clonePattern(entry) {
  return { site: entry.site, pattern: entry.pattern };
}

function normalizeState(input) {
  const knowledge = [];
  const seen = new Set();
  const source = input !== null && typeof input === 'object' && Array.isArray(input.knowledge) ? input.knowledge : [];
  for (const entry of source) {
    if (!isValidPattern(entry)) continue;
    const clean = { site: entry.site.trim(), pattern: entry.pattern.trim() };
    const key = patternKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    knowledge.push(clean);
  }
  const finalizedSessions = [];
  const done = new Set();
  const sourceDone = input !== null && typeof input === 'object' && Array.isArray(input.finalizedSessions) ? input.finalizedSessions : [];
  for (const sessionId of sourceDone) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) continue;
    if (done.has(sessionId)) continue;
    done.add(sessionId);
    finalizedSessions.push(sessionId);
  }
  return { knowledge, finalizedSessions };
}

function mergeKnowledge(existing, incoming) {
  const knowledge = existing.map(clonePattern);
  const seen = new Set(knowledge.map(patternKey));
  const added = [];
  for (const entry of incoming) {
    const clean = { site: entry.site.trim(), pattern: entry.pattern.trim() };
    const key = patternKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    knowledge.push(clonePattern(clean));
    added.push(clonePattern(clean));
  }
  return { knowledge, added };
}

export function extractTransferablePatterns(trace) {
  if (!Array.isArray(trace)) return [];
  const out = [];
  const seen = new Set();
  for (const item of trace) {
    if (item === null || typeof item !== 'object') continue;
    if (item.transferable !== true) continue;
    if (!isText(item.site) || !isText(item.pattern)) continue;
    const clean = { site: item.site.trim(), pattern: item.pattern.trim() };
    const key = patternKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function formatKnowledgeForPrompt(input) {
  const normalized = normalizeState({ knowledge: input, finalizedSessions: [] });
  if (normalized.knowledge.length === 0) return '';
  const lines = ['Institutional knowledge base (read-only calibration patterns):'];
  for (const entry of normalized.knowledge) {
    lines.push('- [' + entry.site + '] ' + entry.pattern);
  }
  return lines.join(String.fromCharCode(10));
}

function normalizePhase(phase) {
  if (phase === 'start' || phase === 'session-start') return 'start';
  if (phase === 'end' || phase === 'session-end') return 'end';
  return null;
}

export function applySessionEvent(currentState, event) {
  const base = normalizeState(currentState);
  if (event === null || typeof event !== 'object') {
    return { state: base, outcome: { action: 'ignored', reason: 'invalid-session-event', written: [] } };
  }
  const phase = normalizePhase(event.phase);
  const sessionId = typeof event.sessionId === 'string' ? event.sessionId.trim() : '';
  const sessionType = event.sessionType === 'calibration' || event.sessionType === 'evaluation' ? event.sessionType : null;
  if (phase === null || sessionId.length === 0 || sessionType === null) {
    return { state: base, outcome: { action: 'ignored', reason: 'invalid-session-event', written: [] } };
  }
  if (phase === 'start') {
    return {
      state: base,
      outcome: {
        action: 'read',
        sessionId,
        sessionType,
        readOnly: base.knowledge.map(clonePattern),
        written: []
      }
    };
  }
  if (sessionType === 'evaluation') {
    return {
      state: base,
      outcome: { action: 'writeback-suppressed', reason: 'evaluation-session', sessionId, sessionType, written: [] }
    };
  }
  if (base.finalizedSessions.includes(sessionId)) {
    return {
      state: base,
      outcome: { action: 'ignored', reason: 'already-finalized', sessionId, sessionType, written: [] }
    };
  }
  if (!Array.isArray(event.trace)) {
    return {
      state: base,
      outcome: {
        action: 'rejected',
        reason: event.trace === undefined || event.trace === null ? 'missing-trace' : 'invalid-trace',
        sessionId,
        sessionType,
        written: []
      }
    };
  }
  const extracted = extractTransferablePatterns(event.trace);
  const merged = mergeKnowledge(base.knowledge, extracted);
  const nextState = {
    knowledge: merged.knowledge,
    finalizedSessions: [...base.finalizedSessions, sessionId]
  };
  return {
    state: nextState,
    outcome: {
      action: 'writeback',
      sessionId,
      sessionType,
      written: merged.added,
      extractedCount: extracted.length
    }
  };
}

function sessionEventFromHost(session, event) {
  if (event === null || typeof event !== 'object') return null;
  const data = event.data !== null && typeof event.data === 'object' ? event.data : {};
  const payload = event.payload !== null && typeof event.payload === 'object' ? event.payload : {};
  const sessionId = event.sessionId !== undefined ? event.sessionId
    : data.sessionId !== undefined ? data.sessionId
    : payload.sessionId !== undefined ? payload.sessionId
    : session !== null && typeof session === 'object' ? (session.id !== undefined ? session.id : session.sessionId)
    : undefined;
  const phase = event.phase !== undefined ? event.phase
    : data.phase !== undefined ? data.phase
    : payload.phase !== undefined ? payload.phase
    : event.sessionPhase !== undefined ? event.sessionPhase
    : data.sessionPhase;
  const sessionType = event.sessionType !== undefined ? event.sessionType
    : data.sessionType !== undefined ? data.sessionType
    : payload.sessionType !== undefined ? payload.sessionType
    : session !== null && typeof session === 'object' ? session.sessionType
    : undefined;
  const trace = event.trace !== undefined ? event.trace
    : data.trace !== undefined ? data.trace
    : payload.trace;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  if (phase === undefined && sessionType === undefined) return null;
  return { sessionId, phase, sessionType, trace };
}

export function apply(ctx, config = {}) {
  let state = { knowledge: [], finalizedSessions: [] };

  function process(event) {
    const result = applySessionEvent(state, event);
    state = result.state;
    return result.outcome;
  }

  ctx.systemPrompt.section({
    name: 'calibration-memory-writeback-institutional-knowledge',
    order: 700,
    text: () => formatKnowledgeForPrompt(state.knowledge)
  });

  ctx.on('session/event', (session, event) => {
    const payload = sessionEventFromHost(session, event);
    if (payload === null) return;
    process(payload);
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Submit a synthetic session event (start read or end writeback) to the calibration memory control path. Only calibration end events write transferable institutional patterns; evaluation events never write.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        phase: { type: 'string', enum: ['start', 'end'] },
        sessionType: { type: 'string', enum: ['calibration', 'evaluation'] },
        trace: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              transferable: { type: 'boolean' },
              site: { type: 'string' },
              pattern: { type: 'string' }
            },
            required: ['transferable', 'site', 'pattern']
          }
        }
      },
      required: ['sessionId', 'phase', 'sessionType']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (args === null || typeof args !== 'object') {
        throw new Error('Invalid tool arguments: expected an object');
      }
      if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) {
        throw new Error('Invalid tool arguments: sessionId is required');
      }
      if (args.phase !== 'start' && args.phase !== 'end') {
        throw new Error('Invalid tool arguments: phase must be start or end');
      }
      if (args.sessionType !== 'calibration' && args.sessionType !== 'evaluation') {
        throw new Error('Invalid tool arguments: sessionType must be calibration or evaluation');
      }
      return process(args);
    }
  });
}
