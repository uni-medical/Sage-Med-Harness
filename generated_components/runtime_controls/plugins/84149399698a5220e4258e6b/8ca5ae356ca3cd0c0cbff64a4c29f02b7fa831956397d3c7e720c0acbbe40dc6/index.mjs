// LOCKED: false
export const name = 'med-review-answer-control';
export const inject = ['tools'];

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonField(value, label) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new Error(label + ' 必须是对象或合法 JSON 字符串');
  }
}

export function normalizePair(value, label = 'pair') {
  const data = parseJsonField(value, label);
  if (!isPlainObject(data)) throw new Error(label + ' 必须是对象');
  const evidence = data.evidence;
  const answer = data.answer;
  if (typeof evidence !== 'string' || evidence.trim().length === 0) {
    throw new Error(label + '.evidence 必须是非空字符串');
  }
  if (typeof answer !== 'string' || answer.trim().length === 0) {
    throw new Error(label + '.answer 必须是非空字符串');
  }
  return { evidence, answer };
}

export function normalizeVerdict(value) {
  if (value === undefined || value === null) return null;
  const data = parseJsonField(value, 'verdict');
  if (!isPlainObject(data)) throw new Error('verdict 必须是对象');
  if (typeof data.consistent !== 'boolean') throw new Error('verdict.consistent 必须是布尔值');
  const out = { consistent: data.consistent };
  if (data.correctedAnswer !== undefined) {
    if (typeof data.correctedAnswer !== 'string' || data.correctedAnswer.trim().length === 0) throw new Error('verdict.correctedAnswer 必须是非空字符串');
    out.correctedAnswer = data.correctedAnswer;
  }
  if (data.correctedEvidence !== undefined) {
    if (typeof data.correctedEvidence !== 'string' || data.correctedEvidence.trim().length === 0) throw new Error('verdict.correctedEvidence 必须是非空字符串');
    out.correctedEvidence = data.correctedEvidence;
  }
  if (data.action !== undefined) {
    if (typeof data.action !== 'string' || data.action.trim().length === 0) throw new Error('verdict.action 必须是非空字符串');
    out.action = data.action;
  }
  if (data.reason !== undefined) {
    if (typeof data.reason !== 'string') throw new Error('verdict.reason 必须是字符串');
    out.reason = data.reason;
  }
  return out;
}

export function normalizeReviewInput(input) {
  if (!isPlainObject(input)) throw new Error('input 必须是对象');
  if (typeof input.reviewEnabled !== 'boolean') throw new Error('reviewEnabled 必须是布尔值');
  const pair = normalizePair(input.pair, 'pair');
  let draft = null;
  if (input.draft !== undefined && input.draft !== null) {
    if (typeof input.draft !== 'string' || input.draft.trim().length === 0) throw new Error('draft 必须是非空字符串');
    draft = input.draft;
  }
  const verdict = normalizeVerdict(input.verdict);
  return { pair, reviewEnabled: input.reviewEnabled, draft, verdict };
}

export function createReviewState() {
  return { reviewEnabled: null, current: null, version: 0, pending: false, status: 'empty', draft: null, trace: [] };
}

function makeTraceRow(patch) {
  const row = {
    version: patch.version === undefined ? null : patch.version,
    reviewEnabled: patch.reviewEnabled === undefined ? null : patch.reviewEnabled,
    phase: patch.phase === undefined ? null : patch.phase,
    consistent: patch.consistent === undefined ? null : patch.consistent,
    method: patch.method === undefined ? null : patch.method,
    original: patch.original === undefined ? null : patch.original,
    forwarded: patch.forwarded === undefined ? null : patch.forwarded,
    reason: patch.reason === undefined ? null : patch.reason
  };
  if (patch.tool !== undefined) row.tool = patch.tool;
  return row;
}

function makeResult(state, extra) {
  const base = {
    status: state.status,
    reviewEnabled: state.reviewEnabled,
    version: state.version,
    pending: !!state.pending,
    reviewedPair: state.pending ? null : state.current,
    allowed: state.pending ? false : true,
    reviewTrace: state.trace.slice()
  };
  return extra ? { ...base, ...extra } : base;
}

function buildReviewToolArgs(norm) {
  const pair = norm.pair;
  const payload = { operation: 'review-evidence-answer-consistency', pair: { evidence: pair.evidence, answer: pair.answer } };
  if (norm.draft) payload.draft = norm.draft;
  return payload;
}

