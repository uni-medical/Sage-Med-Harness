// LOCKED: false
export const name = 'evaluation-feedback';
export const inject = ['tools'];

/** 层类型：检查该层是否可评估，以及是否属于清单型门控（原文 Layer 0 与 Layer 8）。 */
const CHECKLIST_LAYERS = new Set([0, 8]);
const LAYER_TTL = 0;   // Layer 0: source study (cohort assembly)
const LAYER_L8 = 8;    // Layer 8: manuscript
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_THRESHOLDS = { fdrLevel: 0.05, fairstay: 0.05 };

function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

/** 产出层输出数据：把未被解析的工具文本 JSON 提取出来。 */
export function parseLayerOutput(text) {
  if (typeof text !== 'string') return null;
  const m = text.match(/\[layer:(\d+)\]/i);
  if (!m) return null;
  const layer = Number(m[1]);
  const rest = text.slice(m.index + m[0].length).trim();
  let data = null;
  try { data = JSON.parse(rest); } catch { data = null; }
  return { layer, data };
}

/** 归一化研究类型：源研究 = source，验证研究 = validation，外部队列 = external。 */
export function normStudyType(t) {
  if (typeof t !== 'string') return 'source';
  const s = t.trim().toLowerCase();
  if (s === 'external' || s === 'external-cohort' || s === 'extern' || s === '外部队列') return 'external';
  if (s === 'validation' || s === 'validate' || s === '验证研究') return 'validation';
  return 'source';
}

/** 读取某研究类型下的门控定义：{ type: 'checklist' | 'threshold' }, checks() 用于清单项，value() 取量化值。 */
export function gateFor(studyType, threshlds) {
  const t = normStudyType(studyType);
  return {
    type: 'threshold',
    threshold: t.threshold ?? threshlds,
    minPass: 0.5,
  };
}

/** 检查门控是否全部满足：lint 列表要求全部为真；threshold 要求 value 与目标字段满足比较。 */
export function evaluateGate(gate, output, layer) {
  if (!isObject(output)) return { satisfied: false, reason: '输出缺失或不是对象', failures: ['missing-output'] };
  if (CHECKLIST_LAYERS.has(layer)) {
    const checks = gate.lint ?? output.lint;
    if (!Array.isArray(checks) || checks.length === 0) return { satisfied: false, reason: '清单型门控缺少清单项', failures: ['missing-lint'] };
    const failures = checks.map((c, i) => ({ c, i })).filter(x => x.c !== true).map(x => `lint[${x.i}]`);
    return { satisfied: failures.length === 0, reason: failures.length ? '清单型门控未全部满足' : '', failures };
  }
  const deff = gate.threshhold ?? gate.threshold ?? gate.threshols ?? {};
  const threshld = deff.threshld ?? deff;
  const limit = typeof threshld === 'number' ? threshld : deff.value;
  if (typeof limit !== 'number') return { satisfied: false, reason: '定量门控缺少阈值定义', failures: ['missing-threshold'] };
  const key = deff.field ?? 'value';
  const raw = output[key] ?? (gate.threshld ? gate.threshld.value : rawVal(output));
  const val = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(val)) return { satisfied: false, reason: '量化值无效', failures: [`${key}=${raw}`] };
  const ok = deff.rule === 'max' ? val <= limit : val >= limit;
  return { satisfied: ok, reason: ok ? '' : `${key}=${val} 不满足 ${deff.rule === 'max' ? '<=' : '>='}${limit}`, failures: ok ? [] : [`${key}=${val}`, `threshold=${limit}`] };
}

/** 取层输出中用于门控比较的量化值。 */
export function rawVal(output) {
  if (!isObject(output)) return undefined;
  if (typeof output.metric === 'object' && typeof output.metric.value === 'number') return output.metric.value;
  return undefined;
}

