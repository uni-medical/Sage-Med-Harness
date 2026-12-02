// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'robin-evaluation-feedback';
export const inject = [];

const PREFIX = 'robinEval';

// ---------- 纯逻辑：Bradley–Terry–Luce ----------

/**
 * 由成对比较结果估计 BTL 强度参数。
 * comparisons: [{winner: id, loser: id}] 或 [{a: id, b: id, winner: 'a'|'b'}]
 * 返回 { strengths: {id: number}, ranking: [id...], iterations, converged }
 */
export function fitBradleyTerry(ids, comparisons, options = {}) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new TypeError('ids must be a non-empty array');
  }
  const idSet = new Set(ids);
  if (idSet.size !== ids.length) {
    throw new TypeError('ids must be unique');
  }
  if (!Array.isArray(comparisons)) {
    throw new TypeError('comparisons must be an array');
  }
  const maxIter = options.maxIterations ?? 500;
  const tol = options.tolerance ?? 1e-10;
  if (!Number.isInteger(maxIter) || maxIter <= 0) {
    throw new TypeError('maxIterations must be a positive integer');
  }
  if (typeof tol !== 'number' || !(tol > 0)) {
    throw new TypeError('tolerance must be a positive number');
  }

  const wins = new Map(ids.map((id) => [id, 0]));
  const pairCount = new Map();
  const key = (x, y) => (x < y ? `${x}\u0000${y}` : `${y}\u0000${x}`);

  for (const c of comparisons) {
    let winner;
    let loser;
    if (c && typeof c === 'object' && 'winner' in c && 'loser' in c) {
      winner = c.winner;
      loser = c.loser;
    } else if (c && typeof c === 'object' && 'a' in c && 'b' in c && 'winner' in c) {
      if (c.winner === 'a') { winner = c.a; loser = c.b; }
      else if (c.winner === 'b') { winner = c.b; loser = c.a; }
      else throw new TypeError('comparison.winner must be "a" or "b"');
    } else {
      throw new TypeError('invalid comparison entry');
    }
    if (!idSet.has(winner) || !idSet.has(loser)) {
      throw new TypeError(`comparison references unknown id: ${winner} / ${loser}`);
    }
    if (winner === loser) {
      throw new TypeError('comparison cannot be self-referential');
    }
    wins.set(winner, wins.get(winner) + 1);
    const k = key(winner, loser);
    pairCount.set(k, (pairCount.get(k) ?? 0) + 1);
  }

  // MM (Zermelo) 迭代：p_i = w_i / sum_j n_ij / (p_i + p_j)
  const p = new Map(ids.map((id) => [id, 1]));
  let converged = false;
  let iterations = 0;
  for (let it = 0; it < maxIter; it += 1) {
    iterations = it + 1;
    const next = new Map();
    let maxDelta = 0;
    for (const i of ids) {
      const w = wins.get(i);
      if (w === 0) {
        next.set(i, 0);
        continue;
      }
      let denom = 0;
      for (const j of ids) {
        if (i === j) continue;
        const n = pairCount.get(key(i, j)) ?? 0;
        if (n === 0) continue;
        denom += n / (p.get(i) + p.get(j));
      }
      const val = denom > 0 ? w / denom : 0;
      next.set(i, val);
    }
    // 归一化到均值为 1，避免尺度漂移
    const vals = [...next.values()];
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    if (mean > 0) {
      for (const [k, v] of next) next.set(k, v / mean);
    }
    for (const i of ids) {
      maxDelta = Math.max(maxDelta, Math.abs(next.get(i) - p.get(i)));
    }
    for (const [k, v] of next) p.set(k, v);
    if (maxDelta < tol) { converged = true; break; }
  }

  const strengths = {};
  for (const id of ids) strengths[id] = p.get(id);
  const ranking = [...ids].sort((x, y) => {
    const d = strengths[y] - strengths[x];
    if (d !== 0) return d;
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return { strengths, ranking, iterations, converged };
}

/**
 * 生成锦标赛配对。
 * n <= 25：全部两两配对（含双向，用于抵消位置偏差）。
 * n > 25：用确定性 LCG 种子抽样 maxPairs 对（双向）。
 */
export function buildTournamentPairs(ids, options = {}) {
  if (!Array.isArray(ids) || ids.length < 2) {
    throw new TypeError('ids must contain at least 2 entries');
  }
  const n = ids.length;
  const maxPairs = options.maxPairs ?? 300;
  const seed = options.seed ?? 42;
  if (!Number.isInteger(maxPairs) || maxPairs <= 0) {
    throw new TypeError('maxPairs must be a positive integer');
  }
  if (!Number.isInteger(seed)) {
    throw new TypeError('seed must be an integer');
  }
  const pairs = [];
  if (n <= 25) {
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        pairs.push({ a: ids[i], b: ids[j] });
        pairs.push({ a: ids[j], b: ids[i] });
      }
    }
    return pairs;
  }
  // 确定性 LCG
  let state = (seed >>> 0) || 1;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const seen = new Set();
  const target = Math.min(maxPairs, n * (n - 1));
  let guard = 0;
  while (pairs.length < target && guard < target * 50) {
    guard += 1;
    const i = Math.floor(rand() * n);
    const j = Math.floor(rand() * n);
    if (i === j) continue;
    const k = `${i}:${j}`;
    if (seen.has(k)) continue;
    seen.add(k);
    pairs.push({ a: ids[i], b: ids[j] });
  }
  return pairs;
}

