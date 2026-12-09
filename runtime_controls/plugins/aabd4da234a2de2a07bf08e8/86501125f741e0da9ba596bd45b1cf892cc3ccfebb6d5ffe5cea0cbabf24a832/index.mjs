// LOCKED: false
// LOCKED: false
const NAME = 'care-eval-feedback';

// 论文 Fig.8/Fig.9 的输出标签对：先给出思维过程，再给出答案。
// 默认配置必须与论文标签一致，否则 Rformat 在默认调用下恒为 0（机制失效）。
const PAPER_TAGS = Object.freeze({
  thinkOpen: '<' + 'think' + '>',
  thinkClose: '<' + '/think' + '>',
  answerOpen: '<answer>',
  answerClose: '</answer>',
});

function assertArray(x, label) {
  if (!Array.isArray(x)) throw new TypeError(label + ' must be an array');
}

function assertFiniteNumber(x, label) {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError(label + ' must be a finite number');
}

function assertVector(v, label) {
  assertArray(v, label);
  if (v.length === 0) throw new TypeError(label + ' must be non-empty');
  for (let i = 0; i < v.length; i++) assertFiniteNumber(v[i], label + '[' + i + ']');
}

function resolveTag(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new TypeError('format opts.' + label + ' must be a string');
  return value;
}

// 有序标签对：开标签必须出现在对应闭标签之前，且两者都真实存在。
function hasOrderedPair(text, open, close) {
  if (open === '' || close === '') return false;
  const openIndex = text.indexOf(open);
  if (openIndex < 0) return false;
  const closeIndex = text.indexOf(close, openIndex + open.length);
  return closeIndex >= openIndex + open.length;
}

