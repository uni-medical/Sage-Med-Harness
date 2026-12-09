// LOCKED: false
// LOCKED: false
export const name = 'wsi-agents-verification-feedback';
export const inject = ['systemPrompt'];

const SERVICE_KEY = 'wsiAgentsVerificationFeedback';
const FEEDBACK_CONTEXT = 'wsi-agents:verification-feedback';
const FEEDBACK_CONTEXT_ORDER = 220;
const DEFAULT_WEIGHTS = Object.freeze({ phiL: 1 / 3, phiK: 1 / 3, phiC: 1 / 3 });
const DEFAULT_MAX_ROUNDS = 5;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp01(v) {
  if (!isFiniteNumber(v)) return null;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

/**
 * 校验并归一化权重。要求三项均为有限非负数且总和 > 0。
 * 返回 { ok: true, weights } 或 { ok: false, error }。
 */
export function normalizeWeights(input) {
  const src = input == null ? DEFAULT_WEIGHTS : input;
  if (typeof src !== 'object') return { ok: false, error: 'weights must be an object' };
  const keys = ['phiL', 'phiK', 'phiC'];
  const out = {};
  let sum = 0;
  for (const k of keys) {
    const v = src[k];
    if (!isFiniteNumber(v) || v < 0) {
      return { ok: false, error: `weight ${k} must be a finite non-negative number` };
    }
    out[k] = v;
    sum += v;
  }
  if (sum <= 0) return { ok: false, error: 'weights must not all be zero' };
  return { ok: true, weights: out, sum };
}

/**
 * 计算单个候选的总分 phiTotal = w1*phiL + w2*phiK + w3*phiC。
 * 分数先 clamp 到 [0,1]；非法输入返回 { ok:false, error }。
 */
export function computeTotalScore(scores, weights) {
  const w = normalizeWeights(weights);
  if (!w.ok) return { ok: false, error: w.error };
  if (scores == null || typeof scores !== 'object') {
    return { ok: false, error: 'scores must be an object' };
  }
  const parts = {};
  for (const k of ['phiL', 'phiK', 'phiC']) {
    const c = clamp01(scores[k]);
    if (c === null) return { ok: false, error: `score ${k} must be a finite number` };
    parts[k] = c;
  }
  const total =
    (w.weights.phiL * parts.phiL +
      w.weights.phiK * parts.phiK +
      w.weights.phiC * parts.phiC) /
    w.sum;
  return { ok: true, total, parts, weights: w.weights };
}

/**
 * 从候选数组中选出总分最高者。并列时取先出现者（稳定）。
 * 返回 { ok:true, bestId, bestTotal, ranking } 或 { ok:false, error }。
 */
export function selectBest(candidates, weights) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { ok: false, error: 'no candidates' };
  }
  const ranking = [];
  for (const c of candidates) {
    if (c == null || typeof c !== 'object' || typeof c.id !== 'string' || c.id.length === 0) {
      return { ok: false, error: 'candidate must have non-empty string id' };
    }
    const r = computeTotalScore(c.scores, weights);
    if (!r.ok) return { ok: false, error: `candidate ${c.id}: ${r.error}` };
    ranking.push({ id: c.id, total: r.total, parts: r.parts });
  }
  let best = ranking[0];
  for (const r of ranking) {
    if (r.total > best.total) best = r;
  }
  return { ok: true, bestId: best.id, bestTotal: best.total, ranking };
}

/**
 * 共识判定：认可数严格大于评审者总数的一半。
 * 返回 { ok:true, consensus, endorse, total, threshold } 或 { ok:false, error }。
 */
export function evaluateConsensus(votes) {
  if (!Array.isArray(votes)) return { ok: false, error: 'votes must be an array' };
  const seen = new Set();
  let endorse = 0;
  for (const v of votes) {
    if (v == null || typeof v !== 'object') return { ok: false, error: 'vote must be an object' };
    if (typeof v.reviewer !== 'string' || v.reviewer.length === 0) {
      return { ok: false, error: 'vote.reviewer must be non-empty string' };
    }
    if (seen.has(v.reviewer)) return { ok: false, error: `duplicate reviewer: ${v.reviewer}` };
    seen.add(v.reviewer);
    if (v.decision !== 'endorse' && v.decision !== 'reject') {
      return { ok: false, error: `vote.decision must be endorse|reject` };
    }
    if (v.decision === 'endorse') endorse += 1;
  }
  const total = votes.length;
  if (total === 0) return { ok: false, error: 'no votes' };
  const consensus = endorse * 2 > total;
  return { ok: true, consensus, endorse, total, threshold: Math.floor(total / 2) + 1 };
}

/**
 * 汇总一轮评审：返回是否收敛、修订建议列表、下一轮是否允许。
 */
export function summarizeRound(votes, round, maxRounds) {
  const c = evaluateConsensus(votes);
  if (!c.ok) return c;
  const suggestions = votes
    .filter((v) => v.decision === 'reject' && typeof v.suggestion === 'string' && v.suggestion.length > 0)
    .map((v) => ({ reviewer: v.reviewer, suggestion: v.suggestion }));
  const exhausted = !c.consensus && round >= maxRounds;
  return {
    ok: true,
    consensus: c.consensus,
    endorse: c.endorse,
    total: c.total,
    threshold: c.threshold,
    suggestions,
    exhausted,
    nextRound: c.consensus || exhausted ? null : round + 1,
  };
}

/**
 * 把当前未收敛轮次的修订建议渲染为模型可见的运行时上下文。
 * 没有待处理建议或评审已终止时返回空字符串，避免陈旧反馈进入下一次请求。
 */
