// LOCKED: false
// LOCKED: false
/**
 * CellVoyager evaluationFeedback 机制（纯扩展服务）。
 *
 * 通过 ctx.provide('cellvoyagerEvalService') 暴露确定性评测计算，并以
 * ctx.on('session/event') 记录真实会话事件（只记录 type/seq/at/sessionId）。
 * 不创建 Agent、不驱动回合、不替换 agent-loop，计算路径不调用模型、不联网。
 *
 * 评测协议对应 CellVoyager 论文 §4 CellBench（micro/macro 命中率、judge 与人工
 * 标注一致率）、Appendix Figure 1（rubric 取值域）、§5 / Appendix Figure 2
 * （专家反馈回灌前后评分配对）。实现只覆盖这些确定性计算，不复制论文全量实验，
 * 也不代表临床或科学有效性。
 */

// ---------------------------------------------------------------------------
// 纯函数：CellBench 评测协议
// ---------------------------------------------------------------------------

/** 部分匹配的最小词数：少于 3 个词的片段（如 "analysis"）不作为命中。 */
const MIN_PHRASE_TOKENS = 3;

/**
 * 归一化分析文本：去大小写差异、标点转空格、折叠空白并 trim。
 * 非字符串输入直接拒绝，避免调用方误把结构化对象当文本。
 */
