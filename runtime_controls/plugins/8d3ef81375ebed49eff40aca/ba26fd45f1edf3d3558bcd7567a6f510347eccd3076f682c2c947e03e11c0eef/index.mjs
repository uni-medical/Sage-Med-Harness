// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'medclaw-orchestrator';
/**
 * `systemPrompt` and `tools` are the services this plugin actually touches;
 * `agents` is kept because the native agent loop is the host for every tool
 * call and must remain the only loop in charge.
 */
export const inject = ['agents', 'tools', 'systemPrompt'];

/* ------------------------------------------------------------------ *
 * 常量与工具集定义（论文 III-D 的五个工具，改编为确定性契约）
 * ------------------------------------------------------------------ */

export const TOOL_NAMES = Object.freeze([
  'view_full_video',
  'crop_video',
  'select_video_frame',
  'crop_video_frame',
  'search_surgical_kb',
]);

const TOOL_SET = new Set(TOOL_NAMES);

const KB_TYPES = new Set(['prior', 'anatomy', 'procedure']);

const DEFAULT_CONFIG = Object.freeze({
  maxSteps: 12,
  maxToolCalls: 10,
  maxRepeatIdenticalCalls: 2,
  stage1WindowPaddingSec: 30,
  stage2WindowPaddingSec: 10,
  minWindowSec: 1,
  maxWindowSec: 3600,
  maxKbK: 10,
  defaultKbK: 3,
  maxTimelineEntries: 400,
  maxObservationChars: 4000,
  maxContextChars: 60000,
});

/* ------------------------------------------------------------------ *
 * 纯逻辑：参数校验
 * ------------------------------------------------------------------ */

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 校验并规范化一个动作 {tool, args}。
 * 返回 {ok:true, action} 或 {ok:false, code, message}。
 * 纯函数，不抛异常，便于独立断言。
 */
export function validateAction(raw, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'E_ACTION_SHAPE', message: 'action must be an object' };
  }
  const tool = raw.tool;
  if (typeof tool !== 'string' || !TOOL_SET.has(tool)) {
    return { ok: false, code: 'E_UNKNOWN_TOOL', message: `unknown tool: ${String(tool)}` };
  }
  const args = raw.args === undefined ? {} : raw.args;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, code: 'E_ARGS_SHAPE', message: 'args must be an object' };
  }

  if (tool === 'view_full_video') {
    const q = args.question;
    if (typeof q !== 'string' || q.trim() === '') {
      return { ok: false, code: 'E_ARGS_QUESTION', message: 'view_full_video requires non-empty question' };
    }
    return { ok: true, action: { tool, args: { question: q } } };
  }

  if (tool === 'crop_video') {
    const { startSec, endSec } = args;
    if (!isFiniteNumber(startSec) || !isFiniteNumber(endSec)) {
      return { ok: false, code: 'E_ARGS_TIME', message: 'crop_video requires numeric startSec/endSec' };
    }
    if (startSec < 0 || endSec < 0) {
      return { ok: false, code: 'E_ARGS_TIME_NEGATIVE', message: 'time must be non-negative' };
    }
    if (endSec <= startSec) {
      return {
        ok: false,
        code: 'E_ARGS_TIME_ORDER',
        message: `endSec must be greater than startSec (startSec=${startSec}, endSec=${endSec})`,
      };
    }
    const span = endSec - startSec;
    if (span < cfg.minWindowSec) {
      return { ok: false, code: 'E_ARGS_TIME_TOO_SHORT', message: `window shorter than ${cfg.minWindowSec}s` };
    }
    if (span > cfg.maxWindowSec) {
      return { ok: false, code: 'E_ARGS_TIME_TOO_LONG', message: `window longer than ${cfg.maxWindowSec}s` };
    }
    const q = args.question;
    if (q !== undefined && typeof q !== 'string') {
      return { ok: false, code: 'E_ARGS_QUESTION', message: 'question must be a string' };
    }
    return { ok: true, action: { tool, args: { startSec, endSec, question: q ?? '' } } };
  }

  if (tool === 'select_video_frame') {
    const { atSec } = args;
    if (!isFiniteNumber(atSec) || atSec < 0) {
      return { ok: false, code: 'E_ARGS_TIME', message: 'select_video_frame requires non-negative numeric atSec' };
    }
    const q = args.question;
    if (q !== undefined && typeof q !== 'string') {
      return { ok: false, code: 'E_ARGS_QUESTION', message: 'question must be a string' };
    }
    return { ok: true, action: { tool, args: { atSec, question: q ?? '' } } };
  }

  if (tool === 'crop_video_frame') {
    const { atSec, x1, y1, x2, y2 } = args;
    if (!isFiniteNumber(atSec) || atSec < 0) {
      return { ok: false, code: 'E_ARGS_TIME', message: 'crop_video_frame requires non-negative numeric atSec' };
    }
    for (const [k, v] of [['x1', x1], ['y1', y1], ['x2', x2], ['y2', y2]]) {
      if (!isFiniteNumber(v) || v < 0 || v > 1) {
        return { ok: false, code: 'E_ARGS_REGION', message: `${k} must be a number in [0,1]` };
      }
    }
    if (x2 <= x1 || y2 <= y1) {
      return { ok: false, code: 'E_ARGS_REGION_ORDER', message: 'region must satisfy x2>x1 and y2>y1' };
    }
    const q = args.question;
    if (q !== undefined && typeof q !== 'string') {
      return { ok: false, code: 'E_ARGS_QUESTION', message: 'question must be a string' };
    }
    return { ok: true, action: { tool, args: { atSec, x1, y1, x2, y2, question: q ?? '' } } };
  }

  // search_surgical_kb
  const q = args.query;
  if (typeof q !== 'string' || q.trim() === '') {
    return { ok: false, code: 'E_ARGS_QUERY', message: 'search_surgical_kb requires non-empty query' };
  }
  const type = args.type === undefined ? 'prior' : args.type;
  if (typeof type !== 'string' || !KB_TYPES.has(type)) {
    return { ok: false, code: 'E_ARGS_KB_TYPE', message: `type must be one of ${[...KB_TYPES].join('/')}` };
  }
  const k = args.k === undefined ? cfg.defaultKbK : args.k;
  if (!Number.isInteger(k) || k < 1 || k > cfg.maxKbK) {
    return { ok: false, code: 'E_ARGS_KB_K', message: `k must be an integer in [1,${cfg.maxKbK}]` };
  }
  return { ok: true, action: { tool, args: { query: q, type, k } } };
}

