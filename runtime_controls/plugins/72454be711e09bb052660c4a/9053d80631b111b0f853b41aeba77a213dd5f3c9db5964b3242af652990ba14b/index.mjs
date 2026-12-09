// LOCKED: false
// LOCKED: false
export const name = 'asd-context-memory';
export const inject = ['systemPrompt'];

const PREFIX = 'asdContextMemory';
const STRATEGIES = ['Instruction', 'Other', 'Full-Assistance', 'Half-Assistance', 'Reinforcement', 'Pause'];
const RESPONSE_TYPES = ['Relevant', 'Irrelevant', 'UnResponsive', 'Repetitive'];
const NON_DIRECTIVE = new Set(['Reinforcement', 'Other']);

function assertStrategy(s) {
  if (!STRATEGIES.includes(s)) throw new Error(`unknown strategy: ${String(s)}`);
}
function assertResponseType(r) {
  if (!RESPONSE_TYPES.includes(r)) throw new Error(`unknown response type: ${String(r)}`);
}

function emptyCounts() {
  const c = {};
  for (const r of RESPONSE_TYPES) c[r] = 0;
  return c;
}

function normalize(counts) {
  let total = 0;
  for (const r of RESPONSE_TYPES) total += counts[r] || 0;
  if (total === 0) return null;
  const out = {};
  for (const r of RESPONSE_TYPES) out[r] = (counts[r] || 0) / total;
  return out;
}

/** 个性化-全局混合：θfinal = (1-α)·θpersonal + α·θglobal。缺失的一侧按另一侧处理。 */
export function blendDistributions(personal, global, alpha) {
  if (typeof alpha !== 'number' || Number.isNaN(alpha) || alpha < 0 || alpha > 1) {
    throw new Error(`alpha must be a number in [0,1], got ${String(alpha)}`);
  }
  const p = personal ? normalize(personal) : null;
  const g = global ? normalize(global) : null;
  if (!p && !g) return null;
  if (!p) return { ...g };
  if (!g) return { ...p };
  const out = {};
  for (const r of RESPONSE_TYPES) out[r] = (1 - alpha) * p[r] + alpha * g[r];
  return out;
}

/** 从 (strategy, responseType) 观测序列构建 N-gram 计数表。 */
export function buildTransitionCounts(observations, k = 2) {
  if (!Array.isArray(observations)) throw new Error('observations must be an array');
  if (!Number.isInteger(k) || k < 1) throw new Error('k must be a positive integer');
  const seq = {};
  const last = {};
  const global = emptyCounts();
  const history = [];
  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') throw new Error('observation must be an object');
    assertStrategy(obs.strategy);
    assertResponseType(obs.responseType);
    history.push(obs.strategy);
    const key = history.slice(-k).join('|');
    if (!seq[key]) seq[key] = emptyCounts();
    seq[key][obs.responseType] += 1;
    if (!last[obs.strategy]) last[obs.strategy] = emptyCounts();
    last[obs.strategy][obs.responseType] += 1;
    global[obs.responseType] += 1;
  }
  return { seq, last, global, k };
}

/** Pseq(r | st-k:t)：最近 k 个策略序列的条件分布，回退到 Plast，再回退到全局。 */
export function estimateSequential(counts, recentStrategies) {
  if (!counts || typeof counts !== 'object') throw new Error('counts required');
  if (!Array.isArray(recentStrategies)) throw new Error('recentStrategies must be an array');
  for (const s of recentStrategies) assertStrategy(s);
  const k = counts.k || 2;
  const key = recentStrategies.slice(-k).join('|');
  const seqDist = counts.seq && counts.seq[key] ? normalize(counts.seq[key]) : null;
  if (seqDist) return { source: 'Pseq', distribution: seqDist };
  const lastStrategy = recentStrategies[recentStrategies.length - 1];
  const lastDist = lastStrategy && counts.last && counts.last[lastStrategy]
    ? normalize(counts.last[lastStrategy])
    : null;
  if (lastDist) return { source: 'Plast', distribution: lastDist };
  const globalDist = normalize(counts.global || {});
  if (globalDist) return { source: 'global', distribution: globalDist };
  return { source: 'none', distribution: null };
}

/** 回合内约束：上一策略为 Instruction 时下一策略必须为 Pause；且不得重复已执行策略。 */
export function validateNextStrategy(pastStrategies, nextStrategy) {
  if (!Array.isArray(pastStrategies)) throw new Error('pastStrategies must be an array');
  for (const s of pastStrategies) assertStrategy(s);
  assertStrategy(nextStrategy);
  const prev = pastStrategies[pastStrategies.length - 1];
  if (prev === 'Instruction' && nextStrategy !== 'Pause') {
    return { ok: false, reason: 'instruction-stacking: Instruction must be followed by Pause' };
  }
  if (pastStrategies.includes(nextStrategy)) {
    return { ok: false, reason: `repeated-strategy: ${nextStrategy} already used this turn` };
  }
  return { ok: true, reason: null };
}

/** 中断概率：非指令性策略后儿童主动开口的经验频率。 */
export function estimateInterruption(observations) {
  if (!Array.isArray(observations)) throw new Error('observations must be an array');
  let denom = 0;
  let numer = 0;
  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') throw new Error('observation must be an object');
    assertStrategy(obs.strategy);
    if (!NON_DIRECTIVE.has(obs.strategy)) continue;
    denom += 1;
    if (obs.interrupted === true) numer += 1;
  }
  if (denom === 0) return null;
  return numer / denom;
}

