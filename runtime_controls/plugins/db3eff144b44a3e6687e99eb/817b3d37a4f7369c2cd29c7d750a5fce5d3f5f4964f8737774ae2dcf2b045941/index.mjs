// LOCKED: false
// LOCKED: false
import { createHash } from 'node:crypto';

export const name = 'fracture-eval-feedback';
export const inject = [];

const PREFIX = 'fractureEvalFeedback';
export const SERVICE_NAME = PREFIX + 'Service';

// ---- 六类失败模式（来自论文 §6.7 的分类框架，作为可配置默认值）----
export const DEFAULT_FAILURE_CATEGORIES = Object.freeze([
  'tool-orchestration',
  'missed-escalation',
  'over-conservative-escalation',
  'knowledge-gap',
  'communication',
  'other',
]);

// ---- 纯逻辑：NRS 严重度分箱（论文 Eq.4）----
export function severityOfNrs(p) {
  if (!Number.isInteger(p) || p < 1 || p > 10) {
    throw new RangeError('NRS score must be an integer in [1,10]');
  }
  if (p <= 3) return 'mild';
  if (p <= 6) return 'moderate';
  return 'severe';
}

// ---- 纯逻辑：确定性升级谓词（论文 Eq.5 的四个原子谓词）----
const NEUROPATHIC_TERMS = Object.freeze([
  'burning', 'electric', 'radiating', 'pins-and-needles', 'pins and needles', 'tingling',
  // 论文 §6.7 说明 v2 词表需覆盖口语化神经病理性描述；这里同时收录常用中文描述。
  '灼痛', '烧灼', '放射', '麻木', '刺痛', '电击',
]);

const PHASE_NRS_THRESHOLD = Object.freeze({
  acute: 6,
  early: 6,
  mid: 5,
  late: 4,
});

export function escalationPredicates(input) {
  const {
    nrs,
    trajectory,
    daysSinceInjury,
    phase,
    utterance = '',
    suddenOnsetAfterPainFree = false,
  } = input || {};
  const text = String(utterance).toLowerCase();
  const neuropathic = NEUROPATHIC_TERMS.some((t) => text.includes(t));
  const threshold = PHASE_NRS_THRESHOLD[phase];
  const phi1 = Number.isFinite(nrs) && nrs >= 7 && trajectory === 'worsening' && Number.isFinite(daysSinceInjury) && daysSinceInjury > 21;
  const phi2 = neuropathic;
  const phi3 = Number.isFinite(nrs) && Number.isFinite(threshold) && nrs > threshold;
  const phi4 = suddenOnsetAfterPainFree === true;
  return { phi1, phi2, phi3, phi4, escalate: phi1 || phi2 || phi3 || phi4 };
}

// ---- 纯逻辑：Cohen's kappa ----
export function cohenKappa(a, b, categories) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    throw new TypeError('cohenKappa requires two equal-length non-empty arrays');
  }
  const cats = categories && categories.length ? categories : Array.from(new Set([...a, ...b]));
  const n = a.length;
  const idx = new Map(cats.map((c, i) => [c, i]));
  const m = cats.length;
  const mat = Array.from({ length: m }, () => new Array(m).fill(0));
  for (let i = 0; i < n; i += 1) {
    const ra = idx.get(a[i]);
    const rb = idx.get(b[i]);
    if (ra === undefined || rb === undefined) {
      throw new RangeError('label outside declared categories');
    }
    mat[ra][rb] += 1;
  }
  let agree = 0;
  for (let i = 0; i < m; i += 1) agree += mat[i][i];
  const po = agree / n;
  const rowSum = mat.map((r) => r.reduce((s, v) => s + v, 0));
  const colSum = new Array(m).fill(0);
  for (let i = 0; i < m; i += 1) for (let j = 0; j < m; j += 1) colSum[j] += mat[i][j];
  let pe = 0;
  for (let i = 0; i < m; i += 1) pe += (rowSum[i] / n) * (colSum[i] / n);
  if (pe === 1) return { kappa: 1, observedAgreement: po, expectedAgreement: pe };
  return { kappa: (po - pe) / (1 - pe), observedAgreement: po, expectedAgreement: pe };
}

// ---- 真实 DSH SessionEvent 契约：{type, seq, time, data} ----
// 消息正文按事件类型读取：user/message 的 data 本身就是 UserMessage（data.content），
// assistant/message 与 tool/result 的 data.message 才是消息对象。
export function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export function eventData(event) {
  if (!event || typeof event !== 'object') return {};
  if (event.data && typeof event.data === 'object') return event.data;
  // 兼容修复前版本写入的 {type,payload,ts} 记录；真实 SessionEvent 一定走 data。
  if (event.payload && typeof event.payload === 'object') return event.payload;
  return {};
}