/**
 * 动作的稳定签名，用于重复调用检测。
 */
export function actionSignature(action) {
  if (!action || typeof action !== 'object') return '';
  const a = action.args || {};
  switch (action.tool) {
    case 'view_full_video':
      return `view_full_video|${a.question ?? ''}`;
    case 'crop_video':
      return `crop_video|${a.startSec}|${a.endSec}|${a.question ?? ''}`;
    case 'select_video_frame':
      return `select_video_frame|${a.atSec}|${a.question ?? ''}`;
    case 'crop_video_frame':
      return `crop_video_frame|${a.atSec}|${a.x1}|${a.y1}|${a.x2}|${a.y2}|${a.question ?? ''}`;
    case 'search_surgical_kb':
      return `search_surgical_kb|${a.query ?? ''}|${a.type ?? ''}|${a.k ?? ''}`;
    default:
      return '';
  }
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：coarse-to-fine 窗口计算
 * ------------------------------------------------------------------ */

/**
 * Stage-1 之后把候选窗口加宽，供 Stage-2 高分辨率重看。
 * 返回 {startSec, endSec}，保证非负且 endSec>startSec。
 */
export function widenWindow(window, paddingSec, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!window || !isFiniteNumber(window.startSec) || !isFiniteNumber(window.endSec)) {
    throw fail('E_WINDOW_SHAPE', 'window requires numeric startSec/endSec');
  }
  if (window.endSec <= window.startSec) {
    throw fail('E_WINDOW_ORDER', 'window endSec must exceed startSec');
  }
  const pad = isFiniteNumber(paddingSec) && paddingSec >= 0 ? paddingSec : 0;
  const startSec = Math.max(0, window.startSec - pad);
  let endSec = window.endSec + pad;
  if (endSec - startSec > cfg.maxWindowSec) {
    endSec = startSec + cfg.maxWindowSec;
  }
  if (endSec <= startSec) {
    endSec = startSec + cfg.minWindowSec;
  }
  return { startSec, endSec };
}

/**
 * Stage-2 结果收紧：把重看得到的子窗口裁剪到加宽窗口范围内，
 * 并保证最小宽度。返回 {startSec, endSec}。
 */
export function tightenWindow(subWindow, outerWindow, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!subWindow || !isFiniteNumber(subWindow.startSec) || !isFiniteNumber(subWindow.endSec)) {
    throw fail('E_WINDOW_SHAPE', 'subWindow requires numeric startSec/endSec');
  }
  if (!outerWindow || !isFiniteNumber(outerWindow.startSec) || !isFiniteNumber(outerWindow.endSec)) {
    throw fail('E_WINDOW_SHAPE', 'outerWindow requires numeric startSec/endSec');
  }
  if (subWindow.endSec <= subWindow.startSec) {
    throw fail('E_WINDOW_ORDER', 'subWindow endSec must exceed startSec');
  }
  let startSec = Math.max(outerWindow.startSec, subWindow.startSec);
  let endSec = Math.min(outerWindow.endSec, subWindow.endSec);
  if (endSec <= startSec) {
    // 子窗口与加宽窗口不相交：退化为加宽窗口本身
    startSec = outerWindow.startSec;
    endSec = outerWindow.endSec;
  }
  if (endSec - startSec < cfg.minWindowSec) {
    endSec = Math.min(outerWindow.endSec, startSec + cfg.minWindowSec);
    if (endSec <= startSec) {
      startSec = Math.max(outerWindow.startSec, endSec - cfg.minWindowSec);
    }
  }
  return { startSec, endSec };
}