export function beginReview(state, norm, reviewToolName) {
  const prev = state ?? createReviewState();
  const toolName = typeof reviewToolName === 'string' && reviewToolName.trim() ? reviewToolName.trim() : null;
  if (!norm.reviewEnabled) {
    const version = prev.version + 1;
    const row = makeTraceRow({ version, reviewEnabled: false, phase: 'pass-through-disabled', original: norm.pair, forwarded: norm.pair });
    const next = { ...prev, reviewEnabled: false, current: norm.pair, draft: norm.draft, pending: false, status: 'pass-through-disabled', version, trace: [...prev.trace, row] };
    return { next, effect: { type: 'pass-through' }, result: makeResult(next) };
  }
  if (norm.verdict) {
    const seeded = { ...prev, reviewEnabled: true, draft: norm.draft };
    return finalizeReview(seeded, norm, norm.verdict);
  }
  if (toolName) {
    const row = makeTraceRow({ version: null, reviewEnabled: true, phase: 'pending-review', original: norm.pair, tool: toolName });
    const next = { ...prev, reviewEnabled: true, current: norm.pair, draft: norm.draft, pending: true, status: 'pending-review', trace: [...prev.trace, row] };
    return { next, effect: { type: 'call-review-tool', toolName }, result: makeResult(next) };
  }
  const reason = '复核已启用，但缺少协调器判定 verdict 或已注册的 reviewTool 配置，停止复核。';
  const missing = ['verdict', 'reviewTool'];
  const row = makeTraceRow({ version: null, reviewEnabled: true, phase: 'missing-verdict', original: norm.pair, reason });
  const next = { ...prev, reviewEnabled: true, current: norm.pair, draft: norm.draft, pending: true, status: 'missing-verdict', trace: [...prev.trace, row] };
  return { next, effect: { type: 'missing-verdict', missing }, result: makeResult(next, { reason, missing }) };
}

export function finalizeReview(state, norm, verdict) {
  const prev = state ?? createReviewState();
  const v = normalizeVerdict(verdict);
  if (!v) throw new Error('verdict 不能为空');
  const pair = normalizePair(norm.pair, 'pair');
  const traceBase = prev.status === 'pending-review' && prev.trace.length && prev.trace[prev.trace.length - 1].phase === 'pending-review' ? prev.trace.slice(0, -1) : prev.trace;
  const enabled = { ...prev, reviewEnabled: true, draft: norm.draft, current: pair };
  if (v.consistent) {
    const version = prev.version + 1;
    const row = makeTraceRow({ version, reviewEnabled: true, phase: 'consistent', consistent: true, method: 'accept-expert', original: pair, forwarded: pair, reason: v.reason ?? null });
    const next = { ...enabled, pending: false, status: 'consistent', version, trace: [...traceBase, row] };
    return { next, effect: { type: 'consistent' }, result: makeResult(next) };
  }
  const correctedAnswer = v.correctedAnswer ?? norm.draft ?? null;
  const correctedEvidence = v.correctedEvidence ?? null;
  if (correctedAnswer === null && correctedEvidence === null) {
    const reason = v.reason ?? '证据链与答案不一致，且未提供协调器草案或修订结果，停止下发。';
    const row = makeTraceRow({ version: null, reviewEnabled: true, phase: 'pending-correction', consistent: false, original: pair, reason });
    const next = { ...enabled, pending: true, status: 'pending-correction', trace: [...traceBase, row] };
    return { next, effect: { type: 'pending-correction' }, result: makeResult(next, { reason, missing: ['draft', 'verdict.correctedAnswer', 'verdict.correctedEvidence'] }) };
  }
  const finalPair = { evidence: correctedEvidence ?? pair.evidence, answer: correctedAnswer ?? pair.answer };
  const version = prev.version + 1;
  const method = v.action ?? 'coordinator-correct';
  const row = makeTraceRow({ version, reviewEnabled: true, phase: 'corrected', consistent: false, method, original: pair, forwarded: finalPair, reason: v.reason ?? null });
  const next = { ...enabled, current: finalPair, pending: false, status: 'corrected', version, trace: [...traceBase, row] };
  return { next, effect: { type: 'corrected' }, result: makeResult(next) };
}

export function blockReview(state, norm, status, reason, missing) {
  const prev = state ?? createReviewState();
  const safeStatus = typeof status === 'string' && status ? status : 'review-tool-failed';
  const safeReason = typeof reason === 'string' && reason ? reason : 'reviewTool 调用失败';
  const pair = normalizePair(norm.pair, 'pair');
  const row = makeTraceRow({ version: null, reviewEnabled: norm.reviewEnabled, phase: safeStatus, original: pair, reason: safeReason });
  const traceBase = prev.status === 'pending-review' && prev.trace.length && prev.trace[prev.trace.length - 1].phase === 'pending-review' ? prev.trace.slice(0, -1) : prev.trace;
  const next = { ...prev, reviewEnabled: norm.reviewEnabled, current: pair, draft: norm.draft, pending: true, status: safeStatus, trace: [...traceBase, row] };
  const blockedMissing = Array.isArray(missing) ? missing.slice() : [];
  return { next, effect: { type: 'blocked', reason: safeReason }, result: makeResult(next, { reason: safeReason, missing: blockedMissing }) };
}

