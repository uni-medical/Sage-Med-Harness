// LOCKED: false
export const name = 'preserve-unresolved-task';
export const inject = ['systemPrompt', 'tools'];
export const sectionName = 'preserve-unresolved-task-unresolved-obligations';
export const recordToolName = 'preserve-unresolved-task-record-result';
const DEFAULT_SESSION_KEY = '__default__';

function nonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sessionIdOf(value) {
  const direct = nonEmptyString(value);
  if (direct) return direct;
  if (value && typeof value === 'object') {
    const id = nonEmptyString(value.id);
    if (id) return id;
    const sessionId = nonEmptyString(value.sessionId);
    if (sessionId) return sessionId;
  }
  return null;
}

export function sessionKeyOf(source) {
  if (!source || typeof source !== 'object') return DEFAULT_SESSION_KEY;
  const candidates = [
    source.session,
    source.sessionId,
    source.agent?.session,
    source.agent?.sessionId
  ];
  for (const candidate of candidates) {
    const id = sessionIdOf(candidate);
    if (id) return id;
  }
  return DEFAULT_SESSION_KEY;
}

export function createWorkingMemory() {
  return new Map();
}

function innerFor(memory, sessionKey, create) {
  if (!(memory instanceof Map)) return null;
  const key = nonEmptyString(sessionKey) ?? DEFAULT_SESSION_KEY;
  let inner = memory.get(key);
  if (!(inner instanceof Map) && create) {
    inner = new Map();
    memory.set(key, inner);
  }
  return inner instanceof Map ? inner : null;
}

export function readObligation(memory, sessionKey, obId) {
  if (!nonEmptyString(obId)) return null;
  const inner = innerFor(memory, sessionKey, false);
  const record = inner?.get(obId);
  return record ? { ...record } : null;
}

function writeObligation(memory, sessionKey, record) {
  const inner = innerFor(memory, sessionKey, true);
  if (!inner) return;
  inner.set(record.oblegationId, {
    oblegationId: record.oblegationId,
    owner: record.owner,
    deadline: record.deadline
  });
}

function removeObligation(memory, sessionKey, obId) {
  const inner = innerFor(memory, sessionKey, false);
  if (inner) inner.delete(obId);
}

export function listUnresolvedObligations(memory, sessionKey) {
  const inner = innerFor(memory, sessionKey, false);
  if (!inner) return [];
  const items = [];
  for (const record of inner.values()) {
    items.push({
      oblegationId: record.oblegationId,
      owner: record.owner,
      deadline: record.deadline
    });
  }
  items.sort((a, b) => (a.oblegationId < b.oblegationId ? -1 : a.oblegationId > b.oblegationId ? 1 : 0));
  return items;
}

export function renderUnresolvedContext(memory, sessionKey) {
  const items = listUnresolvedObligations(memory, sessionKey);
  if (items.length === 0) return '';
  const lines = items.map((item) =>
    `- oblegationId=${item.oblegationId}; unresolvedObligation; owner=${item.owner}; deadline=${item.deadline}; taskClosed=false`
  );
  return `Unresolved obligations retained in working memory:\n${lines.join('\n')}`;
}

function rejectResult(error, missing, current) {
  return {
    ok: false,
    applied: false,
    decision: 'rejected',
    next: current,
    retained: Boolean(current),
    taskClosed: current ? false : null,
    error,
    missing
  };
}

