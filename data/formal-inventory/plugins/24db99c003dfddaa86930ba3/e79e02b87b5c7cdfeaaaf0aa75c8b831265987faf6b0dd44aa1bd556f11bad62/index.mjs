// LOCKED: false
// LOCKED: false
// GeneAgent evaluation-feedback plugin (passive deterministic extension).
//
// The paper (Wang et al., "GeneAgent: self-verification language agent for
// gene-set analysis using domain databases", Nat Methods 2025) evaluates
// generated biological-process names with three ROUGE variants, MedCPT cosine
// similarity ranked against a background distribution, a three-way human
// review of selfVeri-Agent decisions, and a blind four-criterion comparison.
//
// This Entry is only that evaluation/feedback layer:
//   * deterministic metric and aggregation functions,
//   * a readable service published as ctx.provide('geneagentEvalFeedback'),
//   * passive observation of real Session step/start and step/end events.
//
// It never calls a model, never reads files, never touches the network, never
// registers tools, and never replaces the native Agent/ReAct loop. Similarity
// scores (or raw vectors) are supplied by the caller; the plugin only does
// deterministic arithmetic.
//
// Native plugin contract: plain `name` / `inject` / `apply` exports. No
// framework SDK import exists at runtime, so nothing outside Node built-ins is
// required.

export const name = 'geneagent-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'geneagentEvalFeedback';

// ---------- 纯逻辑：分词 ----------
// 生物医学术语按空白与常见标点切分，统一小写，保留连字符内部结构。
export function tokenize(text) {
  if (typeof text !== 'string') {
    throw new TypeError('tokenize: text must be a string');
  }
  const normalized = text.toLowerCase().replace(/[^a-z0-9\-\s]/g, ' ');
  return normalized.split(/\s+/).filter((t) => t.length > 0);
}

// ---------- 纯逻辑：n-gram ----------
export function ngrams(tokens, n) {
  if (!Array.isArray(tokens)) {
    throw new TypeError('ngrams: tokens must be an array');
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError('ngrams: n must be a positive integer');
  }
  const out = [];
  for (let i = 0; i + n <= tokens.length; i += 1) {
    out.push(tokens.slice(i, i + n).join(' '));
  }
  return out;
}

// ---------- 纯逻辑：ROUGE-N 召回 ----------
// 公式：sum_{g in ref} count_match(g) / sum_{g in ref} count(g)
export function rougeN(reference, hypothesis, n) {
  const refTokens = tokenize(reference);
  const hypTokens = tokenize(hypothesis);
  const refGrams = ngrams(refTokens, n);
  if (refGrams.length === 0) {
    return 0;
  }
  const hypCounts = new Map();
  for (const g of ngrams(hypTokens, n)) {
    hypCounts.set(g, (hypCounts.get(g) || 0) + 1);
  }
  let match = 0;
  for (const g of refGrams) {
    const c = hypCounts.get(g) || 0;
    if (c > 0) {
      match += 1;
      hypCounts.set(g, c - 1);
    }
  }
  return match / refGrams.length;
}

// ---------- 纯逻辑：LCS 长度 ----------
export function lcsLength(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('lcsLength: inputs must be arrays');
  }
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) {
    return 0;
  }
  let prev = new Array(n + 1).fill(0);
  let curr = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = Math.max(prev[j], curr[j - 1]);
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[n];
}

// ---------- 纯逻辑：ROUGE-L（beta 加权 F 值） ----------
// R_lcs = LCS/m, P_lcs = LCS/n, F = (1+beta^2)RP/(R+beta^2 P)
// 保留论文公式中带 beta 超参数的组合形式，供需要同时考虑精确率的调用方使用。
export function rougeL(reference, hypothesis, beta = 1) {
  if (typeof beta !== 'number' || !Number.isFinite(beta) || beta <= 0) {
    throw new RangeError('rougeL: beta must be a positive finite number');
  }
  const refTokens = tokenize(reference);
  const hypTokens = tokenize(hypothesis);
  const m = refTokens.length;
  const n = hypTokens.length;
  if (m === 0 || n === 0) {
    return 0;
  }
  const lcs = lcsLength(refTokens, hypTokens);
  const r = lcs / m;
  const p = lcs / n;
  if (r === 0 && p === 0) {
    return 0;
  }
  const beta2 = beta * beta;
  return ((1 + beta2) * r * p) / (r + beta2 * p);
}

