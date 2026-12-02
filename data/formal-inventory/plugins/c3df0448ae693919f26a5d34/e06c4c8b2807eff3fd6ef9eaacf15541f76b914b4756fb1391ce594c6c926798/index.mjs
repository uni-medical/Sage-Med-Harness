// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'biomedagent-win-score-eval';
export const inject = [];

const PREFIX = 'biomedagentWinScore';
const EPS = 1e-9;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function normalizeMilestones(milestones) {
  if (!Array.isArray(milestones) || milestones.length === 0) {
    throw new TypeError('milestones must be a non-empty array');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < milestones.length; i += 1) {
    const m = milestones[i];
    let id;
    let label;
    if (typeof m === 'string') {
      id = m;
      label = m;
    } else if (isPlainObject(m)) {
      id = m.id;
      label = typeof m.label === 'string' ? m.label : m.id;
    } else {
      throw new TypeError(`milestone at index ${i} must be a string or object`);
    }
    assertNonEmptyString(id, `milestone[${i}].id`);
    if (seen.has(id)) {
      throw new TypeError(`duplicate milestone id: ${id}`);
    }
    seen.add(id);
    out.push({ id, label: typeof label === 'string' && label !== '' ? label : id });
  }
  return out;
}

/**
 * 纯逻辑：按达成里程碑集合计算 Win score。
 * 全部达成 -> 1；部分达成 -> 达成数/总数；一个都没达成 -> 0。
 */
export function computeWinScore(milestoneIds, achievedIds) {
  const total = normalizeMilestones(milestoneIds);
  if (!Array.isArray(achievedIds)) {
    throw new TypeError('achievedIds must be an array');
  }
  const totalIds = new Set(total.map((m) => m.id));
  const achieved = new Set();
  for (const id of achievedIds) {
    assertNonEmptyString(id, 'achievedIds entry');
    if (!totalIds.has(id)) {
      throw new RangeError(`achieved milestone not registered for task: ${id}`);
    }
    achieved.add(id);
  }
  const hit = achieved.size;
  const win = hit / total.length;
  return {
    winScore: win,
    achievedCount: hit,
    totalCount: total.length,
    status: win >= 1 - EPS ? 'success' : 'failed',
    missing: total.filter((m) => !achieved.has(m.id)).map((m) => m.id),
  };
}

/**
 * 纯逻辑：汇总成功率 = Win=1 的任务占比。
 */
export function summarizeSuccessRate(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  if (records.length === 0) {
    return { total: 0, success: 0, failed: 0, successRate: 0, meanWinScore: 0 };
  }
  let success = 0;
  let sum = 0;
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (!isPlainObject(r)) {
      throw new TypeError(`records[${i}] must be an object`);
    }
    const w = r.winScore;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 1) {
      throw new RangeError(`records[${i}].winScore must be a finite number in [0,1]`);
    }
    sum += w;
    if (w >= 1 - EPS) success += 1;
  }
  return {
    total: records.length,
    success,
    failed: records.length - success,
    successRate: success / records.length,
    meanWinScore: sum / records.length,
  };
}

/**
 * 纯逻辑：MCQ 评分。每题五选项，不告知单选/多选；
 * 选中集合与正确集合完全一致才计 1，否则 0。
 */
export function scoreMcq(questions, answers) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new TypeError('questions must be a non-empty array');
  }
  if (!isPlainObject(answers)) {
    throw new TypeError('answers must be an object keyed by question id');
  }
  const results = [];
  let correct = 0;
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    if (!isPlainObject(q)) {
      throw new TypeError(`questions[${i}] must be an object`);
    }
    assertNonEmptyString(q.id, `questions[${i}].id`);
    if (!Array.isArray(q.options) || q.options.length !== 5) {
      throw new RangeError(`questions[${i}].options must contain exactly 5 options`);
    }
    if (!Array.isArray(q.correct) || q.correct.length === 0) {
      throw new TypeError(`questions[${i}].correct must be a non-empty array`);
    }
    const optSet = new Set(q.options);
    if (optSet.size !== 5) {
      throw new RangeError(`questions[${i}].options must be distinct`);
    }
    for (const c of q.correct) {
      if (!optSet.has(c)) {
        throw new RangeError(`questions[${i}].correct contains unknown option: ${c}`);
      }
    }
    const picked = answers[q.id];
    let pickedArr;
    if (picked === undefined || picked === null) {
      pickedArr = [];
    } else if (Array.isArray(picked)) {
      pickedArr = picked;
    } else if (typeof picked === 'string') {
      pickedArr = [picked];
    } else {
      throw new TypeError(`answers[${q.id}] must be a string or array of strings`);
    }
    const pickedSet = new Set(pickedArr);
    for (const p of pickedSet) {
      if (!optSet.has(p)) {
        throw new RangeError(`answers[${q.id}] contains unknown option: ${p}`);
      }
    }
    const correctSet = new Set(q.correct);
    const isCorrect =
      pickedSet.size === correctSet.size && [...correctSet].every((c) => pickedSet.has(c));
    if (isCorrect) correct += 1;
    results.push({ id: q.id, correct: isCorrect, picked: [...pickedSet].sort() });
  }
  return { total: questions.length, correct, accuracy: correct / questions.length, results };
}