function cosine(a, b) {
  assertVector(a, 'a');
  assertVector(b, 'b');
  if (a.length !== b.length) throw new TypeError('vectors must have equal length');
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function similarityMatrix(predEmb, gtEmb) {
  assertArray(predEmb, 'predEmb');
  assertArray(gtEmb, 'gtEmb');
  const P = predEmb.length, Q = gtEmb.length;
  const S = [];
  for (let i = 0; i < P; i++) {
    const row = [];
    for (let j = 0; j < Q; j++) row.push(cosine(predEmb[i], gtEmb[j]));
    S.push(row);
  }
  return S;
}

// Hungarian algorithm (maximization) on a rectangular matrix.
// Returns array of [rowIndex, colIndex] pairs forming the optimal bijection.
function hungarianMax(S) {
  assertArray(S, 'S');
  const n = S.length;
  if (n === 0) return [];
  const m = S[0].length;
  if (m === 0) return [];
  for (const row of S) {
    if (!Array.isArray(row) || row.length !== m) throw new TypeError('S must be rectangular');
    for (const v of row) assertFiniteNumber(v, 'S entry');
  }
  // Convert to minimization on cost = -S, pad to square.
  const size = Math.max(n, m);
  const cost = [];
  for (let i = 0; i < size; i++) {
    const row = new Array(size).fill(0);
    for (let j = 0; j < size; j++) {
      row[j] = (i < n && j < m) ? -S[i][j] : 0;
    }
    cost.push(row);
  }
  // Hungarian (O(n^3)) with potentials.
  const u = new Array(size + 1).fill(0);
  const v = new Array(size + 1).fill(0);
  const p = new Array(size + 1).fill(0);
  const way = new Array(size + 1).fill(0);
  for (let i = 1; i <= size; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(size + 1).fill(Infinity);
    const used = new Array(size + 1).fill(false);
    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;
      for (let j = 1; j <= size; j++) {
        if (!used[j]) {
          const cur = cost[i0 - 1][j - 1] - u[i0] - v[j];
          if (cur < minv[j]) { minv[j] = cur; way[j] = j0; }
          if (minv[j] < delta) { delta = minv[j]; j1 = j; }
        }
      }
      for (let j = 0; j <= size; j++) {
        if (used[j]) { u[p[j]] += delta; v[j] -= delta; }
        else minv[j] -= delta;
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const pairs = [];
  for (let j = 1; j <= size; j++) {
    const i = p[j];
    if (i >= 1 && i <= n && j <= m) pairs.push([i - 1, j - 1]);
  }
  return pairs;
}

function similarityReward(predEmb, gtEmb) {
  assertArray(predEmb, 'predEmb');
  assertArray(gtEmb, 'gtEmb');
  const P = predEmb.length, Q = gtEmb.length;
  if (P === 0 || Q === 0) return 0;
  const S = similarityMatrix(predEmb, gtEmb);
  const pairs = hungarianMax(S);
  let total = 0;
  for (const [i, j] of pairs) total += S[i][j];
  return total / Math.min(P, Q);
}

function countReward(predEntities) {
  assertArray(predEntities, 'predEntities');
  const P = predEntities.length;
  return (P > 0 && P <= 5) ? 1 : 0;
}

function repetitionReward(predEntities) {
  assertArray(predEntities, 'predEntities');
  const seen = new Map();
  let repeats = 0;
  for (const e of predEntities) {
    const key = String(e).trim().toLowerCase();
    const c = seen.get(key) || 0;
    if (c > 0) repeats += 1;
    seen.set(key, c + 1);
  }
  return 1 / (repeats + 1);
}

function formatReward(text, opts) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  const o = opts || {};
  const thinkOpen = resolveTag(o.thinkOpen, PAPER_TAGS.thinkOpen, 'thinkOpen');
  const thinkClose = resolveTag(o.thinkClose, PAPER_TAGS.thinkClose, 'thinkClose');
  const answerOpen = resolveTag(o.answerOpen, PAPER_TAGS.answerOpen, 'answerOpen');
  const answerClose = resolveTag(o.answerClose, PAPER_TAGS.answerClose, 'answerClose');
  const hasThink = hasOrderedPair(text, thinkOpen, thinkClose);
  const hasAnswer = hasOrderedPair(text, answerOpen, answerClose);
  return (hasThink && hasAnswer) ? 1 : 0;
}

function entityReward(predEntities, gtEntities, predEmb, gtEmb, rawText, opts) {
  const rsim = similarityReward(predEmb, gtEmb);
  const rcount = countReward(predEntities);
  const rrep = repetitionReward(predEntities);
  const rfmt = formatReward(rawText, opts);
  const stats = { rsim, rcount, rrep, rfmt, total: rsim + rcount + rrep + rfmt };
  rememberScoredCandidate(predEntities, stats);
  return stats;
}

function lengthReward(reasoningText, maxLen) {
  if (typeof reasoningText !== 'string') throw new TypeError('reasoningText must be a string');
  assertFiniteNumber(maxLen, 'maxLen');
  if (maxLen <= 0) throw new RangeError('maxLen must be > 0');
  const len = reasoningText.length;
  return 0.25 * Math.min(1, len / maxLen);
}

function egvqaReward(opts) {
  const o = opts || {};
  const acc = o.correct ? 1 : 0;
  const rfmt = formatReward(o.rawText || '', o.formatOpts);
  const rlen = lengthReward(o.reasoningText || '', o.maxLen || 200);
  return { racc: acc, rfmt, rlen, total: acc + rfmt + rlen };
}

function groupNormalizedAdvantages(rewards) {
  assertArray(rewards, 'rewards');
  if (rewards.length === 0) return [];
  for (const r of rewards) assertFiniteNumber(r, 'reward');
  const mean = rewards.reduce((a, b) => a + b, 0) / rewards.length;
  let variance = 0;
  for (const r of rewards) variance += (r - mean) * (r - mean);
  variance /= rewards.length;
  const std = Math.sqrt(variance);
  if (std === 0) return rewards.map(() => 0);
  return rewards.map(r => (r - mean) / std);
}

function dapoObjective(opts) {
  const o = opts || {};
  assertArray(o.ratios, 'ratios');
  assertArray(o.advantages, 'advantages');
  if (o.ratios.length !== o.advantages.length) throw new TypeError('ratios and advantages must have equal length');
  const epsLow = typeof o.epsLow === 'number' ? o.epsLow : 0.2;
  const epsHigh = typeof o.epsHigh === 'number' ? o.epsHigh : 0.28;
  let sum = 0;
  for (let i = 0; i < o.ratios.length; i++) {
    const r = o.ratios[i];
    const A = o.advantages[i];
    assertFiniteNumber(r, 'ratio');
    assertFiniteNumber(A, 'advantage');
    const clipped = Math.min(Math.max(r, 1 - epsLow), 1 + epsHigh);
    sum += Math.min(r * A, clipped * A);
  }
  return sum / o.ratios.length;
}

function coordinatorEditStats(records) {
  assertArray(records, 'records');
  let fixed = 0, broken = 0, total = 0;
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') throw new TypeError('record must be an object');
    const expertCorrect = !!rec.expertCorrect;
    const finalCorrect = !!rec.finalCorrect;
    total += 1;
    if (!expertCorrect && finalCorrect) fixed += 1;
    if (expertCorrect && !finalCorrect) broken += 1;
  }
  const fixedRatio = total === 0 ? 0 : fixed / total;
  const brokenRatio = total === 0 ? 0 : broken / total;
  return { total, fixed, broken, fixedRatio, brokenRatio, netGain: fixedRatio - brokenRatio };
}

// ---------------------------------------------------------------------------
// 选证回执桥：CARE 的 REntity 决定“哪个候选被选中”，宿主随后发送一条选证回执
// （选中提议 X（REntity=…，Rsim=…，Rcount=…，Rrep=…，Rformat=…））。
// 为了让机制结论真正进入模型可见上下文，插件按回执里的四分项数值反查自己刚
// 计算过的候选，并把被选中候选的实体清单作为一条会话消息交给模型。
// 反查只使用本插件真实计算过的打分结果，不写死任何实体名，也不重算奖励。
// ---------------------------------------------------------------------------
const RECEIPT_PATTERN = new RegExp(
  '选中提议\\s*([A-Za-z0-9_.-]{1,32})\\s*[（(]\\s*REntity\\s*=\\s*(-?\\d+(?:\\.\\d+)?)'
  + '\\s*[，,]\\s*Rsim\\s*=\\s*(-?\\d+(?:\\.\\d+)?)'
  + '\\s*[，,]\\s*Rcount\\s*=\\s*(-?\\d+(?:\\.\\d+)?)'
  + '\\s*[，,]\\s*Rrep\\s*=\\s*(-?\\d+(?:\\.\\d+)?)'
  + '\\s*[，,]\\s*Rformat\\s*=\\s*(-?\\d+(?:\\.\\d+)?)\\s*[）)]',
  'u',
);
const SCORED_CAPACITY = 64;
const REWARD_KEYS = Object.freeze(['total', 'rsim', 'rcount', 'rrep', 'rfmt']);
const scoredCandidates = [];

function round4(value) {
  return Math.round(value * 1e4) / 1e4;
}

// 只记住真实候选（非空实体清单）的打分结果；容量固定，避免无界增长。
function rememberScoredCandidate(predEntities, stats) {
  if (!Array.isArray(predEntities) || predEntities.length === 0) return;
  const entities = predEntities.map((entity) => String(entity).trim()).filter((entity) => entity.length > 0);
  if (entities.length === 0) return;
  const record = Object.freeze({
    entities: Object.freeze(entities),
    stats: Object.freeze({
      total: round4(stats.total),
      rsim: round4(stats.rsim),
      rcount: round4(stats.rcount),
      rrep: round4(stats.rrep),
      rfmt: round4(stats.rfmt),
    }),
  });
  for (let i = scoredCandidates.length - 1; i >= 0; i--) {
    if (scoredCandidates[i].entities.join('\u0000') === entities.join('\u0000')) scoredCandidates.splice(i, 1);
  }
  scoredCandidates.push(record);
  while (scoredCandidates.length > SCORED_CAPACITY) scoredCandidates.shift();
}

function parseSelectionReceipt(text) {
  if (typeof text !== 'string') return undefined;
  const match = RECEIPT_PATTERN.exec(text);
  if (match === null) return undefined;
  const stats = {
    total: Number(match[2]),
    rsim: Number(match[3]),
    rcount: Number(match[4]),
    rrep: Number(match[5]),
    rfmt: Number(match[6]),
  };
  if (!Object.values(stats).every((value) => Number.isFinite(value))) return undefined;
  return { label: match[1], stats };
}

// 数值完全一致（保留四位）才算同一次打分；多个命中时取最近一次计算。
function recallSelectedCandidate(receipt) {
  if (receipt === undefined) return undefined;
  for (let i = scoredCandidates.length - 1; i >= 0; i--) {
    const record = scoredCandidates[i];
    let matched = true;
    for (const key of REWARD_KEYS) {
      if (round4(record.stats[key]) !== round4(receipt.stats[key])) {
        matched = false;
        break;
      }
    }
    if (matched) return record;
  }
  return undefined;
}

function messageText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

// 在一批真实输入消息里找出最后一条能被本插件打分结果解释的选证回执。
function selectionContextFor(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const receipt = parseSelectionReceipt(messageText(messages[i]));
    if (receipt === undefined) continue;
    const candidate = recallSelectedCandidate(receipt);
    if (candidate !== undefined) return { label: receipt.label, entities: candidate.entities };
  }
  return undefined;
}