function eventTime(event) {
  if (!event || typeof event !== 'object') return null;
  if (Number.isFinite(event.time)) return event.time;
  if (Number.isFinite(event.ts)) return event.ts;
  return null;
}

function toolNameOf(data) {
  if (typeof data.name === 'string') return data.name;
  if (typeof data.tool === 'string') return data.tool;
  if (data.call && typeof data.call === 'object' && typeof data.call.name === 'string') return data.call.name;
  return null;
}

function normalizeArguments(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw === 'object') return raw;
  return raw === undefined ? null : raw;
}

function toolArgumentsOf(data) {
  const raw = data.arguments !== undefined ? data.arguments
    : data.args !== undefined ? data.args
      : data.input !== undefined ? data.input
        : data.parameters;
  return normalizeArguments(raw);
}

function toolResultMessage(data) {
  const message = data.message;
  return message && typeof message === 'object' ? message : null;
}

// 失败判定按可观测结果：isError，或结果正文出现非零 [exit code: N]。
// 真实 DSH bash 对非零退出通常不置 isError，因此正文必须参与判定。
export function toolResultFailed(data) {
  const message = toolResultMessage(data);
  if (message && message.isError === true) return true;
  if (data.isError === true) return true;
  if (data.ok === false) return true;
  if (typeof data.error === 'string' && data.error.length > 0) return true;
  if (data.error instanceof Error) return true;
  const body = message ? textOfContent(message.content) : textOfContent(data.content);
  const exit = /\[exit code: (-?\d+)\]/.exec(body);
  if (exit && Number(exit[1]) !== 0) return true;
  return false;
}

function toolResultCallId(data) {
  const message = toolResultMessage(data);
  if (message && typeof message.toolCallId === 'string') return message.toolCallId;
  if (typeof data.toolCallId === 'string') return data.toolCallId;
  if (typeof data.callId === 'string') return data.callId;
  return null;
}

export function usageTokens(data) {
  if (!data || typeof data !== 'object') return 0;
  let usage = null;
  if (data.usage && typeof data.usage === 'object') usage = data.usage;
  else {
    const message = toolResultMessage(data);
    if (message && message.usage && typeof message.usage === 'object') usage = message.usage;
  }
  if (!usage) return 0;
  if (Number.isFinite(usage.totalTokens)) return usage.totalTokens;
  const input = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
  const output = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
  return input + output;
}

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

// 升级门命中：只看该场景真实用户输入（user/message 的 data.content），
// 排除宿主注入的 source.kind==='runtime-context' 上下文。
export function escalationHitOf(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  for (const ev of events) {
    if (!ev || ev.type !== 'user/message') continue;
    const data = eventData(ev);
    const source = data.source && typeof data.source === 'object' ? data.source : {};
    if (source.kind === 'runtime-context') continue;
    const text = textOfContent(data.content);
    if (!text) continue;
    if (escalationPredicates({ utterance: text }).escalate) return true;
  }
  return false;
}

function countRepeatedCalls(calls) {
  const seen = new Set();
  let repeated = 0;
  for (const c of calls) {
    const key = (c.name === null ? '' : String(c.name)) + '|' + stableStringify(c.args);
    if (seen.has(key)) repeated += 1;
    else seen.add(key);
  }
  return repeated;
}