export function reviewGate(state) {
  return makeResult(state ?? createReviewState());
}

function sessionIdOf(session) {
  if (typeof session === 'string') return session.trim() ? session : null;
  if (!session || typeof session !== 'object') return null;
  const direct = session.id ?? session.sessionId;
  if (typeof direct === 'string' && direct.trim()) return direct;
  const nested = session.session?.id;
  if (typeof nested === 'string' && nested.trim()) return nested;
  return null;
}

function resolveSessionKey(exec) {
  const session = exec?.agent?.session;
  const sid = sessionIdOf(session) ?? (typeof exec?.agent?.sessionId === 'string' && exec.agent.sessionId.trim() ? exec.agent.sessionId : null);
  return sid ? 'session:' + sid : 'default';
}

function tryParseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (err) {
    return null;
  }
}

function parsePairPayload(raw) {
  const first = tryParseJson(raw);
  if (Array.isArray(first)) {
    for (const part of first) {
      if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        const nested = parsePairPayload(part.text);
        if (nested) return nested;
      }
    }
    return null;
  }
  if (!isPlainObject(first)) return null;
  let node = first;
  if (isPlainObject(first.pair)) node = first.pair;
  try {
    return normalizePair(node, 'pair');
  } catch (err) {
    return null;
  }
}

async function callReviewTool(ctx, toolName, norm, exec) {
  let defs;
  try {
    defs = await ctx.tools.definitions(exec?.agent);
  } catch (err) {
    return { status: 'review-tool-failed', reason: '读取工具定义失败: ' + (err?.message ?? String(err)), missing: [] };
  }
  const exists = Array.isArray(defs) && defs.some(def => def === toolName || (def && def.name === toolName));
  if (!exists) {
    return { status: 'review-tool-unavailable', reason: 'reviewTool 未注册: ' + toolName, missing: ['reviewTool:' + toolName] };
  }
  const callId = globalThis.crypto.randomUUID();
  const signal = exec?.signal ?? new AbortController().signal;
  const request = {
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(buildReviewToolArgs(norm)) }],
    signal
  };
  if (exec?.agent) request.agent = exec.agent;
  let batch;
  try {
    batch = await ctx.tools.execute(request);
  } catch (err) {
    return { status: 'review-tool-failed', reason: '调用 reviewTool 失败: ' + (err?.message ?? String(err)), missing: [] };
  }
  const results = batch?.results;
  const hit = Array.isArray(results) ? results.find(item => item.callId === callId) : null;
  if (!hit) return { status: 'review-tool-failed', reason: 'reviewTool 未返回对应 callId 的结果', missing: [] };
  const item = hit.result;
  if (!item || item.isError) {
    return { status: 'review-tool-failed', reason: 'reviewTool 返回错误: ' + (item?.error?.message ?? 'unknown'), missing: [] };
  }
  const value = tryParseJson(item.value);
  try {
    const verdict = normalizeVerdict(value);
    if (!verdict) return { status: 'review-tool-failed', reason: 'reviewTool 未返回判定对象', missing: [] };
    return { verdict };
  } catch (err) {
    return { status: 'review-tool-failed', reason: 'reviewTool 判定格式非法: ' + err.message, missing: [] };
  }
}

