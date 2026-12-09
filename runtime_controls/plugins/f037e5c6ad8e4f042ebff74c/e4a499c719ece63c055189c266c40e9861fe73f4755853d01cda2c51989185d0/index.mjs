// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'mh-eval-feedback';
export const inject = [];

const PREFIX = 'mhEvalFeedback';
const ENVIRONMENTS = ['MedTool', 'MedMemory', 'MedPlanning', 'MedWeb'];

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function assertFiniteNumber(v, label) {
  if (!isFiniteNumber(v)) throw new TypeError(`${label} must be a finite number`);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertUnitInterval(v, label) {
  assertFiniteNumber(v, label);
  if (v < 0 || v > 1) throw new RangeError(`${label} must be in [0,1]`);
}

function mean(xs) {
  if (xs.length === 0) return null;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function populationVariance(xs) {
  if (xs.length === 0) return null;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return s / xs.length;
}

// Deterministic 32-bit PRNG (mulberry32) so bootstrap is reproducible.
function makeRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(sorted, q) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Balanced model x harness x seed decomposition of per-cell mean outcomes.
 * cells: [{model, harness, seed, value}] with every (model,harness,seed) present exactly once.
 *
 * options.runs: optional raw episode scores [{model, harness, score}]. When supplied, the run
 * (residual) sum of squares pools the within-(model,harness) variation over all executed runs,
 * so replicate variation from tasks and seeds is not averaged away before decomposition. Without
 * it, run variation is taken across the distinct seed cells, which is zero when seeds are collapsed.
 *
 * Returns {grandMean, ss:{model,harness,interaction,run,total}, shares:{...}, hv, mv, hvOverMv, counts}.
 */
export function decomposeVariance(cells, options = {}) {
  if (!Array.isArray(cells) || cells.length === 0) throw new TypeError('cells must be a non-empty array');
  const seen = new Set();
  const models = new Set();
  const harnesses = new Set();
  const seeds = new Set();
  for (const c of cells) {
    if (!c || typeof c !== 'object') throw new TypeError('each cell must be an object');
    assertNonEmptyString(c.model, 'cell.model');
    assertNonEmptyString(c.harness, 'cell.harness');
    assertNonEmptyString(String(c.seed), 'cell.seed');
    assertUnitInterval(c.value, 'cell.value');
    const key = `${c.model}\u0000${c.harness}\u0000${c.seed}`;
    if (seen.has(key)) throw new Error(`duplicate cell for ${key}`);
    seen.add(key);
    models.add(c.model);
    harnesses.add(c.harness);
    seeds.add(String(c.seed));
  }
  const M = models.size;
  const H = harnesses.size;
  const S = seeds.size;
  if (cells.length !== M * H * S) {
    throw new Error(`design is not balanced: ${cells.length} cells for ${M}x${H}x${S}`);
  }
  const N = M * H * S;
  let total = 0;
  for (const c of cells) total += c.value;
  const grandMean = total / N;

  const byModel = new Map();
  const byHarness = new Map();
  const byCell = new Map();
  for (const c of cells) {
    const mk = c.model;
    const hk = c.harness;
    const ck = `${mk}\u0000${hk}`;
    if (!byModel.has(mk)) byModel.set(mk, []);
    byModel.get(mk).push(c.value);
    if (!byHarness.has(hk)) byHarness.set(hk, []);
    byHarness.get(hk).push(c.value);
    if (!byCell.has(ck)) byCell.set(ck, []);
    byCell.get(ck).push(c.value);
  }

  let ssModel = 0;
  for (const [, vals] of byModel) {
    const a = mean(vals) - grandMean;
    ssModel += a * a;
  }
  ssModel *= H * S;

  let ssHarness = 0;
  for (const [, vals] of byHarness) {
    const b = mean(vals) - grandMean;
    ssHarness += b * b;
  }
  ssHarness *= M * S;

  let ssInteraction = 0;
  for (const [ck, vals] of byCell) {
    const [mk, hk] = ck.split('\u0000');
    const cellMean = mean(vals);
    const modelMean = mean(byModel.get(mk));
    const harnessMean = mean(byHarness.get(hk));
    const g = cellMean - modelMean - harnessMean + grandMean;
    ssInteraction += g * g;
  }
  ssInteraction *= S;

  let ssRun = 0;
  const runs = options.runs;
  if (runs !== undefined) {
    if (!Array.isArray(runs) || runs.length === 0) throw new TypeError('runs must be a non-empty array');
    const runGroups = new Map();
    for (const r of runs) {
      if (!r || typeof r !== 'object') throw new TypeError('each run must be an object');
      assertNonEmptyString(r.model, 'run.model');
      assertNonEmptyString(r.harness, 'run.harness');
      assertUnitInterval(r.score, 'run.score');
      const rk = `${r.model}\u0000${r.harness}`;
      if (!runGroups.has(rk)) runGroups.set(rk, []);
      runGroups.get(rk).push(r.score);
    }
    for (const [, vals] of runGroups) {
      const runMean = mean(vals);
      for (const v of vals) {
        const e = v - runMean;
        ssRun += e * e;
      }
    }
  } else {
    for (const c of cells) {
      const ck = `${c.model}\u0000${c.harness}`;
      const cellMean = mean(byCell.get(ck));
      const e = c.value - cellMean;
      ssRun += e * e;
    }
  }

  const ssTotal = ssModel + ssHarness + ssInteraction + ssRun;
  const shares = ssTotal > 0
    ? {
        model: ssModel / ssTotal,
        harness: ssHarness / ssTotal,
        interaction: ssInteraction / ssTotal,
        run: ssRun / ssTotal,
      }
    : { model: null, harness: null, interaction: null, run: null };

  const hv = (ssHarness + ssInteraction) / N;
  const mv = (ssModel + ssInteraction) / N;
  const hvOverMv = mv > 0 ? hv / mv : null;

  return {
    grandMean,
    ss: { model: ssModel, harness: ssHarness, interaction: ssInteraction, run: ssRun, total: ssTotal },
    shares,
    hv,
    mv,
    hvOverMv,
    counts: { models: M, harnesses: H, seeds: S, cells: N },
  };
}

/**
 * Answer rate over all episodes plus the score on matched task-seed pairs answered by every harness.
 *
 * A matched pair is scoped per model: within one model, the same task+seed must be answered by
 * every harness before it contributes. Mixing models in one pair would let a later model overwrite
 * an earlier model's score and would report the wrong number of pairs (the paper's Table 11 reports
 * n per model-environment). The returned sharedScore averages each harness over the union of the
 * model-scoped matched pairs, so every harness is scored on exactly the same pairs.
 *
 * episodes: [{model, harness, task, seed, answered:boolean, score:number}]
 */
export function answerRateAndSharedScore(episodes) {
  if (!Array.isArray(episodes) || episodes.length === 0) throw new TypeError('episodes must be a non-empty array');
  const harnesses = new Set();
  const byHarness = new Map();
  const pairMap = new Map();
  for (const e of episodes) {
    if (!e || typeof e !== 'object') throw new TypeError('each episode must be an object');
    assertNonEmptyString(e.model, 'episode.model');
    assertNonEmptyString(e.harness, 'episode.harness');
    assertNonEmptyString(e.task, 'episode.task');
    assertNonEmptyString(String(e.seed), 'episode.seed');
    if (typeof e.answered !== 'boolean') throw new TypeError('episode.answered must be boolean');
    assertUnitInterval(e.score, 'episode.score');
    harnesses.add(e.harness);
    if (!byHarness.has(e.harness)) byHarness.set(e.harness, []);
    byHarness.get(e.harness).push(e);
    const pk = `${e.model}\u0000${e.task}\u0000${e.seed}`;
    if (!pairMap.has(pk)) pairMap.set(pk, new Map());
    pairMap.get(pk).set(e.harness, e);
  }
  const answerRate = {};
  for (const [h, list] of byHarness) {
    let n = 0;
    for (const e of list) if (e.answered) n += 1;
    answerRate[h] = n / list.length;
  }
  const sharedPairs = [];
  for (const [pk, perHarness] of pairMap) {
    if (perHarness.size !== harnesses.size) continue;
    let allAnswered = true;
    for (const [, e] of perHarness) if (!e.answered) { allAnswered = false; break; }
    if (!allAnswered) continue;
    const [model, task, seed] = pk.split('\u0000');
    const scores = {};
    for (const [h, e] of perHarness) scores[h] = e.score;
    sharedPairs.push({ model, task, seed, scores });
  }
  const sharedScore = {};
  for (const h of harnesses) {
    const vals = [];
    for (const p of sharedPairs) if (p.scores[h] !== undefined) vals.push(p.scores[h]);
    sharedScore[h] = mean(vals);
  }
  return { answerRate, sharedScore, sharedPairCount: sharedPairs.length, harnesses: [...harnesses] };
}

/**
 * Aggregate process diagnostics per harness.
 * records: [{harness, selectionF1?, referenceRecall?, processCheckRate?, judge?:{toolUse,grounding,recovery}}]
 */
export function summarizeProcessDiagnostics(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const acc = new Map();
  for (const r of records) {
    if (!r || typeof r !== 'object') throw new TypeError('each record must be an object');
    assertNonEmptyString(r.harness, 'record.harness');
    if (!acc.has(r.harness)) {
      acc.set(r.harness, { selectionF1: [], referenceRecall: [], processCheckRate: [], judgeToolUse: [], judgeGrounding: [], judgeRecovery: [] });
    }
    const a = acc.get(r.harness);
    if (r.selectionF1 !== undefined) { assertUnitInterval(r.selectionF1, 'selectionF1'); a.selectionF1.push(r.selectionF1); }
    if (r.referenceRecall !== undefined) { assertUnitInterval(r.referenceRecall, 'referenceRecall'); a.referenceRecall.push(r.referenceRecall); }
    if (r.processCheckRate !== undefined) { assertUnitInterval(r.processCheckRate, 'processCheckRate'); a.processCheckRate.push(r.processCheckRate); }
    if (r.judge !== undefined) {
      if (!r.judge || typeof r.judge !== 'object') throw new TypeError('judge must be an object');
      assertUnitInterval(r.judge.toolUse, 'judge.toolUse');
      assertUnitInterval(r.judge.grounding, 'judge.grounding');
      assertUnitInterval(r.judge.recovery, 'judge.recovery');
      a.judgeToolUse.push(r.judge.toolUse);
      a.judgeGrounding.push(r.judge.grounding);
      a.judgeRecovery.push(r.judge.recovery);
    }
  }
  const out = {};
  for (const [h, a] of acc) {
    const judgeMean = (a.judgeToolUse.length + a.judgeGrounding.length + a.judgeRecovery.length) > 0
      ? mean([...a.judgeToolUse, ...a.judgeGrounding, ...a.judgeRecovery])
      : null;
    out[h] = {
      selectionF1: mean(a.selectionF1),
      referenceRecall: mean(a.referenceRecall),
      processCheckRate: mean(a.processCheckRate),
      judgeToolUse: mean(a.judgeToolUse),
      judgeGrounding: mean(a.judgeGrounding),
      judgeRecovery: mean(a.judgeRecovery),
      judgeMean,
      n: {
        selectionF1: a.selectionF1.length,
        referenceRecall: a.referenceRecall.length,
        processCheckRate: a.processCheckRate.length,
        judge: a.judgeToolUse.length,
      },
    };
  }
  return out;
}

/**
 * Paired ablation comparison: same task+seed under full and switched condition.
 * pairs: [{task, seed, full:number, switched:number}]
 * Returns per-seed mean change, task-bootstrap 95% CI, and per-seed changes.
 */
export function pairedAblation(pairs, options = {}) {
  if (!Array.isArray(pairs) || pairs.length === 0) throw new TypeError('pairs must be a non-empty array');
  const resamples = options.resamples === undefined ? 2000 : options.resamples;
  if (!Number.isInteger(resamples) || resamples < 1) throw new RangeError('resamples must be a positive integer');
  const seed = options.seed === undefined ? 42 : options.seed;
  if (!Number.isInteger(seed)) throw new RangeError('seed must be an integer');
  const byTask = new Map();
  for (const p of pairs) {
    if (!p || typeof p !== 'object') throw new TypeError('each pair must be an object');
    assertNonEmptyString(p.task, 'pair.task');
    assertNonEmptyString(String(p.seed), 'pair.seed');
    assertUnitInterval(p.full, 'pair.full');
    assertUnitInterval(p.switched, 'pair.switched');
    if (!byTask.has(p.task)) byTask.set(p.task, []);
    byTask.get(p.task).push(p.switched - p.full);
  }
  const tasks = [...byTask.keys()];
  const taskMeans = tasks.map((t) => mean(byTask.get(t)));
  const observed = mean(taskMeans);
  const rng = makeRng(seed);
  const boot = [];
  for (let i = 0; i < resamples; i += 1) {
    let s = 0;
    for (let j = 0; j < tasks.length; j += 1) {
      const idx = Math.floor(rng() * tasks.length);
      s += taskMeans[idx];
    }
    boot.push(s / tasks.length);
  }
  boot.sort((a, b) => a - b);
  const perSeed = new Map();
  for (const p of pairs) {
    const k = String(p.seed);
    if (!perSeed.has(k)) perSeed.set(k, []);
    perSeed.get(k).push(p.switched - p.full);
  }
  const perSeedChange = {};
  for (const [k, vals] of perSeed) perSeedChange[k] = mean(vals);
  return {
    taskCount: tasks.length,
    pairCount: pairs.length,
    meanChange: observed,
    ci95: [quantile(boot, 0.025), quantile(boot, 0.975)],
    perSeedChange,
    resamples,
    seed,
  };
}

/**
 * Aggregate execution evidence per condition.
 * records: [{condition, overflows?, timeouts?, rejectedCalls?, turns?, noValidSubmission?}]
 */
export function summarizeExecutionEvidence(records) {
  if (!Array.isArray(records)) throw new TypeError('records must be an array');
  const acc = new Map();
  for (const r of records) {
    if (!r || typeof r !== 'object') throw new TypeError('each record must be an object');
    assertNonEmptyString(r.condition, 'record.condition');
    if (!acc.has(r.condition)) {
      acc.set(r.condition, { episodes: 0, overflows: 0, timeouts: 0, rejectedCalls: 0, noValidSubmission: 0, turns: [] });
    }
    const a = acc.get(r.condition);
    a.episodes += 1;
    if (r.overflows !== undefined) { if (!Number.isInteger(r.overflows) || r.overflows < 0) throw new RangeError('overflows must be a non-negative integer'); a.overflows += r.overflows; }
    if (r.timeouts !== undefined) { if (!Number.isInteger(r.timeouts) || r.timeouts < 0) throw new RangeError('timeouts must be a non-negative integer'); a.timeouts += r.timeouts; }
    if (r.rejectedCalls !== undefined) { if (!Number.isInteger(r.rejectedCalls) || r.rejectedCalls < 0) throw new RangeError('rejectedCalls must be a non-negative integer'); a.rejectedCalls += r.rejectedCalls; }
    if (r.noValidSubmission !== undefined) { if (!Number.isInteger(r.noValidSubmission) || r.noValidSubmission < 0) throw new RangeError('noValidSubmission must be a non-negative integer'); a.noValidSubmission += r.noValidSubmission; }
    if (r.turns !== undefined) { if (!Number.isInteger(r.turns) || r.turns < 0) throw new RangeError('turns must be a non-negative integer'); a.turns.push(r.turns); }
  }
  const out = {};
  for (const [c, a] of acc) {
    const sortedTurns = [...a.turns].sort((x, y) => x - y);
    out[c] = {
      episodes: a.episodes,
      overflows: a.overflows,
      timeouts: a.timeouts,
      rejectedCalls: a.rejectedCalls,
      noValidSubmission: a.noValidSubmission,
      medianTurns: sortedTurns.length === 0 ? null : quantile(sortedTurns, 0.5),
    };
  }
  return out;
}

/**
 * Build a per-environment report from raw episode records.
 * episodes: [{environment, model, harness, seed, task, score, answered, process?, evidence?}]
 */
export function buildEnvironmentReport(episodes) {
  if (!Array.isArray(episodes) || episodes.length === 0) throw new TypeError('episodes must be a non-empty array');
  const byEnv = new Map();
  for (const e of episodes) {
    if (!e || typeof e !== 'object') throw new TypeError('each episode must be an object');
    assertNonEmptyString(e.environment, 'episode.environment');
    if (!byEnv.has(e.environment)) byEnv.set(e.environment, []);
    byEnv.get(e.environment).push(e);
  }
  const report = {};
  for (const [env, list] of byEnv) {
    const cellMap = new Map();
    for (const e of list) {
      assertNonEmptyString(e.model, 'episode.model');
      assertNonEmptyString(e.harness, 'episode.harness');
      assertNonEmptyString(String(e.seed), 'episode.seed');
      assertUnitInterval(e.score, 'episode.score');
      const k = `${e.model}\u0000${e.harness}\u0000${e.seed}`;
      if (!cellMap.has(k)) cellMap.set(k, []);
      cellMap.get(k).push(e.score);
    }
    const cells = [];
    for (const [k, vals] of cellMap) {
      const [model, harness, seed] = k.split('\u0000');
      cells.push({ model, harness, seed, value: mean(vals) });
    }
    let decomposition = null;
    try {
      decomposition = decomposeVariance(cells, {
        runs: list.map((e) => ({ model: e.model, harness: e.harness, score: e.score })),
      });
    } catch (err) {
      decomposition = { error: err.message };
    }
    const answer = answerRateAndSharedScore(list.map((e) => ({
      model: e.model, harness: e.harness, task: e.task, seed: e.seed, answered: e.answered === true, score: e.score,
    })));
    const process = summarizeProcessDiagnostics(list.filter((e) => e.process).map((e) => ({ harness: e.harness, ...e.process })));
    report[env] = { decomposition, answer, process };
  }
  return report;
}

/**
 * Runtime service: records observations from real session events and exposes reports.
 */
export function createEvaluationService() {
  const episodes = [];
  const pending = new Map();
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try { fn(); } catch { /* listener errors must not break recording */ }
    }
  }

  return {
    recordEpisode(ep) {
      if (!ep || typeof ep !== 'object') throw new TypeError('episode must be an object');
      assertNonEmptyString(ep.environment, 'episode.environment');
      assertNonEmptyString(ep.model, 'episode.model');
      assertNonEmptyString(ep.harness, 'episode.harness');
      assertNonEmptyString(String(ep.seed), 'episode.seed');
      assertNonEmptyString(ep.task, 'episode.task');
      assertUnitInterval(ep.score, 'episode.score');
      episodes.push({ ...ep, answered: ep.answered === true });
      notify();
      return episodes.length;
    },
    observeSessionEvent(session, event) {
      if (!session || typeof session !== 'object') return;
      if (!event || typeof event !== 'object') return;
      const type = event.type;
      const sessionId = session.id;
      if (type === 'turn/start') {
        if (!pending.has(sessionId)) pending.set(sessionId, { turns: 0, toolCalls: 0, rejected: 0, startedAt: Date.now() });
        pending.get(sessionId).turns += 1;
      } else if (type === 'tool/call' || type === 'tool/start') {
        if (pending.has(sessionId)) pending.get(sessionId).toolCalls += 1;
      } else if (type === 'tool/error' || type === 'tool/rejected') {
        if (pending.has(sessionId)) pending.get(sessionId).rejected += 1;
      } else if (type === 'turn/end') {
        const p = pending.get(sessionId);
        if (p) {
          p.endedAt = Date.now();
          p.elapsedMs = p.endedAt - p.startedAt;
        }
      }
    },
    getSessionStats(sessionId) {
      const p = pending.get(sessionId);
      if (!p) return null;
      return { turns: p.turns, toolCalls: p.toolCalls, rejected: p.rejected, elapsedMs: p.elapsedMs ?? null };
    },
    listEpisodes() {
      return episodes.map((e) => ({ ...e }));
    },
    report() {
      if (episodes.length === 0) return {};
      return buildEnvironmentReport(episodes);
    },
    onUpdate(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    clear() {
      episodes.length = 0;
      pending.clear();
      notify();
    },
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('ctx is required');
  const service = createEvaluationService();
  const serviceName = `${PREFIX}Evaluation`;
  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, service);
  }
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      service.observeSessionEvent(session, event);
    });
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => service.clear());
  }
  return service;
}