function formatDistribution(dist) {
  if (!dist) return 'n/a';
  return RESPONSE_TYPES.map((r) => `${r}=${dist[r].toFixed(3)}`).join(', ');
}

function createStore(config) {
  const alpha = typeof config?.alpha === 'number' ? config.alpha : 0.3;
  const k = Number.isInteger(config?.k) ? config.k : 2;
  const children = new Map();
  const globalObservations = [];

  function childState(childId) {
    if (!children.has(childId)) {
      children.set(childId, {
        observations: [],
        history: [],
        topic: null,
        lastChildResponse: null,
        turnStrategies: [],
      });
    }
    return children.get(childId);
  }

  return {
    alpha,
    k,
    recordTurn(childId, { strategy, responseType, interrupted, topic, childResponse }) {
      if (typeof childId !== 'string' || childId.length === 0) throw new Error('childId required');
      assertStrategy(strategy);
      assertResponseType(responseType);
      const st = childState(childId);
      const obs = { strategy, responseType, interrupted: interrupted === true };
      st.observations.push(obs);
      globalObservations.push(obs);
      st.history.push({ strategy, responseType });
      if (typeof topic === 'string') st.topic = topic;
      if (typeof childResponse === 'string') st.lastChildResponse = childResponse;
      return obs;
    },
    beginTurn(childId) {
      const st = childState(childId);
      st.turnStrategies = [];
    },
    recordTurnStrategy(childId, strategy) {
      assertStrategy(strategy);
      const st = childState(childId);
      st.turnStrategies.push(strategy);
    },
    snapshot(childId) {
      const st = childState(childId);
      const personalCounts = buildTransitionCounts(st.observations, k);
      const globalCounts = buildTransitionCounts(globalObservations, k);
      const personalDist = normalize(personalCounts.global);
      const globalDist = normalize(globalCounts.global);
      const blended = blendDistributions(personalDist, globalDist, alpha);
      const recent = st.history.map((h) => h.strategy);
      const sequential = estimateSequential(personalCounts, recent);
      return {
        childId,
        topic: st.topic,
        lastChildResponse: st.lastChildResponse,
        history: st.history.slice(),
        turnStrategies: st.turnStrategies.slice(),
        personalDist,
        globalDist,
        blended,
        sequential,
        interruption: estimateInterruption(st.observations),
      };
    },
  };
}

// 在基础存储之上补充「已记录儿童」枚举：上下文块的 text 回调需要按儿童渲染。
// 只有成功写入的观测/回合才会把儿童加入枚举，非法输入不会污染注入内容。
function createStoreWithIds(config) {
  const base = createStore(config);
  const ids = new Set();
  return {
    ...base,
    recordTurn(childId, payload) {
      const obs = base.recordTurn(childId, payload);
      ids.add(childId);
      return obs;
    },
    beginTurn(childId) {
      const result = base.beginTurn(childId);
      ids.add(childId);
      return result;
    },
    recordTurnStrategy(childId, strategy) {
      const result = base.recordTurnStrategy(childId, strategy);
      ids.add(childId);
      return result;
    },
    snapshotIds() {
      return ids;
    },
  };
}

export function apply(ctx, config = {}) {
  const store = createStoreWithIds(config);

  ctx.systemPrompt.section({
    name: `${PREFIX}.turnContext`,
    order: 40,
    text: () => {
      const ids = [...store.snapshotIds()];
      if (ids.length === 0) return 'ASD context memory: no active child session recorded.';
      const lines = ['ASD context memory (turn-level):'];
      for (const id of ids) {
        const snap = store.snapshot(id);
        lines.push(`- child=${id} topic=${snap.topic ?? 'n/a'} lastChildResponse=${snap.lastChildResponse ?? 'n/a'}`);
        lines.push(`  history=${snap.history.map((h) => `${h.strategy}->${h.responseType}`).join('; ') || 'empty'}`);
        lines.push(`  turnStrategies=${snap.turnStrategies.join('>') || 'none'}`);
      }
      return lines.join('\n');
    },
  });

  ctx.systemPrompt.context({
    name: `${PREFIX}.responsePrior`,
    order: 41,
    text: () => {
      const ids = [...store.snapshotIds()];
      if (ids.length === 0) return 'ASD response prior: unavailable (no observations).';
      const lines = ['ASD response prior (personal-global blend):'];
      for (const id of ids) {
        const snap = store.snapshot(id);
        lines.push(`- child=${id} blended=${formatDistribution(snap.blended)}`);
        lines.push(`  sequential(${snap.sequential.source})=${formatDistribution(snap.sequential.distribution)}`);
        lines.push(`  interruption=${snap.interruption === null ? 'n/a' : snap.interruption.toFixed(3)}`);
      }
      return lines.join('\n');
    },
  });

  ctx.provide(`${PREFIX}`, {
    recordTurn: (childId, payload) => store.recordTurn(childId, payload),
    beginTurn: (childId) => store.beginTurn(childId),
    recordTurnStrategy: (childId, strategy) => store.recordTurnStrategy(childId, strategy),
    snapshot: (childId) => store.snapshot(childId),
    validateNextStrategy,
    blendDistributions,
    estimateSequential,
    estimateInterruption,
  });
}