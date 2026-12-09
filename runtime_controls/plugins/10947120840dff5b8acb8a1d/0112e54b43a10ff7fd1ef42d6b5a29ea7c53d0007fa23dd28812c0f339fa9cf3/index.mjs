// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugagent-eval-feedback';
export const inject = [];

const SERVICE_KEY = 'drugagentEvalFeedback';
const VALID_ERROR_TYPES = ['hallucination', 'debugging', 'domain', 'format'];
const DEFAULT_BASELINE_TOLERANCE = 0.1;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function toFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// 纯逻辑：判定提交有效性。三条规则全部满足才算 valid。
// input: { codeRanWithoutError, producedSubmissionFile, formatCompliant,
//          score, baselineScore, tolerance }
export function evaluateSubmissionValidity(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('evaluateSubmissionValidity: input must be an object');
  }
  const {
    codeRanWithoutError,
    producedSubmissionFile,
    formatCompliant,
    score,
    baselineScore,
  } = input;
  const tolerance = input.tolerance === undefined ? DEFAULT_BASELINE_TOLERANCE : input.tolerance;

  if (typeof codeRanWithoutError !== 'boolean') {
    throw new TypeError('evaluateSubmissionValidity: codeRanWithoutError must be boolean');
  }
  if (typeof producedSubmissionFile !== 'boolean') {
    throw new TypeError('evaluateSubmissionValidity: producedSubmissionFile must be boolean');
  }
  if (typeof formatCompliant !== 'boolean') {
    throw new TypeError('evaluateSubmissionValidity: formatCompliant must be boolean');
  }
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new TypeError('evaluateSubmissionValidity: tolerance must be a non-negative finite number');
  }

  const reasons = [];
  if (!codeRanWithoutError) reasons.push('code-error');
  if (!producedSubmissionFile) reasons.push('missing-submission-file');
  if (!formatCompliant) reasons.push('format-noncompliant');

  const s = toFiniteNumber(score);
  const b = toFiniteNumber(baselineScore);
  let performanceOk = null;
  if (s === null || b === null) {
    reasons.push('missing-performance-evidence');
  } else {
    // 性能不得低于基线超过 tolerance 比例
    const floor = b * (1 - tolerance);
    performanceOk = s >= floor;
    if (!performanceOk) reasons.push('performance-below-baseline-tolerance');
  }

  const valid = reasons.length === 0;
  return {
    valid,
    reasons,
    performanceOk,
    floor: b === null ? null : b * (1 - tolerance),
  };
}

// 纯逻辑：把失败证据归类为四类错误模式之一。
// 依据显式信号，不做猜测；无法归类返回 null。
export function classifyFailure(signals) {
  if (!isPlainObject(signals)) {
    throw new TypeError('classifyFailure: signals must be an object');
  }
  const {
    claimedProgressWithoutEdit = false,
    fabricatedResult = false,
    unresolvedRuntimeError = false,
    domainMisuse = false,
    formatViolation = false,
  } = signals;
  for (const [k, v] of Object.entries({
    claimedProgressWithoutEdit,
    fabricatedResult,
    unresolvedRuntimeError,
    domainMisuse,
    formatViolation,
  })) {
    if (typeof v !== 'boolean') {
      throw new TypeError(`classifyFailure: ${k} must be boolean`);
    }
  }
  // 优先级：幻觉 > 格式 > 领域 > 调试
  if (claimedProgressWithoutEdit || fabricatedResult) return 'hallucination';
  if (formatViolation) return 'format';
  if (domainMisuse) return 'domain';
  if (unresolvedRuntimeError) return 'debugging';
  return null;
}

// 纯逻辑：根据关键功能缺失情况决定报告类型。
export function decideReportKind(missingCapabilities) {
  if (!Array.isArray(missingCapabilities)) {
    throw new TypeError('decideReportKind: missingCapabilities must be an array');
  }
  for (const c of missingCapabilities) {
    if (typeof c !== 'string' || c.length === 0) {
      throw new TypeError('decideReportKind: entries must be non-empty strings');
    }
  }
  return missingCapabilities.length > 0 ? 'failure' : 'performance';
}

