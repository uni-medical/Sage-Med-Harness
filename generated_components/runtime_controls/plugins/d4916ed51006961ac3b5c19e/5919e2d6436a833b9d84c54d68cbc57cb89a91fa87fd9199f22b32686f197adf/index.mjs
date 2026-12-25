// LOCKED: false
export const name = 'med-orchestration';
export const inject = ['tools'];
export const DEFAULT_SOLVERS = Object.freeze([
  Object.freeze({ type: 'CAUSAL_ATTRIBUTION', toolName: 'medOrchSolverCausalAttribution', procedure: 'comparator', rules: 'comparator requirements' }),
  Object.freeze({ type: 'COMPOSITIONAL_GROUNDING', toolName: 'medOrchSolverCompositionalGrounding', procedure: 'multi_factor_compatibility', rules: 'multi-factor compatibility' }),
  Object.freeze({ type: 'EPISTEMIC_VERIFICATION', toolName: 'medOrchSolverEpistemicVerification', procedure: 'evidential_hierarchy', rules: 'evidential hierarchies' }),
  Object.freeze({ type: 'RISK_STATE_ABSTRACTION', toolName: 'medOrchSolverRiskStateAbstraction', procedure: 'severity_likelihood_integration', rules: 'severity-likelihood integration' })
]);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const renderValue = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }];
export function normalizeTypeKey(value) {
  return typeof value === 'string' ? value.trim().toUpperCase().replace(/[\s_-]+/g, '') : '';
}
function makeSolverEntry(item, fallbackType) {
  if (typeof item === 'string') {
    const type = typeof fallbackType === 'string' ? fallbackType.trim() : '';
    const toolName = item.trim();
    return type && toolName ? { type: type, toolName: toolName, procedure: '', rules: '' } : null;
  }
  if (!item || typeof item !== 'object') return null;
  const type = typeof item.type === 'string' && item.type.trim() ? item.type.trim() : (typeof fallbackType === 'string' ? fallbackType.trim() : '');
  if (!type) return null;
  const rawTool = typeof item.toolName === 'string' ? item.toolName : (typeof item.executorTool === 'string' ? item.executorTool : (typeof item.executor === 'string' ? item.executor : ''));
  const toolName = rawTool.trim();
  if (!toolName) return null;
  return {
    type: type,
    toolName: toolName,
    procedure: typeof item.procedure === 'string' ? item.procedure : '',
    rules: typeof item.rules === 'string' ? item.rules : ''
  };
}
function solverEntries(solvers) {
  const entries = [];
  if (Array.isArray(solvers)) {
    for (const raw of solvers) {
      const entry = makeSolverEntry(raw, raw && typeof raw === 'object' ? raw.type : '');
      if (entry) entries.push(entry);
    }
    return entries;
  }
  if (solvers && typeof solvers === 'object') {
    for (const key of Object.keys(solvers)) {
      const raw = solvers[key];
      const item = raw && typeof raw === 'object' ? { ...raw, type: typeof raw.type === 'string' ? raw.type : key } : raw;
      const entry = makeSolverEntry(item, key);
      if (entry) entries.push(entry);
    }
  }
  return entries;
}
export function selectSolver(routeType, solvers = DEFAULT_SOLVERS) {
  if (typeof routeType !== 'string') return null;
  const raw = routeType.trim();
  if (!raw) return null;
  const entries = solverEntries(solvers);
  const directMatches = entries.filter((entry) => entry.type === raw);
  if (directMatches.length === 1) return directMatches[0];
  if (directMatches.length > 1) return null;
  const normalized = normalizeTypeKey(raw);
  if (!normalized) return null;
  const matches = entries.filter((entry) => normalizeTypeKey(entry.type) === normalized);
  return matches.length === 1 ? matches[0] : null;
}
export function createInitialState(request = '') {
  return { phase: 'awaiting-router', routeType: null, request: request, result: null };
}
export function requestRoute(state, routeType, request) {
  if (!state || typeof state !== 'object' || state.phase !== 'awaiting-router') return state;
  const raw = typeof routeType === 'string' ? routeType.trim() : '';
  if (!raw) return state;
  return {
    ...state,
    phase: 'routed',
    routeType: raw,
    request: request === undefined ? state.request : request,
    result: null
  };
}
export function attachSolverResult(state, result) {
  if (!state || typeof state !== 'object' || state.phase !== 'routed') return state;
  if (!result || typeof result !== 'object' || !hasOwn(result, 'y') || !hasOwn(result, 'trace')) return state;
  return { ...state, phase: 'solved', result: { y: result.y, trace: result.trace } };
}
export function apply(ctx, config = {}) {
  const configured = config && typeof config === 'object' && config.solvers != null ? config.solvers : DEFAULT_SOLVERS;
  const runs = new Map();
  const active = new Set();
  const MAX_RUNS = 128;
  function freshId() {
    return globalThis.crypto.randomUUID();
  }
  function trimRuns() {
    while (runs.size > MAX_RUNS) {
      const first = runs.keys().next();
      if (first.done) break;
      runs.delete(first.value);
    }
  }
  function publicSolver(solver) {
    return { type: solver.type, toolName: solver.toolName, procedure: solver.procedure, rules: solver.rules };
  }
  function markFailed(runId, state, message) {
    const failed = { ...state, phase: 'failed', result: null, error: { message: String(message || 'solver_failure') } };
    runs.set(runId, failed);
    return failed;
  }
  async function runSolver(runId) {
    const state = runs.get(runId);
    if (!state) return { ok: false, reason: 'missing_run', runId: runId };
    if (active.has(runId)) return { ok: false, reason: 'dispatch_in_progress', runId: runId, phase: state.phase };
    if (state.phase !== 'routed') {
      return { ok: false, reason: state.phase === 'awaiting-router' ? 'missing_route_type' : 'dispatch_already_attempted', runId: runId, phase: state.phase, routeType: state.routeType ?? null };
    }
    const solver = selectSolver(state.routeType, configured);
    if (!solver) return { ok: false, reason: 'unknown_route_type', runId: runId, phase: 'routed', routeType: state.routeType };
    active.add(runId);
    const callId = freshId();
    try {
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: solver.toolName,
          arguments: JSON.stringify({
            request: state.request,
            routeType: state.routeType,
            procedure: solver.procedure,
            rules: solver.rules
          })
        }],
        signal: new AbortController().signal
      });
      const hit = Array.isArray(batch?.results) ? batch.results.find((item) => item.callId === callId) : null;
      const toolItem = hit?.result;
      if (!toolItem) {
        markFailed(runId, state, 'solver_result_missing');
        return { ok: false, reason: 'solver_result_missing', runId: runId, routeType: state.routeType, solver: publicSolver(solver) };
      }
      if (toolItem.isError) {
        const message = String(toolItem.error?.message ?? 'solver_error');
        markFailed(runId, state, message);
        return { ok: false, reason: 'solver_error', detail: message, runId: runId, routeType: state.routeType, solver: publicSolver(solver) };
      }
      const value = toolItem.value;
      if (!value || typeof value !== 'object' || !hasOwn(value, 'y') || !hasOwn(value, 'trace')) {
        markFailed(runId, state, 'invalid_solver_result');
        return { ok: false, reason: 'invalid_solver_result', runId: runId, routeType: state.routeType, solver: publicSolver(solver) };
      }
      const next = attachSolverResult(state, { y: value.y, trace: value.trace });
      if (next.phase !== 'solved') {
        markFailed(runId, state, 'solver_state_transition_failed');
        return { ok: false, reason: 'solver_state_transition_failed', runId: runId, routeType: state.routeType, solver: publicSolver(solver) };
      }
      runs.set(runId, next);
      return { ok: true, phase: next.phase, runId: runId, routeType: next.routeType, solver: publicSolver(solver), y: next.result.y, trace: next.result.trace };
    } catch (error) {
      const message = String(error?.message ?? error ?? 'solver_exception');
      markFailed(runId, state, message);
      return { ok: false, reason: 'solver_exception', detail: message, runId: runId, routeType: state.routeType, solver: publicSolver(solver) };
    } finally {
      active.delete(runId);
    }
  }
  function route(input = {}) {
    const suppliedId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const runId = suppliedId || freshId();
    if (runs.has(runId) || active.has(runId)) return { ok: false, reason: 'run_already_exists', runId: runId };
    const request = typeof input.request === 'string' ? input.request : '';
    const initial = createInitialState(request);
    const routed = requestRoute(initial, input.routeType, request);
    if (routed.phase !== 'routed') return { ok: false, reason: 'missing_route_type', runId: runId, phase: routed.phase, routeType: null };
    runs.set(runId, { ...routed, sessionId: typeof input.sessionId === 'string' ? input.sessionId : null });
    trimRuns();
    return { ok: true, runId: runId, phase: routed.phase, routeType: routed.routeType };
  }
  async function orcherate(input = {}) {
    const suppliedId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const runId = suppliedId || freshId();
    if (runs.has(runId) || active.has(runId)) return { ok: false, reason: 'run_already_exists', runId: runId };
    const request = typeof input.request === 'string' ? input.request : '';
    const initial = createInitialState(request);
    const routed = requestRoute(initial, input.routeType, request);
    if (routed.phase !== 'routed') return { ok: false, reason: 'missing_route_type', runId: runId, phase: routed.phase, routeType: null };
    const solver = selectSolver(routed.routeType, configured);
    if (!solver) return { ok: false, reason: 'unknown_route_type', runId: runId, phase: 'routed', routeType: routed.routeType };
    runs.set(runId, { ...routed, sessionId: typeof input.sessionId === 'string' ? input.sessionId : null });
    trimRuns();
    return await runSolver(runId);
  }
  async function dispatch(input = {}) {
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    if (!runId) return { ok: false, reason: 'missing_run' };
    return await runSolver(runId);
  }
  function status(input = {}) {
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    const state = runId ? runs.get(runId) : undefined;
    if (!state) return { exists: false, runId: runId };
    return {
      exists: true,
      runId: runId,
      phase: state.phase,
      routeType: state.routeType,
      request: state.request,
      result: state.result,
      error: state.error ?? null
    };
  }
  function release(input = {}) {
    const runId = typeof input.runId === 'string' ? input.runId.trim() : '';
    if (!runId || active.has(runId)) return false;
    return runs.delete(runId);
  }
  ctx.tools.register({
    name: 'medOrchRoute',
    description: 'Route the upstream produced type F to exactly one specialized solver tool and return its provisional result.',
    parameters: {
      type: 'object',
      properties: {
        request: { type: 'string', description: 'Original task request text.' },
        routeType: { type: 'string', description: 'Discrete reasoning type produced upstream; omit if no type was produced.' },
        runId: { type: 'string', description: 'Optional unique run identifier.' }
      },
      required: ['request']
    },
    output: { schema: {}, render: renderValue },
    execute: async (args) => await orcherate({
      runId: args?.runId,
      request: args?.request,
      routeType: args?.routeType
    })
  });
  for (const solver of DEFAULT_SOLVERS) {
    const solverNormalized = normalizeTypeKey(solver.type);
    ctx.tools.register({
      name: solver.toolName,
      description: 'Specialized executor for ' + solver.type + '; returns a provisional envelope and explicit trace.',
      parameters: {
        type: 'object',
        properties: {
          request: { type: 'string' },
          routeType: { type: 'string' },
          procedure: { type: 'string' },
          rules: { type: 'string' }
        },
        required: ['request', 'routeType']
      },
      output: { schema: {}, render: renderValue },
      execute: async (args) => {
        if (typeof args?.request !== 'string' || typeof args?.routeType !== 'string') throw new Error('invalid_solver_arguments');
        if (normalizeTypeKey(args.routeType) !== solverNormalized) throw new Error('solver_type_invalid');
        if (args.procedure !== undefined && args.procedure !== solver.procedure) throw new Error('solver_procedure_invalid');
        if (args.rules !== undefined && args.rules !== solver.rules) throw new Error('solver_rules_invalid');
        return {
          y: { kind: 'provisional_label', routeType: solver.type },
          trace: {
            stage: 'solver',
            type: solver.type,
            toolName: solver.toolName,
            procedure: solver.procedure,
            rules: solver.rules,
            request: args.request
          }
        };
      }
    });
  }
  const service = { orcherate, route, dispatch, status, release };
  ctx.provide('medOrchRuntime', service);
  ctx.effect(() => () => {
    runs.clear();
    active.clear();
  });
}
