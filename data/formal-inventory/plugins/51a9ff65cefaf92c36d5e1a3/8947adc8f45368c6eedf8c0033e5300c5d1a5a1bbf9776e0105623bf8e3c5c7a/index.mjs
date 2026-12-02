// LOCKED: false
// LOCKED: false

const NAME = 'dsh-med-evaluation-feedback-crisprgpt';
const PREFIX = 'crisprgptEvalFeedback';

// ---------- 纯逻辑：规划任务评分 ----------

export function normalizeTaskList(tasks) {
  if (!Array.isArray(tasks)) throw new TypeError('tasks must be an array');
  const out = [];
  for (const t of tasks) {
    if (typeof t !== 'string') throw new TypeError('task entries must be strings');
    const s = t.trim();
    if (s.length === 0) throw new TypeError('task entries must be non-empty');
    out.push(s);
  }
  return out;
}

export function setMetrics(predicted, gold) {
  const p = normalizeTaskList(predicted);
  const g = normalizeTaskList(gold);
  const pSet = new Set(p);
  const gSet = new Set(g);
  let tp = 0;
  for (const x of pSet) if (gSet.has(x)) tp += 1;
  const precision = pSet.size === 0 ? (gSet.size === 0 ? 1 : 0) : tp / pSet.size;
  const recall = gSet.size === 0 ? (pSet.size === 0 ? 1 : 0) : tp / gSet.size;
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  const union = new Set([...pSet, ...gSet]).size;
  const accuracy = union === 0 ? 1 : tp / union;
  return { precision, recall, f1, accuracy, truePositives: tp, predictedSize: pSet.size, goldSize: gSet.size };
}

export function levenshtein(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') throw new TypeError('levenshtein inputs must be strings');
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[n];
}

export function normalizedLevenshtein(predicted, gold) {
  const p = normalizeTaskList(predicted);
  const g = normalizeTaskList(gold);
  const a = p.join('\u0001');
  const b = g.join('\u0001');
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return levenshtein(a, b) / maxLen;
}

export function scorePlanning(predicted, gold) {
  const metrics = setMetrics(predicted, gold);
  const nld = normalizedLevenshtein(predicted, gold);
  return { ...metrics, normalizedLevenshteinDistance: nld };
}

// ---------- 纯逻辑：候选排序加权命中 ----------

export function scoreRankedCandidates(predicted, gold, options = {}) {
  const primaryWeight = options.primaryWeight === undefined ? 2 : options.primaryWeight;
  const secondaryWeight = options.secondaryWeight === undefined ? 1 : options.secondaryWeight;
  if (typeof primaryWeight !== 'number' || primaryWeight < 0) throw new TypeError('primaryWeight must be a non-negative number');
  if (typeof secondaryWeight !== 'number' || secondaryWeight < 0) throw new TypeError('secondaryWeight must be a non-negative number');
  if (!Array.isArray(predicted)) throw new TypeError('predicted must be an array');
  if (!Array.isArray(gold)) throw new TypeError('gold must be an array');
  const norm = (arr, label) => arr.map((x) => {
    if (typeof x !== 'string' || x.trim().length === 0) throw new TypeError(label + ' entries must be non-empty strings');
    return x.trim();
  });
  const p = norm(predicted, 'predicted');
  const g = norm(gold, 'gold');
  const goldPrimary = g[0];
  const goldSecondary = g[1];
  const predPrimary = p[0];
  const predSecondary = p[1];
  let score = 0;
  if (predPrimary !== undefined && predPrimary === goldPrimary) score += primaryWeight;
  if (predSecondary !== undefined && predSecondary === goldSecondary) score += secondaryWeight;
  const maxScore = (goldPrimary !== undefined ? primaryWeight : 0) + (goldSecondary !== undefined ? secondaryWeight : 0);
  return { score, maxScore, normalized: maxScore === 0 ? 0 : score / maxScore };
}

// ---------- 纯逻辑：多专家盲评量表聚合 ----------

export const QA_DIMENSIONS = Object.freeze(['accuracy', 'reasoningAndAction', 'completeness', 'conciseness']);