// ---------- 纯逻辑：多轨迹共识元分析 ----------

/**
 * 对多条独立分析轨迹的结论做共识聚合。
 * trajectories: [{ id, findings: [{ key, direction: 'up'|'down'|'none', value? }] }]
 * 返回 { consensus: [...], divergent: [...], perKey: {...}, trajectoryCount }
 */
export function aggregateConsensus(trajectories, options = {}) {
  if (!Array.isArray(trajectories) || trajectories.length === 0) {
    throw new TypeError('trajectories must be a non-empty array');
  }
  const threshold = options.threshold ?? 0.5;
  if (typeof threshold !== 'number' || threshold <= 0 || threshold > 1) {
    throw new TypeError('threshold must be in (0, 1]');
  }
  const perKey = new Map();
  for (const t of trajectories) {
    if (!t || typeof t !== 'object' || !Array.isArray(t.findings)) {
      throw new TypeError('each trajectory must have a findings array');
    }
    const seenInTraj = new Set();
    for (const f of t.findings) {
      if (!f || typeof f.key !== 'string' || f.key.length === 0) {
        throw new TypeError('finding.key must be a non-empty string');
      }
      if (f.direction !== 'up' && f.direction !== 'down' && f.direction !== 'none') {
        throw new TypeError('finding.direction must be up|down|none');
      }
      if (seenInTraj.has(f.key)) continue;
      seenInTraj.add(f.key);
      if (!perKey.has(f.key)) perKey.set(f.key, { up: 0, down: 0, none: 0, total: 0 });
      const rec = perKey.get(f.key);
      rec[f.direction] += 1;
      rec.total += 1;
    }
  }
  const n = trajectories.length;
  const consensus = [];
  const divergent = [];
  const out = {};
  for (const [k, rec] of perKey) {
    const frac = rec.total / n;
    const dominant = rec.up >= rec.down && rec.up >= rec.none ? 'up'
      : rec.down >= rec.none ? 'down' : 'none';
    const dominantCount = rec[dominant];
    const agreement = rec.total > 0 ? dominantCount / rec.total : 0;
    const entry = {
      key: k,
      direction: dominant,
      support: dominantCount,
      reportedBy: rec.total,
      coverage: frac,
      agreement,
    };
    out[k] = entry;
    if (frac >= threshold && agreement >= threshold) consensus.push(entry);
    else divergent.push(entry);
  }
  consensus.sort((x, y) => (y.agreement - x.agreement) || (x.key < y.key ? -1 : 1));
  divergent.sort((x, y) => (x.key < y.key ? -1 : 1));
  return { consensus, divergent, perKey: out, trajectoryCount: n };
}