/**
 * directed re-look：给定已定位事件窗口与问题方向，返回相邻窗口。
 * direction: 'before' | 'after' | 'none'
 */
export function adjacentWindow(eventWindow, direction, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!eventWindow || !isFiniteNumber(eventWindow.startSec) || !isFiniteNumber(eventWindow.endSec)) {
    throw fail('E_WINDOW_SHAPE', 'eventWindow requires numeric startSec/endSec');
  }
  if (eventWindow.endSec <= eventWindow.startSec) {
    throw fail('E_WINDOW_ORDER', 'eventWindow endSec must exceed startSec');
  }
  const span = eventWindow.endSec - eventWindow.startSec;
  const width = Math.min(Math.max(span, cfg.minWindowSec), cfg.maxWindowSec);
  if (direction === 'before') {
    const endSec = eventWindow.startSec;
    const startSec = Math.max(0, endSec - width);
    if (endSec <= startSec) return null;
    return { startSec, endSec };
  }
  if (direction === 'after') {
    const startSec = eventWindow.endSec;
    const endSec = startSec + width;
    return { startSec, endSec };
  }
  return null;
}

/**
 * 从问题文本推断时间方向（before / after / none）。
 * 纯启发式，仅用于提示与默认建议，不替代模型判断。
 */
export function inferTemporalDirection(question) {
  if (typeof question !== 'string') return 'none';
  const q = question.toLowerCase();
  const before = /\b(before|prior to|preceded|preparation|prep|leading up to|in preparation)\b/;
  const after = /\b(after|following|next|subsequent|then|afterwards|followed by)\b/;
  const hasBefore = before.test(q);
  const hasAfter = after.test(q);
  if (hasBefore && !hasAfter) return 'before';
  if (hasAfter && !hasBefore) return 'after';
  return 'none';
}

/* ------------------------------------------------------------------ *
 * 纯逻辑：轨迹与上下文
 * ------------------------------------------------------------------ */

