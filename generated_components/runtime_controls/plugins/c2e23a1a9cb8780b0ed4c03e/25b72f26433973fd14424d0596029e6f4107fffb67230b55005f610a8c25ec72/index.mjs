// LOCKED: false
export const name = 'eval-feedback-loop';
export const inject = ['tools'];

const NO_SESSION = '__eval_feedback_no_session__';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function tryParse(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch (_error) {
    return null;
  }
}

function normalizeStage(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length > 0) return text;
  }
  return 'default';
}

function resolveSessionKey(session) {
  if (typeof session === 'string') {
    const text = session.trim();
    return text.length > 0 ? text : NO_SESSION;
  }
  if (session !== null && typeof session === 'object') {
    if (typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (typeof session.sessionId === 'string' && session.sessionId.length > 0) return session.sessionId;
  }
  return NO_SESSION;
}

function rejectEvaluation(reason) {
  return { accepted: false, feedback: null, reason: reason };
}

function hasEvidence(value) {
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return false;
}

function unwrapEvaluation(input) {
  let p = input;
  if (typeof p === 'string') p = tryParse(p);
  if (!isRecord(p)) return null;
  for (let index = 0; index < 3; index += 1) {
    let next = null;
    if (typeof p.evaluationFeedback === 'string') next = tryParse(p.evaluationFeedback);
    else if (isRecord(p.evaluationFeedback)) next = p.evaluationFeedback;
    else if (typeof p.evaluation === 'string') next = tryParse(p.evaluation);
    else if (isRecord(p.evaluation)) next = p.evaluation;
    if (!isRecord(next)) break;
    p = next;
  }
  return p;
}

function normalizeQc(p) {
  const raw = p['verdict'] !== undefined ? p['verdict'] : (p['veridct'] !== undefined ? p['veridct'] : p['y']);
  const verdictText = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (verdictText !== 'PASS' && verdictText !== 'FAIL') return rejectEvaluation('invalid-verdict');
  const evidence = p['evidence'] !== undefined ? p['evidence'] : p['e'];
  if (!hasEvidence(evidence)) return rejectEvaluation('missing-supporting-evidence');
  return {
    accepted: true,
    feedback: {
      type: 'qc-verdict',
      stage: normalizeStage(p['stage']),
      veridct: verdictText,
      verdict: verdictText,
      evidence: evidence
    },
    reason: 'ok'
  };
}

function addIssue(target, value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.length > 0) target.push(text);
  }
}

function normalizeObservation(p) {
  const obs = isRecord(p['observation']) ? p['observation'] : p;
  const triggerFlag = obs['triggered'] !== undefined ? obs['triggered'] : p['triggered'];
  if (triggerFlag === false) return rejectEvaluation('observation-disabled');
  const found = [];
  const listed = obs['issues'] !== undefined ? obs['issues'] : p['issues'];
  if (typeof listed === 'string') {
    addIssue(found, listed);
  } else if (Array.isArray(listed)) {
    for (let index = 0; index < listed.length; index += 1) addIssue(found, listed[index]);
  } else if (isRecord(listed)) {
    const keys = Object.keys(listed);
    for (let index = 0; index < keys.length; index += 1) {
      if (listed[keys[index]] === true) addIssue(found, keys[index]);
    }
  }
  if (found.length === 0 && triggerFlag !== true) return rejectEvaluation('no-observation-issues');
  return {
    accepted: true,
    feedback: {
      type: 'model-runtime-observation',
      stage: normalizeStage(p['stage'] !== undefined ? p['stage'] : obs['stage']),
      observation: obs,
      issues: found,
      triggered: true
    },
    reason: 'ok'
  };
}

export function normalizeEvaluation(input) {
  const p = unwrapEvaluation(input);
  if (!isRecord(p)) return rejectEvaluation('not-evaluation-object');
  const kind = typeof p['type'] === 'string' ? p['type'].trim().toLowerCase() : '';
  if (kind === 'model-runtime-observation' || kind === 'runtime-model-observation' || kind === 'model-observation') {
    return normalizeObservation(p);
  }
  if (kind === 'qc-verdict' || kind === 'qc') return normalizeQc(p);
  if (p['verdict'] !== undefined || p['veridct'] !== undefined || p['y'] !== undefined) return normalizeQc(p);
  if (p['observation'] !== undefined || p['issues'] !== undefined || p['triggered'] !== undefined) {
    return normalizeObservation(p);
  }
  return rejectEvaluation('unknown-evaluation-type');
}

function parseStructuredContent(content) {
  if (typeof content === 'string') return tryParse(content);
  if (isRecord(content)) {
    if (typeof content.text === 'string') {
      const parsedObject = tryParse(content.text);
      if (parsedObject !== null) return parsedObject;
    }
    return content;
  }
  if (Array.isArray(content)) {
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      if (isRecord(block)) {
        if (typeof block.text === 'string') {
          const parsedText = tryParse(block.text);
          if (parsedText !== null) return parsedText;
        }
        if (typeof block.content === 'string') {
          const parsedContent = tryParse(block.content);
          if (parsedContent !== null) return parsedContent;
        }
      }
    }
  }
  return null;
}