// ---------- 纯逻辑：ROUGE-L 召回分量 ----------
// 论文用 ROUGE-1/2/L 衡量生成名相对 ground truth 的召回；ROUGE-L 的召回
// 分量是 R_lcs = LCS(ref,hyp)/m。服务报告这一分量，使 ROUGE-L 与
// ROUGE-1/2 同为召回口径（例如 2 词参考名只命中 1 词时为 0.5）。
// 需要把精确率折入同一分数时使用上面的 rougeL(beta)。
export function rougeLRecall(reference, hypothesis) {
  const refTokens = tokenize(reference);
  const hypTokens = tokenize(hypothesis);
  const m = refTokens.length;
  if (m === 0 || hypTokens.length === 0) {
    return 0;
  }
  return lcsLength(refTokens, hypTokens) / m;
}

// ---------- 纯逻辑：余弦相似度 ----------
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) {
    throw new TypeError('cosineSimilarity: inputs must be arrays');
  }
  if (a.length !== b.length) {
    throw new RangeError('cosineSimilarity: vectors must have equal length');
  }
  if (a.length === 0) {
    throw new RangeError('cosineSimilarity: vectors must be non-empty');
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new TypeError('cosineSimilarity: vector entries must be finite numbers');
    }
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) {
    return 0;
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// ---------- 纯逻辑：背景语义相似度百分位 ----------
// 输入：生成名与 ground truth 的相似度 gtScore，以及生成名与全部候选术语的相似度数组 candidateScores。
// 返回：ground truth 在候选分布中的百分位（0-100），即严格低于 gtScore 的候选比例。
// 与论文一致：候选分数从大到小排序后看 <P,Gp> 的位置；相等分数不算“低于”。
export function backgroundPercentile(gtScore, candidateScores) {
  if (typeof gtScore !== 'number' || !Number.isFinite(gtScore)) {
    throw new TypeError('backgroundPercentile: gtScore must be a finite number');
  }
  if (!Array.isArray(candidateScores)) {
    throw new TypeError('backgroundPercentile: candidateScores must be an array');
  }
  if (candidateScores.length === 0) {
    throw new RangeError('backgroundPercentile: candidateScores must be non-empty');
  }
  let below = 0;
  for (const s of candidateScores) {
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new TypeError('backgroundPercentile: candidate scores must be finite numbers');
    }
    if (s < gtScore) {
      below += 1;
    }
  }
  return (below / candidateScores.length) * 100;
}

// ---------- 纯逻辑：人工核验汇总 ----------
const DECISION_LABELS = ['correct', 'partially correct', 'incorrect'];
const CRITERIA = ['relevance', 'readability', 'consistency', 'comprehensiveness'];
const SIDES = ['A', 'B', 'tie'];

export function summarizeVerificationDecisions(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('summarizeVerificationDecisions: records must be an array');
  }
  const counts = { correct: 0, 'partially correct': 0, incorrect: 0 };
  for (const r of records) {
    if (!r || typeof r !== 'object') {
      throw new TypeError('summarizeVerificationDecisions: each record must be an object');
    }
    const label = r.label;
    if (!DECISION_LABELS.includes(label)) {
      throw new RangeError(`summarizeVerificationDecisions: invalid label ${String(label)}`);
    }
    counts[label] += 1;
  }
  const total = records.length;
  const accuracy = total === 0 ? 0 : counts.correct / total;
  return { total, counts, accuracy };
}

export function summarizeBlindComparison(entries) {
  if (!Array.isArray(entries)) {
    throw new TypeError('summarizeBlindComparison: entries must be an array');
  }
  const wins = { A: 0, B: 0, tie: 0 };
  const perCriterion = {};
  for (const c of CRITERIA) {
    perCriterion[c] = { A: 0, B: 0, tie: 0 };
  }
  for (const e of entries) {
    if (!e || typeof e !== 'object') {
      throw new TypeError('summarizeBlindComparison: each entry must be an object');
    }
    if (!SIDES.includes(e.winner)) {
      throw new RangeError(`summarizeBlindComparison: invalid winner ${String(e.winner)}`);
    }
    wins[e.winner] += 1;
    if (e.criteria !== undefined) {
      if (!e.criteria || typeof e.criteria !== 'object' || Array.isArray(e.criteria)) {
        throw new TypeError('summarizeBlindComparison: criteria must be an object when present');
      }
      for (const c of CRITERIA) {
        const v = e.criteria[c];
        if (v === undefined) continue;
        if (!SIDES.includes(v)) {
          throw new RangeError(`summarizeBlindComparison: invalid criterion value ${String(v)} for ${c}`);
        }
        perCriterion[c][v] += 1;
      }
    }
  }
  return { total: entries.length, wins, perCriterion };
}