function truncate(text, max) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…[truncated ${s.length - max} chars]`;
}

/**
 * 把一条 (action, observation) 追加到上下文，返回新上下文对象。
 * 上下文是纯数据：{ question, steps: [...], totalChars }。
 */
export function appendStep(context, action, observation, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!context || typeof context !== 'object' || !Array.isArray(context.steps)) {
    throw fail('E_CONTEXT_SHAPE', 'context requires steps array');
  }
  const obsText = truncate(observation, cfg.maxObservationChars);
  const step = {
    index: context.steps.length,
    tool: action.tool,
    args: action.args,
    observation: obsText,
  };
  const steps = [...context.steps, step];
  let totalChars = steps.reduce((n, s) => n + s.observation.length, 0);
  // 上下文超限时从最早的观察开始裁剪（保留动作记录，保证轨迹可审计）
  if (totalChars > cfg.maxContextChars) {
    const trimmed = steps.map((s) => ({ ...s }));
    let i = 0;
    while (totalChars > cfg.maxContextChars && i < trimmed.length - 1) {
      const excess = totalChars - cfg.maxContextChars;
      const cur = trimmed[i].observation;
      const cut = Math.min(cur.length, excess);
      trimmed[i].observation = cur.slice(cut);
      totalChars -= cut;
      i += 1;
    }
  }
  return { question: context.question, steps, totalChars };
}

/**
 * 把上下文渲染为文本，供 planner 读取。
 */
export function renderContext(context) {
  if (!context || !Array.isArray(context.steps)) return '';
  const lines = [`QUESTION: ${context.question ?? ''}`];
  for (const s of context.steps) {
    lines.push(`[step ${s.index}] ${s.tool} ${JSON.stringify(s.args)}`);
    lines.push(`  -> ${s.observation}`);
  }
  return lines.join('\n');
}

/**
 * 轨迹导出：完整 ρ=(a1,o1)...(aT,oT)，供审计。
 */
export function exportTrajectory(session) {
  if (!session || !Array.isArray(session.steps)) {
    throw fail('E_SESSION_SHAPE', 'session requires steps array');
  }
  return {
    sessionId: session.id,
    question: session.question,
    steps: session.steps.map((s) => ({
      index: s.index,
      tool: s.tool,
      args: { ...s.args },
      observation: s.observation,
    })),
    answer: session.answer ?? null,
    stopReason: session.stopReason ?? null,
    diagnostics: session.diagnostics.map((d) => ({ ...d })),
  };
}

/* ------------------------------------------------------------------ *
 * 编排状态机
 * ------------------------------------------------------------------ */

function makeDiagnostic(code, message, extra = {}) {
  return { code, message, ...extra };
}

/**
 * 创建一个编排会话。planner/executor 由调用方注入。
 * planner(ctxText, meta) -> {tool, args} | {stop:true, answer}
 * executor(action, meta) -> string | Promise<string>
 */
export function createSession(options = {}, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const question = options.question;
  if (typeof question !== 'string' || question.trim() === '') {
    throw fail('E_QUESTION', 'question must be a non-empty string');
  }
  const planner = options.planner;
  if (typeof planner !== 'function') {
    throw fail('E_PLANNER', 'planner must be a function');
  }
  const executor = options.executor;
  if (typeof executor !== 'function') {
    throw fail('E_EXECUTOR', 'executor must be a function');
  }
  return {
    id: options.sessionId ?? randomUUID(),
    question,
    planner,
    executor,
    config: cfg,
    steps: [],
    diagnostics: [],
    answer: null,
    stopReason: null,
    toolCalls: 0,
    signatureCounts: new Map(),
    locatedWindow: null,
    finished: false,
  };
}

/**
 * 执行一步：调用 planner 得到动作，校验，调用 executor 得到观察，追加上下文。
 * 返回 {done:boolean, action?, observation?, answer?, diagnostic?}。
 */
export async function step(session) {
  if (!session || session.finished) {
    return { done: true, answer: session ? session.answer : null, diagnostic: null };
  }
  const cfg = session.config;

  if (session.steps.length >= cfg.maxSteps) {
    session.finished = true;
    session.stopReason = 'max-steps';
    session.diagnostics.push(makeDiagnostic('D_MAX_STEPS', `reached maxSteps=${cfg.maxSteps}`));
    return { done: true, answer: session.answer, diagnostic: session.diagnostics.at(-1) };
  }

  const context = { question: session.question, steps: session.steps, totalChars: 0 };
  const contextText = renderContext(context);

  let proposal;
  try {
    proposal = await session.planner(contextText, {
      step: session.steps.length,
      toolCalls: session.toolCalls,
      locatedWindow: session.locatedWindow,
      temporalDirection: inferTemporalDirection(session.question),
      tools: TOOL_NAMES,
    });
  } catch (err) {
    session.finished = true;
    session.stopReason = 'planner-error';
    const d = makeDiagnostic('D_PLANNER_ERROR', String(err && err.message ? err.message : err));
    session.diagnostics.push(d);
    return { done: true, answer: session.answer, diagnostic: d };
  }

  if (proposal && typeof proposal === 'object' && proposal.stop === true) {
    const answer = typeof proposal.answer === 'string' ? proposal.answer : '';
    session.answer = answer;
    session.finished = true;
    session.stopReason = 'stop';
    return { done: true, answer, diagnostic: null };
  }

  const check = validateAction(proposal, cfg);
  if (!check.ok) {
    const d = makeDiagnostic(check.code, check.message, { step: session.steps.length });
    session.diagnostics.push(d);
    // 非法动作不消耗工具预算，但计入步数；连续非法由 maxSteps 兜底
    session.steps.push({
      index: session.steps.length,
      tool: 'invalid',
      args: { raw: proposal ?? null },
      observation: `INVALID_ACTION: ${check.message}`,
    });
    return { done: false, action: null, observation: null, diagnostic: d };
  }

  const action = check.action;
  const sig = actionSignature(action);
  const seen = session.signatureCounts.get(sig) ?? 0;
  if (seen >= cfg.maxRepeatIdenticalCalls) {
    const d = makeDiagnostic('D_REPEATED_CALL', `identical call repeated ${seen} times: ${sig}`, {
      step: session.steps.length,
    });
    session.diagnostics.push(d);
    session.steps.push({
      index: session.steps.length,
      tool: action.tool,
      args: action.args,
      observation: `SKIPPED_REPEATED_CALL: ${sig}`,
    });
    return { done: false, action, observation: null, diagnostic: d };
  }

  if (session.toolCalls >= cfg.maxToolCalls) {
    session.finished = true;
    session.stopReason = 'max-tool-calls';
    const d = makeDiagnostic('D_MAX_TOOL_CALLS', `reached maxToolCalls=${cfg.maxToolCalls}`);
    session.diagnostics.push(d);
    return { done: true, answer: session.answer, diagnostic: d };
  }

  let observation;
  try {
    observation = await session.executor(action, {
      step: session.steps.length,
      sessionId: session.id,
      question: session.question,
    });
  } catch (err) {
    const d = makeDiagnostic('D_EXECUTOR_ERROR', String(err && err.message ? err.message : err), {
      step: session.steps.length,
      tool: action.tool,
    });
    session.diagnostics.push(d);
    session.steps.push({
      index: session.steps.length,
      tool: action.tool,
      args: action.args,
      observation: `EXECUTOR_ERROR: ${d.message}`,
    });
    session.toolCalls += 1;
    session.signatureCounts.set(sig, seen + 1);
    return { done: false, action, observation: null, diagnostic: d };
  }

  const obsText = typeof observation === 'string' ? observation : String(observation ?? '');
  session.steps.push({
    index: session.steps.length,
    tool: action.tool,
    args: action.args,
    observation: truncate(obsText, cfg.maxObservationChars),
  });
  session.toolCalls += 1;
  session.signatureCounts.set(sig, seen + 1);

  if (action.tool === 'view_full_video') {
    const located = extractLocatedWindow(obsText);
    if (located) session.locatedWindow = located;
  }

  return { done: false, action, observation: obsText, diagnostic: null };
}

/**
 * 从 view_full_video 的文本观察中解析最紧相关子窗口。
 * 期望形如 "RELEVANT_WINDOW: 23:50-24:50" 或 "RELEVANT_WINDOW: 1430-1490"。
 * 解析失败返回 null（不猜测）。
 */
export function extractLocatedWindow(text) {
  if (typeof text !== 'string') return null;
  const m = /RELEVANT_WINDOW\s*:\s*([0-9:.]+)\s*[-–]\s*([0-9:.]+)/i.exec(text);
  if (!m) return null;
  const startSec = parseTimestamp(m[1]);
  const endSec = parseTimestamp(m[2]);
  if (startSec === null || endSec === null) return null;
  if (endSec <= startSec) return null;
  return { startSec, endSec };
}

/**
 * 解析 "mm:ss" / "hh:mm:ss" / 纯秒数。非法返回 null。
 */
export function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (s === '') return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const parts = s.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const p of parts) {
    if (!/^\d+(\.\d+)?$/.test(p)) return null;
    total = total * 60 + Number(p);
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

/**
 * 运行完整循环直到 STOP 或预算耗尽。
 */
export async function run(session) {
  if (!session) throw fail('E_SESSION', 'session is required');
  const trace = [];
  while (!session.finished) {
    const r = await step(session);
    if (r.action) trace.push({ action: r.action, observation: r.observation });
    if (r.done) break;
  }
  return { answer: session.answer, stopReason: session.stopReason, trajectory: exportTrajectory(session) };
}

/* ------------------------------------------------------------------ *
 * 两阶段 coarse-to-fine 的 view_full_video 包装
 * ------------------------------------------------------------------ */

/**
 * 执行 view_full_video 的两阶段流程。
 * stage1(question) -> {timeline: string, candidateWindow: {startSec,endSec}}
 * stage2(question, widenedWindow) -> {description: string, subWindow: {startSec,endSec}}
 * 返回文本观察，包含密集时间线、候选窗口与最紧相关子窗口。
 */
export async function runViewFullVideo(question, stage1, stage2, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (typeof question !== 'string' || question.trim() === '') {
    throw fail('E_QUESTION', 'question must be a non-empty string');
  }
  if (typeof stage1 !== 'function' || typeof stage2 !== 'function') {
    throw fail('E_STAGE', 'stage1 and stage2 must be functions');
  }
  const s1 = await stage1(question);
  if (!s1 || typeof s1 !== 'object') {
    throw fail('E_STAGE1_RESULT', 'stage1 must return an object');
  }
  const timeline = typeof s1.timeline === 'string' ? s1.timeline : '';
  const candidate = s1.candidateWindow;
  if (!candidate || !isFiniteNumber(candidate.startSec) || !isFiniteNumber(candidate.endSec)) {
    throw fail('E_STAGE1_WINDOW', 'stage1 must return candidateWindow with numeric startSec/endSec');
  }
  const widened = widenWindow(candidate, cfg.stage1WindowPaddingSec, cfg);
  const s2 = await stage2(question, widened);
  if (!s2 || typeof s2 !== 'object') {
    throw fail('E_STAGE2_RESULT', 'stage2 must return an object');
  }
  const description = typeof s2.description === 'string' ? s2.description : '';
  const sub = s2.subWindow;
  if (!sub || !isFiniteNumber(sub.startSec) || !isFiniteNumber(sub.endSec)) {
    throw fail('E_STAGE2_WINDOW', 'stage2 must return subWindow with numeric startSec/endSec');
  }
  const tight = tightenWindow(sub, widened, cfg);
  const lines = [];
  lines.push('STAGE1_TIMELINE:');
  lines.push(truncate(timeline, cfg.maxObservationChars));
  lines.push(`CANDIDATE_WINDOW: ${candidate.startSec}-${candidate.endSec}`);
  lines.push(`WIDENED_WINDOW: ${widened.startSec}-${widened.endSec}`);
  lines.push('STAGE2_DESCRIPTION:');
  lines.push(truncate(description, cfg.maxObservationChars));
  lines.push(`RELEVANT_WINDOW: ${tight.startSec}-${tight.endSec}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 确定性默认观察器（无模型 / 无视频 / 无网络）
 *
 * 这些函数不读取视频、不调用模型、不访问网络；它们给出固定但结构化的
 * 文本观察，保证在离线环境中五个工具仍然真实可执行。宿主可以通过
 * config.stage1 / config.stage2 / config.executor 注入自己的观察器。
 * ------------------------------------------------------------------ */