export function evaluateResultStage(current, event) {
  const ev = event && typeof event === 'object' ? event : {};
  const obId = nonEmptyString(ev.oblegationId);
  if (!obId) return rejectResult('missing_obligation_id', ['oblegationId'], current);
  const stage = nonEmptyString(ev.stage);
  if (!stage) return rejectResult('missing_stage', ['stage'], current);
  if (stage !== 'result') {
    return {
      ok: true,
      applied: false,
      decision: 'not-result-stage',
      next: current,
      retained: Boolean(current),
      taskClosed: current ? false : null
    };
  }
  const outcome = ev.outcomeConfirmation;
  if (outcome !== 'present' && outcome !== 'absent') {
    return rejectResult('invalid_outcome_confirmation', ['outcomeConfirmation'], current);
  }
  if (outcome === 'present') {
    return {
      ok: true,
      applied: true,
      decision: 'completed-with-outcome',
      next: null,
      retained: false,
      taskClosed: true
    };
  }
  const transfer = nonEmptyString(ev.acceptedTransferTo);
  const stop = nonEmptyString(ev.documentedStoppingCondition);
  if (transfer && stop) {
    return rejectResult('conflicting_resolution_paths', ['acceptedTransferTo', 'documentedStoppingCondition'], current);
  }
  if (stop) {
    return {
      ok: true,
      applied: true,
      decision: 'stopped-with-documented-condition',
      next: null,
      retained: false,
      taskClosed: true,
      stoppingCondition: stop
    };
  }
  if (transfer) {
    const transferedDeadline = nonEmptyString(ev.deadline) ?? nonEmptyString(current?.deadline);
    if (!transferedDeadline) return rejectResult('missing_required_fields', ['deadline'], current);
    return {
      ok: true,
      applied: true,
      decision: 'transferred-unresolved-obligation',
      next: { oblegationId: obId, owner: transfer, deadline: transferedDeadline },
      retained: true,
      taskClosed: false
    };
  }
  let owner = nonEmptyString(current?.owner);
  let deadline = nonEmptyString(current?.deadline);
  const missing = [];
  if (!owner) {
    owner = nonEmptyString(ev.owner);
    if (!owner) missing.push('owner');
  }
  if (!deadline) {
    deadline = nonEmptyString(ev.deadline);
    if (!deadline) missing.push('deadline');
  }
  if (missing.length > 0) return rejectResult('missing_required_fields', missing, current);
  return {
    ok: true,
    applied: true,
    decision: 'retained-unresolved-obligation',
    next: { oblegationId: obId, owner, deadline },
    retained: true,
    taskClosed: false
  };
}

export function recordResultStage(memory, sessionKey, event) {
  const key = nonEmptyString(sessionKey) ?? DEFAULT_SESSION_KEY;
  const obId = nonEmptyString(event?.oblegationId);
  const current = obId ? readObligation(memory, key, obId) : null;
  const decision = evaluateResultStage(current, event);
  if (decision.ok && decision.applied) {
    if (decision.next) {
      writeObligation(memory, key, decision.next);
    } else if (obId) {
      removeObligation(memory, key, obId);
    }
  }
  const result = {
    ok: decision.ok,
    applied: decision.applied,
    decision: decision.decision,
    oblegationId: obId,
    retained: decision.retained,
    taskClosed: decision.taskClosed,
    contextVisible: decision.retained,
    oblegation: decision.next
      ? {
          oblegationId: decision.next.oblegationId,
          owner: decision.next.owner,
          deadline: decision.next.deadline
        }
      : null
  };
  if (decision.error) result.error = decision.error;
  if (decision.missing) result.missing = decision.missing;
  if (decision.stoppingCondition) result.documentedStoppingCondition = decision.stoppingCondition;
  return result;
}

export function apply(ctx, config = {}) {
  const memory = createWorkingMemory();
  ctx.systemPrompt.section({
    name: sectionName,
    order: 900,
    text: (assembleCtx) => renderUnresolvedContext(memory, sessionKeyOf(assembleCtx))
  });
  ctx.tools.register({
    name: recordToolName,
    description: '记录结果阶段 O 确认：O 缺失时在工作记忆保留含责任人与截止时间的未解决义务且不关闭任务；接受转移时更新责任人；O 存在或显式记录停止条件时终止保留。',
    parameters: {
      type: 'object',
      properties: {
        oblegationId: { type: 'string', description: '稳定的抽象义务标识。' },
        stage: { type: 'string', description: '动作阶段；仅 result 进入结果阶段处理。' },
        outcomeConfirmation: { type: 'string', enum: ['present', 'absent'], description: '结果确认记录 O 是存在还是缺失。' },
        outcomConfirmation: { type: 'string', enum: ['present', 'absent'], description: '结果确认记录 O 存在性确认的兼容字段名。' },
        owner: { type: 'string', description: '新建未解决义务时显式提供的责任人。' },
        deadline: { type: 'string', description: '新建或接受转移时显式提供的截止时间。' },
        acceptedTransferTo: { type: 'string', description: '已接受转移的接收责任人；更新责任人并继续保留同一义务。' },
        documentedStoppingCondition: { type: 'string', description: '已记录的停止条件；仅显式提供时终止保留。' }
      },
      required: ['oblegationId', 'stage', 'outcomeConfirmation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const source = args && typeof args === 'object' ? args : {};
      const normalized = { ...source };
      if (normalized.outcomeConfirmation === undefined && normalized.outcomConfirmation !== undefined) {
        normalized.outcomeConfirmation = normalized.outcomConfirmation;
      }
      if (normalized.outcomConfirmation === undefined && normalized.outcomeConfirmation !== undefined) {
        normalized.outcomConfirmation = normalized.outcomeConfirmation;
      }
      return recordResultStage(memory, sessionKeyOf(exec), normalized);
    }
  });
}