export function apply(ctx, config = {}) {
  const reviewToolConfig = typeof config?.reviewTool === 'string' && config.reviewTool.trim() ? config.reviewTool.trim() : null;
  const expertTools = Array.isArray(config?.expertTools) ? config.expertTools.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : [];
  const states = new Map();
  const callNames = new Map();

  ctx.effect(() => () => {
    states.clear();
    callNames.clear();
  });

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event !== 'object') return;
    const type = event.type;
    const data = isPlainObject(event.data) ? event.data : {};
    const sid = sessionIdOf(session);
    if (!sid) return;
    const stateKey = 'session:' + sid;
    const callPrefix = stateKey + '|';
    if (type === 'session/end' || type === 'session/closed' || type === 'session/deleted') {
      states.delete(stateKey);
      for (const key of [...callNames.keys()]) {
        if (key.startsWith(callPrefix)) callNames.delete(key);
      }
      return;
    }
    if (type === 'tool/call') {
      const callId = data.callId;
      const tool = data.toolName ?? data.name;
      if (typeof callId === 'string' && typeof tool === 'string') callNames.set(callPrefix + callId, tool);
      return;
    }
    if (type !== 'tool/result') return;
    const message = data.message;
    if (!isPlainObject(message)) return;
    const toolCallId = message.toolCallId;
    if (typeof toolCallId !== 'string') return;
    const callKey = callPrefix + toolCallId;
    const toolName = callNames.get(callKey);
    callNames.delete(callKey);
    if (!toolName || expertTools.indexOf(toolName) === -1) return;
    if (message.isError) return;
    const pair = parsePairPayload(message.value ?? message.content);
    if (!pair) return;
    const currentState = states.get(stateKey) ?? createReviewState();
    if (currentState.reviewEnabled !== true && currentState.reviewEnabled !== false) return;
    let norm;
    try {
      norm = normalizeReviewInput({ pair, reviewEnabled: currentState.reviewEnabled, draft: undefined, verdict: undefined });
    } catch (err) {
      return;
    }
    const step = beginReview(currentState, norm, reviewToolConfig);
    if (step.effect.type !== 'call-review-tool') {
      states.set(stateKey, step.next);
      return;
    }
    const pendingState = step.next;
    states.set(stateKey, pendingState);
    void (async () => {
      try {
        const called = await callReviewTool(ctx, step.effect.toolName, norm, undefined);
        if (states.get(stateKey) !== pendingState) return;
        let finalStep;
        if (called.verdict) finalStep = finalizeReview(pendingState, norm, called.verdict);
        else finalStep = blockReview(pendingState, norm, called.status, called.reason, called.missing);
        states.set(stateKey, finalStep.next);
      } catch (err) {
        if (states.get(stateKey) !== pendingState) return;
        const failed = blockReview(pendingState, norm, 'review-tool-failed', '调用 reviewTool 异常: ' + (err?.message ?? String(err)), []);
        states.set(stateKey, failed.next);
      }
    })();
  });

  ctx.tools.register({
    name: 'medReviewAnswerControl',
    description: '提交证据—答案对与复核开关；启用时按显式协调器判定或 reviewTool 执行一致性复核并保留修订/门控状态，停用时原样透传。',
    parameters: {
      type: 'object',
      properties: {
        pair: {
          type: 'object',
          properties: {
            evidence: { type: 'string', description: '专家模型的推理链' },
            answer: { type: 'string', description: '专家模型最终答案' }
          },
          required: ['evidence', 'answer']
        },
        reviewEnabled: { type: 'boolean', description: '复核开关；true 启用，false 停用' },
        draft: { type: 'string', description: '协调器依据自身推理给出的修订答案草案' },
        verdict: {
          type: 'object',
          properties: {
            consistent: { type: 'boolean' },
            correctedAnswer: { type: 'string' },
            correctedEvidence: { type: 'string' },
            action: { type: 'string' },
            reason: { type: 'string' }
          },
          required: ['consistent']
        },
        reviewTool: { type: 'string', description: '可选的已注册复核/专家重调工具名；缺省使用配置 reviewTool' }
      },
      required: ['pair', 'reviewEnabled']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const rawArgs = isPlainObject(args) ? args : {};
      const rawPair = parseJsonField(rawArgs.pair, 'pair');
      const rawVerdict = rawArgs.verdict === undefined ? undefined : parseJsonField(rawArgs.verdict, 'verdict');
      const norm = normalizeReviewInput({ pair: rawPair, reviewEnabled: rawArgs.reviewEnabled, draft: rawArgs.draft, verdict: rawVerdict });
      const explicitRaw = rawArgs.reviewTool;
      if (explicitRaw !== undefined && (typeof explicitRaw !== 'string' || explicitRaw.trim().length === 0)) {
        throw new Error('reviewTool 必须是非空字符串');
      }
      const toolName = explicitRaw ? explicitRaw.trim() : reviewToolConfig;
      const key = resolveSessionKey(exec);
      const state = states.get(key) ?? createReviewState();
      const step = beginReview(state, norm, toolName);
      let finalStep = step;
      if (step.effect.type === 'call-review-tool') {
        const called = await callReviewTool(ctx, step.effect.toolName, norm, exec);
        if (called.verdict) finalStep = finalizeReview(step.next, norm, called.verdict);
        else finalStep = blockReview(step.next, norm, called.status, called.reason, called.missing);
      }
      states.set(key, finalStep.next);
      return finalStep.result;
    }
  });

  ctx.tools.register({
    name: 'medReviewGate',
    description: '读取当前会话的复核门控状态；待复核时 allowed=false，否则返回当前采用的修订对或原对。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      const key = resolveSessionKey(exec);
      return reviewGate(states.get(key));
    }
  });
}
