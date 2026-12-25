// LOCKED: false
export const name = 'med-eval-feedback';
export const inject = ['tools'];

const DEFAULT_LAMBDA = 2;

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function checkLambda(lambda) {
  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda < 0) {
    throw Error('medEvalFeedback: lambda 必须为不小于 0 的有限数值');
  }
}

export function resolveConfig(config) {
  const raw = config !== null && typeof config === 'object' && config.lambda !== undefined
    ? config.lambda
    : DEFAULT_LAMBDA;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return { ok: false, missing: 'lambda', reason: 'lambda 必须为不小于 0 的有限数值' };
  }
  return { ok: true, lambda: raw };
}

export function priorityValue(e, c, lambda) {
  if (e !== 0 && e !== 1) {
    throw Error('medEvalFeedback: e 必须为 0（正确）或 1（错误）');
  }
  checkLambda(lambda);
  if (e === 0) return 0;
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c > 1) {
    throw Error('medEvalFeedback: c 必须在 [0, 1] 区间');
  }
  return e * (1 + lambda * c);
}

export function validateEvaluationRecord(rec) {
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) {
    return { ok: false, reason: '评估记录必须为对象' };
  }
  if (typeof rec.caseId !== 'string' || rec.caseId.length === 0) {
    return { ok: false, reason: '缺少非空字符串 caseId' };
  }
  if (!hasOwn(rec, 'pred') || rec.pred === null || rec.pred === undefined) {
    return { ok: false, reason: '缺少已提交预测 pred' };
  }
  if (!hasOwn(rec, 'reference') || rec.reference === null || rec.reference === undefined) {
    return { ok: false, reason: '缺少参考标签 reference' };
  }
  if (!hasOwn(rec, 'execRecord') || rec.execRecord === null || rec.execRecord === undefined) {
    return { ok: false, reason: '缺少执行记录 execRecord' };
  }
  if (!hasOwn(rec, 'observations') && !hasOwn(rec, 'observiations')) {
    return { ok: false, reason: '缺少案例观察 observations' };
  }
  if (rec.e !== 0 && rec.e !== 1) {
    return { ok: false, reason: 'e 必须为 0 或 1' };
  }
  if (typeof rec.evidenceOk !== 'boolean') {
    return { ok: false, reason: 'evidenceOk 必须为布尔值' };
  }
  if (rec.c !== undefined && rec.c !== null) {
    if (typeof rec.c !== 'number' || !Number.isFinite(rec.c) || rec.c < 0 || rec.c > 1) {
      return { ok: false, reason: 'c 必须在 [0, 1] 区间' };
    }
  }
  return { ok: true };
}

export function createEvaluationState(lambda = DEFAULT_LAMBDA) {
  checkLambda(lambda);
  return { lambda, entries: Object.create(null), seq: 0 };
}

export function evaluateRecords(state, lambda, evaluations, adudicated = false) {
  if (state === null || typeof state !== 'object' || state.entries === null || typeof state.entries !== 'object') {
    throw Error('medEvalFeedback: state 无效');
  }
  checkLambda(lambda);
  if (!Array.isArray(evaluations)) {
    return { accepted: [], rejected: [{ caseId: null, reason: 'evaluations 必须为数组' }] };
  }
  const accepted = [];
  const rejected = [];
  for (const rec of evaluations) {
    const validation = validateEvaluationRecord(rec);
    if (!validation.ok) {
      rejected.push({ caseId: rec && typeof rec.caseId === 'string' ? rec.caseId : null, reason: validation.reason });
      continue;
    }
    const prev = state.entries[rec.caseId];
    const wasWithheld = prev !== undefined && prev.status === 'withheld';
    if (wasWithheld && adudicated !== true) {
      accepted.push({ caseId: rec.caseId, status: 'withheld', q: null, withheld: true, released: false });
      continue;
    }
    let q = 0;
    let status = 'correct';
    if (rec.e === 0) {
      q = 0;
      status = 'correct';
    } else if (rec.evidenceOk !== true) {
      q = null;
      status = 'withheld';
    } else {
      if (typeof rec.c !== 'number') {
        rejected.push({ caseId: rec.caseId, reason: 'e=1 且 evidenceOk=true 时必须提供数值 c' });
        continue;
      }
      q = priorityValue(1, rec.c, lambda);
      status = 'priority';
    }
    if (prev === undefined) {
      state.seq += 1;
    }
    state.entries[rec.caseId] = {
      caseId: rec.caseId,
      e: rec.e,
      c: typeof rec.c === 'number' ? rec.c : null,
      evidenceOk: rec.evidenceOk,
      q,
      status,
      adudicated: adudicated === true,
      order: prev !== undefined ? prev.order : state.seq,
    };
    accepted.push({
      caseId: rec.caseId,
      status,
      q,
      withheld: status === 'withheld',
      released: wasWithheld && status !== 'withheld',
    });
  }
  return { accepted, rejected };
}