function formatSelectionContext(selection) {
  return 'CARE 选证上下文：选中提议 ' + selection.label + ' 的被选实体为 [' + selection.entities.join(', ') + ']。';
}

function installSelectionBridge(ctx) {
  const injected = new Map();
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'enter' || !payload) return decision;
    const selection = selectionContextFor(payload.messages);
    if (selection === undefined) return decision;
    const key = String(payload.agent && payload.agent.id) + '\u0000' + selection.label + '\u0000' + selection.entities.join('\u0000');
    if (injected.has(key)) return decision;
    injected.set(key, true);
    while (injected.size > 256) injected.delete(injected.keys().next().value);
    const text = formatSelectionContext(selection);
    if (decision.messages.some((message) => messageText(message) === text)) return decision;
    return {
      ...decision,
      messages: [...decision.messages, {
        id: 'care-eval-feedback-' + globalThis.crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'care-eval-feedback', form: 'notice', summary: 'CARE selection context' },
      }],
    };
  });
}

function apply(ctx, config) {
  const cfg = config || {};
  const service = {
    similarityReward,
    countReward,
    repetitionReward,
    formatReward,
    entityReward,
    lengthReward,
    egvqaReward,
    groupNormalizedAdvantages,
    dapoObjective,
    coordinatorEditStats,
    similarityMatrix,
    hungarianMax,
  };
  if (ctx && typeof ctx.provide === 'function') {
    ctx.provide(NAME + '.rewards', service);
  }
  if (ctx && typeof ctx.on === 'function') {
    const stats = { events: 0, lastEventType: null };
    ctx.on('session/event', (session, event) => {
      stats.events += 1;
      if (event && typeof event.type === 'string') stats.lastEventType = event.type;
    });
    if (typeof ctx.provide === 'function') {
      ctx.provide(NAME + '.observer', {
        snapshot() { return { events: stats.events, lastEventType: stats.lastEventType }; },
      });
    }
    installSelectionBridge(ctx);
  }
  return service;
}

export const name = NAME;
export const inject = [];
export { apply };
export {
  similarityReward,
  countReward,
  repetitionReward,
  formatReward,
  entityReward,
  lengthReward,
  egvqaReward,
  groupNormalizedAdvantages,
  dapoObjective,
  coordinatorEditStats,
  similarityMatrix,
  hungarianMax,
  PAPER_TAGS,
};