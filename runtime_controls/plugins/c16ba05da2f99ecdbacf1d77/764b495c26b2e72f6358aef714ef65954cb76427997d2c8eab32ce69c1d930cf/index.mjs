// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'march-evaluation-feedback';
export const inject = [];

const PREFIX = 'marchEval';

/* ------------------------------------------------------------------ *
 * 纯逻辑：文本规范化与 token 化
 * ------------------------------------------------------------------ */

export function normalizeText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('normalizeText expects a string');
  }
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenize(text) {
  const norm = normalizeText(text);
  if (norm === '') return [];
  return norm.split(' ').filter((t) => t.length > 0);
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：BLEU-n（标准截断计数 + Chen&Cherry 平滑）
 * ------------------------------------------------------------------ */

function ngramCounts(tokens, n) {
  const counts = new Map();
  if (tokens.length < n) return counts;
  for (let i = 0; i + n <= tokens.length; i += 1) {
    const key = tokens.slice(i, i + n).join('\u0001');
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

export function bleu(reference, candidate, maxN = 4) {
  if (!Number.isInteger(maxN) || maxN < 1) {
    throw new RangeError('maxN must be a positive integer');
  }
  const refTokens = tokenize(reference);
  const candTokens = tokenize(candidate);
  if (candTokens.length === 0) {
    return { bleu: 0, precisions: new Array(maxN).fill(0), brevityPenalty: 0 };
  }
  const precisions = [];
  for (let n = 1; n <= maxN; n += 1) {
    const candCounts = ngramCounts(candTokens, n);
    const refCounts = ngramCounts(refTokens, n);
    let matched = 0;
    let total = 0;
    for (const [key, c] of candCounts) {
      total += c;
      const r = refCounts.get(key) || 0;
      matched += Math.min(c, r);
    }
    if (total === 0) {
      precisions.push(0);
    } else if (matched === 0) {
      // Chen & Cherry 平滑：无匹配时用 1/(2^n * total)
      precisions.push(1 / (Math.pow(2, n) * total));
    } else {
      precisions.push(matched / total);
    }
  }
  const refLen = refTokens.length;
  const candLen = candTokens.length;
  const brevityPenalty = candLen >= refLen ? 1 : Math.exp(1 - refLen / candLen);
  let logSum = 0;
  for (const p of precisions) {
    if (p <= 0) {
      return { bleu: 0, precisions, brevityPenalty };
    }
    logSum += Math.log(p);
  }
  const score = brevityPenalty * Math.exp(logSum / maxN);
  return { bleu: score, precisions, brevityPenalty };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：ROUGE-L（基于 LCS 的 F 值）
 * ------------------------------------------------------------------ */

export function lcsLength(a, b) {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
      } else {
        cur[j] = Math.max(prev[j], cur[j - 1]);
      }
    }
    prev = cur;
  }
  return prev[b.length];
}

export function rougeL(reference, candidate, beta = 1) {
  if (typeof beta !== 'number' || !(beta > 0)) {
    throw new RangeError('beta must be a positive number');
  }
  const refTokens = tokenize(reference);
  const candTokens = tokenize(candidate);
  if (refTokens.length === 0 || candTokens.length === 0) {
    return { precision: 0, recall: 0, f: 0 };
  }
  const lcs = lcsLength(refTokens, candTokens);
  const precision = lcs / candTokens.length;
  const recall = lcs / refTokens.length;
  let f;
  if (precision === 0 || recall === 0) {
    f = 0;
  } else {
    const b2 = beta * beta;
    f = ((1 + b2) * precision * recall) / (b2 * precision + recall);
  }
  return { precision, recall, f };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：METEOR 近似（精确词匹配 + 词干/同义退化的简化版）
 * 说明：这是可核验的确定性近似，不是官方 METEOR 实现。
 * ------------------------------------------------------------------ */

export function meteor(reference, candidate) {
  const refTokens = tokenize(reference);
  const candTokens = tokenize(candidate);
  if (refTokens.length === 0 || candTokens.length === 0) {
    return { score: 0, precision: 0, recall: 0, penalty: 0 };
  }
  const refPool = new Map();
  for (const t of refTokens) refPool.set(t, (refPool.get(t) || 0) + 1);
  let matches = 0;
  const matchFlags = [];
  for (const t of candTokens) {
    const c = refPool.get(t) || 0;
    if (c > 0) {
      refPool.set(t, c - 1);
      matches += 1;
      matchFlags.push(true);
    } else {
      matchFlags.push(false);
    }
  }
  if (matches === 0) {
    return { score: 0, precision: 0, recall: 0, penalty: 0 };
  }
  const precision = matches / candTokens.length;
  const recall = matches / refTokens.length;
  // METEOR 的 alpha=0.9 F-mean：F = P*R / (alpha*P + (1-alpha)*R)
  const alpha = 0.9;
  const fMean = (precision * recall) / (alpha * precision + (1 - alpha) * recall);
  // 分块惩罚：连续匹配块数越少越好
  let chunks = 0;
  for (let i = 0; i < matchFlags.length; i += 1) {
    if (matchFlags[i] && (i === 0 || !matchFlags[i - 1])) chunks += 1;
  }
  const penalty = 0.5 * Math.pow(chunks / matches, 3);
  const score = fMean * (1 - penalty);
  return { score, precision, recall, penalty };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：可配置标签抽取器上的 precision/recall/F1（对应 CE 计算形式）
 * 抽取器由调用方提供：extractor(text) -> Set<string> 或 string[]
 * ------------------------------------------------------------------ */

export function clinicalEfficacy(reference, candidate, extractor) {
  if (typeof extractor !== 'function') {
    throw new TypeError('clinicalEfficacy requires an extractor function');
  }
  const refLabels = new Set(extractor(reference));
  const candLabels = new Set(extractor(candidate));
  let tp = 0;
  for (const l of candLabels) {
    if (refLabels.has(l)) tp += 1;
  }
  const precision = candLabels.size === 0 ? 0 : tp / candLabels.size;
  const recall = refLabels.size === 0 ? 0 : tp / refLabels.size;
  const f1 =
    precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return {
    precision,
    recall,
    f1,
    truePositives: tp,
    predicted: candLabels.size,
    reference: refLabels.size,
  };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：关键词标签抽取器工厂（可配置标签表，不绑定 RadBERT）
 * ------------------------------------------------------------------ */

export function makeKeywordExtractor(labelMap) {
  if (!labelMap || typeof labelMap !== 'object') {
    throw new TypeError('makeKeywordExtractor requires a label->keywords map');
  }
  const entries = Object.entries(labelMap).map(([label, keywords]) => {
    if (!Array.isArray(keywords) || keywords.length === 0) {
      throw new TypeError(`label ${label} must have a non-empty keyword array`);
    }
    return [label, keywords.map((k) => normalizeText(k))];
  });
  return function extract(text) {
    const norm = normalizeText(text);
    const found = [];
    for (const [label, keywords] of entries) {
      for (const kw of keywords) {
        if (kw.length > 0 && norm.includes(kw)) {
          found.push(label);
          break;
        }
      }
    }
    return found;
  };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：多参考聚合评价
 * ------------------------------------------------------------------ */

export function evaluateReport(reference, candidate, options = {}) {
  const { extractor = null, maxN = 4 } = options;
  const b = bleu(reference, candidate, maxN);
  const r = rougeL(reference, candidate);
  const m = meteor(reference, candidate);
  const out = {
    bleu1: b.precisions[0] || 0,
    bleu4: b.bleu,
    rougeL: r.f,
    meteor: m.score,
  };
  if (extractor) {
    const ce = clinicalEfficacy(reference, candidate, extractor);
    out.cePrecision = ce.precision;
    out.ceRecall = ce.recall;
    out.ceF1 = ce.f1;
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：运行期 stance 解析与反馈报告生成
 * ------------------------------------------------------------------ */

export function parseStance(raw) {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('parseStance expects an object');
  }
  const answer = String(raw.answer || '').toLowerCase();
  if (answer !== 'agree' && answer !== 'disagree') {
    throw new RangeError('stance answer must be agree or disagree');
  }
  const confidence = Number(raw.confidence);
  if (!Number.isInteger(confidence) || confidence < 1 || confidence > 3) {
    throw new RangeError('stance confidence must be an integer in [1,3]');
  }
  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  const evidences = Array.isArray(raw.evidences)
    ? raw.evidences.filter((e) => typeof e === 'string')
    : [];
  return { answer, confidence, reason, evidences };
}

/**
 * 依据 attending 的判定规则决定是否继续讨论：
 * 1. 全部 agree -> 停止
 * 2. 有 disagree 但置信度低(1)且无证据 -> 停止
 * 3. 有 disagree 且置信度高(3)且有证据 -> 继续
 * 4. 多数 disagree -> 继续
 */
export function shouldContinue(stances) {
  if (!Array.isArray(stances) || stances.length === 0) {
    throw new TypeError('shouldContinue requires a non-empty stance array');
  }
  const parsed = stances.map(parseStance);
  const disagree = parsed.filter((s) => s.answer === 'disagree');
  if (disagree.length === 0) return { continue: false, rule: 'all-agree' };
  if (disagree.length > parsed.length / 2) {
    return { continue: true, rule: 'majority-disagree' };
  }
  const strong = disagree.filter((s) => s.confidence === 3 && s.evidences.length > 0);
  if (strong.length > 0) return { continue: true, rule: 'strong-opposition-with-evidence' };
  return { continue: false, rule: 'weak-opposition-without-evidence' };
}

/**
 * 生成结构化反馈报告：关键发现、逐条追溯哪位 fellow 引入的修改、
 * 给每个 fellow 的具体可执行 instructions。
 * fellows: [{ id, report, stance? }]
 * attendingReport: 当前共识报告
 */
export function buildFeedbackReport({ attendingReport, fellows, previousReport = '' }) {
  if (typeof attendingReport !== 'string') {
    throw new TypeError('attendingReport must be a string');
  }
  if (!Array.isArray(fellows) || fellows.length === 0) {
    throw new TypeError('fellows must be a non-empty array');
  }
  const baseTokens = new Set(tokenize(previousReport));
  const attendingTokens = new Set(tokenize(attendingReport));
  const keyFindings = [];
  const attributions = [];
  const instructions = [];

  for (const fellow of fellows) {
    if (!fellow || typeof fellow.id !== 'string' || typeof fellow.report !== 'string') {
      throw new TypeError('each fellow needs string id and report');
    }
    const fellowTokens = new Set(tokenize(fellow.report));
    const introduced = [];
    for (const t of fellowTokens) {
      if (!baseTokens.has(t) && attendingTokens.has(t)) introduced.push(t);
    }
    if (introduced.length > 0) {
      attributions.push({ fellowId: fellow.id, introducedTerms: introduced.slice(0, 20) });
      keyFindings.push(...introduced.slice(0, 5));
    }
    let instruction;
    if (fellow.stance) {
      const s = parseStance(fellow.stance);
      if (s.answer === 'disagree' && s.confidence === 3) {
        instruction = `Fellow ${fellow.id}: 你的高置信度反对意见已被记录，请在下一轮明确列出支持证据的原文片段，并指出共识报告中需要修改的具体句子。`;
      } else if (s.answer === 'disagree') {
        instruction = `Fellow ${fellow.id}: 你的反对置信度为 ${s.confidence}，请在下一轮补充可核验证据或撤回该意见。`;
      } else {
        instruction = `Fellow ${fellow.id}: 你已同意当前共识，请在下一轮复核你负责的解剖区域是否有遗漏发现。`;
      }
    } else {
      instruction = `Fellow ${fellow.id}: 请对照共识报告复核你提交的发现，标注被采纳与被删除的条目及理由。`;
    }
    instructions.push(instruction);
  }

  return {
    keyFindings: Array.from(new Set(keyFindings)),
    attributions,
    instructions,
    attendingReport,
  };
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：消融与 agent 数量扫描评估
 * ------------------------------------------------------------------ */

export const ABLATION_CONFIGS = Object.freeze({
  'resident-only': { rounds: 0, fellows: 0 },
  'sr-sa': { rounds: 1, fellows: 1 },
  'sr-ma': { rounds: 1, fellows: 3 },
  'mr-ma': { rounds: 3, fellows: 3 },
});

/**
 * 对一组已产出的候选报告按配置聚合指标。
 * samples: [{ reference, candidates: { [configName]: string } }]
 */
export function evaluateAblation(samples, options = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('evaluateAblation requires a non-empty sample array');
  }
  const { extractor = null } = options;
  const configNames = new Set();
  for (const s of samples) {
    if (!s || typeof s.reference !== 'string' || !s.candidates) {
      throw new TypeError('each sample needs reference string and candidates map');
    }
    for (const k of Object.keys(s.candidates)) configNames.add(k);
  }
  const result = {};
  for (const cfg of configNames) {
    const agg = { bleu1: 0, bleu4: 0, rougeL: 0, meteor: 0, ceF1: 0, n: 0 };
    for (const s of samples) {
      const cand = s.candidates[cfg];
      if (typeof cand !== 'string') continue;
      const m = evaluateReport(s.reference, cand, { extractor });
      agg.bleu1 += m.bleu1;
      agg.bleu4 += m.bleu4;
      agg.rougeL += m.rougeL;
      agg.meteor += m.meteor;
      agg.ceF1 += m.ceF1 || 0;
      agg.n += 1;
    }
    if (agg.n > 0) {
      for (const k of ['bleu1', 'bleu4', 'rougeL', 'meteor', 'ceF1']) {
        agg[k] = agg[k] / agg.n;
      }
    }
    result[cfg] = agg;
  }
  return result;
}

/**
 * fellow 数量扫描：给定每个 fellow 数量的候选报告，返回指标曲线。
 * samples: [{ reference, byFellowCount: { [count]: string } }]
 */
export function evaluateFellowCountSweep(samples, options = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('evaluateFellowCountSweep requires a non-empty sample array');
  }
  const { extractor = null } = options;
  const counts = new Set();
  for (const s of samples) {
    if (!s || typeof s.reference !== 'string' || !s.byFellowCount) {
      throw new TypeError('each sample needs reference string and byFellowCount map');
    }
    for (const k of Object.keys(s.byFellowCount)) {
      const n = Number(k);
      if (!Number.isInteger(n) || n < 1) {
        throw new RangeError('fellow count keys must be positive integers');
      }
      counts.add(n);
    }
  }
  const sorted = Array.from(counts).sort((a, b) => a - b);
  const curve = [];
  for (const n of sorted) {
    const agg = { fellowCount: n, bleu1: 0, bleu4: 0, rougeL: 0, meteor: 0, ceF1: 0, samples: 0 };
    for (const s of samples) {
      const cand = s.byFellowCount[n];
      if (typeof cand !== 'string') continue;
      const m = evaluateReport(s.reference, cand, { extractor });
      agg.bleu1 += m.bleu1;
      agg.bleu4 += m.bleu4;
      agg.rougeL += m.rougeL;
      agg.meteor += m.meteor;
      agg.ceF1 += m.ceF1 || 0;
      agg.samples += 1;
    }
    if (agg.samples > 0) {
      for (const k of ['bleu1', 'bleu4', 'rougeL', 'meteor', 'ceF1']) {
        agg[k] = agg[k] / agg.samples;
      }
    }
    curve.push(agg);
  }
  return curve;
}

/* ------------------------------------------------------------------ *
 * 运行期：事件观察与评价服务
 * ------------------------------------------------------------------ */

function hashOf(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 16);
}

/**
 * 真实宿主（@deepseek-ai/dsh-session）的 tool/call 事件数据是
 * { turn, step, callId, name, arguments }，其中 arguments 是模型产出的原始 JSON 字符串。
 * 重复调用检测因此以「工具名 + 原始 arguments 字符串」为签名，不猜测 args/input 字段。
 */
export function toolCallSignature(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const name = typeof data.name === 'string' ? data.name : '';
  let raw;
  if (typeof data.arguments === 'string') {
    raw = data.arguments;
  } else if (data.arguments === undefined) {
    raw = '';
  } else {
    raw = JSON.stringify(data.arguments);
  }
  return hashOf(`${name}\u0000${raw}`);
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError('apply requires a DSH plugin context with ctx.on');
  }
  const maxTrackedSessions = Number.isInteger(config.maxTrackedSessions)
    ? config.maxTrackedSessions
    : 64;
  const repeatThreshold = Number.isInteger(config.repeatThreshold)
    ? config.repeatThreshold
    : 3;

  const sessions = new Map();

  function stateFor(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        turns: 0,
        steps: 0,
        toolCalls: 0,
        repeatedToolCalls: 0,
        failedCompactions: 0,
        inputTokens: 0,
        outputTokens: 0,
        lastToolSignature: null,
        lastToolRepeat: 0,
        stances: [],
        feedbackReports: [],
        events: 0,
      };
      sessions.set(sessionId, s);
      if (sessions.size > maxTrackedSessions) {
        const oldest = sessions.keys().next().value;
        if (oldest !== sessionId) sessions.delete(oldest);
      }
    }
    return s;
  }

  function onEvent(session, event) {
    if (!session || typeof session.id !== 'string' || !event || typeof event.type !== 'string') {
      return;
    }
    const s = stateFor(session.id);
    s.events += 1;
    // 真实宿主的 session/event 把事件体放在 event.data 中。
    const payload = event.data || event.payload || {};
    switch (event.type) {
      case 'turn/start':
        s.turns += 1;
        break;
      case 'step/start':
        s.steps += 1;
        break;
      case 'tool/call': {
        s.toolCalls += 1;
        const sig = toolCallSignature(payload);
        if (sig === s.lastToolSignature) {
          s.lastToolRepeat += 1;
          if (s.lastToolRepeat >= repeatThreshold) s.repeatedToolCalls += 1;
        } else {
          s.lastToolSignature = sig;
          s.lastToolRepeat = 1;
        }
        break;
      }
      // 真实宿主的压缩失败记为 compaction/end 且带 error 字段。
      case 'compaction/end':
        if (payload.error) s.failedCompactions += 1;
        break;
      // 真实宿主的 TokenUsage 随 assistant/message 事件的 data.usage 携带；
      // turn/end 只有 { turn, reason }，不含 usage。
      case 'assistant/message': {
        const usage = payload.usage;
        if (usage && typeof usage === 'object') {
          if (Number.isFinite(usage.inputTokens)) s.inputTokens += usage.inputTokens;
          if (Number.isFinite(usage.outputTokens)) s.outputTokens += usage.outputTokens;
        }
        break;
      }
      default:
        break;
    }
  }

  ctx.on('session/event', onEvent);

  const service = {
    /** 读取某会话的累计指标 */
    metrics(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return null;
      return {
        sessionId: s.sessionId,
        turns: s.turns,
        steps: s.steps,
        toolCalls: s.toolCalls,
        repeatedToolCalls: s.repeatedToolCalls,
        failedCompactions: s.failedCompactions,
        inputTokens: s.inputTokens,
        outputTokens: s.outputTokens,
        totalTokens: s.inputTokens + s.outputTokens,
        events: s.events,
      };
    },
    /** 记录一轮 fellow stance 并返回是否继续讨论 */
    recordStances(sessionId, stances) {
      // 先校验再落状态：非法立场不应产生半写入的会话状态。
      if (!Array.isArray(stances) || stances.length === 0) {
        throw new TypeError('recordStances requires a non-empty stance array');
      }
      const parsed = stances.map(parseStance);
      const s = stateFor(sessionId);
      s.stances.push(parsed);
      return shouldContinue(parsed);
    },
    /** 生成并保存结构化反馈报告 */
    recordFeedback(sessionId, input) {
      const s = stateFor(sessionId);
      const report = buildFeedbackReport(input);
      s.feedbackReports.push(report);
      return report;
    },
    /** 读取最近一次反馈报告 */
    latestFeedback(sessionId) {
      const s = sessions.get(sessionId);
      if (!s || s.feedbackReports.length === 0) return null;
      return s.feedbackReports[s.feedbackReports.length - 1];
    },
    /** 离线评价入口 */
    evaluateReport,
    evaluateAblation,
    evaluateFellowCountSweep,
    clinicalEfficacy,
    makeKeywordExtractor,
  };

  ctx.provide(`${PREFIX}Service`, service);
  return service;
}
