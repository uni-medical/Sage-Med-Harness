// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'robin-stage-pipeline';
export const inject = ['systemPrompt'];

const PREFIX = 'robinStagePipeline';

export const STAGES = [
  'disease',
  'questions',
  'crow_review',
  'mechanisms',
  'assay_reports',
  'assay_ranking',
  'candidates',
  'falcon_reports',
  'candidate_ranking',
  'await_experiment',
  'finch_analysis',
  'insights',
];

const NEXT = {
  disease: 'questions',
  questions: 'crow_review',
  crow_review: 'mechanisms',
  mechanisms: 'assay_reports',
  assay_reports: 'assay_ranking',
  assay_ranking: 'candidates',
  candidates: 'falcon_reports',
  falcon_reports: 'candidate_ranking',
  candidate_ranking: 'await_experiment',
  await_experiment: 'finch_analysis',
  finch_analysis: 'insights',
  insights: 'questions',
};

const ROUND_ROBIN_LIMIT = 25;
const DEFAULT_MAX_COMPARISONS = 300;
const DEFAULT_MAX_ROUNDS = 5;
const BTL_ITERATIONS = 500;
const BTL_TOLERANCE = 1e-10;

// 轮询回绕：只有 insights -> questions 才进入下一轮。
// disease -> questions 是首轮内部推进，不改变轮次。
function isRoundWrap(from, to) {
  return from === 'insights' && to === 'questions';
}

export function createPipeline(config = {}) {
  const maxRounds = normalizePositiveInt(config.maxRounds, DEFAULT_MAX_ROUNDS, 'maxRounds');
  const maxComparisons = normalizePositiveInt(
    config.maxComparisons,
    DEFAULT_MAX_COMPARISONS,
    'maxComparisons',
  );

  let stage = 'disease';
  let round = 1;
  let finished = false;
  const history = [];

  function snapshot() {
    return {
      stage,
      round,
      finished,
      nextStage: finished ? null : NEXT[stage],
      history: history.map((h) => ({ ...h })),
    };
  }

  function step(payload) {
    const from = stage;
    const to = NEXT[from];
    if (!to) {
      throw new Error(`${PREFIX}: no transition from stage ${from}`);
    }
    if (isRoundWrap(from, to)) {
      if (round >= maxRounds) {
        finished = true;
        history.push({ from, to: null, round, payload: payload ?? null, finished: true });
        return snapshot();
      }
      round += 1;
    }
    stage = to;
    history.push({ from, to, round, payload: payload ?? null, finished: false });
    return snapshot();
  }

  // payload.wrap === true 表示“补完本轮剩余阶段后回绕”：
  // 逐条记录本轮剩余轨迹，停在下一轮 questions（达到 maxRounds 时进入完成态）。
  // 其他 payload（或省略）仍是一次一阶的严格推进。
  function advance(payload) {
    if (finished) {
      throw new Error(`${PREFIX}: pipeline already finished`);
    }
    const wrap = payload !== null && typeof payload === 'object' && payload.wrap === true;
    let snap = step(payload);
    if (!wrap) {
      return snap;
    }
    while (!snap.finished && snap.stage !== 'questions') {
      snap = step(payload);
    }
    return snap;
  }

  function finish(reason) {
    if (finished) {
      throw new Error(`${PREFIX}: pipeline already finished`);
    }
    finished = true;
    history.push({ from: stage, to: null, round, payload: reason ?? null, finished: true });
    return snapshot();
  }

  function reset() {
    stage = 'disease';
    round = 1;
    finished = false;
    history.length = 0;
    return snapshot();
  }

  return {
    get stage() {
      return stage;
    },
    get round() {
      return round;
    },
    get finished() {
      return finished;
    },
    get maxRounds() {
      return maxRounds;
    },
    get maxComparisons() {
      return maxComparisons;
    },
    snapshot,
    advance,
    finish,
    reset,
  };
}

function normalizePositiveInt(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new Error(`${PREFIX}: ${label} must be a positive integer`);
  }
  return value;
}

function normalizeIds(ids) {
  if (!Array.isArray(ids)) {
    throw new Error(`${PREFIX}: ids must be an array`);
  }
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`${PREFIX}: every id must be a non-empty string`);
    }
    if (seen.has(id)) {
      throw new Error(`${PREFIX}: duplicate id ${id}`);
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function seededOrder(ids, seed) {
  const sorted = [...ids].sort();
  const digest = createHash('sha256').update(`${seed}\u0000${sorted.join('\u0000')}`).digest();
  const keyed = sorted.map((id, index) => ({
    id,
    key: createHash('sha256').update(digest).update(`${index}\u0000${id}`).digest('hex'),
  }));
  keyed.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return keyed.map((k) => k.id);
}

export function buildPairings(ids, options = {}) {
  const list = normalizeIds(ids);
  const maxComparisons = normalizePositiveInt(
    options.maxComparisons,
    DEFAULT_MAX_COMPARISONS,
    'maxComparisons',
  );
  const seed = typeof options.seed === 'string' ? options.seed : 'robin-btl';

  if (list.length < 2) return [];

  if (list.length <= ROUND_ROBIN_LIMIT) {
    const pairs = [];
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        pairs.push([list[i], list[j]]);
      }
    }
    return pairs;
  }

  const order = seededOrder(list, seed);
  const pairs = [];
  const used = new Set();
  outer: for (let i = 0; i < order.length; i += 1) {
    for (let j = i + 1; j < order.length; j += 1) {
      const key = pairKey(order[i], order[j]);
      if (used.has(key)) continue;
      used.add(key);
      pairs.push([order[i], order[j]]);
      if (pairs.length >= maxComparisons) break outer;
    }
  }
  return pairs;
}