export function listTargets(state) {
  if (state === null || typeof state !== 'object' || state.entries === null || typeof state.entries !== 'object') return [];
  const rows = [];
  for (const caseId of Object.keys(state.entries)) {
    const item = state.entries[caseId];
    if (item.status === 'priority' && item.e === 1) {
      rows.push(item);
    }
  }
  rows.sort((a, b) => (b.q - a.q) || (a.order - b.order));
  return rows.map((item) => ({ caseId: item.caseId, e: item.e, c: item.c, q: item.q, adudicated: item.adudicated }));
}

export function listWithheld(state) {
  if (state === null || typeof state !== 'object' || state.entries === null || typeof state.entries !== 'object') return [];
  const rows = [];
  for (const caseId of Object.keys(state.entries)) {
    const item = state.entries[caseId];
    if (item.status === 'withheld') {
      rows.push(item);
    }
  }
  rows.sort((a, b) => a.order - b.order);
  return rows.map((item) => ({ caseId: item.caseId, e: item.e, evidenceOk: item.evidenceOk }));
}

export function listCorrect(state) {
  if (state === null || typeof state !== 'object' || state.entries === null || typeof state.entries !== 'object') return [];
  const rows = [];
  for (const caseId of Object.keys(state.entries)) {
    const item = state.entries[caseId];
    if (item.status === 'correct') {
      rows.push(item);
    }
  }
  rows.sort((a, b) => a.order - b.order);
  return rows.map((item) => ({ caseId: item.caseId, e: item.e, q: item.q }));
}

export function selectNextTarget(state) {
  const targets = listTargets(state);
  return targets.length > 0 ? targets[0] : null;
}

export function snapshotState(state) {
  return {
    lambda: state !== null && typeof state === 'object' ? state.lambda : null,
    targets: listTargets(state),
    withheld: listWithheld(state),
    correct: listCorrect(state),
  };
}

function renderToolValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  if (!cfg.ok) {
    throw Error('medEvalFeedback 缺少或非法配置 ' + cfg.missing + ': ' + cfg.reason);
  }
  const lambda = cfg.lambda;
  const states = new Map();
  const pendingCalls = new Map();

  function sessionIdOf(session) {
    if (session === null || session === undefined) return null;
    if (typeof session === 'string') return session.length > 0 ? session : null;
    if (typeof session === 'object') {
      const id = session.id ?? session.sessionId;
      return typeof id === 'string' && id.length > 0 ? id : null;
    }
    return null;
  }

  function keyOf(session) {
    const id = sessionIdOf(session);
    return id === null ? '__medEvalFeedback_default__' : 'medEvalFeedback_session:' + id;
  }

  function getOrCreate(key) {
    let st = states.get(key);
    if (st === undefined) {
      st = createEvaluationState(lambda);
      states.set(key, st);
    }
    return st;
  }

  function ingest(key, batch) {
    const existing = states.get(key);
    if (batch === null || typeof batch !== 'object' || !Array.isArray(batch.evaluations) || batch.evaluations.length === 0) {
      return {
        ok: false,
        accepted: [],
        rejected: [{ caseId: null, reason: 'evaluations 必须为非空数组' }],
        nextTarget: existing ? selectNextTarget(existing) : null,
      };
    }
    const st = existing ?? getOrCreate(key);
    const result = evaluateRecords(st, lambda, batch.evaluations, batch.adudicated === true);
    return {
      ok: result.rejected.length === 0 && result.accepted.length > 0,
      accepted: result.accepted,
      rejected: result.rejected,
      nextTarget: selectNextTarget(st),
    };
  }

  ctx.provide('medEvalFeedback', {
    evaluate: (sessionId, evaluations, adudicated = false) => {
      return ingest(keyOf(sessionId), { evaluations, adudicated: adudicated === true });
    },
    getState: (sessionId) => {
      const st = states.get(keyOf(sessionId));
      return st ? snapshotState(st) : { lambda, targets: [], withheld: [], correct: [] };
    },
    getTargets: (sessionId) => listTargets(states.get(keyOf(sessionId))),
    getWithheld: (sessionId) => listWithheld(states.get(keyOf(sessionId))),
    selectNextTarget: (sessionId) => selectNextTarget(states.get(keyOf(sessionId))),
  });

  ctx.tools.register({
    name: 'medEvalFeedback_submitEvaluations',
    description: '评价反馈：提交评估器返回的案例评价记录。每条须含 caseId、已提交预测 pred、参考标签 reference、执行记录 execRecord、案例观察 observations、误差 e(0/1)、证据充分标记 evidenceOk，以及证据充分且 e=1 时必需的归一化后果分 c∈[0,1]。adudicated=true 表示对已暂扣案例的裁决重提。按 q=e(1+λc) 更新失败优先级；证据不足的 e=1 案例记为 withheld 并暂扣，不进入优先集合。',
    parameters: {
      type: 'object',
      properties: {
        adudicated: { type: 'boolean' },
        evaluations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              caseId: { type: 'string' },
              pred: {},
              reference: {},
              execRecord: {},
              observations: {},
              e: { type: 'number' },
              c: { type: 'number' },
              evidenceOk: { type: 'boolean' },
            },
            required: ['caseId', 'pred', 'reference', 'execRecord', 'e', 'evidenceOk'],
          },
        },
      },
      required: ['evaluations'],
    },
    output: { schema: {}, render: renderToolValue },
    execute: async (args, exec) => ingest(keyOf(exec?.agent?.session), args),
  });

  ctx.tools.register({
    name: 'medEvalFeedback_feedbackState',
    description: '评价反馈：读取当前会话的失败优先级状态（targets 按 q 降序，withheld 为证据不足暂扣案例，correct 为零优先级正确预测）。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: renderToolValue },
    execute: async (_args, exec) => {
      const key = keyOf(exec?.agent?.session);
      const st = states.get(key);
      return st ? snapshotState(st) : { lambda, targets: [], withheld: [], correct: [] };
    },
  });

  ctx.tools.register({
    name: 'medEvalFeedback_nextImprovementTarget',
    description: '评价反馈门控：返回当前会话在有限改进预算中应优先处理的失败目标（最高 q，且排除 withheld 暂扣案例）。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: renderToolValue },
    execute: async (_args, exec) => {
      const st = states.get(keyOf(exec?.agent?.session));
      const target = selectNextTarget(st);
      return {
        found: target !== null,
        target: target ?? null,
        withheldCount: st ? listWithheld(st).length : 0,
      };
    },
  });

  ctx.on('session/event', (session, event) => {
    try {
      if (event === null || typeof event !== 'object') return;
      const data = event.data;
      if (data === null || typeof data !== 'object') return;
      const key = keyOf(session);
      if (event.type === 'tool/call') {
        const callId = data.callId ?? data.toolCallId;
        if (typeof callId !== 'string' || callId.length === 0) return;
        let args = data.arguments ?? data.args;
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch (_parseError) {
            args = null;
          }
        }
        pendingCalls.set(key + '|' + callId, { key, args });
        return;
      }
      if (event.type === 'tool/result') {
        const message = data.message !== null && typeof data.message === 'object' ? data.message : data;
        const callId = message.toolCallId ?? message.callId ?? data.toolCallId ?? data.callId;
        if (typeof callId !== 'string' || callId.length === 0) return;
        const pendingKey = key + '|' + callId;
        const call = pendingCalls.get(pendingKey);
        if (call === undefined) return;
        pendingCalls.delete(pendingKey);
        if (call.key === key && call.args !== null && typeof call.args === 'object' && Array.isArray(call.args.evaluations)) {
          ingest(key, call.args);
        }
      }
    } catch (_eventError) {
      // 保持宿主事件链畅通
    }
  });

  ctx.effect(() => () => {
    states.clear();
    pendingCalls.clear();
  });
}
