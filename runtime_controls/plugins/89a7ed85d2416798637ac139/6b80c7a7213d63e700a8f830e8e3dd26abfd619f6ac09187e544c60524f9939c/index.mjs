// LOCKED: false
// LOCKED: false
/**
 * CACM 集合级协议审计与残差定位评价器（evaluationFeedback 机制）。
 *
 * 纯函数内核 + 原生会话事件订阅 + 动态 system prompt 上下文：
 * - 从真实 session/event（event.type / event.data）累积需求协议与候选分子集合；
 * - 对每条需求 (f, α, ⊲⊳, b) 计算集合级观测值与带符号残差；
 * - 违反项按 |residual| 定位主导失败，生成纠正记录与动作偏置；
 * - 最近一次审计按 session 隔离保存，并作为模型可见上下文注入原生 Agent 回合。
 * 无网络、无子进程、无第三方依赖，不硬编码任何任务答案。
 */

export const name = 'cacm-set-audit-feedback';
// apply() 需要读取并注册 ctx.systemPrompt 的动态上下文；未声明 inject 时 cordis 访问属性会抛错。
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'cacmSetAuditFeedback';
const CONTEXT_SECTION = 'cacmSetAuditFeedback:audit';

/** DSH 会话记录契约：自定义记录必须位于 plugin: 命名空间。 */
const REQUIREMENTS_EVENT = 'plugin:cacm/requirements';
const CANDIDATES_EVENT = 'plugin:cacm/candidates';
const AUDIT_EVENT = 'plugin:cacm/audit';

const OPS = new Set(['>=', '>', '<=', '<', '==']);
const AGGREGATIONS = new Set(['min', 'max', 'set', 'cardinality']);

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function normalizeOperator(op) {
  if (typeof op !== 'string') return null;
  const t = op.trim();
  if (t === '≥') return '>=';
  if (t === '≤') return '<=';
  if (t === '=') return '==';
  if (OPS.has(t)) return t;
  return null;
}

function normalizeAggregation(agg) {
  if (typeof agg !== 'string') return null;
  const t = agg.trim().toLowerCase();
  if (AGGREGATIONS.has(t)) return t;
  return null;
}

/**
 * 校验并归一化一条需求。返回 {ok:true, requirement} 或 {ok:false, error}。
 * 需求形如 {id, field, aggregation, operator, threshold}。
 */
export function normalizeRequirement(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: 'requirement must be an object' };
  }
  const id = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : null;
  if (!id) return { ok: false, error: 'requirement.id must be a non-empty string' };
  const field = typeof raw.field === 'string' && raw.field.length > 0 ? raw.field : null;
  if (!field) return { ok: false, error: `requirement ${id}: field must be a non-empty string` };
  const aggregation = normalizeAggregation(raw.aggregation);
  if (!aggregation) {
    return { ok: false, error: `requirement ${id}: aggregation must be one of min|max|set|cardinality` };
  }
  const operator = normalizeOperator(raw.operator);
  if (!operator) {
    return { ok: false, error: `requirement ${id}: operator must be one of >=|>|<=|<|==` };
  }
  if (!isFiniteNumber(raw.threshold)) {
    return { ok: false, error: `requirement ${id}: threshold must be a finite number` };
  }
  return {
    ok: true,
    requirement: { id, field, aggregation, operator, threshold: raw.threshold },
  };
}

/**
 * 校验候选分子集合。每个分子是 {id, properties:{field:number}}。
 */
export function normalizeCandidates(raw) {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'candidates must be an array' };
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const m = raw[i];
    if (!m || typeof m !== 'object') {
      return { ok: false, error: `candidate[${i}] must be an object` };
    }
    const id = typeof m.id === 'string' && m.id.length > 0 ? m.id : `mol-${i}`;
    const props = m.properties;
    if (!props || typeof props !== 'object') {
      return { ok: false, error: `candidate[${i}].properties must be an object` };
    }
    const clean = {};
    for (const [k, v] of Object.entries(props)) {
      if (!isFiniteNumber(v)) {
        return { ok: false, error: `candidate[${i}].properties.${k} must be a finite number` };
      }
      clean[k] = v;
    }
    out.push({ id, properties: clean });
  }
  return { ok: true, candidates: out };
}