export function extractEvaluationFromEvent(event) {
  const none = rejectEvaluation('not-evaluation-event');
  if (!isRecord(event)) return none;
  const type = typeof event['type'] === 'string' ? event['type'] : '';
  if (type === 'tool/call') return none;
  const directEvent = normalizeEvaluation(event);
  if (directEvent.accepted) return directEvent;
  const data = isRecord(event['data']) ? event['data'] : null;
  if (data === null) return none;
  if (type === 'tool/result') {
    const message = isRecord(data['message']) ? data['message'] : data;
    if (message['isError'] === true) return none;
    if (message['content'] !== undefined) {
      const parsed = parseStructuredContent(message['content']);
      if (parsed !== null) {
        const normalized = normalizeEvaluation(parsed);
        if (normalized.accepted) return normalized;
      }
    }
  } else if (data['content'] !== undefined) {
    const parsed = parseStructuredContent(data['content']);
    if (parsed !== null) {
      const normalized = normalizeEvaluation(parsed);
      if (normalized.accepted) return normalized;
    }
  }
  const fromData = normalizeEvaluation(data);
  if (fromData.accepted) return fromData;
  if (isRecord(data['message'])) {
    const fromMessage = normalizeEvaluation(data['message']);
    if (fromMessage.accepted) return fromMessage;
  }
  return none;
}

export function createSessionState() {
  return { entries: [], nextId: 1 };
}

export function applyEvaluation(state, feedback) {
  const base = state !== null && typeof state === 'object' && Array.isArray(state.entries) ? state : createSessionState();
  if (!isRecord(feedback)) return { added: false, state: base, entry: null };
  if (feedback.type !== 'qc-verdict' && feedback.type !== 'model-runtime-observation') {
    return { added: false, state: base, entry: null };
  }
  const nextId = typeof base.nextId === 'number' ? base.nextId : base.entries.length + 1;
  const entry = Object.assign({}, feedback, { id: nextId });
  return {
    added: true,
    state: { entries: base.entries.concat([entry]), nextId: nextId + 1 },
    entry: entry
  };
}

export function evaluateGate(state, query = {}) {
  const entries = state !== null && typeof state === 'object' && Array.isArray(state.entries) ? state.entries : [];
  const stage = query !== null && typeof query === 'object' && typeof query['stage'] === 'string' ? query['stage'].trim() : '';
  const scoped = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (stage.length === 0 || entry.stage === stage) scoped.push(entry);
  }
  const qcFeedback = [];
  const refirementTriggers = [];
  for (let index = 0; index < scoped.length; index += 1) {
    const entry = scoped[index];
    if (entry.type === 'qc-verdict') qcFeedback.push(entry);
    else if (entry.type === 'model-runtime-observation' && entry.triggered === true) refirementTriggers.push(entry);
  }
  const conditioningRequired = qcFeedback.length > 0;
  const refinementRequired = refirementTriggers.length > 0;
  return {
    allowOriginalPlan: !conditioningRequired && !refinementRequired,
    allowFirstRoundFinalize: !refinementRequired,
    conditioningRequired: conditioningRequired,
    refinementRequired: refinementRequired,
    qcFeedback: qcFeedback,
    refinementTriggers: refirementTriggers
  };
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const stateFor = (key) => {
    const found = states.get(key);
    return found !== undefined ? found : createSessionState();
  };

  ctx.on('session/event', (session, event) => {
    const key = resolveSessionKey(session);
    const eventType = isRecord(event) && typeof event['type'] === 'string' ? event['type'] : '';
    if (eventType === 'session/end' || eventType === 'session/close' || eventType === 'session/dispose') {
      states.delete(key);
      return;
    }
    const evaluation = extractEvaluationFromEvent(event);
    if (!evaluation.accepted) return;
    const added = applyEvaluation(stateFor(key), evaluation.feedback);
    if (added.added) states.set(key, added.state);
  });

  ctx.tools.register({
    name: 'evalFeedbackLoop.record',
    description: '记录 QC 判定与证据 (y,e) 或下游建模运行观测；不执行 QC、阈值判断或建模。QC 需 verdict=PASS/FAIL 且 evidence 非空；建模观测需显式 issues 或 triggered=true。',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['qc-verdict', 'model-runtime-observation'] },
        stage: { type: 'string' },
        veridct: { type: 'string', enum: ['PASS', 'FAIL'] },
        verdict: { type: 'string', enum: ['PASS', 'FAIL'] },
        evidence: { type: 'object' },
        observation: { type: 'object' }
      },
      required: ['type']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const normalized = normalizeEvaluation(args);
      if (!normalized.accepted) return { accepted: false, reason: normalized.reason };
      const key = resolveSessionKey(exec?.agent?.session ?? null);
      const added = applyEvaluation(stateFor(key), normalized.feedback);
      if (!added.added) return { accepted: false, reason: 'not-added' };
      states.set(key, added.state);
      return { accepted: true, entry: added.entry };
    }
  });

  ctx.tools.register({
    name: 'evalFeedbackLoop.gate',
    description: '读取当前会话评价并按 stage 给出规划门控：有 QC 反馈时禁止沿用原计划；有建模运行观测时禁止首轮定稿并要求额外精化。未匹配时维持原计划与首轮定稿。',
    parameters: {
      type: 'object',
      properties: {
        stage: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec?.agent?.session ?? null);
      return evaluateGate(stateFor(key), { stage: args?.stage });
    }
  });

  ctx.effect(() => () => {
    states.clear();
  });
  return undefined;
}