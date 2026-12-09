// LOCKED: false
// LOCKED: false
//
// ASD（孤独症谱系障碍）ABA 策略审阅的确定性评价反馈插件。
//
// 机制（来自论文的 Correct 模块与策略/评委评价指标）：
//   1. Correct：按目标策略（默认 Instruction）过滤候选话语片段，报告保留/剔除文本；
//   2. 策略序列一致性：Multiset PRF 与 LCS PRF 两种口径；
//   3. 评委一致性元评估：Cohen's κ、Spearman ρ、Kendall τ（tau-a）；
//   4. 会话反馈统计：真实 tool/result 事件恰好记录一次，并提供会话级汇总。
//
// 宿主契约：本文件不使用 `import ... from 'dsh'`。DSH 原生插件入口只需要
// `name` / `inject` / `apply(ctx, config)`；服务通过 `ctx.provide` 暴露，
// 模型可见工具通过 `ctx.tools.register` 注册。

export const name = 'asd-strategy-eval-feedback';
export const inject = ['tools'];

const SERVICE_NAME = 'asdStrategyEval';
const TOOL_NAMES = {
  correct: 'strategy_correct',
  strategy: 'strategy_agreement',
  judge: 'judge_agreement',
};

// ---------- 纯逻辑：Correct 过滤器 ----------

/**
 * 保留 strategy === selected 的片段，剔除其余片段。
 * @param {Array<{text: string, strategy: string}>} segments
 * @param {string} selected 目标策略（非空字符串）
 * @returns {{text: string, kept: object[], removed: object[], corrected: boolean, removedCount: number}}
 */
export function correctFilter(segments, selected) {
  if (!Array.isArray(segments)) throw new TypeError('segments must be an array');
  if (typeof selected !== 'string' || selected.trim().length === 0) {
    throw new TypeError('selected must be a non-empty string');
  }
  const kept = [];
  const removed = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== 'object' || typeof seg.text !== 'string' || typeof seg.strategy !== 'string') {
      throw new TypeError('each segment needs string text and strategy');
    }
    if (seg.strategy === selected) kept.push({ ...seg });
    else removed.push({ ...seg });
  }
  return {
    text: kept.map((seg) => seg.text).join(''),
    kept,
    removed,
    corrected: removed.length > 0,
    removedCount: removed.length,
  };
}

// ---------- 纯逻辑：Multiset PRF ----------

function requireStringArray(values, label) {
  if (!Array.isArray(values)) throw new TypeError(label + ' must be an array');
  for (const value of values) {
    if (typeof value !== 'string') throw new TypeError(label + ' entries must be strings');
  }
}

function prf(overlap, predLength, refLength) {
  const precision = predLength === 0 ? 0 : overlap / predLength;
  const recall = refLength === 0 ? 0 : overlap / refLength;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { precision, recall, f1 };
}

/**
 * 多重集口径：忽略顺序，按策略标签计数取交集。
 * @returns {{overlap: number, precision: number, recall: number, f1: number}}
 */
export function multisetPRF(pred, ref) {
  requireStringArray(pred, 'pred');
  requireStringArray(ref, 'ref');
  const count = (arr) => {
    const m = new Map();
    for (const x of arr) m.set(x, (m.get(x) || 0) + 1);
    return m;
  };
  const cp = count(pred);
  const cr = count(ref);
  let overlap = 0;
  for (const [label, n] of cp) overlap += Math.min(n, cr.get(label) || 0);
  return { overlap, ...prf(overlap, pred.length, ref.length) };
}

// ---------- 纯逻辑：LCS PRF ----------

/** 最长公共子序列长度（顺序敏感）。 */
export function lcsLength(a, b) {
  requireStringArray(a, 'a');
  requireStringArray(b, 'b');
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return 0;
  let prev = new Array(m + 1).fill(0);
  let cur = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
    cur.fill(0);
  }
  return prev[m];
}

/**
 * LCS 口径：顺序敏感的最长公共子序列作为匹配数。
 * @returns {{match: number, precision: number, recall: number, f1: number}}
 */
export function lcsPRF(pred, ref) {
  requireStringArray(pred, 'pred');
  requireStringArray(ref, 'ref');
  const match = lcsLength(pred, ref);
  return { match, ...prf(match, pred.length, ref.length) };
}

// ---------- 纯逻辑：评委一致性元评估 ----------

function requireScoreArrays(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    throw new TypeError('a and b must be equal-length non-empty arrays');
  }
  for (const value of [...a, ...b]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError('scores must be finite numbers');
    }
  }
}