/**
 * 计算单条需求的集合级观测值。
 * - min: 池内该字段最小值（下界属性取最差分子）
 * - max: 池内该字段最大值（上界属性取最差分子）
 * - set: 集合级指标，直接读取候选集合上已聚合好的值
 * - cardinality: 池大小
 * 返回 {ok:true, observation} 或 {ok:false, error}。
 */
export function computeObservation(requirement, candidates) {
  if (!requirement || typeof requirement !== 'object') {
    return { ok: false, error: 'requirement must be an object' };
  }
  if (!Array.isArray(candidates)) {
    return { ok: false, error: 'candidates must be an array' };
  }
  const agg = requirement.aggregation;
  if (agg === 'cardinality') {
    return { ok: true, observation: candidates.length };
  }
  if (candidates.length === 0) {
    return { ok: false, error: `requirement ${requirement.id}: empty candidate set` };
  }
  const field = requirement.field;
  const values = [];
  for (const c of candidates) {
    const v = c && c.properties ? c.properties[field] : undefined;
    if (!isFiniteNumber(v)) {
      return { ok: false, error: `requirement ${requirement.id}: missing numeric field ${field}` };
    }
    values.push(v);
  }
  if (agg === 'min') {
    return { ok: true, observation: Math.min(...values) };
  }
  if (agg === 'max') {
    return { ok: true, observation: Math.max(...values) };
  }
  if (agg === 'set') {
    const first = values[0];
    for (const v of values) {
      if (v !== first) {
        return { ok: false, error: `requirement ${requirement.id}: set-level field ${field} must be identical across candidates` };
      }
    }
    return { ok: true, observation: first };
  }
  return { ok: false, error: `requirement ${requirement.id}: unsupported aggregation ${agg}` };
}

/**
 * 比较观测值与阈值。返回 {ok:true, satisfied:boolean} 或 {ok:false, error}。
 */
export function compareObservation(observation, operator, threshold) {
  if (!isFiniteNumber(observation)) {
    return { ok: false, error: 'observation must be a finite number' };
  }
  if (!isFiniteNumber(threshold)) {
    return { ok: false, error: 'threshold must be a finite number' };
  }
  const op = normalizeOperator(operator);
  if (!op) return { ok: false, error: `unsupported operator ${operator}` };
  let satisfied;
  switch (op) {
    case '>=': satisfied = observation >= threshold; break;
    case '>': satisfied = observation > threshold; break;
    case '<=': satisfied = observation <= threshold; break;
    case '<': satisfied = observation < threshold; break;
    case '==': satisfied = observation === threshold; break;
    default: return { ok: false, error: `unsupported operator ${operator}` };
  }
  return { ok: true, satisfied };
}

/**
 * 计算带符号残差：负值表示违反，幅值表示差距。
 * 下界（>=, >）：residual = observation - threshold
 * 上界（<=, <）：residual = threshold - observation
 * 相等（==）：residual = -|observation - threshold|
 */
export function computeResidual(observation, operator, threshold) {
  if (!isFiniteNumber(observation) || !isFiniteNumber(threshold)) {
    return { ok: false, error: 'observation and threshold must be finite numbers' };
  }
  const op = normalizeOperator(operator);
  if (!op) return { ok: false, error: `unsupported operator ${operator}` };
  let residual;
  if (op === '>=' || op === '>') residual = observation - threshold;
  else if (op === '<=' || op === '<') residual = threshold - observation;
  else residual = -Math.abs(observation - threshold);
  return { ok: true, residual };
}

/**
 * 对候选集合执行确定性协议审计。
 * 输入：{requirements, candidates}
 * 输出：{ok:true, passed, violations, residuals, dominant, repairHint, actionBias, observations}
 */