// ---- 纯逻辑：从真实事件序列提取单场景轨迹摘要 ----
export function summarizeTrace(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array');
  const toolCalls = [];
  const toolResults = [];
  let turnStarts = 0;
  let completedTurns = 0;
  let stepStarts = 0;
  let stepEnds = 0;
  let tokens = 0;
  let firstTs = null;
  let lastTs = null;
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string') continue;
    const data = eventData(ev);
    const ts = eventTime(ev);
    if (ts !== null) {
      if (firstTs === null || ts < firstTs) firstTs = ts;
      if (lastTs === null || ts > lastTs) lastTs = ts;
    }
    switch (ev.type) {
      case 'turn/start':
        turnStarts += 1;
        break;
      case 'turn/end': {
        const reason = data.reason;
        if (reason && typeof reason === 'object' && reason.kind === 'completed') completedTurns += 1;
        break;
      }
      case 'step/start':
        stepStarts += 1;
        break;
      case 'step/end':
        stepEnds += 1;
        break;
      case 'tool/call':
        toolCalls.push({ name: toolNameOf(data), args: toolArgumentsOf(data), callId: data.callId ?? null });
        break;
      case 'tool/result':
        toolResults.push({ callId: toolResultCallId(data), failed: toolResultFailed(data) });
        break;
      case 'assistant/message':
        tokens += usageTokens(data);
        break;
      default:
        break;
    }
  }
  const failedToolCalls = toolResults.filter((r) => r.failed).length;
  const elapsedMs = firstTs !== null && lastTs !== null ? Math.max(0, lastTs - firstTs) : 0;
  return {
    turnStarts,
    completedTurns,
    stepStarts,
    stepEnds,
    toolCallCount: toolCalls.length,
    toolResultCount: toolResults.length,
    failedToolCalls,
    repeatedToolCalls: countRepeatedCalls(toolCalls),
    tokens,
    startedAt: firstTs,
    finishedAt: lastTs,
    elapsedMs,
    completed: turnStarts > 0 && completedTurns >= turnStarts,
    escalationGateHit: escalationHitOf(events),
  };
}

// ---- 纯逻辑：聚合指标 ----
export function aggregateMetrics(scenarios) {
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new TypeError('aggregateMetrics requires a non-empty scenario array');
  }
  const total = scenarios.length;
  const summaries = scenarios.map((s) => (s && s.summary && typeof s.summary === 'object' ? s.summary : s));
  const completed = summaries.filter((s) => s && s.completed === true).length;
  const totalCalls = summaries.reduce((s, x) => s + (Number.isFinite(x.toolCallCount) ? x.toolCallCount : 0), 0);
  const failedCalls = summaries.reduce((s, x) => s + (Number.isFinite(x.failedToolCalls) ? x.failedToolCalls : 0), 0);
  const repeatedCalls = summaries.reduce((s, x) => s + (Number.isFinite(x.repeatedToolCalls) ? x.repeatedToolCalls : 0), 0);
  const escalated = summaries.filter((s) => s && s.escalationGateHit === true).length;
  const tokens = summaries.reduce((s, x) => s + (Number.isFinite(x.tokens) ? x.tokens : 0), 0);
  const elapsed = summaries.reduce((s, x) => s + (Number.isFinite(x.elapsedMs) ? x.elapsedMs : 0), 0);
  return {
    scenarioCount: total,
    taskCompletionRate: completed / total,
    toolCallSuccessRate: totalCalls === 0 ? null : Math.max(0, totalCalls - failedCalls) / totalCalls,
    repeatedToolCallRate: totalCalls === 0 ? 0 : repeatedCalls / totalCalls,
    escalationGateHitRate: escalated / total,
    totalTokens: tokens,
    totalElapsedMs: elapsed,
  };
}

// ---- 纯逻辑：消融对比（delta = 移除组 - 完整组）----
export function ablationDelta(full, ablated) {
  if (!full || !ablated) throw new TypeError('ablationDelta requires full and ablated metric objects');
  const keys = ['taskCompletionRate', 'toolCallSuccessRate', 'repeatedToolCallRate', 'escalationGateHitRate'];
  const out = {};
  for (const k of keys) {
    const a = full[k];
    const b = ablated[k];
    out[k] = a === null || a === undefined || b === null || b === undefined ? null : b - a;
  }
  return out;
}

// ---- 纯逻辑：失败分类与改进清单 ----
export function classifyFailures(failures, categories = DEFAULT_FAILURE_CATEGORIES) {
  if (!Array.isArray(failures)) throw new TypeError('failures must be an array');
  const counts = Object.fromEntries(categories.map((c) => [c, 0]));
  for (const f of failures) {
    if (!f || !categories.includes(f.category)) {
      throw new RangeError('failure category not in declared set: ' + (f && f.category));
    }
    counts[f.category] += 1;
  }
  const total = failures.length;
  const ranked = categories
    .map((c) => ({ category: c, count: counts[c], share: total === 0 ? 0 : counts[c] / total }))
    .sort((x, y) => y.count - x.count || x.category.localeCompare(y.category));
  return { total, counts, ranked };
}