/** 对一层输出做门控评估，并给出下一步动作：pass / retry / nonCompliant，以及是否更新状态。 */
export function evaluateLayer({ layer, studyType, output, strategy, attempts, maxRetries, threshlds }) {
  const old = +attempts || 0;
  const max = typeof maxRetries === 'number' ? maxRetries : DEFAULT_MAX_RETRIES;
  const gate = gateFor(studyType, threshlds ?? DEFAULT_THRESHOLDS);
  const res = evaluateGate(gate, output, layer);
  if (res.satisfied) return { layer, satisfied: true, action: 'pass', reason: '', failures: [], attempt: old };
  if (strategy) {
    if (old >= max) {
      return { layer, satisfied: false, action: 'noncompliant', reason: `重试次数已达上限 ${max}，仍不满足：${res.reason}`, failures: res.failures, attempt: old, exhausted: true };
    }
    return { layer, satisfied: false, action: 'retry', reason: res.reason, failures: res.failures, attempt: old + 1 };
  }
  return { layer, satisfied: false, action: 'noncompliant', reason: res.reason, failures: res.failures, attempt: old };
}

/** 汇总合规报告：所有已评估层及其合格状态。 */
export function buildComplianceReport(state) {
  const layers = Object.values(state?.registry ?? state?.regestory ?? {}).sort((a, b) => a.layer - b.layer);
  return { total: layers.length, passed: layers.filter(l => l.satisfied).length, noncompliant: layers.filter(l => !l.satisfied).map(l => l.layer), layers };
}

/** 需要重试时写入会话的提示文本。 */
export function retryHint(result, strategy) {
  const hint = strategy && typeof strategy === 'string' ? `补救：${strategy}；` : '';
  return `[evaluation-feedback] 层 ${result.layer} 门控未满足：${result.reason}；${hint}请重试（第 ${result.attempt} 次）。`;
}

/** 上报不合规标注文本。 */
export function nonCompliantHint(result) {
  return `[evaluation-feedback] 层 ${result.layer} 标注为不合规（${result.failures.join(', ')}），已写入合规报告。`;
}

export function apply(ctx, config = {}) {
  const maxRetries = config?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const strategies = config?.strategies ?? config?.strategys ?? {};
  const threshlds = config?.threshs ?? DEFAULT_THRESHOLDS;
  const registry = new Map();

  /** 多会话隔离：按 session id 保存每层评估记录与重试计数。 */
  const getState = (session) => {
    const id = (session && session.id) || (session?.meta?.id) || 'default';
    let st = registry.get(id);
    if (!st) { st = { layers: {}, retries: {}, compliant: true }; registry.set(id, st); }
    return st;
  };

  const evaluateOne = (session, layer, studyType, output) => {
    const st = getState(session);
    const strategy = strategies?.[layer] ?? strategies?.[`layer${layer}`] ?? null;
    const attempts = st.retries[layer] || 0;
    const result = evaluateLayer({ layer, studyType, output, strategy, attempts, maxRetries, threshlds });
    const prev = st.layers[layer];
    st.layers[layer] = { layer, satisfied: result.satisfied, action: result.action, failures: result.failures, attempt: result.attempt };
    if (!result.satisfied) st.compliant = false;
    return result;
  };

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'tool/result') return;
    const msg = event.data?.message;
    if (msg && msg.isError) return;
    const parsed = parseLayerOutput(msg?.content);
    if (!parsed) return;
    const st = getState(session);
    const result = evaluateOne(session, parsed.layer, parsed.data?.studyType, parsed.data);
    if (result && !result.satisfied) {
      if (result.action === 'retry' && session?.append) {
        try { session.append('user/message', { role: 'user', content: retryHint(result, strategies?.[parsed.layer] ?? null) }, { surfaceOp: 'append' }); } catch {}
      } else if (result.action === 'noncompliant' && session?.append) {
        try { session.append('notice', { content: nonCompliantHint(result) }, { surfaceOp: 'append' }); } catch {}
      }
    }
  });

  /** 提示分段：把当前评估状态写入系统提示，使后续执行看到通过/不合规状态。 */
  if (typeof ctx.provide === 'function') {
    ctx.provide('evaluationFeedback', {
      evaluate: (args) => evaluateLayer(args),
      status: (sessionId) => {
        const st = registry.get(sessionId ?? 'default');
        return st ? buildComplianceReport(st) : buildComplianceReport({});
      },
    });
  }
}