export function auditCandidateSet(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'input must be an object' };
  }
  const rawReqs = input.requirements;
  if (!Array.isArray(rawReqs) || rawReqs.length === 0) {
    return { ok: false, error: 'requirements must be a non-empty array' };
  }
  const reqs = [];
  for (const r of rawReqs) {
    const n = normalizeRequirement(r);
    if (!n.ok) return { ok: false, error: n.error };
    reqs.push(n.requirement);
  }
  const cand = normalizeCandidates(input.candidates);
  if (!cand.ok) return { ok: false, error: cand.error };
  const candidates = cand.candidates;

  const observations = [];
  const violations = [];
  const residuals = [];

  for (const req of reqs) {
    const obs = computeObservation(req, candidates);
    if (!obs.ok) return { ok: false, error: obs.error };
    const cmp = compareObservation(obs.observation, req.operator, req.threshold);
    if (!cmp.ok) return { ok: false, error: cmp.error };
    const res = computeResidual(obs.observation, req.operator, req.threshold);
    if (!res.ok) return { ok: false, error: res.error };
    observations.push({
      id: req.id,
      field: req.field,
      aggregation: req.aggregation,
      operator: req.operator,
      threshold: req.threshold,
      observation: obs.observation,
      satisfied: cmp.satisfied,
      residual: res.residual,
    });
    residuals.push({ id: req.id, residual: res.residual });
    if (!cmp.satisfied) {
      violations.push({
        id: req.id,
        field: req.field,
        aggregation: req.aggregation,
        operator: req.operator,
        threshold: req.threshold,
        observation: obs.observation,
        residual: res.residual,
        severity: Math.abs(res.residual),
      });
    }
  }

  const passed = violations.length === 0;
  let dominant = null;
  if (!passed) {
    const sorted = [...violations].sort((a, b) => {
      if (b.severity !== a.severity) return b.severity - a.severity;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    dominant = sorted[0];
  }

  const repairHint = passed
    ? 'protocol satisfied; no repair required'
    : buildRepairHint(dominant, violations);
  const actionBias = passed ? 'stop' : recommendAction(dominant);

  return {
    ok: true,
    passed,
    observations,
    residuals,
    violations,
    dominant,
    repairHint,
    actionBias,
  };
}

function buildRepairHint(dominant, violations) {
  if (!dominant) return 'no violations';
  const others = violations.filter((v) => v.id !== dominant.id).map((v) => v.id);
  const base = `dominant violation ${dominant.id} (${dominant.field} ${dominant.operator} ${dominant.threshold}, observed ${dominant.observation}, gap ${dominant.severity.toFixed(4)})`;
  if (others.length === 0) return base;
  return `${base}; also unmet: ${others.join(', ')}`;
}

function recommendAction(dominant) {
  if (!dominant) return 'stop';
  if (dominant.aggregation === 'cardinality') return 'generate';
  if (dominant.aggregation === 'set') return 'screen';
  return 'optimize';
}

/**
 * 从真实 SessionEvent（event.type / event.data）中提取候选集合与需求协议。
 * 支持事件类型：
 * - 'plugin:cacm/requirements'  data {requirements}
 * - 'plugin:cacm/candidates'    data {candidates}
 * - 'plugin:cacm/audit'         data {requirements?, candidates?} 触发审计
 * 未知类型、坏形状一律忽略；审计失败记录 {ok:false,error} 而不抛出。
 * 返回新的 {requirements, candidates, lastAudit, auditCount} 快照。
 */
export function reduceSessionEvent(state, event) {
  const base = state && typeof state === 'object' ? state : {};
  const next = {
    requirements: base.requirements,
    candidates: base.candidates,
    lastAudit: base.lastAudit,
    auditCount: isFiniteNumber(base.auditCount) ? base.auditCount : 0,
  };
  if (!event || typeof event !== 'object') return next;
  const type = event.type;
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  if (type === REQUIREMENTS_EVENT) {
    if (Array.isArray(data.requirements)) next.requirements = data.requirements;
  } else if (type === CANDIDATES_EVENT) {
    if (Array.isArray(data.candidates)) next.candidates = data.candidates;
  } else if (type === AUDIT_EVENT) {
    if (Array.isArray(data.requirements)) next.requirements = data.requirements;
    if (Array.isArray(data.candidates)) next.candidates = data.candidates;
    if (Array.isArray(next.requirements) && Array.isArray(next.candidates)) {
      const result = auditCandidateSet({
        requirements: next.requirements,
        candidates: next.candidates,
      });
      if (result.ok) {
        next.lastAudit = result;
        next.auditCount += 1;
      } else {
        next.lastAudit = { ok: false, error: result.error };
      }
    }
  }
  return next;
}

/**
 * 创建评价服务对象。宿主可通过 ctx.cacmSetAuditFeedback 读取。
 * 状态按真实 session id 隔离；最近一次审计覆盖同一 session 的前一次结果。
 */
export function createAuditService() {
  const sessions = new Map();
  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { requirements: undefined, candidates: undefined, lastAudit: undefined, auditCount: 0 };
      sessions.set(sessionId, s);
    }
    return s;
  }
  return {
    audit(input) {
      return auditCandidateSet(input);
    },
    record(sessionId, event) {
      const s = stateFor(sessionId);
      const next = reduceSessionEvent(s, event);
      sessions.set(sessionId, next);
      return next;
    },
    snapshot(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return { requirements: undefined, candidates: undefined, lastAudit: undefined, auditCount: 0 };
      return { ...s };
    },
    lastAudit(sessionId) {
      const s = sessions.get(sessionId);
      return s ? s.lastAudit : undefined;
    },
    reset(sessionId) {
      sessions.delete(sessionId);
    },
  };
}