// ---------- 纯逻辑：专家偏好校准的 judge 提示 ----------

/**
 * 由专家成对偏好构建 judge 提示文本。
 * expertPairs: [{ a: text, b: text, preferred: 'a'|'b', rationale? }]
 */
export function buildJudgePrompt(expertPairs, options = {}) {
  if (!Array.isArray(expertPairs) || expertPairs.length === 0) {
    throw new TypeError('expertPairs must be a non-empty array');
  }
  const maxExamples = options.maxExamples ?? 5;
  if (!Number.isInteger(maxExamples) || maxExamples <= 0) {
    throw new TypeError('maxExamples must be a positive integer');
  }
  const lines = [];
  lines.push('You are comparing two candidate proposals for the same scientific question.');
  lines.push('Decide which proposal is stronger on scientific rationale, pharmacological plausibility and methodological support.');
  lines.push('Answer with exactly one token: A or B.');
  lines.push('');
  lines.push('Calibration examples derived from expert pairwise judgements:');
  const used = expertPairs.slice(0, maxExamples);
  used.forEach((p, idx) => {
    if (!p || typeof p.a !== 'string' || typeof p.b !== 'string') {
      throw new TypeError('expert pair must have string a and b');
    }
    if (p.preferred !== 'a' && p.preferred !== 'b') {
      throw new TypeError('expert pair preferred must be "a" or "b"');
    }
    lines.push(`Example ${idx + 1}:`);
    lines.push(`A: ${p.a}`);
    lines.push(`B: ${p.b}`);
    lines.push(`Expert preference: ${p.preferred.toUpperCase()}`);
    if (typeof p.rationale === 'string' && p.rationale.length > 0) {
      lines.push(`Expert rationale: ${p.rationale}`);
    }
    lines.push('');
  });
  lines.push('Now compare the following pair.');
  lines.push('A: {{A}}');
  lines.push('B: {{B}}');
  lines.push('Answer:');
  return lines.join('\n');
}

/**
 * 计算 judge 与专家的一致率。
 * judgeChoices: [{ a, b, choice: 'a'|'b' }]，expertChoices 同构。
 */
export function judgeAgreement(judgeChoices, expertChoices) {
  if (!Array.isArray(judgeChoices) || !Array.isArray(expertChoices)) {
    throw new TypeError('choices must be arrays');
  }
  if (judgeChoices.length !== expertChoices.length) {
    throw new TypeError('choice arrays must have equal length');
  }
  if (judgeChoices.length === 0) {
    throw new TypeError('choice arrays must be non-empty');
  }
  let agree = 0;
  for (let i = 0; i < judgeChoices.length; i += 1) {
    const j = judgeChoices[i];
    const e = expertChoices[i];
    if (!j || !e) throw new TypeError('choice entry must be an object');
    if (j.choice !== 'a' && j.choice !== 'b') throw new TypeError('judge choice must be a|b');
    if (e.choice !== 'a' && e.choice !== 'b') throw new TypeError('expert choice must be a|b');
    if (j.choice === e.choice) agree += 1;
  }
  return { agreement: agree / judgeChoices.length, agreed: agree, total: judgeChoices.length };
}

// ---------- 纯逻辑：运行评价 ----------

/**
 * 真实 DSH 的 tool/result 用 message.isError（或顶层 error）表达失败；
 * 旧版 tool/error、tool/failure 名称不再由宿主发出，仅作为历史事件兼容。
 */
function isFailedToolResult(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.message && data.message.isError === true) return true;
  if (data.isError === true) return true;
  if (data.error !== undefined && data.error !== null) return true;
  return false;
}