/**
 * Cohen's κ（按分数标签分档）。
 * @returns {{po: number, pe: number, kappa: number}}
 */
export function cohenKappa(a, b) {
  requireScoreArrays(a, b);
  const n = a.length;
  const labels = [...new Set([...a, ...b])];
  const idx = new Map(labels.map((label, i) => [label, i]));
  const k = labels.length;
  const mat = Array.from({ length: k }, () => new Array(k).fill(0));
  for (let i = 0; i < n; i++) mat[idx.get(a[i])][idx.get(b[i])] += 1;
  let po = 0;
  for (let i = 0; i < k; i++) po += mat[i][i];
  po /= n;
  const rowSum = mat.map((row) => row.reduce((sum, value) => sum + value, 0));
  const colSum = Array.from({ length: k }, (_, j) => mat.reduce((sum, row) => sum + row[j], 0));
  let pe = 0;
  for (let i = 0; i < k; i++) pe += (rowSum[i] / n) * (colSum[i] / n);
  const kappa = pe === 1 ? 1 : (po - pe) / (1 - pe);
  return { po, pe, kappa };
}

function ranks(values) {
  const sorted = values.map((value, index) => [value, index]).sort((x, y) => x[0] - y[0]);
  const ranked = new Array(values.length);
  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1][0] === sorted[i][0]) j += 1;
    const average = (i + j) / 2 + 1;
    for (let t = i; t <= j; t++) ranked[sorted[t][1]] = average;
    i = j + 1;
  }
  return ranked;
}

/** Spearman ρ：平均秩（ties）后的 Pearson 相关；常数序列返回 0。 */
export function spearman(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length < 2) {
    throw new TypeError('a and b must be equal-length arrays with length >= 2');
  }
  const ra = ranks(a);
  const rb = ranks(b);
  const n = a.length;
  const mean = (n + 1) / 2;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = ra[i] - mean;
    const y = rb[i] - mean;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  if (da === 0 || db === 0) return 0;
  return num / Math.sqrt(da * db);
}

/** Kendall τ（tau-a）：(concordant - discordant) / n(n-1)/2。 */
export function kendallTau(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length < 2) {
    throw new TypeError('a and b must be equal-length arrays with length >= 2');
  }
  const n = a.length;
  let concordant = 0;
  let discordant = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sign = Math.sign(a[i] - a[j]) * Math.sign(b[i] - b[j]);
      if (sign > 0) concordant += 1;
      else if (sign < 0) discordant += 1;
    }
  }
  const denominator = (n * (n - 1)) / 2;
  return denominator === 0 ? 0 : (concordant - discordant) / denominator;
}

// ---------- 状态与记录 ----------

function cloneMetrics(value) {
  if (!value || typeof value !== 'object') return null;
  const copyMetric = (metric) => (metric && typeof metric === 'object' ? { ...metric } : metric);
  return {
    multi: copyMetric(value.multi),
    lcs: copyMetric(value.lcs),
  };
}