export function rankBTL(ids, comparisons, options = {}) {
  const list = normalizeIds(ids);
  if (!Array.isArray(comparisons)) {
    throw new Error(`${PREFIX}: comparisons must be an array`);
  }
  const known = new Set(list);
  const wins = new Map(list.map((id) => [id, 0]));
  const games = new Map(list.map((id) => [id, 0]));

  for (const cmp of comparisons) {
    if (!cmp || typeof cmp !== 'object') {
      throw new Error(`${PREFIX}: each comparison must be an object`);
    }
    const { a, b, winner } = cmp;
    if (!known.has(a) || !known.has(b)) {
      throw new Error(`${PREFIX}: comparison references unknown id`);
    }
    if (a === b) {
      throw new Error(`${PREFIX}: comparison must reference two distinct ids`);
    }
    if (winner !== a && winner !== b && winner !== 'tie') {
      throw new Error(`${PREFIX}: winner must be one of the compared ids or 'tie'`);
    }
    games.set(a, games.get(a) + 1);
    games.set(b, games.get(b) + 1);
    if (winner === 'tie') {
      wins.set(a, wins.get(a) + 0.5);
      wins.set(b, wins.get(b) + 0.5);
    } else {
      wins.set(winner, wins.get(winner) + 1);
    }
  }

  const strength = new Map(list.map((id) => [id, 1]));
  const iterations = normalizePositiveInt(options.iterations, BTL_ITERATIONS, 'iterations');

  for (let iter = 0; iter < iterations; iter += 1) {
    let maxDelta = 0;
    const next = new Map();
    for (const id of list) {
      const w = wins.get(id);
      if (w === 0) {
        next.set(id, 0);
        continue;
      }
      let denom = 0;
      for (const other of list) {
        if (other === id) continue;
        const n = countPairGames(comparisons, id, other);
        if (n === 0) continue;
        denom += n / (strength.get(id) + strength.get(other));
      }
      const value = denom > 0 ? w / denom : strength.get(id);
      next.set(id, value);
    }
    const scale = Math.max(...[...next.values()].filter((v) => v > 0), 1);
    for (const id of list) {
      const normalized = next.get(id) / scale;
      maxDelta = Math.max(maxDelta, Math.abs(normalized - strength.get(id)));
      strength.set(id, normalized);
    }
    if (maxDelta < BTL_TOLERANCE) break;
  }

  const ranked = list
    .map((id) => ({
      id,
      strength: strength.get(id),
      wins: wins.get(id),
      games: games.get(id),
    }))
    .sort((x, y) => {
      if (y.strength !== x.strength) return y.strength - x.strength;
      if (y.wins !== x.wins) return y.wins - x.wins;
      return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
    });

  return ranked.map((entry, index) => ({ ...entry, rank: index + 1 }));
}

function countPairGames(comparisons, a, b) {
  let n = 0;
  for (const cmp of comparisons) {
    if ((cmp.a === a && cmp.b === b) || (cmp.a === b && cmp.b === a)) n += 1;
  }
  return n;
}

export function stageContextText(snap, maxRounds) {
  const index = STAGES.indexOf(snap.stage);
  const pending = snap.finished
    ? 'none'
    : index >= 0
      ? STAGES.slice(index + 1).join(' -> ')
      : STAGES.join(' -> ');
  return [
    `Discovery pipeline stage: ${snap.stage}`,
    `Round: ${snap.round} of ${maxRounds}`,
    `Finished: ${snap.finished ? 'yes' : 'no'}`,
    `Pending stages: ${pending.length > 0 ? pending : 'none'}`,
  ].join('\n');
}

export function apply(ctx, config = {}) {
  const pipeline = createPipeline(config);

  const service = {
    stages: [...STAGES],
    snapshot: () => pipeline.snapshot(),
    advance: (payload) => pipeline.advance(payload),
    finish: (reason) => pipeline.finish(reason),
    reset: () => pipeline.reset(),
    buildPairings: (ids, options) => buildPairings(ids, options),
    rankBTL: (ids, comparisons, options) => rankBTL(ids, comparisons, options),
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}StageContext`,
      order: 900,
      text: () => stageContextText(pipeline.snapshot(), pipeline.maxRounds),
    });
  }

  return service;
}