/** tool/call 的 arguments 在真实会话中是 JSON 字符串，兼容对象形式与旧字段名。 */
function normalizeToolArguments(value) {
  if (value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
    return value;
  }
  return value;
}

function toolCallArguments(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.arguments !== undefined) return normalizeToolArguments(data.arguments);
  if (data.args !== undefined) return normalizeToolArguments(data.args);
  if (data.input !== undefined) return normalizeToolArguments(data.input);
  return null;
}

function eventTime(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (Number.isFinite(ev.time)) return ev.time;
  if (Number.isFinite(ev.timestamp)) return ev.timestamp;
  return null;
}

/**
 * 从事件序列计算运行评价指标。
 * events: [{ type, data, time? }]
 */
export function summarizeRun(events, options = {}) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  const repeatThreshold = options.repeatThreshold ?? 3;
  if (!Number.isInteger(repeatThreshold) || repeatThreshold < 2) {
    throw new TypeError('repeatThreshold must be an integer >= 2');
  }
  let toolCalls = 0;
  let toolFailures = 0;
  let compactions = 0;
  let compactionFailures = 0;
  let turns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let firstTime = null;
  let lastTime = null;
  const callCounts = new Map();
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const type = ev.type;
    const data = ev.data ?? {};
    const time = eventTime(ev);
    if (time !== null) {
      if (firstTime === null || time < firstTime) firstTime = time;
      if (lastTime === null || time > lastTime) lastTime = time;
    }
    if (type === 'tool/call') {
      toolCalls += 1;
      const sig = typeof data.name === 'string'
        ? `${data.name}:${stableStringify(toolCallArguments(data))}`
        : null;
      if (sig) callCounts.set(sig, (callCounts.get(sig) ?? 0) + 1);
    } else if (type === 'tool/start') {
      toolCalls += 1;
      const sig = typeof data.name === 'string'
        ? `${data.name}:${stableStringify(toolCallArguments(data))}`
        : null;
      if (sig) callCounts.set(sig, (callCounts.get(sig) ?? 0) + 1);
    } else if (type === 'tool/result') {
      // 每个 result 事件最多贡献一次失败计数
      if (isFailedToolResult(data)) toolFailures += 1;
    } else if (type === 'tool/error' || type === 'tool/failure') {
      toolFailures += 1;
    } else if (type === 'compaction/start') {
      compactions += 1;
    } else if (type === 'compaction/error' || type === 'compaction/failure') {
      compactionFailures += 1;
    } else if (type === 'turn/start') {
      turns += 1;
    } else if (type === 'usage' || type === 'turn/usage') {
      if (Number.isFinite(data.inputTokens)) inputTokens += data.inputTokens;
      if (Number.isFinite(data.outputTokens)) outputTokens += data.outputTokens;
    }
  }
  const repeated = [];
  for (const [sig, count] of callCounts) {
    if (count >= repeatThreshold) repeated.push({ signature: sig, count });
  }
  repeated.sort((x, y) => (y.count - x.count) || (x.signature < y.signature ? -1 : 1));
  const elapsedMs = firstTime !== null && lastTime !== null && lastTime > firstTime
    ? lastTime - firstTime
    : 0;
  return {
    toolCalls,
    toolFailures,
    compactions,
    compactionFailures,
    turns,
    inputTokens,
    outputTokens,
    repeatedToolCalls: repeated,
    repeatedToolCallCount: repeated.length,
    // 真实会话事件自带 time（Unix epoch ms），耗时由事件时间推导，不使用本地计时器
    elapsedMs,
    durationMs: elapsedMs,
    firstEventTime: firstTime,
    lastEventTime: lastTime,
  };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

// ---------- 插件装配 ----------

/**
 * 反馈登记表的读出副本：数组字段一并复制，读取方无法改写已登记证据。
 * 缺失的 hits/misses 保持 undefined，不凭空造字段。
 */