function isMetric(value) {
  return Boolean(
    value
    && typeof value === 'object'
    && typeof value.precision === 'number'
    && typeof value.recall === 'number'
    && typeof value.f1 === 'number',
  );
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/**
 * 创建一个评价器实例：持有反馈统计、会话汇总与三个确定性工具定义。
 * 服务方法直接记录（供宿主脚本调用）；模型可见工具只做纯计算，
 * 由 `observeSessionEvent` 从真实 `tool/result` 事件按 callId 恰好记录一次。
 */
export function createStrategyEval() {
  const state = {
    turns: 0,
    correctedTurns: 0,
    lastCorrection: null,
    lastStrategyEval: null,
    judgeMeta: null,
  };
  const pendingCalls = new Map();
  const recordedCalls = new Set();
  const sessionStates = new WeakMap();
  const completedSessions = [];

  function sessionSummaryFor(session) {
    if (!session || typeof session !== 'object') return null;
    let summary = sessionStates.get(session);
    if (!summary) {
      summary = {
        toolCalls: 0,
        corrections: 0,
        corrected: 0,
        strategies: 0,
        judges: 0,
        turns: 0,
        closed: false,
      };
      sessionStates.set(session, summary);
    }
    return summary;
  }

  function recordCorrection(result, selected, session) {
    state.turns += 1;
    if (result.corrected) state.correctedTurns += 1;
    state.lastCorrection = {
      selected,
      corrected: result.corrected,
      removedCount: result.removed.length,
    };
    const summary = sessionSummaryFor(session);
    if (summary) {
      summary.corrections += 1;
      if (result.corrected) summary.corrected += 1;
    }
  }

  function recordStrategy(result, session) {
    state.lastStrategyEval = cloneMetrics(result);
    const summary = sessionSummaryFor(session);
    if (summary) summary.strategies += 1;
  }

  function recordJudge(result, session) {
    state.judgeMeta = { kappa: result.kappa, rho: result.rho, tau: result.tau };
    const summary = sessionSummaryFor(session);
    if (summary) summary.judges += 1;
  }

  // 纯计算入口：工具执行使用它，由 session/event 恰好记录一次，避免双重计数。
  function evaluateStrategiesValue(pred, ref) {
    return { multi: multisetPRF(pred, ref), lcs: lcsPRF(pred, ref) };
  }

  function evaluateJudgesValue(judgeScores, humanScores) {
    return {
      kappa: cohenKappa(judgeScores, humanScores).kappa,
      rho: spearman(judgeScores, humanScores),
      tau: kendallTau(judgeScores, humanScores),
    };
  }

  const service = {
    // 宿主直接调用服务时同步记录（真实运行时反馈）。
    correct(segments, selected) {
      const result = correctFilter(segments, selected);
      recordCorrection(result, selected, null);
      return result;
    },
    evaluateStrategies(pred, ref) {
      const result = evaluateStrategiesValue(pred, ref);
      recordStrategy(result, null);
      return result;
    },
    evaluateJudges(judgeScores, humanScores) {
      const result = evaluateJudgesValue(judgeScores, humanScores);
      recordJudge(result, null);
      return result;
    },
    stats() {
      return {
        turns: state.turns,
        correctedTurns: state.correctedTurns,
        correctionRate: state.turns === 0 ? 0 : state.correctedTurns / state.turns,
        lastCorrection: state.lastCorrection ? { ...state.lastCorrection } : null,
        lastStrategyEval: cloneMetrics(state.lastStrategyEval),
        judgeMeta: state.judgeMeta ? { ...state.judgeMeta } : null,
      };
    },
    /** 单个真实会话内的工具调用汇总；会话尚未产生反馈时返回 null。 */
    sessionSummary(session) {
      const summary = session && typeof session === 'object' ? sessionStates.get(session) : undefined;
      return summary ? { ...summary } : null;
    },
    /** 已经结束的会话汇总快照（最多保留最近 50 个）。 */
    completedSessions() {
      return completedSessions.map((summary) => ({ ...summary }));
    },
  };

  /**
   * 观察真实会话事件：先登记 tool/call，再在配对的 tool/result 上记录一次；
   * 同一个 callId 无论事件被重放还是重复投递都只记录一次。
   */
  function observeSessionEvent(session, event) {
    try {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      if (event.type === 'tool/call') {
        if (typeof data.callId !== 'string' || typeof data.name !== 'string') return;
        let args;
        try {
          args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
        } catch {
          args = undefined;
        }
        if (pendingCalls.size >= 512) {
          const oldest = pendingCalls.keys().next();
          if (!oldest.done) pendingCalls.delete(oldest.value);
        }
        pendingCalls.set(data.callId, { name: data.name, args });
        return;
      }
      if (event.type === 'tool/result') {
        const message = data.message && typeof data.message === 'object' ? data.message : {};
        const callId = message.toolCallId;
        if (typeof callId !== 'string' || recordedCalls.has(callId)) return;
        const call = pendingCalls.get(callId);
        if (!call) return;
        pendingCalls.delete(callId);
        if (message.isError === true) return;
        let value;
        try {
          value = JSON.parse(textOfContent(message.content));
        } catch {
          return;
        }
        if (!value || typeof value !== 'object') return;
        if (call.name === TOOL_NAMES.correct) {
          if (!Array.isArray(value.kept) || !Array.isArray(value.removed) || typeof value.corrected !== 'boolean') return;
          recordedCalls.add(callId);
          const selected = call.args && typeof call.args.selected === 'string' ? call.args.selected : '';
          recordCorrection(value, selected, session);
          const summary = sessionSummaryFor(session);
          if (summary) summary.toolCalls += 1;
          return;
        }
        if (call.name === TOOL_NAMES.strategy) {
          if (!isMetric(value.multi) || !isMetric(value.lcs)) return;
          recordedCalls.add(callId);
          recordStrategy(value, session);
          const summary = sessionSummaryFor(session);
          if (summary) summary.toolCalls += 1;
          return;
        }
        if (call.name === TOOL_NAMES.judge) {
          if (typeof value.kappa !== 'number' || typeof value.rho !== 'number' || typeof value.tau !== 'number') return;
          recordedCalls.add(callId);
          recordJudge(value, session);
          const summary = sessionSummaryFor(session);
          if (summary) summary.toolCalls += 1;
        }
        return;
      }
      if (event.type === 'turn/end') {
        const summary = sessionSummaryFor(session);
        if (!summary || summary.closed) return;
        summary.closed = true;
        summary.turns += 1;
        completedSessions.push({ ...summary });
        if (completedSessions.length > 50) completedSessions.shift();
      }
    } catch {
      // 观察失败不能破坏真实会话。
    }
  }

  return { service, observeSessionEvent, evaluateStrategiesValue, evaluateJudgesValue };
}

// ---------- 模型可见工具 ----------

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function createCorrectTool(evaluator) {
  return {
    name: TOOL_NAMES.correct,
    description:
      'Apply the paper\'s deterministic Correct filter to ABA strategy segments: keep only segments whose '
      + 'strategy equals `selected`, drop the rest, and return the kept text concatenation plus the kept/removed '
      + 'segments and correction flag. Pure host-side computation; this tool makes no model call.',
    parameters: {
      type: 'object',
      properties: {
        segments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              strategy: { type: 'string' },
            },
            required: ['text', 'strategy'],
          },
          description: 'Candidate ABA segments, each with the utterance text and the strategy label it used.',
        },
        selected: {
          type: 'string',
          description: 'Target strategy to keep (for example "Instruction").',
        },
      },
      required: ['segments', 'selected'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderJson },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {};
      return correctFilter(input.segments, input.selected);
    },
  };
}

