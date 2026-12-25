// LOCKED: false
export const name = 'medex-terminal-episode-stop';
export const inject = ['sessionQuery'];

const FINAL_MARKER_PREFIX = '[DIAGNOSIS:';
const SERVICE_NAME = 'medexEpisodeStopControl';
const REWARD_EVENT = 'medexEpisodeStop/rewardTriggered';

export function parseFinalDiagnosisMarker(outputText) {
  if (typeof outputText !== 'string') return null;
  const endText = outputText.replace(/\s+$/, '');
  if (!endText.endsWith(']')) return null;
  const start = endText.lastIndexOf(FINAL_MARKER_PREFIX);
  if (start < 0) return null;
  return {
    diagnosis: endText.slice(start + FINAL_MARKER_PREFIX.length, endText.length - 1).trim(),
    markerText: endText.slice(start)
  };
}

export function evaluateEpisodeOutput(state, outputText) {
  if (!state || state.status !== 'active') {
    return { nextState: state ?? null, triggered: false, reason: 'episodeNotActive' };
  }
  if (state.rewardTriggered) {
    return { nextState: state, triggered: false, reason: 'rewardAlreadyTriggered' };
  }
  const parsed = parseFinalDiagnosisMarker(outputText);
  if (!parsed) {
    return { nextState: state, triggered: false, reason: 'noFinalMarker' };
  }
  const nextState = {
    ...state,
    status: 'terminated',
    terminalDiagnosis: parsed.diagnosis,
    terminalText: parsed.markerText,
    rewardTriggered: true,
    stopReason: 'final-diagnosis'
  };
  return {
    nextState,
    triggered: true,
    diagnosis: parsed.diagnosis,
    terminalText: parsed.markerText,
    reason: 'final-diagnosis'
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lowerString(value) {
  return typeof value === 'string' ? value.toLowerCase() : '';
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part);
        continue;
      }
      if (part && typeof part === 'object') {
        if (typeof part.text === 'string') {
          parts.push(part.text);
        } else if (part.content !== undefined) {
          const nested = contentToText(part.content);
          if (nested) parts.push(nested);
        }
      }
    }
    return parts.join('\n');
  }
  if (isPlainObject(content) && typeof content.text === 'string') return content.text;
  return '';
}

function recordText(record) {
  if (!isPlainObject(record)) return '';
  const data = isPlainObject(record.data) ? record.data : null;
  const payload = isPlainObject(record.payload) ? record.payload : null;
  const message = isPlainObject(record.message) ? record.message : null;
  const containers = [record, data, payload, message, data?.message, payload?.message];
  for (const container of containers) {
    if (!isPlainObject(container)) continue;
    for (const key of ['content', 'text', 'output']) {
      const text = contentToText(container[key]);
      if (text) return text;
    }
  }
  return '';
}

function isAssistantRecord(record) {
  if (!isPlainObject(record)) return false;
  const data = isPlainObject(record.data) ? record.data : {};
  const message = isPlainObject(record.message) ? record.message : {};
  const dataMessage = isPlainObject(data.message) ? data.message : {};
  const payload = isPlainObject(record.payload) ? record.payload : {};
  const payloadMessage = isPlainObject(payload.message) ? payload.message : {};
  const role = lowerString(
    record.role ?? record.sender ?? data.role ?? data.sender ?? message.role ?? dataMessage.role ?? payload.role ?? payloadMessage.role
  );
  if (role.includes('assist') || role === 'model') return true;
  const type = lowerString(record.type ?? record.eventType ?? record.kind);
  if (type.includes('assist') || type.includes('model/') || type.includes('model.') || type.includes('llm/')) return true;
  return false;
}

export function extractLastAssistantText(history) {
  let last = '';
  const seen = new Set();
  const visit = (node, depth) => {
    if (node === null || node === undefined || depth > 8) return;
    if (Array.isArray(node)) {
      if (seen.has(node)) return;
      seen.add(node);
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (isAssistantRecord(node)) {
      const text = recordText(node);
      if (text) last = text;
      return;
    }
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (child !== null && typeof child === 'object') visit(child, depth + 1);
    }
  };
  visit(history, 0);
  return last;
}