/**
 * 纯逻辑：autoscoring 与人工评分的一致性统计。
 * 以 Win=1 作为 success 判定，统计一致率与混淆计数。
 */
export function compareAutoWithManual(pairs) {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new TypeError('pairs must be a non-empty array');
  }
  let agree = 0;
  let autoPosManualNeg = 0;
  let autoNegManualPos = 0;
  for (let i = 0; i < pairs.length; i += 1) {
    const p = pairs[i];
    if (!isPlainObject(p)) {
      throw new TypeError(`pairs[${i}] must be an object`);
    }
    const a = p.autoWinScore;
    const m = p.manualWinScore;
    if (typeof a !== 'number' || !Number.isFinite(a) || a < 0 || a > 1) {
      throw new RangeError(`pairs[${i}].autoWinScore must be in [0,1]`);
    }
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || m > 1) {
      throw new RangeError(`pairs[${i}].manualWinScore must be in [0,1]`);
    }
    const aOk = a >= 1 - EPS;
    const mOk = m >= 1 - EPS;
    if (aOk === mOk) agree += 1;
    else if (aOk && !mOk) autoPosManualNeg += 1;
    else autoNegManualPos += 1;
  }
  return {
    total: pairs.length,
    agree,
    agreementRate: agree / pairs.length,
    autoPosManualNeg,
    autoNegManualPos,
  };
}

/**
 * 纯逻辑：从评估结果生成反馈信号（失败任务与未达成里程碑）。
 */
export function buildFeedbackSignal(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }
  const failed = [];
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (!isPlainObject(r)) {
      throw new TypeError(`records[${i}] must be an object`);
    }
    assertNonEmptyString(r.taskId, `records[${i}].taskId`);
    const w = r.winScore;
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 1) {
      throw new RangeError(`records[${i}].winScore must be in [0,1]`);
    }
    if (w < 1 - EPS) {
      failed.push({
        taskId: r.taskId,
        winScore: w,
        missing: Array.isArray(r.missing) ? [...r.missing] : [],
      });
    }
  }
  return { failedCount: failed.length, failed };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const maxTasks = Number.isInteger(cfg.maxTasks) && cfg.maxTasks > 0 ? cfg.maxTasks : 1000;

  const tasks = new Map();
  const records = [];
  const events = [];

  function recordEvent(kind, payload) {
    events.push({ kind, at: Date.now(), payload });
    if (events.length > 500) events.shift();
  }

  const service = {
    registerTask(taskId, milestones) {
      assertNonEmptyString(taskId, 'taskId');
      if (tasks.has(taskId)) {
        throw new RangeError(`task already registered: ${taskId}`);
      }
      if (tasks.size >= maxTasks) {
        throw new RangeError(`task registry full (maxTasks=${maxTasks})`);
      }
      const normalized = normalizeMilestones(milestones);
      tasks.set(taskId, normalized);
      recordEvent('task/registered', { taskId, milestoneCount: normalized.length });
      return { taskId, milestoneCount: normalized.length };
    },
    getTask(taskId) {
      const t = tasks.get(taskId);
      return t ? t.map((m) => ({ ...m })) : null;
    },
    evaluate(taskId, achievedIds) {
      const t = tasks.get(taskId);
      if (!t) {
        throw new RangeError(`unknown task: ${taskId}`);
      }
      const result = computeWinScore(t, achievedIds);
      const record = { taskId, ...result, at: Date.now() };
      records.push(record);
      recordEvent('task/evaluated', { taskId, winScore: result.winScore, status: result.status });
      return { ...record, missing: [...record.missing] };
    },
    summary() {
      return summarizeSuccessRate(records);
    },
    feedback() {
      return buildFeedbackSignal(records);
    },
    records() {
      return records.map((r) => ({ ...r, missing: [...r.missing] }));
    },
    events() {
      return events.map((e) => ({ ...e, payload: { ...e.payload } }));
    },
    scoreMcq,
    compareAutoWithManual,
  };

  ctx.provide(`${PREFIX}Eval`, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!event || typeof event !== 'object') return;
      const type = event.type;
      if (type === 'turn/end' || type === 'step/end') {
        recordEvent('session/observed', {
          sessionId: session && session.id ? String(session.id) : null,
          type,
        });
      }
    });
  }

  return service;
}

export default { name, inject, apply };