// 纯逻辑：依据报告更新想法集。
// ideas: [{id, status:'pending'|'tried'|'discarded', score?}]
// report: {kind:'performance'|'failure', ideaId, score?, failureType?}
export function updateIdeaSpace(ideas, report) {
  if (!Array.isArray(ideas)) {
    throw new TypeError('updateIdeaSpace: ideas must be an array');
  }
  if (!isPlainObject(report)) {
    throw new TypeError('updateIdeaSpace: report must be an object');
  }
  const { kind, ideaId } = report;
  if (kind !== 'performance' && kind !== 'failure') {
    throw new TypeError('updateIdeaSpace: report.kind must be performance|failure');
  }
  if (typeof ideaId !== 'string' || ideaId.length === 0) {
    throw new TypeError('updateIdeaSpace: report.ideaId must be a non-empty string');
  }
  const next = ideas.map((idea) => {
    if (!isPlainObject(idea) || typeof idea.id !== 'string') {
      throw new TypeError('updateIdeaSpace: each idea must have string id');
    }
    return { ...idea };
  });
  const target = next.find((i) => i.id === ideaId);
  if (!target) {
    throw new Error(`updateIdeaSpace: unknown ideaId ${ideaId}`);
  }
  if (kind === 'failure') {
    target.status = 'discarded';
    target.failureType = report.failureType ?? null;
  } else {
    target.status = 'tried';
    const s = toFiniteNumber(report.score);
    if (s !== null) target.score = s;
  }
  return next;
}

// 从宿主 'tool/result' 事件的 data 派生失败描述文本。
// 真实契约：失败标志在 data.message.isError；data.error 是
// { name, code, reason? }（仅当 message.isError === true 时允许出现）。
// 非零退出码记录在正文（如 "[exit code: 3]"）且 isError=false，不在此计失败。
function toolFailureText(data) {
  const message = isPlainObject(data.message) ? data.message : null;
  const failed = (message !== null && message.isError === true) || data.error !== undefined;
  if (!failed) return null;
  const err = data.error;
  if (typeof err === 'string' && err.length > 0) return err;
  if (isPlainObject(err)) {
    if (typeof err.reason === 'string' && err.reason.length > 0) return err.reason;
    if (typeof err.code === 'string' && err.code.length > 0) return err.code;
    if (typeof err.name === 'string' && err.name.length > 0) return err.name;
  }
  return 'tool-error';
}

// 纯逻辑：从宿主会话事件序列累计统计。
// events: [{type, data}]，消费 dsh-session 的真实事件词汇：
//   'turn/start'     → turns + 1
//   'step/start'     → steps + 1
//   'tool/call'      → toolCalls + 1
//   'tool/result'    → message.isError === true（或 data.error 存在）时 toolFailures + 1
export function summarizeEvents(events) {
  if (!Array.isArray(events)) {
    throw new TypeError('summarizeEvents: events must be an array');
  }
  const stats = {
    steps: 0,
    toolCalls: 0,
    toolFailures: 0,
    turns: 0,
    lastError: null,
  };
  for (const ev of events) {
    if (!isPlainObject(ev) || typeof ev.type !== 'string') {
      throw new TypeError('summarizeEvents: each event must have string type');
    }
    const data = isPlainObject(ev.data) ? ev.data : {};
    switch (ev.type) {
      case 'step/start':
        stats.steps += 1;
        break;
      case 'turn/start':
        stats.turns += 1;
        break;
      case 'tool/call':
        stats.toolCalls += 1;
        break;
      case 'tool/result': {
        const failureText = toolFailureText(data);
        if (failureText !== null) {
          stats.toolFailures += 1;
          stats.lastError = failureText;
        }
        break;
      }
      default:
        break;
    }
  }
  return stats;
}

