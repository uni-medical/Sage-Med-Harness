// LOCKED: false
// LOCKED: false
// MA-RAG evaluationFeedback: deterministic candidate scoring + consistency gating.
// Native cordis plugin module (name / inject / apply). No host CLI package imports,
// no model calls, no network, no environment reads.

export const name = 'marag-eval-feedback';
export const inject = [];

const SERVICE_NAME = 'maragEvalFeedback';
const DEFAULT_EPSILON = 0.6;
const DEFAULT_MAX_CANDIDATES = 16;
const DEFAULT_MAX_HISTORY_CHARS = 4000;

function clamp01(x) {
  if (typeof x !== 'number' || Number.isNaN(x)) return null;
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

function sigmoid(x) {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

// Qint: negative mean token log-probability (computable proxy for the paper's
// negative sequence-level entropy). logprobs must be finite numbers <= 0.
// Returns null for empty/invalid input instead of fabricating a score.
export function intrinsicScore(logprobs) {
  if (!Array.isArray(logprobs) || logprobs.length === 0) return null;
  let sum = 0;
  let n = 0;
  for (const lp of logprobs) {
    if (typeof lp !== 'number' || !Number.isFinite(lp) || lp > 0) return null;
    sum += lp;
    n += 1;
  }
  if (n === 0) return null;
  return -sum / n;
}

// Qext: the host-injected verifier returns a raw (logit) score, normalized by a
// sigmoid and mapped to an integer in [0, 10]. Invalid input yields null.
export function extrinsicScore(prob) {
  const p = clamp01(prob);
  if (p === null) return null;
  return Math.round(p * 10);
}

// Extract the final option letter from answer text, e.g. <answer>C</answer>
// or "The answer is B". Returns null when no final option is parseable.
export function extractFinalOption(text) {
  if (typeof text !== 'string') return null;
  const tag = text.match(/<answer>\s*([A-Za-z])\s*<\/answer>/i);
  if (tag) return tag[1].toUpperCase();
  const ans = text.match(/answer\s*(?:is|:)?\s*\(?([A-Za-z])\)?\b/i);
  if (ans) return ans[1].toUpperCase();
  return null;
}

function textBlocks(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function streamText(stream) {
  if (!Array.isArray(stream)) return '';
  const parts = [];
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue;
    if (Array.isArray(record.texts)) {
      for (const chunk of record.texts) {
        if (typeof chunk === 'string') parts.push(chunk);
      }
    } else if (typeof record.text === 'string') {
      parts.push(record.text);
    }
  }
  return parts.join('');
}

function stepKey(turn, step) {
  return String(turn) + ':' + String(step);
}

// Consistency: weighted share of the most frequent final option.
// candidates: [{option, weight?}]. Returns {maxProb, option, counts}.
export function consistency(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { maxProb: 0, option: null, counts: {} };
  }
  const counts = {};
  let total = 0;
  for (const c of candidates) {
    const opt = c && c.option ? String(c.option).toUpperCase() : null;
    if (!opt) continue;
    const w = typeof c.weight === 'number' && Number.isFinite(c.weight) && c.weight > 0 ? c.weight : 1;
    counts[opt] = (counts[opt] || 0) + w;
    total += w;
  }
  if (total === 0) return { maxProb: 0, option: null, counts };
  let best = null;
  let bestW = -1;
  for (const [opt, w] of Object.entries(counts)) {
    if (w > bestW) {
      bestW = w;
      best = opt;
    }
  }
  return { maxProb: bestW / total, option: best, counts };
}

// Rank candidates by their combined quality score (descending). The paper's
// intrinsic term is the negative entropy, so a candidate whose Qint proxy
// (-mean logprob) is smaller is the more confident one and must rank higher:
// rankScore = qext - qint ("+ reward, - uncertainty"). Ties fall back to
// shorter text, then to the original candidate order.
export function rankCandidates(candidates) {
  if (!Array.isArray(candidates)) return [];
  const keyOf = (c) => {
    if (c && typeof c.rankScore === 'number' && Number.isFinite(c.rankScore)) return c.rankScore;
    if (c && typeof c.score === 'number' && Number.isFinite(c.score)) return c.score;
    return -Infinity;
  };
  return candidates
    .map((c, i) => ({ ...c, _i: i }))
    .sort((a, b) => {
      const sa = keyOf(a);
      const sb = keyOf(b);
      if (sb !== sa) return sb - sa;
      const la = typeof a.text === 'string' ? a.text.length : 0;
      const lb = typeof b.text === 'string' ? b.text.length : 0;
      if (la !== lb) return la - lb;
      return a._i - b._i;
    })
    .map(({ _i, ...rest }) => rest);
}

// Build the ranked-history text the host may inject into the next round.
export function buildHistoryText(ranked, maxChars = DEFAULT_MAX_HISTORY_CHARS) {
  if (!Array.isArray(ranked) || ranked.length === 0) return '';
  const parts = [];
  let used = 0;
  for (let i = 0; i < ranked.length; i += 1) {
    const c = ranked[i];
    const score = typeof c.score === 'number' ? c.score : 'n/a';
    const body = typeof c.text === 'string' ? c.text : '';
    const block = `${i + 1}. The previous answer is (Score: ${score}):\n${body}`;
    if (used + block.length > maxChars && parts.length > 0) break;
    parts.push(block);
    used += block.length;
  }
  return parts.join('\n\n');
}

export function createService(config = {}) {
  const options = config && typeof config === 'object' ? config : {};
  const epsilon =
    typeof options.epsilon === 'number' && options.epsilon > 0 && options.epsilon <= 1
      ? options.epsilon
      : DEFAULT_EPSILON;
  const maxCandidates =
    Number.isInteger(options.maxCandidates) && options.maxCandidates > 0
      ? options.maxCandidates
      : DEFAULT_MAX_CANDIDATES;
  const maxHistoryChars =
    Number.isInteger(options.maxHistoryChars) && options.maxHistoryChars > 0
      ? options.maxHistoryChars
      : DEFAULT_MAX_HISTORY_CHARS;
  let verifier = typeof options.verifier === 'function' ? options.verifier : null;

  const sessions = new Map();

  function getState(sessionId) {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { round: 0, query: '', pending: new Map(), lastReport: null };
      sessions.set(sessionId, state);
    }
    return state;
  }

  function scoreCandidates(query, candidates) {
    if (!Array.isArray(candidates)) return [];
    const limited = candidates.slice(0, maxCandidates);
    return limited.map((c) => {
      const text = c && typeof c.text === 'string' ? c.text : '';
      const qint = intrinsicScore(c && c.logprobs);
      let qext = null;
      if (verifier) {
        try {
          const raw = verifier(query, text);
          if (typeof raw === 'number' && Number.isFinite(raw)) {
            qext = extrinsicScore(sigmoid(raw));
          }
        } catch {
          qext = null;
        }
      }
      const score = qext !== null ? qext : qint !== null ? qint : null;
      // Combined quality: extrinsic reward minus intrinsic uncertainty, so a
      // smaller Qint (less uncertain) ranks higher. null when nothing is scored.
      const rankScore =
        qint !== null ? (qext !== null ? qext - qint : -qint) : qext !== null ? qext : null;
      return {
        text,
        option: extractFinalOption(text),
        qint,
        qext,
        score,
        rankScore,
      };
    });
  }

  function rankHistory(scored) {
    const ranked = rankCandidates(scored);
    return { ranked, historyText: buildHistoryText(ranked, maxHistoryChars) };
  }

  function consistencyGate(scored) {
    const list = Array.isArray(scored) ? scored : [];
    const cons = consistency(list.map((c) => ({ option: c.option })));
    return {
      maxProb: cons.maxProb,
      option: cons.option,
      counts: cons.counts,
      epsilon,
      triggerRetrieval: cons.maxProb < epsilon,
    };
  }

  function evaluateRound(sessionId, query, candidates) {
    const state = getState(sessionId);
    state.round += 1;
    const scored = scoreCandidates(query, candidates);
    const { ranked, historyText } = rankHistory(scored);
    const gate = consistencyGate(scored);
    const report = {
      sessionId,
      round: state.round,
      query,
      scored,
      ranked,
      historyText,
      gate,
    };
    state.lastReport = report;
    return report;
  }

  function getRoundReport(sessionId) {
    const state = sessions.get(sessionId);
    return state ? state.lastReport : null;
  }

  function reset(sessionId) {
    if (sessionId === undefined) {
      sessions.clear();
    } else {
      sessions.delete(sessionId);
    }
  }

  // Host-callable injection point for the extrinsic verifier (no network/model).
  function setVerifier(next) {
    verifier = typeof next === 'function' ? next : null;
    return verifier !== null;
  }

  // Derive rounds from real session events. step/end data is only {turn, step};
  // the candidate text comes from the step's assistant/message (or its stream).
  function observe(session, event) {
    const sessionId = session && typeof session.id === 'string' ? session.id : null;
    if (!sessionId || !event || typeof event.type !== 'string') return;
    const data = event.data && typeof event.data === 'object' ? event.data : {};

    if (event.type === 'user/message') {
      const text = textBlocks(data).trim();
      if (text === '') return;
      getState(sessionId).query = text;
      return;
    }

    if (event.type === 'assistant/message') {
      const text = textBlocks(data.message) || streamText(data.stream);
      if (text.trim() === '') return;
      const state = getState(sessionId);
      const key = stepKey(data.turn, data.step);
      const buffer = state.pending.get(key) || { texts: [] };
      buffer.texts.push(text);
      state.pending.set(key, buffer);
      return;
    }

    if (event.type === 'step/end') {
      const state = sessions.get(sessionId);
      if (!state) return;
      const key = stepKey(data.turn, data.step);
      const buffer = state.pending.get(key);
      if (!buffer) return;
      state.pending.delete(key);
      const text = buffer.texts.join('\n').trim();
      if (text === '') return;
      evaluateRound(sessionId, state.query, [{ text }]);
      return;
    }

    if (event.type === 'turn/end') {
      const state = sessions.get(sessionId);
      if (!state || typeof data.turn !== 'number') return;
      for (const key of state.pending.keys()) {
        const turn = Number(key.split(':')[0]);
        if (Number.isFinite(turn) && turn <= data.turn) state.pending.delete(key);
      }
    }
  }

  return {
    serviceName: SERVICE_NAME,
    epsilon,
    maxCandidates,
    maxHistoryChars,
    scoreCandidates,
    rankHistory,
    consistencyGate,
    evaluateRound,
    getRoundReport,
    reset,
    setVerifier,
    observe,
  };
}

export function apply(ctx, config = {}) {
  const service = createService(config);
  ctx.provide(SERVICE_NAME, service);

  if (ctx && typeof ctx.on === 'function') {
    // Observation only: the listener never appends to the session and never
    // throws into the append path.
    ctx.on('session/event', (session, event) => {
      try {
        service.observe(session, event);
      } catch {
        // a feedback observation must never break the session
      }
    });
    ctx.on('session/disposed', (session) => {
      try {
        if (session && typeof session.id === 'string') service.reset(session.id);
      } catch {
        // ignore cleanup failures
      }
    });
  }

  return service;
}

export default { name, inject, apply };