function createStrategyTool(evaluator) {
  return {
    name: TOOL_NAMES.strategy,
    description:
      'Compare a predicted ABA strategy sequence with a reference sequence using two deterministic agreement '
      + 'metrics: order-insensitive multiset precision/recall/F1 and order-sensitive longest-common-subsequence '
      + 'precision/recall/F1. Pure host-side computation; this tool makes no model call.',
    parameters: {
      type: 'object',
      properties: {
        pred: {
          type: 'array',
          items: { type: 'string' },
          description: 'Predicted strategy labels, in order.',
        },
        ref: {
          type: 'array',
          items: { type: 'string' },
          description: 'Reference strategy labels, in order.',
        },
      },
      required: ['pred', 'ref'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderJson },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {};
      return evaluator.evaluateStrategiesValue(input.pred, input.ref);
    },
  };
}

function createJudgeTool(evaluator) {
  return {
    name: TOOL_NAMES.judge,
    description:
      'Meta-evaluate a judge against human scores on equal-length score arrays and return Cohen\'s kappa, '
      + 'Spearman rho with average ranks, and Kendall tau-a. Pure host-side computation; this tool makes no '
      + 'model call.',
    parameters: {
      type: 'object',
      properties: {
        judgeScores: {
          type: 'array',
          items: { type: 'number' },
          description: 'Judge scores, one per rated item.',
        },
        humanScores: {
          type: 'array',
          items: { type: 'number' },
          description: 'Human (reference) scores, one per rated item.',
        },
      },
      required: ['judgeScores', 'humanScores'],
      additionalProperties: false,
    },
    output: { schema: {}, render: renderJson },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {};
      return evaluator.evaluateJudgesValue(input.judgeScores, input.humanScores);
    },
  };
}

// ---------- 插件装配 ----------

/**
 * 注册 `asdStrategyEval` 服务、三个模型可见确定性工具，并观察真实
 * session/event 记录反馈。原生 Agent 循环和 AgentFactory 保持不变。
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  if (typeof ctx.provide !== 'function') throw new TypeError('asdStrategyEval: ctx.provide is required');
  const evaluator = createStrategyEval();
  ctx.provide(SERVICE_NAME, evaluator.service);
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => evaluator.observeSessionEvent(session, event));
  }
  const disposers = [];
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(ctx.tools.register(createCorrectTool(evaluator)));
    disposers.push(ctx.tools.register(createStrategyTool(evaluator)));
    disposers.push(ctx.tools.register(createJudgeTool(evaluator)));
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // best-effort unregistration
        }
      }
    });
  }
  return evaluator;
}

export default { name, inject, apply };