function cloneFeedbackRecord(record) {
  const copy = { ...record, hits: Array.isArray(record.hits) ? [...record.hits] : record.hits };
  return { ...copy, misses: Array.isArray(record.misses) ? [...record.misses] : record.misses };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const repeatThreshold = config.repeatThreshold ?? 3;
  if (!Number.isInteger(repeatThreshold) || repeatThreshold < 2) {
    throw new TypeError('config.repeatThreshold must be an integer >= 2');
  }
  const maxEvents = config.maxEvents ?? 5000;
  if (!Number.isInteger(maxEvents) || maxEvents <= 0) {
    throw new TypeError('config.maxEvents must be a positive integer');
  }

  const sessions = new Map();
  const feedbackLog = [];

  const ensure = (sessionId) => {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { events: [], truncated: false });
    }
    return sessions.get(sessionId);
  };

  const service = {
    /** 记录一条实验反馈信号，供下一轮假设生成读取 */
    recordExperimentalFeedback(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('feedback entry must be an object');
      if (typeof entry.round !== 'number' || !Number.isFinite(entry.round)) {
        throw new TypeError('feedback.round must be a finite number');
      }
      if (typeof entry.summary !== 'string' || entry.summary.length === 0) {
        throw new TypeError('feedback.summary must be a non-empty string');
      }
      const record = {
        id: randomUUID(),
        round: entry.round,
        summary: entry.summary,
        hits: Array.isArray(entry.hits) ? [...entry.hits] : [],
        misses: Array.isArray(entry.misses) ? [...entry.misses] : [],
        recordedAt: Date.now(),
      };
      feedbackLog.push(record);
      return cloneFeedbackRecord(record);
    },
    /** 读取实验反馈，可按轮次过滤；返回独立副本，读取方不能改写已登记证据 */
    getExperimentalFeedback(round) {
      if (round === undefined) return feedbackLog.map((r) => cloneFeedbackRecord(r));
      if (typeof round !== 'number' || !Number.isFinite(round)) {
        throw new TypeError('round must be a finite number');
      }
      return feedbackLog.filter((r) => r.round === round).map((r) => cloneFeedbackRecord(r));
    },
    /** 对候选做锦标赛排序 */
    rankCandidates(ids, comparisons, options = {}) {
      return fitBradleyTerry(ids, comparisons, options);
    },
    /** 生成锦标赛配对 */
    planTournament(ids, options = {}) {
      return buildTournamentPairs(ids, options);
    },
    /** 多轨迹共识 */
    consensus(trajectories, options = {}) {
      return aggregateConsensus(trajectories, options);
    },
    /** 构建 judge 提示 */
    buildJudgePrompt(expertPairs, options = {}) {
      return buildJudgePrompt(expertPairs, options);
    },
    /** judge 与专家一致率 */
    judgeAgreement(judgeChoices, expertChoices) {
      return judgeAgreement(judgeChoices, expertChoices);
    },
    /** 读取某会话的运行评价 */
    summarizeSession(sessionId) {
      const rec = sessions.get(sessionId);
      if (!rec) return null;
      const summary = summarizeRun(rec.events, { repeatThreshold });
      return {
        ...summary,
        truncated: rec.truncated,
        eventCount: rec.events.length,
      };
    },
    /** 列出已观测会话 */
    listSessions() {
      return [...sessions.keys()];
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      const sessionId = session.id ?? session.sessionId ?? 'unknown';
      const rec = ensure(sessionId);
      if (rec.events.length >= maxEvents) {
        rec.truncated = true;
        return;
      }
      // 保留 type/data 与真实事件时间戳，供运行评价与耗时推导使用
      rec.events.push({
        type: event.type,
        data: event.data ?? {},
        time: eventTime(event) ?? Date.now(),
      });
    });
  }

  return service;
}

export default { name, inject, apply };