export function apply(ctx, config = {}) {
  const episodes = new Map();

  const snapshot = (record) => ({
    sessionId: record.state.sessionId,
    episodeId: record.state.episodeId,
    status: record.state.status,
    terminalDiagnosis: record.state.terminalDiagnosis,
    terminalText: record.state.terminalText,
    rewardTriggered: record.state.rewardTriggered,
    stopReason: record.state.stopReason
  });

  const stopAgent = (record, reason) => {
    const agent = record.agent;
    if (!agent || typeof agent.cancel !== 'function') {
      return { ok: false, reason: 'missingAgentCancel' };
    }
    try {
      const returned = agent.cancel(reason);
      if (returned && typeof returned.catch === 'function') returned.catch((error) => {});
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: 'agentCancelFailed', message: String(error?.message ?? error) };
    }
  };

  const handleModelOutput = async (sessionId, outputText) => {
    const record = episodes.get(sessionId);
    if (!record) {
      return { ok: false, sessionId, triggered: false, reason: 'noEpisode' };
    }
    const evaluation = evaluateEpisodeOutput(record.state, outputText);
    if (!evaluation.triggered) {
      return {
        ok: true,
        sessionId,
        triggered: false,
        status: record.state.status,
        reason: evaluation.reason
      };
    }
    record.state = evaluation.nextState;
    record.pendingOutput = null;
    const stopResult = stopAgent(record, record.state.stopReason);
    const payload = {
      sessionId: record.state.sessionId,
      episodeId: record.state.episodeId,
      diagnosis: record.state.terminalDiagnosis,
      terminalText: record.state.terminalText
    };
    let rewardError = null;
    try {
      const returned = record.rewardCallback(payload);
      if (returned && typeof returned.then === 'function') await returned;
    } catch (error) {
      rewardError = String(error?.message ?? error);
    }
    try {
      ctx.emit(REWARD_EVENT, payload);
    } catch (error) {}
    return {
      ok: true,
      sessionId,
      triggered: true,
      status: record.state.status,
      diagnosis: payload.diagnosis,
      terminalText: payload.terminalText,
      stopResult,
      rewardTriggered: true,
      rewardError
    };
  };

  const service = {
    registerEpisode: (options = {}) => {
      const sessionId = options?.sessionId;
      const rewardCallback = options?.rewardCallback;
      const agent = options?.agent;
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return { ok: false, reason: 'missing: sessionId' };
      }
      if (typeof rewardCallback !== 'function') {
        return { ok: false, reason: 'missing: rewardCallback' };
      }
      if (!agent || typeof agent.cancel !== 'function') {
        return { ok: false, reason: 'missing: agent.cancel' };
      }
      const existing = episodes.get(sessionId);
      if (existing && existing.state.status === 'active') {
        return { ok: false, reason: 'episodeAlreadyActive' };
      }
      const episodeId = globalThis.crypto.randomUUID();
      const state = {
        sessionId,
        episodeId,
        status: 'active',
        terminalDiagnosis: null,
        terminalText: null,
        rewardTriggered: false,
        stopReason: null
      };
      episodes.set(sessionId, { state, rewardCallback, agent, pendingOutput: null });
      return { ok: true, sessionId, episodeId };
    },
    submitModelOutput: (sessionId, outputText) => handleModelOutput(sessionId, outputText),
    getEpisodeState: (sessionId) => {
      const record = episodes.get(sessionId);
      return record ? snapshot(record) : null;
    },
    isAcceptingTurns: (sessionId) => {
      const record = episodes.get(sessionId);
      return !!record && record.state.status === 'active' && !record.state.rewardTriggered;
    },
    clearEpisode: (sessionId) => episodes.delete(sessionId)
  };
  ctx.provide(SERVICE_NAME, service);

  ctx.on('session/event', async (session, event) => {
    try {
      const sessionId = session?.id;
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const eventType = typeof event?.type === 'string' ? event.type : '';
      if (eventType === 'session/end' || eventType === 'session/closed' || eventType === 'session/close' || eventType === 'session/disposed' || eventType === 'session/dispose' || eventType === 'session/deleted' || eventType === 'session/delete') {
        episodes.delete(sessionId);
        return;
      }
      const record = episodes.get(sessionId);
      if (!record) return;
      if (eventType === 'turn/start') {
        record.pendingOutput = null;
        if (record.state.status === 'terminated') {
          stopAgent(record, 'episode-already-terminated');
        }
        return;
      }
      if (eventType === 'turn/end') {
        if (record.state.status !== 'active') {
          record.pendingOutput = null;
          return;
        }
        let outputText = extractLastAssistantText(event) || record.pendingOutput || '';
        record.pendingOutput = null;
        if (!outputText) {
          const history = await ctx.sessionQuery.readSession(sessionId);
          outputText = extractLastAssistantText(history);
        }
        if (outputText) await handleModelOutput(sessionId, outputText);
        return;
      }
      const eventText = extractLastAssistantText(event);
      if (eventText) record.pendingOutput = eventText;
    } catch (error) {}
  }, { global: true });

  ctx.effect(() => () => {
    episodes.clear();
  });
}
