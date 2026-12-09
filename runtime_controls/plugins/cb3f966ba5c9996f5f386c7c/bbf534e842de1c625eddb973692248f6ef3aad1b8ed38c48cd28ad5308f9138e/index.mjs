// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hypoevolve-orchestrator';
export const inject = ['agents'];

const PREFIX = 'hypoevolveOrchestrator';

// ---------- 纯逻辑：随机数 ----------

export function createSeededRng(seed) {
  if (!Number.isInteger(seed)) throw new TypeError('seed must be an integer');
  let s = seed >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return function rng() {
    // xorshift32
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

function assertRng(rng) {
  if (typeof rng !== 'function') throw new TypeError('rng must be a function');
}

function randInt(rng, n) {
  if (!Number.isInteger(n) || n <= 0) throw new RangeError('n must be a positive integer');
  const v = Math.floor(rng() * n);
  return v >= n ? n - 1 : v < 0 ? 0 : v;
}

// ---------- 纯逻辑：Bradley-Terry 拟合 ----------
// 输入：ids（候选 ID 数组）、comparisons（[{a,b,outcome}]，outcome ∈ 'a'|'b'|'tie'）
// 输出：{ strengths: Map<id, number>, fitness: Map<id, number> }
// 使用 MM (minorization-maximization) 迭代拟合 Bradley-Terry 强度。
// 初始拟合：把 log 强度线性映射到均值 50、跨度 60（论文 3.2 节）。
// 后续拟合：保留上一轮乘数 a，只调整偏移 b 使存活候选与上一轮分数对齐。

export function bradleyTerryFit(ids, comparisons, options = {}) {
  if (!Array.isArray(ids) || ids.length === 0) throw new TypeError('ids must be a non-empty array');
  if (!Array.isArray(comparisons)) throw new TypeError('comparisons must be an array');
  const { iterations = 200, tolerance = 1e-10, anchor = null } = options;
  const n = ids.length;
  const index = new Map();
  ids.forEach((id, i) => {
    if (index.has(id)) throw new Error('duplicate id: ' + String(id));
    index.set(id, i);
  });

  const wins = new Array(n).fill(0);
  const games = new Array(n).fill(0);
  for (const c of comparisons) {
    if (!c || typeof c !== 'object') throw new TypeError('comparison must be an object');
    const ia = index.get(c.a);
    const ib = index.get(c.b);
    if (ia === undefined || ib === undefined) throw new Error('comparison references unknown id');
    if (ia === ib) throw new Error('comparison must reference two distinct ids');
    if (c.outcome !== 'a' && c.outcome !== 'b' && c.outcome !== 'tie') {
      throw new Error('invalid outcome: ' + String(c.outcome));
    }
    games[ia] += 1; games[ib] += 1;
    if (c.outcome === 'a') wins[ia] += 1;
    else if (c.outcome === 'b') wins[ib] += 1;
    else { wins[ia] += 0.5; wins[ib] += 0.5; }
  }

  // 无比较时退化为均匀强度
  const totalGames = games.reduce((s, g) => s + g, 0);
  let pi = new Array(n).fill(1);
  if (totalGames > 0) {
    for (let it = 0; it < iterations; it++) {
      const next = new Array(n).fill(0);
      let maxDelta = 0;
      for (let i = 0; i < n; i++) {
        if (games[i] === 0) { next[i] = pi[i]; continue; }
        let denom = 0;
        for (let j = 0; j < n; j++) {
          if (i === j) continue;
          const pairGames = countPairGames(comparisons, ids[i], ids[j]);
          if (pairGames === 0) continue;
          denom += pairGames / (pi[i] + pi[j]);
        }
        next[i] = denom > 0 ? wins[i] / denom : pi[i];
      }
      // 归一化，避免数值漂移
      const mean = next.reduce((s, v) => s + v, 0) / n;
      if (mean > 0) for (let i = 0; i < n; i++) next[i] /= mean;
      for (let i = 0; i < n; i++) maxDelta = Math.max(maxDelta, Math.abs(next[i] - pi[i]));
      pi = next;
      if (maxDelta < tolerance) break;
    }
  }

  const logPi = pi.map((v) => Math.log(Math.max(v, 1e-12)));
  const strengths = new Map();
  ids.forEach((id, i) => strengths.set(id, pi[i]));

  // 线性映射到适应度分数
  let a;
  let b;
  if (anchor && typeof anchor.a === 'number' && Number.isFinite(anchor.a)) {
    a = anchor.a;
    // 用存活候选的上一轮分数对齐偏移
    const prev = anchor.previousFitness;
    if (prev instanceof Map && prev.size > 0) {
      let sumDiff = 0;
      let count = 0;
      for (const id of ids) {
        if (!prev.has(id)) continue;
        sumDiff += prev.get(id) - a * Math.log(Math.max(strengths.get(id), 1e-12));
        count += 1;
      }
      b = count > 0 ? sumDiff / count : 0;
    } else {
      b = 0;
    }
  } else {
    // 初始拟合：均值 50，跨度 60
    const meanLog = logPi.reduce((s, v) => s + v, 0) / n;
    const minLog = Math.min(...logPi);
    const maxLog = Math.max(...logPi);
    const spread = maxLog - minLog;
    a = spread > 1e-12 ? 60 / spread : 0;
    b = 50 - a * meanLog;
  }

  const fitness = new Map();
  ids.forEach((id, i) => fitness.set(id, a * logPi[i] + b));
  return { strengths, fitness, multiplier: a, offset: b };
}

function countPairGames(comparisons, a, b) {
  let c = 0;
  for (const cmp of comparisons) {
    if ((cmp.a === a && cmp.b === b) || (cmp.a === b && cmp.b === a)) c += 1;
  }
  return c;
}

// ---------- 纯逻辑：锦标赛选择 ----------
// 从 population（[{id, fitness}]）中均匀采样 size 个不同候选，返回适应度最高者。

export function tournamentSelect(population, size, rng) {
  if (!Array.isArray(population) || population.length === 0) throw new TypeError('population must be non-empty');
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  if (size > population.length) throw new RangeError('size cannot exceed population length');
  assertRng(rng);
  const pool = population.slice();
  const picked = [];
  for (let k = 0; k < size; k++) {
    const idx = randInt(rng, pool.length);
    picked.push(pool[idx]);
    pool.splice(idx, 1);
  }
  let best = picked[0];
  for (const c of picked) {
    if (c.fitness > best.fitness) best = c;
  }
  return best;
}

// ---------- 纯逻辑：Top-μ 截断 ----------

export function topMu(pool, mu) {
  if (!Array.isArray(pool)) throw new TypeError('pool must be an array');
  if (!Number.isInteger(mu) || mu < 1) throw new RangeError('mu must be a positive integer');
  const sorted = pool.slice().sort((x, y) => {
    if (y.fitness !== x.fitness) return y.fitness - x.fitness;
    return String(x.id) < String(y.id) ? -1 : String(x.id) > String(y.id) ? 1 : 0;
  });
  return sorted.slice(0, mu);
}

// ---------- 纯逻辑：单代搜索 ----------
// 输入：
//   population: [{id, fitness, ...}] 上一代种群
//   lambda: 后代数量
//   pc, pm: 交叉/变异概率
//   operators: { crossover(parentA, parentB, rng) -> candidate|null, mutation(parent, rng) -> candidate|null }
//   score: (pool) -> Map<id, fitness> 或 {fitness: Map}
//   rng
// 输出：{ offspring, pool, fitness, nextPopulation, best }

export function runGeneration(population, lambda, pc, pm, operators, score, rng, options = {}) {
  if (!Array.isArray(population) || population.length === 0) throw new TypeError('population must be non-empty');
  if (!Number.isInteger(lambda) || lambda < 1) throw new RangeError('lambda must be a positive integer');
  if (typeof pc !== 'number' || pc < 0 || pc > 1) throw new RangeError('pc must be in [0,1]');
  if (typeof pm !== 'number' || pm < 0 || pm > 1) throw new RangeError('pm must be in [0,1]');
  if (!operators || typeof operators.crossover !== 'function' || typeof operators.mutation !== 'function') {
    throw new TypeError('operators must provide crossover and mutation functions');
  }
  if (typeof score !== 'function') throw new TypeError('score must be a function');
  assertRng(rng);
  const mu = options.mu ?? population.length;
  const generation = options.generation ?? 0;

  const offspring = [];
  let guard = 0;
  while (offspring.length < lambda) {
    guard += 1;
    if (guard > lambda * 1000) throw new Error('offspring generation did not converge');
    const p1 = tournamentSelect(population, 2, rng);
    let candidate = null;
    let crossed = false;
    let operator = 'carryover';
    if (rng() < pc) {
      let p2 = tournamentSelect(population, 2, rng);
      let tries = 0;
      while (p2.id === p1.id && tries < 1000) {
        p2 = tournamentSelect(population, 2, rng);
        tries += 1;
      }
      if (p2.id !== p1.id) {
        const out = operators.crossover(p1, p2, rng);
        if (out) {
          candidate = out;
          crossed = true;
          operator = out.operator === 'inspiration' ? 'inspiration' : 'combination';
        }
      }
    }
    if (!crossed || rng() < pm) {
      const base = candidate ?? p1;
      const out = operators.mutation(base, rng);
      if (out) {
        candidate = out;
        operator = out.operator === 'drug-substitution' ? 'drug-substitution' : 'out-of-box';
      } else if (!crossed) {
        candidate = null;
      }
    }
    if (!candidate) {
      // 空算子返回：回退为父代副本
      candidate = { ...p1, id: randomUUID(), parents: [p1.id], operator: 'carryover', generation };
    } else {
      candidate = {
        ...candidate,
        id: candidate.id ?? randomUUID(),
        parents: candidate.parents ?? [p1.id],
        operator: candidate.operator ?? operator,
        generation,
      };
    }
    offspring.push(candidate);
  }

  const pool = [...population, ...offspring];
  const scored = score(pool);
  const fitnessMap = scored instanceof Map ? scored : scored.fitness;
  if (!(fitnessMap instanceof Map)) throw new TypeError('score must return a Map or {fitness: Map}');
  const scoredPool = pool.map((c) => ({ ...c, fitness: fitnessMap.get(c.id) }));
  for (const c of scoredPool) {
    if (typeof c.fitness !== 'number' || !Number.isFinite(c.fitness)) {
      throw new Error('missing fitness for candidate ' + String(c.id));
    }
  }
  const nextPopulation = topMu(scoredPool, mu);
  const best = nextPopulation[0];
  return { offspring, pool: scoredPool, fitness: fitnessMap, nextPopulation, best };
}

// ---------- 纯逻辑：完整搜索 ----------

export async function runSearch(config) {
  const {
    goal,
    mu = 6,
    lambda = 6,
    generations = 3,
    pc = 0.6,
    pm = 0.15,
    rng = Math.random,
    initialize,
    operators,
    score,
  } = config || {};
  if (typeof goal !== 'string' || goal.length === 0) throw new TypeError('goal must be a non-empty string');
  if (!Number.isInteger(mu) || mu < 1) throw new RangeError('mu must be a positive integer');
  if (!Number.isInteger(lambda) || lambda < 1) throw new RangeError('lambda must be a positive integer');
  if (!Number.isInteger(generations) || generations < 0) throw new RangeError('generations must be a non-negative integer');
  if (typeof initialize !== 'function') throw new TypeError('initialize must be a function');
  if (typeof score !== 'function') throw new TypeError('score must be a function');
  assertRng(rng);

  const initial = await initialize(goal, mu, rng);
  if (!Array.isArray(initial) || initial.length === 0) throw new Error('initialize must return a non-empty array');
  const p0 = initial.slice(0, mu).map((c, i) => ({
    ...c,
    id: c.id ?? randomUUID(),
    generation: 0,
    parents: c.parents ?? [],
    operator: c.operator ?? 'initial',
  }));

  const initialScored = score(p0);
  const initialFitness = initialScored instanceof Map ? initialScored : initialScored.fitness;
  if (!(initialFitness instanceof Map)) throw new TypeError('score must return a Map or {fitness: Map}');
  let population = p0.map((c) => ({ ...c, fitness: initialFitness.get(c.id) }));
  for (const c of population) {
    if (typeof c.fitness !== 'number' || !Number.isFinite(c.fitness)) {
      throw new Error('missing fitness for candidate ' + String(c.id));
    }
  }
  population = topMu(population, mu);

  const history = [{ generation: 0, population: population.map((c) => ({ ...c })) }];

  for (let t = 1; t <= generations; t++) {
    const result = runGeneration(population, lambda, pc, pm, operators, score, rng, { mu, generation: t });
    population = result.nextPopulation;
    history.push({ generation: t, population: population.map((c) => ({ ...c })) });
  }

  const best = population[0];
  return { best, population, history };
}

// ---------- 插件装配 ----------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const defaults = {
    mu: 6,
    lambda: 6,
    generations: 3,
    pc: 0.6,
    pm: 0.15,
    ...config,
  };

  const service = {
    name: PREFIX,
    defaults: { ...defaults },
    createSeededRng,
    bradleyTerryFit,
    tournamentSelect,
    topMu,
    runGeneration,
    async search(options = {}) {
      return runSearch({ ...defaults, ...options });
    },
  };

  ctx.provide(PREFIX, service);

  if (ctx.effect) {
    ctx.effect(() => () => {
      // 无外部资源需要释放；保留 effect 以便宿主生命周期管理
    });
  }

  return service;
}