/**
 * 把一次审计结果渲染为模型可见的协议反馈文本。
 * 无审计 → 空字符串；失败含 gate 失败语义、主导失败 id 与动作偏置；通过含满足语义。
 * 通过文本不携带失败细节，避免把上一轮结论泄漏给后续回合。
 */
export function formatAuditFeedback(last) {
  if (!last || typeof last !== 'object') return '';
  if (!last.ok) {
    const reason = typeof last.error === 'string' && last.error.length > 0 ? last.error : 'invalid audit input';
    return `CACM protocol audit: UNAVAILABLE (audit input rejected: ${reason}).`;
  }
  if (last.passed) {
    return 'CACM protocol audit: PASSED (all protocol requirements are satisfied). Recommended action bias: stop.';
  }
  const dominant = last.dominant;
  const unmet = (Array.isArray(last.violations) ? last.violations : [])
    .map((v) => `${v.id} (${v.field} ${v.operator} ${v.threshold}; observed ${v.observation}; residual ${v.residual})`)
    .join('; ');
  const leader = dominant
    ? `Dominant violation: ${dominant.id} (residual ${dominant.residual}; severity ${dominant.severity.toFixed(4)})`
    : 'Dominant violation: unavailable';
  return `CACM protocol audit: FAILED (protocol violation detected). ${leader}. Unmet constraints: ${unmet}. Repair hint: ${last.repairHint}. Recommended action bias: ${last.actionBias}.`;
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new Error('cacm-set-audit-feedback: ctx is required');
  }
  const service = createAuditService();
  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const sessionId = session && typeof session.id === 'string' ? session.id : null;
      if (!sessionId) return;
      try {
        service.record(sessionId, event);
      } catch (err) {
        // 评价器不得因单条事件失败而中断会话
      }
    });
  }
  // 动态上下文：AssembleContext 携带 agent，用真实 session id 读取该回合最近一次审计。
  ctx.systemPrompt.context({
    name: CONTEXT_SECTION,
    order: 900,
    text: (assemble) => {
      const agentId = assemble && assemble.agent && typeof assemble.agent.id === 'string' ? assemble.agent.id : null;
      if (!agentId) return '';
      return formatAuditFeedback(service.lastAudit(agentId));
    },
  });
  return { service };
}