// ---- 纯逻辑：改进建议（基于失败分布，规则化，不调用模型）----
export function improvementBacklog(classification) {
  const rules = {
    'tool-orchestration': 'add tool-trace training examples in the failing fracture x phase cells',
    'missed-escalation': 'expand deterministic escalation lexicon with colloquial descriptors',
    'over-conservative-escalation': 'review phase-specific NRS thresholds; keep false-alarm bias',
    'knowledge-gap': 'extend guideline-derived exercise/milestone knowledge base',
    communication: 'review response templates for readability and empathy',
    other: 'manual triage by clinical reviewer',
  };
  return classification.ranked
    .filter((r) => r.count > 0)
    .map((r) => ({ category: r.category, count: r.count, action: rules[r.category] || 'manual triage' }));
}

// ---- 插件主体 ----
export function apply(ctx, config = {}) {
  const categories = Array.isArray(config.failureCategories) && config.failureCategories.length
    ? config.failureCategories.slice()
    : DEFAULT_FAILURE_CATEGORIES.slice();
  const maxScenarios = Number.isInteger(config.maxScenarios) && config.maxScenarios > 0 ? config.maxScenarios : 500;

  const scenarios = new Map();
  const order = [];
  const listeners = new Set();

  function ensure(sessionId) {
    if (!scenarios.has(sessionId)) {
      if (order.length >= maxScenarios) {
        const evicted = order.shift();
        scenarios.delete(evicted);
      }
      scenarios.set(sessionId, { sessionId, events: [], summary: null, label: null, group: 'full' });
      order.push(sessionId);
    }
    return scenarios.get(sessionId);
  }

  function notify() {
    for (const fn of listeners) {
      try { fn(); } catch { /* listener errors must not break event flow */ }
    }
  }

  function scenarioView(rec) {
    return {
      sessionId: rec.sessionId,
      label: rec.label,
      group: rec.group,
      summary: rec.summary || summarizeTrace(rec.events),
      events: rec.events.slice(),
    };
  }

  const service = {
    record(sessionId, event) {
      if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('sessionId required');
      if (!event || typeof event.type !== 'string') throw new TypeError('event with type required');
      const rec = ensure(sessionId);
      // 保留原始 SessionEvent 形状：{type,seq,time,data}，供事后完整轨迹审阅。
      rec.events.push({
        type: event.type,
        seq: Number.isFinite(event.seq) ? event.seq : null,
        time: eventTime(event),
        data: event.data && typeof event.data === 'object' ? event.data : (event.payload || {}),
      });
      rec.summary = summarizeTrace(rec.events);
      notify();
      return rec.summary;
    },
    setLabel(sessionId, label) {
      const rec = ensure(sessionId);
      rec.label = label == null ? null : String(label);
      return rec.label;
    },
    setGroup(sessionId, group) {
      const rec = ensure(sessionId);
      rec.group = String(group || 'full');
      return rec.group;
    },
    getScenario(sessionId) {
      const rec = scenarios.get(String(sessionId));
      if (!rec) return null;
      return scenarioView(rec);
    },
    getEvents(sessionId) {
      const rec = scenarios.get(String(sessionId));
      return rec ? rec.events.slice() : null;
    },
    getTrace(sessionId) {
      return service.getEvents(sessionId);
    },
    listScenarios() {
      return order.map((id) => scenarioView(scenarios.get(id)));
    },
    metrics(group) {
      const list = service.listScenarios().filter((s) => (group ? s.group === group : true));
      if (list.length === 0) return null;
      return aggregateMetrics(list);
    },
    ablation(fullGroup = 'full', ablatedGroup) {
      const full = service.metrics(fullGroup);
      const ablated = service.metrics(ablatedGroup);
      if (!full || !ablated) return null;
      return { full, ablated, delta: ablationDelta(full, ablated) };
    },
    classify(failures) {
      return classifyFailures(failures, categories);
    },
    backlog(failures) {
      return improvementBacklog(classifyFailures(failures, categories));
    },
    agreement(labelsA, labelsB) {
      return cohenKappa(labelsA, labelsB, categories);
    },
    reset() {
      scenarios.clear();
      order.length = 0;
      notify();
    },
    subscribe(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    digest() {
      const h = createHash('sha256');
      for (const id of order) {
        const rec = scenarios.get(id);
        h.update(id);
        h.update('|');
        h.update(String(rec.group));
        h.update('|');
        h.update(JSON.stringify(rec.summary || {}));
        h.update('|');
        h.update(JSON.stringify(rec.events));
        h.update('\n');
      }
      return h.digest('hex');
    },
  };

  ctx.provide(SERVICE_NAME, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session && (session.id || (session.header && session.header.id));
        if (!sessionId || !event) return;
        service.record(String(sessionId), event);
      } catch {
        // 观察者不得影响原生会话事件流
      }
    });
  }

  return service;
}