export function aggregateExpertRatings(ratings, options = {}) {
  const min = options.min === undefined ? 1 : options.min;
  const max = options.max === undefined ? 5 : options.max;
  if (!Array.isArray(ratings) || ratings.length === 0) throw new TypeError('ratings must be a non-empty array');
  const perDim = {};
  for (const dim of QA_DIMENSIONS) perDim[dim] = [];
  for (const r of ratings) {
    if (r === null || typeof r !== 'object') throw new TypeError('each rating must be an object');
    for (const dim of QA_DIMENSIONS) {
      const v = r[dim];
      if (typeof v !== 'number' || Number.isNaN(v)) throw new TypeError('rating ' + dim + ' must be a number');
      if (v < min || v > max) throw new RangeError('rating ' + dim + ' out of range [' + min + ',' + max + ']');
      perDim[dim].push(v);
    }
  }
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const sd = (xs) => {
    if (xs.length < 2) return 0;
    const m = mean(xs);
    const v = xs.reduce((s, x) => s + (x - m) * (x - m), 0) / (xs.length - 1);
    return Math.sqrt(v);
  };
  const summary = {};
  for (const dim of QA_DIMENSIONS) {
    summary[dim] = { mean: mean(perDim[dim]), sd: sd(perDim[dim]), n: perDim[dim].length };
  }
  const overallMean = mean(QA_DIMENSIONS.map((d) => summary[d].mean));
  return { dimensions: summary, overallMean, expertCount: ratings.length };
}

// ---------- 插件本体 ----------

export const name = NAME;
export const inject = [];

export function apply(ctx, config = {}) {
  const primaryWeight = config.primaryWeight === undefined ? 2 : config.primaryWeight;
  const secondaryWeight = config.secondaryWeight === undefined ? 1 : config.secondaryWeight;
  const ratingMin = config.ratingMin === undefined ? 1 : config.ratingMin;
  const ratingMax = config.ratingMax === undefined ? 5 : config.ratingMax;

  const records = new Map(); // sessionId -> { planning: [], ranked: [], qa: [] }
  const eventLog = [];

  function bucket(sessionId) {
    let b = records.get(sessionId);
    if (!b) {
      b = { planning: [], ranked: [], qa: [] };
      records.set(sessionId, b);
    }
    return b;
  }

  const service = {
    recordPlanning(sessionId, predicted, gold) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId required');
      const result = scorePlanning(predicted, gold);
      bucket(sessionId).planning.push(result);
      return result;
    },
    recordRanked(sessionId, predicted, gold) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId required');
      const result = scoreRankedCandidates(predicted, gold, { primaryWeight, secondaryWeight });
      bucket(sessionId).ranked.push(result);
      return result;
    },
    recordQa(sessionId, ratings) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('sessionId required');
      const result = aggregateExpertRatings(ratings, { min: ratingMin, max: ratingMax });
      bucket(sessionId).qa.push(result);
      return result;
    },
    summary(sessionId) {
      const b = records.get(sessionId);
      if (!b) return { planning: [], ranked: [], qa: [], counts: { planning: 0, ranked: 0, qa: 0 } };
      return {
        planning: b.planning.slice(),
        ranked: b.ranked.slice(),
        qa: b.qa.slice(),
        counts: { planning: b.planning.length, ranked: b.ranked.length, qa: b.qa.length },
      };
    },
    sessions() {
      return Array.from(records.keys());
    },
    events() {
      return eventLog.slice();
    },
  };

  ctx.provide(PREFIX + 'Service', service);

  if (typeof ctx.on === 'function') {
    // 全局观察：Entry 上下文可能被宿主按 scope 标签隔离，普通订阅会漏掉
    // 其他 scope 中真实 Session 发出的事件；global 只放宽路由过滤，不改变事件来源。
    ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session && session.id ? session.id : (session && session.sessionId ? session.sessionId : undefined);
        if (typeof sessionId !== 'string') return;
        if (!event || typeof event !== 'object') return;
        const type = event.type;
        if (type === 'step/start' || type === 'step/end' || type === 'turn/start' || type === 'turn/end') {
          eventLog.push({ sessionId, type, seq: event.seq });
          if (eventLog.length > 1000) eventLog.shift();
        }
      } catch (_e) {
        // 观察者不得影响原生事件流
      }
    }, { global: true });
  }

  return service;
}
