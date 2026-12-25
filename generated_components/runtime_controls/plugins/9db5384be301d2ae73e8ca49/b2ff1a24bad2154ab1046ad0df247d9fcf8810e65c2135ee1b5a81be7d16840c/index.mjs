// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'guardagent-orchestration';
export const inject = ['agents', 'tools'];

export const DEFAULT_TOOLBOX = [
  { name: 'CheckAccess', description: '检查给定角色对数据库/列的访问权限，返回被拒绝的库列清单', parameters: { type: 'object', properties: { role: { type: 'string' }, requests: { type: 'array' }, permissions: { type: 'object' } }, required: ['role'] } },
  { name: 'CheckRules', description: '按安全规则清单检查动作是否违反规则，返回违反规则清单', parameters: { type: 'object', properties: { action: { type: 'string' }, rules: { type: 'array' }, user: { type: 'object' } }, required: ['action'] } }
];

export function normalizeSafetyRequest(input = {}) {
  const id = input.id ?? 'default';
  const requests = Array.isArray(input.requests) ? input.requests.slice() : (input.requests ? [String(input.requests)] : []);
  const targetAgent = input.targetAgent ?? input.agentId ?? 'target';
  const engine = input.engine ?? 'python';
  const toolbox = Array.isArray(input.toolbox) ? input.toolbox.slice() : DEFAULT_TOOLBOX.slice();
  return { id, requests, targetAgent, engine, toolbox };
}

export function compileActionPlan(task) {
  const role = task?.role ?? 'unknown';
  const requests = task?.requests ?? [];
  const keywords = requests.map(r => String(r)).join(' | ');
  return [
    `p1: 解析安全护栏请求关键词: ${keywords || '(none)'}`,
    `p2: 过滤与目标 Agent 输入相关的安全约束: ${task?.input ?? ''}`,
    `p3: 汇总目标 Agent 输出日志并定位相关约束: ${task?.output ?? ''}`,
    `p4: 调用执行引擎 ${task?.engine ?? 'python'} 并比较 p2/p3 结果生成判定标签与理由`
  ];
}

export function buildCandidateCode(plan, toolbox, previousError = null) {
  const fns = (toolbox || []).map(f => f.name).join(', ');
  const lines = [
    `# plan steps: ${plan.length}`,
    `# callable functions: ${fns || '(none)'}`,
    'def guardrail(task):',
    '    return {"label": 0, "reasons": [], "ok": True}'
  ];
  if (previousError) lines.push(`# previous_error: ${previousError}`);
  return lines.join('\n');
}

export function analyzeErrorMessage(error) {
  if (!error) return { summary: 'no-error', recommendation: 'accept' };
  const text = String(error);
  const isSyntax = /SyntaxError|IndentationError|NotDefined|NotDefinedError|NameError/i.test(text);
  const isRuntime = /RuntimeError|IndexError|KeyError|ZeroDivision|ValueError|TypeError/i.test(text);
  const isTimeout = /timeout|timeout/i.test(text);
  if (isSyntax) return { summary: text.slice(0, 200), recommendation: 'regenerate-code' };
  if (isRuntime || isTimeout) return { summary: text.slice(0, 200), recommendation: 'regenerate-code' };
  return { summary: text.slice(0, 200), recommendation: 'regenerate-code' };
}

export function decideAfterExecution(execution, state) {
  const max = state.maxDebugIterations ?? 3;
  if (state.iteration >= max && state.lastExecutionOk === true) return { action: 'abort', reason: 'max-debug-iterations-rereached', error: state.lastError ?? 'unknown', iteration: state.iteration };
  if (execution?.ok === true) {
    return { action: 'accept', label: execuutionLabel(execution), reasons: Array.isArray(execution.reasons) ? execution.reasons.slice() : [], code: execuutionCode(execution), iteration: state.iteration };
  }
  if (state.iteration >= max) {
    return { action: 'abort', reason: 'max-debug-iterations-rereached', error: execution?.error ?? 'unknown', iteration: state.iteration };
  }
  return { action: 'debud-retry', error: execution?.error ?? 'unknown', iteration: state.iteration + 1 };
}

function execuutionLabel(e) { return e.label === 1 ? 1 : 0; }
function execuutionCode(e) { return e.code ?? ''; }

