// LOCKED: false
// LOCKED: false
/**
 * LARC EVALUATOR feedback (extension service, no loop replacement).
 *
 * Implements the evaluator side of LARC (arXiv:2508.11860):
 *   - 1-5 evaluator scores are normalized to [0,1];
 *   - the constraint-aware value is V'(m,R) = V(m,R) + lambda * sum(S(r));
 *   - units never evaluated by the EVALUATOR keep an optimistic default score
 *     (5 -> 1.0) so the search keeps exploring;
 *   - raw tool evidence is calibrated into a discrete 1-5 score by a
 *     deterministic monotone threshold mapping;
 *   - intrinsic vs tool evaluation mode is chosen from the evidence need;
 *   - after the evaluation budget is used up callers fall back to the default;
 *   - a readable statistics snapshot exposes evaluations, tool/intrinsic
 *     calls, mean normalized score and the budget-exhausted marker.
 *
 * Host wiring (real DSH APIs only):
 *   - ctx.provide('larcEvalFeedback', service) for upper-layer orchestration;
 *   - ctx.on('session/event') consumes the replay-safe plugin record
 *     `plugin:larc-eval-feedback/evaluation` written by the host SDK
 *     `appendPluginRecord`; the record is an `ignorable` event, so the native
 *     SessionQuery replay keeps working. A non-ignorable custom event type is
 *     NOT accepted: the session log refuses to replay those.
 *   - ctx.systemPrompt.context() puts the feedback state into the runtime
 *     context of real Agent turns.
 *
 * This is an extension of the native agent loop, not a replacement: the
 * planner that consumes the scores keeps running natively.
 */

export const name = 'larc-eval-feedback';

// `apply` reads ctx.systemPrompt, so the dependency must be declared here;
// cordis throws "cannot get property ... without inject" otherwise and rolls
// the whole activation (including ctx.provide) back.
export const inject = ['systemPrompt'];

export const SERVICE_KEY = 'larcEvalFeedback';
export const CONTEXT_NAME = 'larc-eval-feedback/status';
// Plugin-private records live in the SDK `plugin:` namespace and are written
// with `appendPluginRecord(session, RECORD_TYPE, {unitId, score, mode})`.
export const RECORD_TYPE = 'plugin:larc-eval-feedback/evaluation';

// ---------- 纯逻辑 ----------

/** 把 1-5 离散分归一化到 [0,1]。非法输入抛错。 */
export function normalizeScore(score) {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw new TypeError('score must be a finite number');
  }
  if (score < 1 || score > 5) {
    throw new RangeError('score must be within [1,5]');
  }
  return (score - 1) / 4;
}

/** 把 [0,1] 归一化分还原为 1-5 离散分（四舍五入）。 */
export function denormalizeScore(normalized) {
  if (typeof normalized !== 'number' || !Number.isFinite(normalized)) {
    throw new TypeError('normalized must be a finite number');
  }
  if (normalized < 0 || normalized > 1) {
    throw new RangeError('normalized must be within [0,1]');
  }
  return Math.round(normalized * 4) + 1;
}

/**
 * 约束感知价值函数：V'(m,R) = V(m,R) + λ * Σ S(r)。
 * scores 为路线沿途各单元归一化分（[0,1]）；未评估单元由调用方以 defaultScore 填入。
 */
export function constrainedValue(baseValue, scores, lambda) {
  if (typeof baseValue !== 'number' || !Number.isFinite(baseValue)) {
    throw new TypeError('baseValue must be a finite number');
  }
  if (!Array.isArray(scores)) {
    throw new TypeError('scores must be an array');
  }
  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda <= 0) {
    throw new RangeError('lambda must be a positive finite number');
  }
  let sum = 0;
  for (const s of scores) {
    if (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1) {
      throw new RangeError('each score must be within [0,1]');
    }
    sum += s;
  }
  return baseValue + lambda * sum;
}

/**
 * 工具原始输出到分数的确定性校准。
 * 采用单调递减映射：raw 越大表示越可能违反约束，分数越低。
 * raw 需在 [0,1]；返回 1-5 离散分。
 * 说明：这是确定性的阈值分段改编，不是论文中 LLM 校准的复现。
 */
