// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'fex9-orchestration';
export const inject = ['agents', 'sessionQuery', 'loader'];

const DEFAULT_MAX_ROUNDS = 6;
const DEFAULT_ERROR_PATTERNS = ['missing', 'misspel', 'invalid', 'not found', 'unknown tool', 'error'];
const DEFAULT_KEY = '__default__';

export function normalizeConfig(config = {}) {
  const c = config ?? {};
  return {
    maxRounds: Number.isFinite(c.maxRounds) && c.maxRounds >= 0 ? Math.floor(c.maxRounds) : DEFAULT_MAX_ROUNDS,
    errorPatterns: Array.isArray(c.errorPatterns) && c.errorPatterns.length ? c.errorPatterns.map((p) => String(p).toLowerCase()) : DEFAULT_ERROR_PATTERNS.slice(),
    allowedStepHookNames: Array.isArray(c.allowedStepHookNames) ? c.allowedStepHookNames.map(String) : [],
    enabled: c.enabled !== false,
  };
}

function stringifyMaybe(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

export function isResultError(obs, config = {}) {
  const c = normalizeConfig(config);
  if (obs === undefined || obs === null) return false;
  if (typeof obs === 'object') {
    if (obs.isError === true) return true;
    if (obs.error && (obs.error !== false)) return true;
    if (obs.ok === false) return true;
  }
  const s = stringifyMaybe(obs).toLowerCase();
  if (!s) return false;
  return c.errorPatterns.some((p) => s.includes(p));
}

export function verifyToolCall(call, availableTools = [], config = {}) {
  const errors = [];
  const c = normalizeConfig(config);
  let parsed = call;
  if (typeof call === 'string') {
    try { parsed = JSON.parse(call); } catch (e) {
      return { valid: false, errors: [{ kind: 'parse_error', message: 'tool call JSON parse failed: ' + (e?.message ?? 'unknown') }] };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, errors: [{ kind: 'parse_error', message: 'tool call is not an object' }] };
  }
  const toolName = parsed.name ?? parsed.tool ?? parsed.function?.name;
  const args = parsed.arguments ?? parsed.args ?? parsed.function?.arguments ?? {};
  if (toolName === undefined || toolName === null || toolName === '') {
    errors.push({ kind: 'missing_param', message: 'tool name missing' });
    return { valid: false, errors };
  }
  const tools = Array.isArray(availableTools) ? availableTools : [];
  const def = tools.find((t) => ///
    (typeof t === 'string' ? t : (t?.name ?? t?.function?.name)) === toolName
  );
  if (tools.length && !def) {
    errors.push({ kind: 'unknown_tool', message: 'unknown tool: ' + toolName });
  }
  const defObj = def && typeof def === 'object' ? def : null;
  const required = defObj?.parameters?.required ?? [];
  let argObj = args;
  if (typeof argObj === 'string') {
    try { argObj = JSON.parse(argObj); } catch { argObj = null; }
  }
  if (argObj === null || typeof argObj !== 'object') {
    if (required.length) errors.push({ kind: 'invalid_param', message: 'arguments must be an object' });
  } else {
    for (const r of required) {
      if (argObj[r] === undefined || argObj[r] === null || argObj[r] === '') {
        errors.push({ kind: 'missing_param', message: 'missing required parameter: ' + r });
      }
    }
  }
  // 检查观测错误已含信息
  return { valid: errors.length === 0, errors };
}

export function createInitialState(goal = '', config = {}) {
  const c = normalizeConfig(config);
  return {
    goal: typeof goal === 'string' ? goal : stringifyMaybe(goal),
    round: 0,
    pendingSteps: [],
    toolCalls: [],
    errorBranch: false,
    finishedAt: null,
    maxRounds: c.maxRounds,
  };
}

export function recordToolCall(state, toolName, args, observation, config = {}) {
  if (!state.toolCalls) state.toolCalls = [];
  const isErr = isResultError(observation, config);
  state.toolCalls.push({ tool: toolName ?? null, args: args ?? null, observation, isError: isErr });
  return isErr;
}

export function deciceNextAction(state, obs, config = {}) {
  const c = normalizeConfig(config);
  const isErr = isResultError(obs, config);
  if (isErr) {
    if (state.round >= c.maxRounds) return { action: 'finalize', reason: 'max rounds reached after error' };
    return { action: 'retry', reason: 'observation contains error feedback' };
  }
  if (state.round >= c.maxRounds) return { action: 'finalize', reason: 'max rounds reached' };
  if (Array.isArray(state.pendingSteps) && state.pendingSteps.length > 0) {
    return { action: 'continue', reason: 'more steps pending' };
  }
  return { action: 'finalize', reason: 'no further step required' };
}

export function applyObservation(state, obs, config = {}) {
  const c = normalizeConfig(config);
  if (state.round >= c.maxRounds) {
    state.finishedAt = { round: state.round, reason: 'max rounds' };
    return { action: 'finalize', reason: 'max rounds reached' };
  }
  state.round += 1;
  const isErr = recordToolCall(state, obs?.toolName ?? null, obs?.args ?? null, obs?.observation ?? obs, config);
  if (isErr) state.errorBranch = true;
  const decision = deciceNextAction(state, obs?.observation ?? obs, config);
  if (decision.action === 'finalize') {
    state.finishedAt = { round: state.round, reason: decision.reason };
    state.pendingSteps = [];
  } else if (decision.action === 'continue') {
    state.pendingSteps = state.pendingSteps.slice(1);
  }
  return decision;
}

export function formatFeFoPrompt(state, errors = []) {
  const lines = ['[Fe-Fo feedback]'];
  for (const e of errors) lines.push('- ' + (e.kind ?? 'error') + ': ' + (e.message ?? ''));
  lines.push('[Original task] ' + (state?.goal ?? ''));
  lines.push('Regenerate the tool call in JSON according to the specification above.');
  return lines.join('\n');
}

export function matchStepHook(name, config = {}) {
  const c = normalizeConfig(config);
  if (!c.allowedStepHookNames.length) return true;
  return c.allowedStepHookNames.includes(String(name));
}

export async function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const sessions = new Map();

  const stateFor = (session) => {
    const id = session?.id ?? DEFAULT_KEY;
    let s = sessions.get(id);
    if (!s) {
      s = createInitialState('', cfg);
      sessions.set(id, s);
    }
    return { id, state: s };
  };

  const cleanup = () => { sessions.clear(); };
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup);
  }

  // 注册 step 钩子：每步完成后检查，并按动作驱动后续轮次
  ctx.on('step', async (event) => {
    if (!cfg.enabled) return;
    const data = event?.data ?? event ?? {};
    const session = data?.session ?? event?.session ?? null;
    const { id, state } = stateFor(session);
    if (state.finishedAt) return;

    const toolCall = data?.toolCall ?? data?.call ?? null;
    const observation = data?.observation ?? data?.result ?? null;
    const availableTools = data?.availableTools ?? [];
    if (!toolCall && observation === null) return;

    if (toolCall) {
      state.pendingSteps = Array.isArray(state.pendingSteps) ? state.pendingSteps : [];
      const verdict = verifyToolCall(toolCall, availableTools, cfg);
      if (!verdict.valid) {
        const errObs = { isError: true, error: verdict.errors.map((e) => e.message).join('; '), verdict };
        recordToolCall(state, toolCall?.name ?? toolCall?.tool ?? null, toolCall?.arguments ?? toolCall?.args, errObs, cfg);
        state.errorBranch = true;
        const decision = deciceNextAction(state, errObs, cfg);
        if (decision.action === 'retry' && typeof data?.agent?.followup === 'function') {
          state.round += 1;
          const prompt = formatFeFoPrompt(state, verdict.errors);
          try {
            data.agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
          } catch { /* host may reject; fall back to finalize */ state.finishedAt = { round: state.round, reason: 'followup_failed' }; }
        } else {
          state.finishedAt = { round: state.round, reason: decision.reason };
        }
        return;
      }
    }

    const decision = applyObservation(state, observation != null ? observation : { isError: false, observation }, cfg);
    if (decision.action === 'continue' && typeof data?.agent?.followup === 'function') {
      const next = state.pendingSteps[0];
      const text = 'Next step: ' + stringifyMaybe(next) + '\n[Original task] ' + state.goal;
      try {
        data.agent.followup({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
      } catch { state.finishedAt = { round: state.round, reason: 'followup_failed' }; }
    }
    if (decision.action === 'finalize') {
      sessions.delete(id);
    }
  }, { global: true });

  // 读取会话状态（供 runtimeCheck / 外部编排读取）
  return undefined;
}

export function getSessionState(sessions, sessionId) {
  return sessions?.get(sessionId) ?? null;
}