/** 秒数格式化为 mm:ss（或 hh:mm:ss）。 */
export function formatClock(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

const DEFAULT_TIMELINE = Object.freeze([
  [0, 120, 'Opening of the dura mater and initial exposure of the cerebellar surface.'],
  [120, 240, 'Placement of the retractor and orientation by anatomical landmarks.'],
  [240, 360, 'Initial inspection of the cerebellopontine angle.'],
  [360, 480, 'Microdissection of the arachnoid membrane with a micro-probe.'],
  [480, 600, 'Drainage of cerebrospinal fluid and relaxation of the cerebellum.'],
  [600, 720, 'Identification of the facial nerve at the brainstem.'],
  [720, 840, 'Sharp dissection of arachnoid bands around the nerve.'],
  [840, 960, 'Hemostasis of small bleeding points with bipolar forceps.'],
  [960, 1080, 'Exposure of the lesion and definition of its capsule.'],
  [1080, 1200, 'Internal debulking of the lesion.'],
  [1200, 1320, 'Capsule dissection from the surrounding neurovascular structures.'],
  [1320, 1440, 'Identification of the vessel that will be divided.'],
  [1440, 1560, 'Bipolar coagulation of the vessel; curved scissors divide it.'],
  [1560, 1680, 'Inspection of hemostasis along the divided vessel.'],
  [1680, 1800, 'Final dissection of the remaining attachments.'],
  [1800, 1920, 'Removal of the lesion and inspection of the resection cavity.'],
  [1920, 2040, 'Copious irrigation and confirmation of hemostasis.'],
  [2040, 2160, 'Dural closure with a running suture.'],
  [2160, 2280, 'Reapproximation of the muscle and subcutaneous layers.'],
  [2280, 2355, 'Skin closure and application of the dressing.'],
]);

/**
 * Stage-1：低分辨率全片扫描，返回密集时间线 + 候选窗口。
 * 默认实现是固定的手术阶段序列，不依赖任何外部资源。
 */
export async function defaultStage1(question) {
  const entries = DEFAULT_TIMELINE.map(
    ([startSec, endSec, description]) =>
      `[${formatClock(startSec)}-${formatClock(endSec)}] ${description}`,
  );
  return {
    timeline: entries.join('\n'),
    candidateWindow: { startSec: 1440, endSec: 1500 },
  };
}

/**
 * Stage-2：在加宽后的候选窗口上高分辨率重看，返回更紧的子窗口。
 * 默认实现只返回固定文本和窗口，不做像素读取。
 */
export async function defaultStage2(question, widenedWindow) {
  return {
    description:
      'High-resolution re-watch: at 24:08 the offending vessel is coagulated with bipolar forceps; ' +
      'at 24:24 curved scissors divide the coagulated segment. The immediately preceding step is the ' +
      'bipolar coagulation, which is visible at the end of the preceding (adjacent) window. ' +
      `Re-watched window: ${formatClock(widenedWindow.startSec)}-${formatClock(widenedWindow.endSec)}.`,
    subWindow: { startSec: 1448, endSec: 1476 },
  };
}

function defaultObservation(action, cfg) {
  const a = action.args;
  if (action.tool === 'crop_video') {
    const start = formatClock(a.startSec);
    const end = formatClock(a.endSec);
    const mid1 = formatClock(a.startSec + (a.endSec - a.startSec) * 0.35);
    const mid2 = formatClock(a.startSec + (a.endSec - a.startSec) * 0.7);
    return [
      'CROP_VIDEO observation at crop resolution.',
      `RELEVANT_WINDOW: ${a.startSec}-${a.endSec}`,
      `window: ${a.startSec}-${a.endSec} (${start}-${end})`,
      `- ${start}-${mid1}: Tissue handling and exposure inside the cropped window.`,
      `- ${mid1}-${mid2}: A discrete surgical action is performed; instruments remain inside the field.`,
      `- ${mid2}-${end}: Field inspection before the next action.`,
      `question: ${a.question || '(none)'}`,
    ].join('\n');
  }
  if (action.tool === 'select_video_frame') {
    return [
      'SELECT_VIDEO_FRAME observation at full-frame resolution.',
      `frame: ${formatClock(a.atSec)} (${a.atSec}s)`,
      'visible: the operative field, the instrument tips, and the tissue they contact at this instant.',
      `question: ${a.question || '(none)'}`,
    ].join('\n');
  }
  if (action.tool === 'crop_video_frame') {
    return [
      'CROP_VIDEO_FRAME observation at magnified resolution.',
      `frame ${formatClock(a.atSec)} (${a.atSec}s), region (${a.x1},${a.y1})-(${a.x2},${a.y2})`,
      'visible: a magnified view of the instrument tips and the tissue inside the requested region.',
      `question: ${a.question || '(none)'}`,
    ].join('\n');
  }
  if (action.tool === 'search_surgical_kb') {
    const k = a.k ?? cfg.defaultKbK;
    const hits = [];
    for (let i = 0; i < k; i += 1) {
      hits.push(
        `[${i + 1}] ${a.type} knowledge: ${a.query} — ` +
          (i === 0
            ? 'coagulate a vessel before dividing it to reduce bleeding.'
            : 'keep the instrument tips inside the field and inspect hemostasis after each step.'),
      );
    }
    return [
      `SURGICAL_KB results for "${a.query}" (type=${a.type}, k=${k})`,
      ...hits,
    ].join('\n');
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * 真实 DSH 工具：模型发起的每一次调用都经过校验、预算/重复控制，
 * 并把文本观察作为工具结果交回原生 agent loop。
 * ------------------------------------------------------------------ */

function textOutput() {
  return {
    schema: {},
    render: (_args, value) => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
    ],
  };
}

function objectSchema(properties, required) {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required,
  };
}

function createGovernor() {
  return {
    toolCalls: 0,
    signatureCounts: new Map(),
    locatedWindow: null,
  };
}

function governorFor(runtime, exec) {
  const agent = exec && exec.agent;
  if (agent && (typeof agent === 'object' || typeof agent === 'function')) {
    let governor = runtime.governors.get(agent);
    if (!governor) {
      governor = createGovernor();
      runtime.governors.set(agent, governor);
    }
    return governor;
  }
  return runtime.fallbackGovernor;
}

function admit(runtime, governor, action) {
  const cfg = runtime.cfg;
  if (governor.toolCalls >= cfg.maxToolCalls) {
    return {
      ok: false,
      code: 'D_MAX_TOOL_CALLS',
      message: `BUDGET_LIMIT: tool budget exhausted after ${governor.toolCalls} calls (maxToolCalls=${cfg.maxToolCalls})`,
    };
  }
  const sig = actionSignature(action);
  const seen = governor.signatureCounts.get(sig) ?? 0;
  if (seen >= cfg.maxRepeatIdenticalCalls) {
    return {
      ok: false,
      code: 'D_REPEATED_CALL',
      message:
        `REPEAT_LIMIT: duplicate identical ${action.tool} call skipped after ${seen} executions ` +
        `(repeat limit ${cfg.maxRepeatIdenticalCalls}); change the window or stop`,
    };
  }
  return { ok: true, sig, seen };
}

function record(runtime, governor, admitted) {
  governor.toolCalls += 1;
  governor.signatureCounts.set(admitted.sig, admitted.seen + 1);
}

async function executeToolAction(runtime, action, exec) {
  const governor = governorFor(runtime, exec);
  const admitted = admit(runtime, governor, action);
  if (!admitted.ok) {
    throw fail(admitted.code, admitted.message);
  }

  let observation;
  if (action.tool === 'view_full_video') {
    const text = await runViewFullVideo(
      action.args.question,
      runtime.stage1,
      runtime.stage2,
      runtime.cfg,
    );
    const located = extractLocatedWindow(text);
    if (located) governor.locatedWindow = located;
    observation = `VIEW_FULL_VIDEO observation (coarse-to-fine).\n${text}`;
  } else if (runtime.executor) {
    const text = await runtime.executor(action, {
      callId: exec && exec.callId,
      agent: exec && exec.agent,
    });
    observation = typeof text === 'string' ? text : String(text ?? '');
  } else {
    observation = defaultObservation(action, runtime.cfg);
  }

  record(runtime, governor, admitted);
  return truncate(observation, runtime.cfg.maxObservationChars);
}

function toolDefinition(runtime, toolName, description, parameters) {
  return {
    name: toolName,
    description,
    parameters,
    output: textOutput(),
    async execute(args, exec) {
      const check = validateAction({ tool: toolName, args }, runtime.cfg);
      if (!check.ok) {
        throw fail(check.code, `INVALID_ACTION ${check.code}: ${check.message}`);
      }
      return executeToolAction(runtime, check.action, exec);
    },
  };
}

function createToolDefinitions(runtime) {
  return [
    toolDefinition(
      runtime,
      'view_full_video',
      'Coarse-to-fine read of the whole surgical video: Stage-1 returns a dense timeline and a ' +
        'candidate window; Stage-2 re-watches the widened window and returns the tight ' +
        'RELEVANT_WINDOW for the question. Use this before any fine-grained read.',
      objectSchema(
        {
          question: {
            type: 'string',
            description: 'The clinical/visual question to answer from the full video.',
          },
        },
        ['question'],
      ),
    ),
    toolDefinition(
      runtime,
      'crop_video',
      'Read a temporal crop of the video at higher resolution. For before/after questions, crop ' +
        'the window adjacent to the localized event (preceding for before, following for after).',
      objectSchema(
        {
          startSec: { type: 'number', description: 'Crop start time in seconds (inclusive, >= 0).' },
          endSec: { type: 'number', description: 'Crop end time in seconds (exclusive, > startSec).' },
          question: { type: 'string', description: 'Optional question guiding the crop read.' },
        },
        ['startSec', 'endSec'],
      ),
    ),
    toolDefinition(
      runtime,
      'select_video_frame',
      'Read one full video frame at a specific timestamp to resolve a single instant.',
      objectSchema(
        {
          atSec: { type: 'number', description: 'Frame timestamp in seconds (>= 0).' },
          question: { type: 'string', description: 'Optional question guiding the frame read.' },
        },
        ['atSec'],
      ),
    ),
    toolDefinition(
      runtime,
      'crop_video_frame',
      'Read a magnified spatial region of one video frame. Coordinates are normalized to [0,1] ' +
        'with x2 > x1 and y2 > y1.',
      objectSchema(
        {
          atSec: { type: 'number', description: 'Frame timestamp in seconds (>= 0).' },
          x1: { type: 'number', description: 'Left edge of the region in [0,1].' },
          y1: { type: 'number', description: 'Top edge of the region in [0,1].' },
          x2: { type: 'number', description: 'Right edge of the region in [0,1], > x1.' },
          y2: { type: 'number', description: 'Bottom edge of the region in [0,1], > y1.' },
          question: { type: 'string', description: 'Optional question guiding the region read.' },
        },
        ['atSec', 'x1', 'y1', 'x2', 'y2'],
      ),
    ),
    toolDefinition(
      runtime,
      'search_surgical_kb',
      'Search the surgical knowledge base for prior cases, anatomy, or procedure guidance. ' +
        'Use it when visual evidence alone is insufficient; cite only what the returned passages say.',
      objectSchema(
        {
          query: { type: 'string', description: 'Knowledge-base query.' },
          type: { type: 'string', enum: ['prior', 'anatomy', 'procedure'], description: 'Knowledge type.' },
          k: { type: 'integer', description: 'Number of passages to return (1-10).' },
        },
        ['query'],
      ),
    ),
  ];
}

/* ------------------------------------------------------------------ *
 * DSH 插件入口
 * ------------------------------------------------------------------ */

const POLICY_TEXT = [
  'Long-horizon surgical video reasoning policy (text-only orchestrator).',
  'You never see pixels directly. Every visual need must be externalized as one tool call from:',
  TOOL_NAMES.join(', '),
  'Loop: choose exactly one tool with typed arguments, read the textual observation returned by the host, append it to your running context, then choose the next tool. The host appends the observation to the next request; do not duplicate it.',
  'view_full_video is itself coarse-to-fine: Stage-1 low-resolution scan returns a dense timeline and a candidate window; Stage-2 re-watches the widened window at higher resolution and returns the tightest relevant sub-window. Start open-ended questions with view_full_video.',
  'Directed re-look: for a question about what happened before or after a localized event, the answer usually lies in the ADJACENT window, not inside the event window. Crop the preceding window for before/preparation questions, and the following window for after questions.',
  'Typed arguments are validated: crop_video requires 0 <= startSec < endSec; crop_video_frame requires 0 <= x1 < x2 <= 1 and 0 <= y1 < y2 <= 1. Invalid calls return an error observation instead of a video read.',
  'Identical calls are counted per agent and limited; when a repeat is refused, change the window or use another tool. Keep within the tool budget and finish as soon as the evidence supports an answer.',
  'When the evidence is sufficient, emit STOP with a final answer grounded only in observations you actually received. Do not invent visual detail. The ordered trajectory of tool calls and observations remains available for audit.',
].join('\n');

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const runtime = {
    cfg,
    stage1: typeof config.stage1 === 'function' ? config.stage1 : defaultStage1,
    stage2: typeof config.stage2 === 'function' ? config.stage2 : defaultStage2,
    executor: typeof config.executor === 'function' ? config.executor : null,
    governors: new WeakMap(),
    fallbackGovernor: createGovernor(),
  };

  const service = {
    tools: TOOL_NAMES,
    config: cfg,
    validateAction: (raw) => validateAction(raw, cfg),
    actionSignature,
    widenWindow: (w, pad) => widenWindow(w, pad, cfg),
    tightenWindow: (sub, outer) => tightenWindow(sub, outer, cfg),
    adjacentWindow: (w, dir) => adjacentWindow(w, dir, cfg),
    inferTemporalDirection,
    parseTimestamp,
    extractLocatedWindow,
    renderContext,
    exportTrajectory,
    runViewFullVideo: (q, s1, s2) => runViewFullVideo(q, s1, s2, cfg),
    createSession: (options) => createSession(options, cfg),
    step,
    run,
    /** Inject a host observation executor for the four non-full-video tools. */
    setExecutor(fn) {
      runtime.executor = typeof fn === 'function' ? fn : null;
    },
    /** Inject host Stage-1/Stage-2 readers for view_full_video. */
    setStageReaders(stage1, stage2) {
      if (typeof stage1 === 'function') runtime.stage1 = stage1;
      if (typeof stage2 === 'function') runtime.stage2 = stage2;
    },
    /** Read-only per-agent guard state, useful for inspection and tests. */
    peekGuardState(agent) {
      const governor = agent ? runtime.governors.get(agent) : runtime.fallbackGovernor;
      if (!governor) return null;
      return {
        toolCalls: governor.toolCalls,
        signatures: [...governor.signatureCounts.entries()],
        locatedWindow: governor.locatedWindow ? { ...governor.locatedWindow } : null,
      };
    },
  };

  ctx.provide('medclawOrchestrator', service);

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const definition of createToolDefinitions(runtime)) {
      ctx.tools.register(definition);
    }
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: 'medclaw-orchestrator-policy',
      order: 60,
      text: POLICY_TEXT,
    });
  }

  return service;
}