export function normalizeAnalysis(text) {
  if (typeof text !== 'string') throw new TypeError('normalizeAnalysis requires a string');
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function tokensOf(normalized) {
  return normalized === '' ? [] : normalized.split(' ');
}

/**
 * 判断两条已归一化文本是否表示同一条分析：
 * (1) 完全相等；或
 * (2) 较短一方（至少 3 个词）是较长一方的连续词片段。
 * 片段匹配对应用户声明的“归一化文本匹配”（judge 判断提议分析是否出现在留出分析中），
 * 不对词袋做模糊加权，避免无关分析因个别共享词被误判为命中。
 */
function phraseMatches(left, right) {
  if (left === right) return true;
  const a = tokensOf(left);
  const b = tokensOf(right);
  if (a.length === 0 || b.length === 0) return false;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length === long.length) return false;
  if (short.length < MIN_PHRASE_TOKENS) return false;
  for (let start = 0; start + short.length <= long.length; start += 1) {
    let same = true;
    for (let offset = 0; offset < short.length; offset += 1) {
      if (long[start + offset] !== short[offset]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

/**
 * 单条提议是否命中某一论文的留出分析集合。
 * 空提议、空 groundTruth、非字符串条目均拒绝（能力声明中的拒绝路径）。
 */
export function matchAnalyses(proposal, groundTruth) {
  if (typeof proposal !== 'string' || normalizeAnalysis(proposal) === '') {
    throw new Error('matchAnalyses requires a non-empty proposal string');
  }
  if (!Array.isArray(groundTruth) || groundTruth.length === 0) {
    throw new Error('matchAnalyses requires a non-empty groundTruth array');
  }
  const normalizedProposal = normalizeAnalysis(proposal);
  let matchedIndex = -1;
  for (let index = 0; index < groundTruth.length; index += 1) {
    const candidate = groundTruth[index];
    if (typeof candidate !== 'string' || normalizeAnalysis(candidate) === '') {
      throw new TypeError('matchAnalyses requires groundTruth entries to be non-empty strings');
    }
    if (matchedIndex < 0 && phraseMatches(normalizedProposal, normalizeAnalysis(candidate))) {
      matchedIndex = index;
    }
  }
  return {
    matched: matchedIndex >= 0,
    proposal: normalizedProposal,
    matchedIndex,
    matchedText: matchedIndex >= 0 ? groundTruth[matchedIndex] : null,
  };
}

/**
 * CellBench 命中率：
 * - micro = 全部命中提议数 / 全部提议数（按分析条目加权）；
 * - macro = 有提议的论文上“该篇命中/该篇提议”的等权平均（按论文等权）；
 * - perPaper[p] = {matched, total}。
 * 每条提议只与自身 paperId 的留出分析比较，跨论文不计数；
 * 某论文缺少 ground truth 时该提议按未命中计入 total。
 */
export function microMacroAccuracy(proposals, groundTruth) {
  if (!Array.isArray(proposals)) throw new TypeError('scoreProposals requires a proposals array');
  if (groundTruth === null || typeof groundTruth !== 'object' || Array.isArray(groundTruth)) {
    throw new TypeError('scoreProposals requires a groundTruth object keyed by paperId');
  }
  const perPaper = {};
  let matchedTotal = 0;
  let total = 0;
  for (let index = 0; index < proposals.length; index += 1) {
    const proposal = proposals[index];
    if (!proposal || typeof proposal !== 'object') {
      throw new TypeError('scoreProposals requires proposal at index ' + index + ' to be an object');
    }
    if (typeof proposal.paperId !== 'string' || proposal.paperId === '') {
      throw new TypeError('scoreProposals requires proposal at index ' + index + ' to have a paperId string');
    }
    if (typeof proposal.text !== 'string' || normalizeAnalysis(proposal.text) === '') {
      throw new TypeError('scoreProposals requires proposal at index ' + index + ' to have a non-empty text string');
    }
    const truths = groundTruth[proposal.paperId] ?? [];
    if (!Array.isArray(truths)) {
      throw new TypeError('scoreProposals requires groundTruth[' + proposal.paperId + '] to be an array');
    }
    const normalizedTruths = truths.map((text) => {
      if (typeof text !== 'string' || normalizeAnalysis(text) === '') {
        throw new TypeError('scoreProposals requires groundTruth[' + proposal.paperId + '] entries to be non-empty strings');
      }
      return normalizeAnalysis(text);
    });
    const normalizedProposal = normalizeAnalysis(proposal.text);
    const hit = normalizedTruths.some((truth) => phraseMatches(normalizedProposal, truth));
    const bucket = perPaper[proposal.paperId] ?? (perPaper[proposal.paperId] = { matched: 0, total: 0 });
    bucket.total += 1;
    total += 1;
    if (hit) {
      bucket.matched += 1;
      matchedTotal += 1;
    }
  }
  const papers = Object.values(perPaper);
  const macro = papers.length === 0
    ? 0
    : papers.reduce((sum, paper) => sum + paper.matched / paper.total, 0) / papers.length;
  return {
    micro: total === 0 ? 0 : matchedTotal / total,
    macro,
    perPaper,
    matched: matchedTotal,
    total,
  };
}

function labelOf(label) {
  if (typeof label !== 'string') throw new TypeError('judgeAgreement requires label strings');
  return label.trim().toLowerCase();
}

/**
 * judge 与人工标注的一致率 = 相同标签数 / 标注条数。
 * 用于按论文 §4 的方式校准 judge 可靠性；空子集为 0，长度不一致拒绝。
 */
export function agreementRate(judgeLabels, humanLabels) {
  if (!Array.isArray(judgeLabels) || !Array.isArray(humanLabels)) {
    throw new TypeError('judgeAgreement requires judgeLabels and humanLabels arrays');
  }
  if (judgeLabels.length !== humanLabels.length) {
    throw new Error('judgeAgreement requires equal-length label arrays (length mismatch)');
  }
  if (judgeLabels.length === 0) return 0;
  let agree = 0;
  for (let index = 0; index < judgeLabels.length; index += 1) {
    if (labelOf(judgeLabels[index]) === labelOf(humanLabels[index])) agree += 1;
  }
  return agree / judgeLabels.length;
}

/** Appendix Figure 1 的取值域。 */
const RUBRIC_DOMAIN = {
  creativity: [1, 2, 3, 4],
  biologicalRelevance: ['Yes', 'No'],
  soundness: ['Yes', 'Mostly', 'No'],
  furtherExploration: ['Yes', 'No'],
};

/** 校验单条 rubric 评分；返回 {valid, errors}，不静默修正越域值。 */
export function validateRubric(entry) {
  const errors = [];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { valid: false, errors: ['rubric entry must be an object'] };
  }
  if (!RUBRIC_DOMAIN.creativity.includes(entry.creativity)) {
    errors.push('creativity must be an integer in 1-4');
  }
  for (const field of ['biologicalRelevance', 'soundness', 'furtherExploration']) {
    if (!RUBRIC_DOMAIN[field].includes(entry[field])) {
      errors.push(field + ' must be one of ' + RUBRIC_DOMAIN[field].join('/'));
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * 聚合 rubric：meanCreativity、count、biologicalRelevanceYes、furtherExplorationYes。
 * 任何越域条目都使整个聚合失败（抛错），不把非法评分静默计入均值。
 */
export function aggregateRubric(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('rubric aggregation requires a non-empty entries array');
  }
  const invalid = [];
  entries.forEach((entry, index) => {
    const result = validateRubric(entry);
    if (!result.valid) invalid.push('entry ' + index + ': ' + result.errors.join('; '));
  });
  if (invalid.length > 0) {
    throw new Error('invalid rubric scores rejected: ' + invalid.join(' | '));
  }
  let creativitySum = 0;
  let biologicalRelevanceYes = 0;
  let furtherExplorationYes = 0;
  let soundnessYes = 0;
  let soundnessMostly = 0;
  for (const entry of entries) {
    creativitySum += entry.creativity;
    if (entry.biologicalRelevance === 'Yes') biologicalRelevanceYes += 1;
    if (entry.furtherExploration === 'Yes') furtherExplorationYes += 1;
    if (entry.soundness === 'Yes') soundnessYes += 1;
    if (entry.soundness === 'Mostly') soundnessMostly += 1;
  }
  return {
    meanCreativity: creativitySum / entries.length,
    count: entries.length,
    biologicalRelevanceYes,
    furtherExplorationYes,
    soundnessYes,
    soundnessMostly,
    creativityScores: entries.map((entry) => entry.creativity),
  };
}

/**
 * 专家反馈回灌前后配对评分：
 * creativityDelta 可正可负（不截断），soundnessChanged 标记 soundness 是否变化。
 */
export function feedbackDelta(before, after) {
  if (!before || typeof before !== 'object' || !after || typeof after !== 'object') {
    throw new TypeError('feedbackDelta requires before and after score objects');
  }
  if (typeof before.creativity !== 'number' || !Number.isFinite(before.creativity)) {
    throw new TypeError('feedbackDelta requires before.creativity to be a finite number');
  }
  if (typeof after.creativity !== 'number' || !Number.isFinite(after.creativity)) {
    throw new TypeError('feedbackDelta requires after.creativity to be a finite number');
  }
  if (typeof before.soundness !== 'string' || typeof after.soundness !== 'string') {
    throw new TypeError('feedbackDelta requires before/after soundness labels');
  }
  return {
    creativityDelta: after.creativity - before.creativity,
    soundnessChanged: after.soundness !== before.soundness,
    creativityBefore: before.creativity,
    creativityAfter: after.creativity,
  };
}

// ---------------------------------------------------------------------------
// DSH 插件：扩展服务 + 真实会话事件投影
// ---------------------------------------------------------------------------

export const name = 'cellvoyager-eval-feedback';
export const inject = [];

const DEFAULT_MAX_EVENTS = 5000;

export function apply(ctx, config = {}) {
  const maxEvents = Number.isInteger(config.maxEvents) && config.maxEvents > 0 ? config.maxEvents : DEFAULT_MAX_EVENTS;

  const state = {
    sessions: new Map(),
    events: [],
    dropped: 0,
  };

  function bucket(sessionId) {
    let current = state.sessions.get(sessionId);
    if (!current) {
      current = { sessionId, events: [], counts: Object.create(null), lastSeq: -1 };
      state.sessions.set(sessionId, current);
    }
    return current;
  }

  const off = ctx.on('session/event', (session, event) => {
    if (!session || !event || typeof event.type !== 'string') return;
    const rawId = session.id ?? session.sessionId;
    if (rawId === undefined || rawId === null) return;
    const sessionId = String(rawId);
    if (state.events.length >= maxEvents) {
      state.dropped += 1;
      return;
    }
    const current = bucket(sessionId);
    const record = {
      sessionId,
      type: event.type,
      seq: typeof event.seq === 'number' ? event.seq : null,
      at: Date.now(),
    };
    current.events.push(record);
    current.counts[event.type] = (current.counts[event.type] || 0) + 1;
    if (record.seq !== null) current.lastSeq = record.seq;
    state.events.push(record);
  });

  const service = {
    eventCount() {
      return state.events.length;
    },
    droppedCount() {
      return state.dropped;
    },
    countsFor(sessionId) {
      const current = state.sessions.get(String(sessionId));
      return current ? { ...current.counts } : {};
    },
    sessionIds() {
      return [...state.sessions.keys()];
    },
    scoreProposals(proposals, groundTruth) {
      return microMacroAccuracy(proposals, groundTruth);
    },
    judgeAgreement(judgeLabels, humanLabels) {
      return agreementRate(judgeLabels, humanLabels);
    },
    rubric(entries) {
      return aggregateRubric(entries);
    },
    feedbackDelta(before, after) {
      return feedbackDelta(before, after);
    },
    match(proposal, groundTruth) {
      return matchAnalyses(proposal, groundTruth);
    },
    normalize(text) {
      return normalizeAnalysis(text);
    },
  };

  ctx.provide('cellvoyagerEvalService', service);

  ctx.effect(() => () => {
    off();
    state.sessions.clear();
    state.events.length = 0;
  });

  return service;
}