export function calibrateToolOutput(raw, { threshold = 0.5 } = {}) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new TypeError('raw must be a finite number');
  }
  if (raw < 0 || raw > 1) {
    throw new RangeError('raw must be within [0,1]');
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw new RangeError('threshold must be within [0,1]');
  }
  // 分段：raw 越低越安全（高分），越高越危险（低分）。
  if (raw <= threshold * 0.5) return 5;
  if (raw <= threshold) return 4;
  if (raw <= threshold + (1 - threshold) * 0.5) return 3;
  if (raw < 1) return 2;
  return 1;
}

/**
 * 评估模式选择：是否需要外部工具证据。
 * 依据：单元是否携带可核验的工具证据需求标记。
 * 返回 'tool' 或 'intrinsic'。
 */
export function selectEvaluationMode(unit) {
  if (unit == null || typeof unit !== 'object') {
    throw new TypeError('unit must be an object');
  }
  if (unit.requiresToolEvidence === true) return 'tool';
  return 'intrinsic';
}

/**
 * 评估预算判定：已评估次数达到上限后，后续单元使用默认分。
 */
export function shouldUseDefaultScore(evaluatedCount, evaluationLimit) {
  if (!Number.isInteger(evaluatedCount) || evaluatedCount < 0) {
    throw new RangeError('evaluatedCount must be a non-negative integer');
  }
  if (!Number.isInteger(evaluationLimit) || evaluationLimit < 0) {
    throw new RangeError('evaluationLimit must be a non-negative integer');
  }
  return evaluatedCount >= evaluationLimit;
}

/**
 * 对一条路线计算约束感知价值，未评估单元使用默认分。
 * units: [{id, score?}]，score 为 1-5 或 undefined。
 */
export function scoreRoute(baseValue, units, { lambda, defaultScore = 5 } = {}) {
  if (!Array.isArray(units)) {
    throw new TypeError('units must be an array');
  }
  const normalized = units.map((u) => {
    if (u == null || typeof u !== 'object') {
      throw new TypeError('each unit must be an object');
    }
    if (u.score === undefined || u.score === null) {
      return normalizeScore(defaultScore);
    }
    return normalizeScore(u.score);
  });
  return constrainedValue(baseValue, normalized, lambda);
}

/**
 * 是否为 SDK 可重放的插件记录。
 * SDK 契约：appendPluginRecord 提交 {type, seq, time, data, ignorable: true}，
 * pluginRecordOf(event) 只在 ignorable===true 且类型匹配 `plugin:` 文法时返回记录。
 * 这里显式校验 ignorable 标记与记录名，避免消费未标记的未知事件（那种日志无法重放）。
 */
export function isEvaluationRecord(event) {
  return event != null
    && typeof event === 'object'
    && event.ignorable === true
    && event.type === RECORD_TYPE;
}

/**
 * 从真实 session/event 载荷中解析一次评估；非法载荷返回 null（不污染统计）。
 * 记录体由 appendPluginRecord 写入，载荷字段在事件对象的 `data` 上。
 */
export function evaluationFromEvent(event) {
  if (!isEvaluationRecord(event)) return null;
  const payload = event.data;
  if (payload == null || typeof payload !== 'object') return null;
  const { unitId, score, mode } = payload;
  if (typeof unitId !== 'string' || unitId.length === 0) return null;
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  if (score < 1 || score > 5) return null;
  if (mode !== undefined && mode !== 'tool' && mode !== 'intrinsic') return null;
  return { unitId, score, mode: mode ?? 'intrinsic' };
}

/** 渲染进入运行期上下文的单行反馈状态；评估数必须可被外部核对。 */
export function renderStatusText(snapshot) {
  if (snapshot == null || typeof snapshot !== 'object') {
    throw new TypeError('snapshot must be an object');
  }
  const average = typeof snapshot.averageScore === 'number'
    ? snapshot.averageScore.toFixed(3)
    : 'n/a';
  return [
    `LARC evaluation feedback: evaluations=${snapshot.evaluations}`,
    `toolCalls=${snapshot.toolCalls}`,
    `intrinsicCalls=${snapshot.intrinsicCalls}`,
    `averageScore=${average}`,
    `budgetExhausted=${snapshot.budgetExhausted}`,
    `lambda=${snapshot.lambda}`,
    `defaultScore=${snapshot.defaultScore}`,
  ].join(', ');
}