// ---------- 插件 ----------
export function apply(ctx) {
  const state = {
    requests: new Map(),
    results: new Map(),
    events: [],
  };

  const requireRequest = (where, geneSetId) => {
    const request = state.requests.get(geneSetId);
    if (!request) {
      throw new Error(`${where}: unknown geneSetId ${String(geneSetId)}`);
    }
    return request;
  };

  const requireGeneSetId = (where, geneSetId, { registered }) => {
    if (typeof geneSetId !== 'string' || geneSetId.length === 0) {
      throw new TypeError(`${where}: geneSetId must be a non-empty string`);
    }
    if (registered) {
      return requireRequest(where, geneSetId);
    }
    return null;
  };

  // 合并写入结果行。geneSetId 始终最后写入：只记录人工核验/盲评（未打分）的结果
  // 也必须携带 geneSetId，否则 listResults() 会给出无法归属的行。
  const merge = (geneSetId, fields) => {
    state.results.set(geneSetId, { ...(state.results.get(geneSetId) || {}), ...fields, geneSetId });
  };

  const service = {
    // 登记一次评价请求：geneSetId 唯一标识，reference 为 ground truth 名称。
    // 同一 geneSetId 重新登记会丢弃旧结果，避免上一轮分数残留。
    registerRequest(geneSetId, reference) {
      requireGeneSetId('registerRequest', geneSetId, { registered: false });
      if (typeof reference !== 'string' || reference.length === 0) {
        throw new TypeError('registerRequest: reference must be a non-empty string');
      }
      state.requests.set(geneSetId, { reference, createdAt: Date.now() });
      state.results.delete(geneSetId);
      return geneSetId;
    },
    // 对已登记请求计算 ROUGE-1/2/L 召回。
    scoreRouge(geneSetId, hypothesis) {
      const request = requireGeneSetId('scoreRouge', geneSetId, { registered: true });
      if (typeof hypothesis !== 'string') {
        throw new TypeError('scoreRouge: hypothesis must be a string');
      }
      const result = {
        geneSetId,
        rouge1: rougeN(request.reference, hypothesis, 1),
        rouge2: rougeN(request.reference, hypothesis, 2),
        rougeL: rougeLRecall(request.reference, hypothesis),
      };
      merge(geneSetId, result);
      return result;
    },
    // 记录语义相似度与背景百分位（相似度或向量由调用方提供）。
    scoreSemantic(geneSetId, input) {
      requireGeneSetId('scoreSemantic', geneSetId, { registered: true });
      const { gtScore, candidateScores } = input === undefined ? {} : input;
      const percentile = backgroundPercentile(gtScore, candidateScores);
      const result = { geneSetId, gtScore, percentile };
      merge(geneSetId, result);
      return result;
    },
    // 记录人工核验结果（selfVeri-Agent 决策的 correct/partially correct/incorrect）。
    recordVerification(geneSetId, records) {
      requireGeneSetId('recordVerification', geneSetId, { registered: false });
      const summary = summarizeVerificationDecisions(records);
      merge(geneSetId, { verification: summary });
      return summary;
    },
    // 记录四准则盲评比较（relevance/readability/consistency/comprehensiveness）。
    recordBlindComparison(geneSetId, entries) {
      requireGeneSetId('recordBlindComparison', geneSetId, { registered: false });
      const summary = summarizeBlindComparison(entries);
      merge(geneSetId, { blindComparison: summary });
      return summary;
    },
    getResult(geneSetId) {
      const result = state.results.get(geneSetId);
      return result ? { ...result } : null;
    },
    listResults() {
      return Array.from(state.results.values()).map((result) => ({ ...result }));
    },
    getObservedEvents() {
      return state.events.map((event) => ({ ...event }));
    },
    // 按需汇总：已登记请求、是否已产出结果。确定性快照，不写文件。
    summarize() {
      const geneSets = Array.from(state.requests.keys())
        .sort()
        .map((geneSetId) => ({
          geneSetId,
          reference: state.requests.get(geneSetId).reference,
          hasResult: state.results.has(geneSetId),
        }));
      return {
        requests: geneSets.length,
        withResults: geneSets.filter((row) => row.hasResult).length,
        geneSets,
      };
    },
    // 纯函数直通：调用方若持有已算好的向量，可自行取余弦相似度。
    cosineSimilarity,
  };

  ctx.provide(SERVICE_KEY, service);

  // 观察真实会话事件，记录评价相关事件供审计。
  // SessionEvent 信封把 turn/step 放在 event.data 下（dsh-session 类型定义）。
  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (event.type !== 'step/start' && event.type !== 'step/end') return;
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    state.events.push({
      sessionId: session && typeof session.id === 'string' ? session.id : null,
      type: event.type,
      turn: typeof data.turn === 'number' ? data.turn : null,
      step: typeof data.step === 'number' ? data.step : null,
      at: Date.now(),
    });
  });

  return service;
}