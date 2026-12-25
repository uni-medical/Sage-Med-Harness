// LOCKED: false
export const name = 'self-consistency-switch';
export const inject = ['tools'];
export const SERVICE_NAME = 'selfConsistencySwitch';
export const TOOL_NAME = 'self-consistency-switch-run-stage';
export const SELF_CONSISTENCY_STAGES = ['detection', 'grading'];

const SELF_MODE = 'self-consistency';
const SINF_MODE = 'single-inference';

function isSyntheticState(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function copySyntheticState(value) {
  return JSON.parse(JSON.stringify(value));
}

function newId() {
  return globalThis.crypto.randomUUID();
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function selectExecutionMode(stage, switchConfig) {
  if (typeof stage !== 'string') throw new TypeError('stage must be a string');
  if (typeof switchConfig !== 'boolean') throw new TypeError('switchConfig must be explicitly provided as a boolean');
  const supported = SELF_CONSISTENCY_STAGES.includes(stage);
  const enabled = supported && switchConfig === true;
  return { stage, switchConfig, supported, enabled, mode: enabled ? SELF_MODE : SINF_MODE };
}

function assertRequestShape(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('stage request must be an object');
  if (typeof args.stage !== 'string') throw new TypeError('stage must be a string');
  if (typeof args.switchConfig !== 'boolean') throw new TypeError('switchConfig must be explicitly provided as a boolean');
  if (!isSyntheticState(args.stageInput)) throw new TypeError('stageInput must be a synthetic-state object');
  if (args.coherenceRule !== undefined && typeof args.coherenceRule !== 'string') throw new TypeError('coherenceRule must be text when provided');
}

export async function executeStageControl(args, dependencies = {}) {
  assertRequestShape(args);
  const selection = selectExecutionMode(args.stage, args.switchConfig);
  const mode = selection.mode;
  const trace = [{
    type: 'mode/selected',
    stage: args.stage,
    supported: selection.supported,
    switchConfig: args.switchConfig,
    mode,
    plannedStageCalls: selection.enabled ? 3 : 1,
    resolutionApplied: selection.enabled
  }];
  const deps = dependencies ?? {};
  const worker = deps.worker;
  const resolve = deps.resolve;
  const missing = [];
  if (typeof worker !== 'function') missing.push('worker');
  if (selection.enabled) {
    if (typeof args.coherenceRule !== 'string' || args.coherenceRule.trim().length === 0) missing.push('coherenceRule');
    if (typeof resolve !== 'function') missing.push('resolve');
  }
  if (missing.length > 0) {
    return { ok: false, mode, reason: 'missing_configuration', missing, trace };
  }
  const requestId = newId();
  if (!selection.enabled) {
    const runId = newId();
    trace.push({ type: 'stage-call/start', stage: args.stage, runId, index: 0, total: 1, mode });
    let output;
    try {
      output = await worker(copySyntheticState(args.stageInput), { requestId, runId, index: 0, stage: args.stage, mode });
    } catch (error) {
      trace.push({ type: 'stage-call/failed', stage: args.stage, runId, index: 0, reason: 'stage_call_threw' });
      return { ok: false, mode, requestId, reason: 'stage_call_failed', failure: errorMessage(error), trace };
    }
    if (!isSyntheticState(output)) {
      trace.push({ type: 'stage-call/failed', stage: args.stage, runId, index: 0, reason: 'invalid_stage_output' });
      return { ok: false, mode, requestId, reason: 'invalid_stage_output', failure: 'worker output must be a synthetic-state object', trace };
    }
    trace.push({ type: 'stage-call/end', stage: args.stage, runId, index: 0, total: 1, mode });
    trace.push({ type: 'phase/completed', mode, resolutionApplied: false, candidateCount: 1 });
    return { ok: true, mode, requestId, result: output, trace };
  }
  const runIds = [newId(), newId(), newId()];
  for (let index = 0; index < runIds.length; index += 1) {
    trace.push({ type: 'stage-call/start', stage: args.stage, runId: runIds[index], index, total: 3, mode });
  }
  const results = await Promise.all(runIds.map((runId, index) => Promise.resolve().then(async () => {
    try {
      const output = await worker(copySyntheticState(args.stageInput), { requestId, runId, index, stage: args.stage, mode });
      return { ok: true, output };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  })));
  const candidates = [];
  const badResults = [];
  for (let index = 0; index < results.length; index += 1) {
    const item = results[index];
    if (!item.ok) {
      badResults.push({ index, reason: 'stage_call_threw', message: item.error });
      trace.push({ type: 'stage-call/failed', stage: args.stage, runId: runIds[index], index, total: 3, mode, reason: 'stage_call_threw' });
    } else if (!isSyntheticState(item.output)) {
      badResults.push({ index, reason: 'invalid_stage_output' });
      trace.push({ type: 'stage-call/failed', stage: args.stage, runId: runIds[index], index, total: 3, mode, reason: 'invalid_stage_output' });
    } else {
      candidates.push({ index, runId: runIds[index], output: item.output });
      trace.push({ type: 'stage-call/end', stage: args.stage, runId: runIds[index], index, total: 3, mode });
    }
  }
  if (badResults.length > 0) {
    return { ok: false, mode, requestId, reason: 'stage_call_failed', badResults, trace };
  }
  trace.push({ type: 'resolution/start', stage: args.stage, candidateCount: 3, coherenceRule: args.coherenceRule });
  let resolutionOutput;
  try {
    resolutionOutput = await resolve({ stage: args.stage, coherenceRule: args.coherenceRule, candidates }, { requestId, mode });
  } catch (error) {
    trace.push({ type: 'resolution/failed', stage: args.stage, reason: 'resolution_threw' });
    return { ok: false, mode, requestId, reason: 'resolution_failed', failure: errorMessage(error), trace };
  }
  if (!isSyntheticState(resolutionOutput)) {
    trace.push({ type: 'resolution/failed', stage: args.stage, reason: 'invalid_resolution_output' });
    return { ok: false, mode, requestId, reason: 'invalid_resolution_output', failure: 'resolve output must be a synthetic-state object', trace };
  }
  trace.push({ type: 'resolution/end', stage: args.stage, candidateCount: 3 });
  trace.push({ type: 'phase/completed', mode, resolutionApplied: true, candidateCount: 3 });
  return { ok: true, mode, requestId, result: resolutionOutput, trace };
}

function handlerKey(handlerId, stage) {
  return JSON.stringify([handlerId, stage]);
}

function createSelfConsistencyService() {
  const registry = new Map();
  return {
    registerHandler(registration) {
      if (registration === null || typeof registration !== 'object' || Array.isArray(registration)) throw new TypeError('handler registration must be an object');
      if (typeof registration.handlerId !== 'string' || registration.handlerId.length === 0) throw new TypeError('handlerId must be a non-empty string');
      if (typeof registration.stage !== 'string') throw new TypeError('stage must be a string');
      if (typeof registration.worker !== 'function') throw new TypeError('worker callback must be a function');
      if (registration.resolve !== undefined && typeof registration.resolve !== 'function') throw new TypeError('resolve callback must be a function when provided');
      registry.set(handlerKey(registration.handlerId, registration.stage), { worker: registration.worker, resolve: registration.resolve });
    },
    unregisterHandler(registration = {}) {
      return registry.delete(handlerKey(registration.handlerId, registration.stage));
    },
    async runStage(args) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('stage request must be an object');
      if (typeof args.handlerId !== 'string' || args.handlerId.length === 0) throw new TypeError('handlerId must be a non-empty string');
      const handler = registry.get(handlerKey(args.handlerId, args.stage)) ?? {};
      return executeStageControl(args, handler);
    }
  };
}

export function apply(ctx, config = {}) {
  const service = createSelfConsistencyService();
  ctx.provide(SERVICE_NAME, service);
  ctx.tools.register({
    name: TOOL_NAME,
    description: '自一致性运行控制：仅对导出的 SELF_CONSISTENCY_STAGES 阶段且 switchConfig=true 时，对同一 stageInput 独立派发三次 stage-call worker 调用，再调用一次已注册 resolve 裁判收敛；switchConfig=false 或其他阶段只调用一次 worker 并直接采用其输出。handlerId 须先通过 selfConsistencySwitch 服务的 registerHandler 注册；不设默认开关、不持久化、不生成临床或业务提取结果。',
    parameters: {
      type: 'object',
      properties: {
        handlerId: { type: 'string' },
        stage: { type: 'string' },
        switchConfig: { type: 'boolean' },
        stageInput: { type: 'object' },
        coherenceRule: { type: 'string' }
      },
      required: ['handlerId', 'stage', 'switchConfig', 'stageInput']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => service.runStage(args)
  });
}