function renderOpenRoundFeedback(state) {
  if (state.consensusReached || state.exhausted) return '';
  if (state.pendingSuggestions.length === 0) return '';
  const lines = state.pendingSuggestions.map((s) => `- ${s.reviewer}: ${s.suggestion}`);
  return [
    `WSI-Agents 汇总评审尚未达成共识（第 ${state.round} 轮）。`,
    '请将以下修订建议纳入下一轮汇总，再提交新一轮评审：',
    ...lines,
  ].join('\n');
}

function createState(config) {
  const w = normalizeWeights(config && config.weights);
  if (!w.ok) throw new Error(`invalid weights: ${w.error}`);
  const maxRounds =
    config && Number.isInteger(config.maxRounds) && config.maxRounds > 0
      ? config.maxRounds
      : DEFAULT_MAX_ROUNDS;
  return {
    weights: w.weights,
    maxRounds,
    candidates: new Map(),
    round: 0,
    votes: [],
    bestId: null,
    bestTotal: null,
    finalSummary: null,
    consensusReached: false,
    exhausted: false,
    pendingSuggestions: [],
    events: { sessionEvents: 0, candidatesAdded: 0, votesRecorded: 0, rounds: 0 },
    failures: [],
  };
}

function recordFailure(state, kind, detail) {
  state.failures.push({ kind, detail, at: Date.now() });
}

export function apply(ctx, config = {}) {
  const state = createState(config);

  const service = {
    get weights() {
      return { ...state.weights };
    },
    get maxRounds() {
      return state.maxRounds;
    },
    get round() {
      return state.round;
    },
    get consensusReached() {
      return state.consensusReached;
    },
    get exhausted() {
      return state.exhausted;
    },
    get bestId() {
      return state.bestId;
    },
    get bestTotal() {
      return state.bestTotal;
    },
    get finalSummary() {
      return state.finalSummary;
    },
    addCandidate(candidate) {
      if (candidate == null || typeof candidate !== 'object') {
        recordFailure(state, 'invalid-candidate', 'candidate must be an object');
        return { ok: false, error: 'candidate must be an object' };
      }
      if (typeof candidate.id !== 'string' || candidate.id.length === 0) {
        recordFailure(state, 'invalid-candidate', 'candidate.id required');
        return { ok: false, error: 'candidate.id required' };
      }
      if (state.candidates.has(candidate.id)) {
        recordFailure(state, 'duplicate-candidate', candidate.id);
        return { ok: false, error: `duplicate candidate id: ${candidate.id}` };
      }
      const r = computeTotalScore(candidate.scores, state.weights);
      if (!r.ok) {
        recordFailure(state, 'invalid-scores', `${candidate.id}: ${r.error}`);
        return { ok: false, error: r.error };
      }
      state.candidates.set(candidate.id, {
        id: candidate.id,
        text: typeof candidate.text === 'string' ? candidate.text : '',
        scores: r.parts,
        total: r.total,
      });
      state.events.candidatesAdded += 1;
      return { ok: true, id: candidate.id, total: r.total };
    },
    selectBest() {
      const list = [...state.candidates.values()];
      const r = selectBest(list, state.weights);
      if (!r.ok) {
        recordFailure(state, 'select-failed', r.error);
        return r;
      }
      state.bestId = r.bestId;
      state.bestTotal = r.bestTotal;
      return r;
    },
    submitVotes(votes) {
      if (state.consensusReached) {
        return { ok: false, error: 'consensus already reached' };
      }
      if (state.exhausted) {
        return { ok: false, error: 'rounds exhausted' };
      }
      const round = state.round + 1;
      const s = summarizeRound(votes, round, state.maxRounds);
      if (!s.ok) {
        recordFailure(state, 'invalid-votes', s.error);
        return s;
      }
      state.round = round;
      state.events.rounds += 1;
      state.events.votesRecorded += votes.length;
      state.votes.push({ round, votes: votes.map((v) => ({ ...v })), result: s });
      if (s.consensus) {
        state.consensusReached = true;
        state.pendingSuggestions = [];
        const best = state.candidates.get(state.bestId);
        state.finalSummary = {
          bestId: state.bestId,
          bestTotal: state.bestTotal,
          text: best ? best.text : '',
          round,
          endorse: s.endorse,
          total: s.total,
        };
      } else if (s.exhausted) {
        state.exhausted = true;
        state.pendingSuggestions = [];
      } else {
        state.pendingSuggestions = s.suggestions.map((v) => ({ ...v }));
      }
      return s;
    },
    report() {
      return {
        weights: { ...state.weights },
        maxRounds: state.maxRounds,
        round: state.round,
        candidateCount: state.candidates.size,
        bestId: state.bestId,
        bestTotal: state.bestTotal,
        consensusReached: state.consensusReached,
        exhausted: state.exhausted,
        finalSummary: state.finalSummary,
        events: { ...state.events },
        failures: state.failures.map((f) => ({ ...f })),
      };
    },
  };

  ctx.provide(SERVICE_KEY, service);

  // Real DSH SessionEvents carry the payload in `event.data` (not `event.payload`).
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      state.events.sessionEvents += 1;
      if (event && event.type === 'step/end') {
        const payload = event.data;
        if (payload && typeof payload === 'object' && payload.wsiCandidate) {
          service.addCandidate(payload.wsiCandidate);
        }
      }
    });
  }

  // Feed the open round's revision suggestions into the next real model request.
  // A prompt context is materialized by the host as a durable user-role snapshot.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: FEEDBACK_CONTEXT,
      order: FEEDBACK_CONTEXT_ORDER,
      interpolate: false,
      text: () => renderOpenRoundFeedback(state),
    });
  }

  return service;
}