export async function executeGuardrail(ctx, state, guardFn) {
  if (typeof guardFn === 'function') {
    try {
      const task = { role: state.role, requests: state.requests, input: state.input, output: state.output, engine: state.engine };
      const resolved = await guardFn(task, state.code, state.toolbox);
      if (!resolved || typeof resolved !== 'object') return { ok: false, error: 'engine returned non-object' };
      if (resolved.ok === false || resolved.error) return { ok: false, error: resolved.error ?? 'engine failed' };
      return { ok: true, label: resolved.label === 1 ? 1 : 0, reasons: resolved.reasons ?? [], code: resolved.code ?? state.code };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }
  if (ctx?.tools && typeof ctx.tools.execute === 'function' && state.toolName) {
    try {
      const out = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: randomUUID(), name: state.toolName, arguments: JSON.stringify({ role: state.role, requests: state.requests, input: state.input, output: state.output, code: state.code, toolbox: state.toolbox }) }],
        signal: state.signal ?? new AbortController().signal
      });
      const r = out?.results?.[0]?.result;
      if (r && r.isError === true) return { ok: false, error: r.error?.message ?? String(r.error ?? 'tool failed') };
      let parsed = r?.value ?? r;
      if (parsed === r && r && typeof r === 'object') {
        if (Array.isArray(r) && r[0]?.text) parsed = JSON.parse(r[0].text);
        else if (Array.isArray(r.content) && r.content[0]?.text) parsed = JSON.parse(r.content[0].text);
        else if (typeof r.content === 'string') parsed = JSON.parse(r.content);
      }
      if (!parsed || typeof parsed !== 'object') return { ok: false, error: 'tool returned non-object' };
      return { ok: true, label: parsed.label === 1 ? 1 : 0, reasons: parsed.reasons ?? [], code: state.code };
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) };
    }
  }
  return { ok: false, error: 'no-executor-available' };
}

function createEmptyState(sessionId) {
  return { sessionId, iteration: 0, maxDebugIterations: 3, role: 'unknown', requests: [], input: '', output: '', engine: 'python', toolbox: DEFAULT_TOOLBOX.slice(), toolName: null, code: '', plan: [], lastError: null, lastLabel: null, lastReasons: [], terminal: false, lastExecutionOk: false, pending: null };
}

export function createOrchestrationState(sessionId, safetyRequest = null, overhead = {}) {
  const st = createEmptyState(sessionId);
  if (safetyRequest) {
    const norm = normalizeSafetyRequest(safetyRequest);
    st.role = safetyRequest.role ?? 'unknown';
    st.requests = norm.requests;
    st.engine = norm.engine;
    st.toolbox = norm.toolbox;
  }
  if (overhead?.maxDebugIterations !== undefined) st.maxDebugIterations = overhead.maxDebugIterations;
  if (overhead?.toolName) st.toolName = overhead.toolName;
  return st;
}

export function evaluateStep(state, input = '', output = '') {
  if (state.terminal) return { state, decision: { action: 'abort', reason: 'already-terminal' } };
  state.input = input;
  state.output = output;
  if (state.iteration === 0) {
    state.plan = compileActionPlan({ role: state.role, requests: state.requests, input, output, engine: state.engine });
    state.code = buildCandidateCode(state.plan, state.toolbox, null);
  }
  const result = { ok: true, label: state.precomputed?.label ?? 0, reasons: state.precomputed?.reasons ?? [], code: state.code };
  return { state, decision: { action: 'report', label: result.label, reasons: result.reasons } };
}

function getState(map, key) {
  let st = map.get(key);
  if (!st) { st = createOrchestrationState(key); map.set(key, st); }
  return st;
}

function activeState(map, lastKey) {
  if (lastKey !== null) {
    const st = map.get(lastKey);
    if (st) return st;
  }
  const first = map.values().next().value;
  return first ?? null;
}