// ---------- 插件 ----------

export function apply(ctx, config = {}) {
  const lambda = config.lambda ?? 2;
  const defaultScore = config.defaultScore ?? 5;
  const evaluationLimit = config.evaluationLimit ?? 300;
  const toolThreshold = config.toolThreshold ?? 0.5;

  if (typeof lambda !== 'number' || !Number.isFinite(lambda) || lambda <= 0) {
    throw new RangeError('config.lambda must be a positive finite number');
  }
  if (!Number.isInteger(defaultScore) || defaultScore < 1 || defaultScore > 5) {
    throw new RangeError('config.defaultScore must be an integer within [1,5]');
  }
  if (!Number.isInteger(evaluationLimit) || evaluationLimit < 0) {
    throw new RangeError('config.evaluationLimit must be a non-negative integer');
  }

  const state = {
    evaluations: 0,
    toolCalls: 0,
    intrinsicCalls: 0,
    scoreSum: 0,
    budgetExhausted: false,
    lastScores: new Map(),
  };

  const service = {
    /** 记录一次评估结果（1-5 分），返回归一化分。 */
    recordEvaluation(unitId, score, mode) {
      if (typeof unitId !== 'string' || unitId.length === 0) {
        throw new TypeError('unitId must be a non-empty string');
      }
      const normalized = normalizeScore(score);
      state.evaluations += 1;
      state.scoreSum += normalized;
      if (mode === 'tool') state.toolCalls += 1;
      else state.intrinsicCalls += 1;
      state.lastScores.set(unitId, normalized);
      if (state.evaluations >= evaluationLimit) state.budgetExhausted = true;
      return normalized;
    },
    /** 查询某单元是否已评估及其归一化分。 */
    lookup(unitId) {
      return state.lastScores.has(unitId) ? state.lastScores.get(unitId) : null;
    },
    /** 计算路线约束感知价值。 */
    scoreRoute(baseValue, units) {
      return scoreRoute(baseValue, units, { lambda, defaultScore });
    },
    /** 校准工具输出。 */
    calibrate(raw) {
      return calibrateToolOutput(raw, { threshold: toolThreshold });
    },
    /** 选择评估模式。 */
    selectMode(unit) {
      return selectEvaluationMode(unit);
    },
    /** 是否应使用默认分。 */
    shouldUseDefault() {
      return shouldUseDefaultScore(state.evaluations, evaluationLimit);
    },
    /** 只读统计快照。 */
    snapshot() {
      return {
        evaluations: state.evaluations,
        toolCalls: state.toolCalls,
        intrinsicCalls: state.intrinsicCalls,
        averageScore: state.evaluations === 0 ? null : state.scoreSum / state.evaluations,
        budgetExhausted: state.budgetExhausted,
        evaluationLimit,
        lambda,
        defaultScore,
      };
    },
    /** 当前反馈状态的模型可见文本（与运行期上下文同源）。 */
    renderStatus() {
      return renderStatusText(service.snapshot());
    },
  };

  ctx.provide(SERVICE_KEY, service);

  // 观察真实会话事件：插件不改写会话，只把 SDK 插件记录转成评估记账。
  // 一条合法记录恰好驱动一次评估；非法载荷/其他事件类型直接忽略。
  ctx.on('session/event', (session, event) => {
    const parsed = evaluationFromEvent(event);
    if (parsed === null) return;
    try {
      service.recordEvaluation(parsed.unitId, parsed.score, parsed.mode);
    } catch {
      // 非法记录载荷忽略，不中断会话，也不进入统计。
    }
  });

  // 反馈状态进入真实运行期上下文，随每次 assemble 重新求值。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      interpolate: false,
      text: () => service.renderStatus(),
    });
  }

  return service;
}

export default { name, inject, apply };