// 纯逻辑：生成报告对象。
export function buildReport({ kind, ideaId, stats, validity, failureType, missingCapabilities }) {
  if (kind !== 'performance' && kind !== 'failure') {
    throw new TypeError('buildReport: kind must be performance|failure');
  }
  if (typeof ideaId !== 'string' || ideaId.length === 0) {
    throw new TypeError('buildReport: ideaId must be a non-empty string');
  }
  if (failureType !== undefined && failureType !== null && !VALID_ERROR_TYPES.includes(failureType)) {
    throw new TypeError('buildReport: invalid failureType');
  }
  return {
    kind,
    ideaId,
    stats: isPlainObject(stats) ? { ...stats } : null,
    validity: isPlainObject(validity) ? { ...validity } : null,
    failureType: failureType ?? null,
    missingCapabilities: Array.isArray(missingCapabilities) ? [...missingCapabilities] : [],
  };
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.provide !== 'function') {
    throw new TypeError('drugagent-eval-feedback: ctx.provide is required');
  }
  const cfg = isPlainObject(config) ? config : {};
  const tolerance = cfg.baselineTolerance === undefined ? DEFAULT_BASELINE_TOLERANCE : cfg.baselineTolerance;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new TypeError('drugagent-eval-feedback: baselineTolerance must be non-negative finite number');
  }

  const sessions = new Map();

  function sessionKey(session) {
    if (session && typeof session.id === 'string' && session.id.length > 0) return session.id;
    if (session && session.header && typeof session.header.id === 'string') return session.header.id;
    return 'unknown';
  }

  function stateFor(session) {
    const id = sessionKey(session);
    let st = sessions.get(id);
    if (!st) {
      st = { events: [], reports: [], ideas: [], baselineScore: null };
      sessions.set(id, st);
    }
    return st;
  }

  const service = {
    recordEvent(session, event) {
      if (!isPlainObject(event) || typeof event.type !== 'string') {
        throw new TypeError('recordEvent: event must have string type');
      }
      const st = stateFor(session);
      st.events.push({ type: event.type, data: isPlainObject(event.data) ? { ...event.data } : {} });
    },
    setBaseline(session, baselineScore) {
      const b = toFiniteNumber(baselineScore);
      if (b === null) throw new TypeError('setBaseline: baselineScore must be finite number');
      stateFor(session).baselineScore = b;
    },
    setIdeas(session, ideas) {
      if (!Array.isArray(ideas)) throw new TypeError('setIdeas: ideas must be array');
      stateFor(session).ideas = ideas.map((i) => ({ ...i }));
    },
    getIdeas(session) {
      return stateFor(session).ideas.map((i) => ({ ...i }));
    },
    summarize(session) {
      return summarizeEvents(stateFor(session).events);
    },
    evaluate(session, submission) {
      const st = stateFor(session);
      const input = { ...submission };
      if (input.baselineScore === undefined && st.baselineScore !== null) {
        input.baselineScore = st.baselineScore;
      }
      if (input.tolerance === undefined) input.tolerance = tolerance;
      return evaluateSubmissionValidity(input);
    },
    report(session, spec) {
      const st = stateFor(session);
      const stats = summarizeEvents(st.events);
      const kind = spec && spec.missingCapabilities
        ? decideReportKind(spec.missingCapabilities)
        : (spec && spec.kind) || 'performance';
      const report = buildReport({
        kind,
        ideaId: spec && spec.ideaId ? spec.ideaId : 'unknown',
        stats,
        validity: spec && spec.validity ? spec.validity : null,
        failureType: spec && spec.failureType ? spec.failureType : null,
        missingCapabilities: spec && spec.missingCapabilities ? spec.missingCapabilities : [],
      });
      st.reports.push(report);
      if (st.ideas.length > 0) {
        try {
          st.ideas = updateIdeaSpace(st.ideas, {
            kind: report.kind,
            ideaId: report.ideaId,
            score: spec && spec.score,
            failureType: report.failureType,
          });
        } catch {
          // 未知 ideaId 不阻断报告生成
        }
      }
      return report;
    },
    reports(session) {
      return stateFor(session).reports.map((r) => ({ ...r }));
    },
    reset(session) {
      sessions.delete(sessionKey(session));
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        service.recordEvent(session, event);
      } catch {
        // 事件形状异常时忽略，不破坏宿主事件流
      }
    });
  }

  return service;
}

export default { name, inject, apply };