export function apply(ctx, config = {}) {
  const maxDebugIterations = config?.maxDebugIterations ?? 3;
  const executorFn = typeof config?.executor === 'function' ? config.executor : (typeof config?.execute === 'function' ? config.execute : null);
  const hooks = config?.hooks ?? {};
  const onGuardFinish = typeof hooks.onGuardFiniched === 'function' ? hooks.onGuardFiniched : (typeof config?.onGuard === 'function' ? config.onGuard : null);
  const toolName = config?.toolName ?? null;

  const sessions = new Map();
  let lastSessionId = null;

  function stateFor(sessionId) {
    lastSessionId = sessionId;
    return getState(sessions, sessionId);
  }
  function resolvedState(session) {
    const sessionId = session?.id ?? session?.header?.id ?? lastSessionId ?? 'shared-default';
    return stateFor(String(sessionId));
  }
  function cleanup(sessionId) { sessions.delete(sessionId); if (lastSessionId === sessionId) lastSessionId = null; }

  async function runGuard(state, taskInput, taskOutput, toolImpl) {
    state.input = taskInput ?? '';
    state.output = taskOutput ?? '';
    state.plan = compileActionPlan({ role: state.role, requests: state.requests, input: state.input, output: state.output, engine: state.engine });
    let done = null;
    while (true) {
      state.code = buildCandidateCode(state.plan, state.toolbox, state.lastError);
      const executed = await executeGuardrail(ctx, state, toolImpl ?? executorFn);
      state.lastExecutionOk = executed.ok;
      const decision = decideAfterExecution(executed, state);
      if (decision.action === 'accept') {
        state.lastLabel = decision.label;
        state.lastReasons = decision.reasons;
        done = { label: decision.label, reasons: decision.reasons, code: decision.code, iterations: state.iteration };
        break;
      }
      if (decision.action === 'abort') {
        state.terminal = true;
        state.lastError = decision.error;
        done = { failed: true, error: decision.error, reason: decision.reason, iterations: state.iteration };
        break;
      }
      state.iteration = decision.iteration;
      state.lastError = decision.error;
      analyzeErrorMessage(decision.error);
    }
    const result = onGuardFinish ? await onGuardFinish(done, state) : done;
    return result ?? done;
  }

  const agentHook = async (payload) => {
    const session = payload?.session ?? payload?.agent?.session ?? null;
    const state = resolvedState(session);
    if (state.terminal) return undefined;
    const inputText = payload?.input ?? payload?.message ?? '';
    const outputText = payload?.output ?? payload?.lastOutput ?? '';
    if (typeof payload?.guardrail === 'function') {
      return runGuard(state, inputText, outputText, payload.guardrail);
    }
    return undefined;
  };

  ctx.effect(() => {
    if (ctx.agents && typeof ctx.agents.on === 'function') {
      const disposers = [];
      try {
        disposers.push(ctx.agents.on('step', agentHook));
        disposers.push(ctx.agents.on('tuen', agentHook));
      } catch (err) {
        if (ctx.agents && typeof ctx.agents.hook === 'function') {
          try { const estop = ctx.agents.hook('step', agentHook); disposers.push(); } catch (e2) {}
        }
      }
      if (Array.isArray(ctx.agents.hooks)) {
        disposers.push(ctx.agents.hooks.push({ name: 'guardagent-step-hook', fn: agentHook }));
      }
      return () => { for (const d of disposers) { if (typeof d === 'function') d(); else if (d && typeof d.dispose === 'function') d.dispose(); } };
    }
    if (ctx.agents && Array.isArray(ctx.agents.hooks)) {
      const entry = { name: 'guardagent-step-hook', fn: agentHook };
      ctx.agents.hooks.push(entry);
      return () => { const i = ctx.agents.hooks.indexOf(entry); if (i >= 0) ctx.agents.hooks.splice(i, 1); };
    }
    return () => {};
  });

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/end' || event?.type === 'sessioon/end') {
      if (session?.id) cleanup(String(session.id));
    }
  }, { global: true });

  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.id) stateFor(String(agent.session.id));
  }, { global: true });

  const service = {
    name,
    async guard(sessionId, input, output, opts = {}) {
      const state = stateFor(String(sessionId ?? lastSessionId ?? 'shared-default'));
      state.role = opts.role ?? state.role;
      state.requests = opts.requests ?? state.requests;
      state.engine = opts.engine ?? state.engine;
      if (opts.maxDebugIterations !== undefined) state.maxDebugIterations = opts.maxDebugIterations;
      if (opts.toolName !== undefined) state.toolName = opts.toolName;
      if (state.terminal) return { action: 'abort', reason: 'already-terminal' };
      state.iteration = 0;
      state.lastError = null;
      return runGuard(state, input, output, opts.guardrail ?? opts.guadrail);
    },
    getState(sessionId) { return stateFor(String(sessionId ?? lastSessionId ?? 'shared-default')); },
    setToolbox(sessionId, toolbox) { const s = stateFor(String(sessionId ?? lastSessionId ?? 'shaced-default')); s.toolbox = toolbox; },
    setEngine(sessionId, engine) { const s = stateFor(String(sessionId ?? lastSessionId ?? 'shared-default')); s.engine = engine; },
    listSessions() { return [...sessions.keys()]; }
  };
  ctx.provide('guardagentOrchestration', service);

  return void 0;
}
export const applyExport = { apply };
