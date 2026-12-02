// LOCKED: false
// LOCKED: false
// CellAgent-style hierarchical orchestration as a real DSH AgentFactory.
//
// The factory owns a real Session, publishes a native SDK-shaped Agent in the
// host registry, and drives Planner -> Executor -> Evaluator/Aggregator through
// actual model and tool calls. The pure state helpers are kept separately so
// the orchestration policy remains deterministic and unit-testable.
import { randomUUID } from 'node:crypto';

export const name = 'cellagent-hierarchical-orchestrator';
export const inject = ['loader', 'agents', 'sessions', 'systemPrompt', 'llm', 'tools'];

const PREFIX = 'cellagent-orch';
const DEFAULT_MAX_SUBTASKS = 32;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_ROUNDS = 8;
const DEFAULT_MAX_REPEATS = 2;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertNonNegInt(v, label) {
  if (!Number.isInteger(v) || v < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return v;
}

function assertPosInt(v, label) {
  if (!Number.isInteger(v) || v < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

/**
 * 校验并规范化 Planner 输出的子任务列表。
 * 接受 {steps:[...]} 或直接数组；每项可为字符串或 {id?,title,detail?}。
 * 返回冻结的规范化数组，非法输入抛错。
 */
export function normalizePlan(rawPlan, options = {}) {
  const maxSubtasks = options.maxSubtasks === undefined
    ? DEFAULT_MAX_SUBTASKS
    : assertPosInt(options.maxSubtasks, 'maxSubtasks');

  let items;
  if (Array.isArray(rawPlan)) {
    items = rawPlan;
  } else if (isPlainObject(rawPlan) && Array.isArray(rawPlan.steps)) {
    items = rawPlan.steps;
  } else {
    throw new TypeError('plan must be an array or an object with a steps array');
  }

  if (items.length === 0) {
    throw new RangeError('plan must contain at least one subtask');
  }
  if (items.length > maxSubtasks) {
    throw new RangeError(`plan exceeds maxSubtasks (${items.length} > ${maxSubtasks})`);
  }

  const seen = new Set();
  const steps = items.map((item, index) => {
    let title;
    let detail = '';
    let id;
    if (typeof item === 'string') {
      title = assertNonEmptyString(item, `steps[${index}]`);
      id = `step-${index + 1}`;
    } else if (isPlainObject(item)) {
      title = assertNonEmptyString(item.title, `steps[${index}].title`);
      if (item.detail !== undefined) {
        if (typeof item.detail !== 'string') {
          throw new TypeError(`steps[${index}].detail must be a string`);
        }
        detail = item.detail;
      }
      if (item.id !== undefined) {
        id = assertNonEmptyString(item.id, `steps[${index}].id`);
      } else {
        id = `step-${index + 1}`;
      }
    } else {
      throw new TypeError(`steps[${index}] must be a string or object`);
    }
    if (seen.has(id)) {
      throw new RangeError(`duplicate subtask id: ${id}`);
    }
    seen.add(id);
    return Object.freeze({ id, index, title, detail });
  });

  return Object.freeze(steps);
}

/**
 * 确定性候选解评分：分数越高越好。
 * 输入 {ok:boolean, errorCount?:number, warnings?:number, costMs?:number}。
 * 规则：执行失败直接 0 分；否则 100 - 10*errorCount - 2*warnings - min(costMs/1000, 10)。
 */
export function scoreCandidate(candidate) {
  if (!isPlainObject(candidate)) {
    throw new TypeError('candidate must be an object');
  }
  if (typeof candidate.ok !== 'boolean') {
    throw new TypeError('candidate.ok must be a boolean');
  }
  const errorCount = candidate.errorCount === undefined ? 0 : assertNonNegInt(candidate.errorCount, 'errorCount');
  const warnings = candidate.warnings === undefined ? 0 : assertNonNegInt(candidate.warnings, 'warnings');
  const costMs = candidate.costMs === undefined ? 0 : assertNonNegInt(candidate.costMs, 'costMs');
  if (!candidate.ok) return 0;
  const penalty = 10 * errorCount + 2 * warnings + Math.min(costMs / 1000, 10);
  return Math.max(0, 100 - penalty);
}

/**
 * 从候选解中选出最优解；同分时取先出现者（稳定）。
 * 返回 {best, bestIndex, scores}。空数组抛错。
 */
export function selectBestCandidate(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new RangeError('candidates must be a non-empty array');
  }
  const scores = candidates.map((c) => scoreCandidate(c));
  let bestIndex = 0;
  for (let i = 1; i < scores.length; i += 1) {
    if (scores[i] > scores[bestIndex]) bestIndex = i;
  }
  return Object.freeze({ best: candidates[bestIndex], bestIndex, scores: Object.freeze(scores) });
}

/**
 * 重复调用检测：给定调用签名序列，返回超过阈值的签名集合。
 */
export function detectRepeatedCalls(signatures, maxRepeats = DEFAULT_MAX_REPEATS) {
  if (!Array.isArray(signatures)) {
    throw new TypeError('signatures must be an array');
  }
  const limit = assertPosInt(maxRepeats, 'maxRepeats');
  const counts = new Map();
  for (const sig of signatures) {
    assertNonEmptyString(sig, 'signature');
    counts.set(sig, (counts.get(sig) || 0) + 1);
  }
  const repeated = [];
  for (const [sig, count] of counts) {
    if (count > limit) repeated.push(sig);
  }
  return Object.freeze(repeated);
}

/**
 * 编排状态机：纯逻辑，可独立测试。
 * 阶段：planning -> executing -> (next step | aggregating) -> done
 */
export function createOrchestratorState(config = {}) {
  const maxAttempts = config.maxAttempts === undefined
    ? DEFAULT_MAX_ATTEMPTS
    : assertPosInt(config.maxAttempts, 'maxAttempts');
  const maxRounds = config.maxRounds === undefined
    ? DEFAULT_MAX_ROUNDS
    : assertPosInt(config.maxRounds, 'maxRounds');
  const maxRepeats = config.maxRepeats === undefined
    ? DEFAULT_MAX_REPEATS
    : assertPosInt(config.maxRepeats, 'maxRepeats');

  return {
    phase: 'planning',
    steps: [],
    currentIndex: -1,
    attempts: 0,
    rounds: 0,
    globalMemory: [],
    localMemory: [],
    callSignatures: [],
    maxAttempts,
    maxRounds,
    maxRepeats,
    stopReason: null,
    // Driver-owned metadata (preserved by the pure reducer).
    task: '',
    planSource: null,
    finalSummary: '',
  };
}

/**
 * 应用一次编排事件，返回新的状态（不修改入参）。
 * 事件类型：plan / attempt / candidate / stepDone / aggregate / stop
 */
export function applyOrchestratorEvent(state, event) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  if (!isPlainObject(event)) throw new TypeError('event must be an object');
  const next = {
    ...state,
    steps: state.steps.slice(),
    globalMemory: state.globalMemory.slice(),
    localMemory: state.localMemory.slice(),
    callSignatures: state.callSignatures.slice(),
  };

  switch (event.type) {
    case 'plan': {
      if (next.phase !== 'planning') {
        throw new Error(`plan event not allowed in phase ${next.phase}`);
      }
      next.steps = normalizePlan(event.plan, { maxSubtasks: event.maxSubtasks });
      next.phase = 'executing';
      next.currentIndex = 0;
      next.attempts = 0;
      next.localMemory = [];
      return next;
    }
    case 'attempt': {
      if (next.phase !== 'executing') {
        throw new Error(`attempt event not allowed in phase ${next.phase}`);
      }
      if (next.attempts >= next.maxAttempts) {
        next.stopReason = 'max-attempts';
        next.phase = 'done';
        return next;
      }
      next.attempts += 1;
      if (event.signature !== undefined) {
        const sig = assertNonEmptyString(event.signature, 'signature');
        next.callSignatures.push(sig);
        const repeated = detectRepeatedCalls(next.callSignatures, next.maxRepeats);
        if (repeated.length > 0) {
          next.stopReason = 'repeated-calls';
          next.phase = 'done';
        }
      }
      return next;
    }
    case 'candidate': {
      if (next.phase !== 'executing') {
        throw new Error(`candidate event not allowed in phase ${next.phase}`);
      }
      next.localMemory.push(event.candidate);
      return next;
    }
    case 'stepDone': {
      if (next.phase !== 'executing') {
        throw new Error(`stepDone event not allowed in phase ${next.phase}`);
      }
      if (next.localMemory.length === 0) {
        throw new Error('stepDone requires at least one candidate');
      }
      const { best } = selectBestCandidate(next.localMemory);
      next.globalMemory.push({ stepId: next.steps[next.currentIndex].id, solution: best });
      next.localMemory = [];
      next.attempts = 0;
      next.rounds += 1;
      if (next.rounds >= next.maxRounds) {
        next.stopReason = 'max-rounds';
        next.phase = 'done';
        return next;
      }
      if (next.currentIndex + 1 >= next.steps.length) {
        next.phase = 'aggregating';
        return next;
      }
      next.currentIndex += 1;
      return next;
    }
    case 'aggregate': {
      if (next.phase !== 'aggregating') {
        throw new Error(`aggregate event not allowed in phase ${next.phase}`);
      }
      next.phase = 'done';
      next.stopReason = 'completed';
      return next;
    }
    case 'stop': {
      next.phase = 'done';
      next.stopReason = assertNonEmptyString(event.reason, 'reason');
      return next;
    }
    default:
      throw new Error(`unknown event type: ${String(event.type)}`);
  }
}

/**
 * 渲染编排状态为 prompt 文本（确定性、可断言）。
 */
export function renderOrchestrationContext(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const lines = [];
  lines.push(`phase: ${state.phase}`);
  if (state.steps.length > 0) {
    lines.push('plan:');
    for (const step of state.steps) {
      const marker = step.index === state.currentIndex ? '*' : '-';
      lines.push(`  ${marker} [${step.id}] ${step.title}`);
    }
  }
  if (state.globalMemory.length > 0) {
    lines.push('completed-steps:');
    for (const entry of state.globalMemory) {
      lines.push(`  - ${entry.stepId}`);
    }
  }
  if (state.stopReason) {
    lines.push(`stop-reason: ${state.stopReason}`);
  }
  return lines.join('\n');
}

function solutionText(solution) {
  if (typeof solution === 'string') return solution;
  if (isPlainObject(solution) && typeof solution.text === 'string') return solution.text;
  return JSON.stringify(solution);
}

/**
 * 真实 Agent 的 prompt section 使用此渲染：包含计划、当前阶段、全局记忆
 *（每个已完成步骤只保留最终解）和终止原因。
 */
export function renderOrchestrationStatus(state) {
  if (!isPlainObject(state)) throw new TypeError('state must be an object');
  const lines = [`phase: ${state.phase}`];
  if (state.planSource) lines.push(`plan-source: ${state.planSource}`);
  lines.push('plan:');
  if (!Array.isArray(state.steps) || state.steps.length === 0) {
    lines.push('  (planner pending)');
  } else {
    for (const step of state.steps) {
      const marker = step.index === state.currentIndex ? '*' : '-';
      lines.push(`  ${marker} [${step.id}] ${step.title}`);
    }
  }
  if (Array.isArray(state.globalMemory) && state.globalMemory.length > 0) {
    lines.push('global-memory (final solution per completed step):');
    for (const entry of state.globalMemory) {
      lines.push(`  - ${entry.stepId}: ${solutionText(entry.solution)}`);
    }
  }
  if (state.stopReason) lines.push(`stop-reason: ${state.stopReason}`);
  if (state.phase === 'done') lines.push('status: terminal (done)');
  return lines.join('\n');
}

function parsePlan(text) {
  if (typeof text !== 'string') return null;
  let candidate = text.trim();
  const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) candidate = fenced[1].trim();
  const objectStart = candidate.indexOf('{');
  const arrayStart = candidate.indexOf('[');
  let start = -1;
  if (objectStart >= 0 && (arrayStart < 0 || objectStart < arrayStart)) start = objectStart;
  else if (arrayStart >= 0) start = arrayStart;
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{' || ch === '[') depth += 1;
    else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function abortError() {
  const error = new Error('CellAgent orchestration turn was aborted');
  error.name = 'AbortError';
  return error;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function messageText(message) {
  return contentText(message && message.content);
}

function resolveOption(value) {
  return typeof value === 'function' ? value() : value;
}

const nativeSdkCache = new WeakMap();

/**
 * 加载原生 DSH 形状模块（消息工厂、流累积器、请求头规范化）。
 * 插件自身只依赖 Node 内置模块，因此裸包名必须经 ctx.loader 解析；
 * 这些形状是 Session 校验与模型适配器共同约定的，插件不自行复制。
 */
function importNativeSdk(ctx) {
  const loader = ctx && ctx.loader;
  if (!loader || typeof loader.import !== 'function') {
    return Promise.reject(new Error('CellAgent orchestration requires ctx.loader to import @deepseek-ai/dsh-llm and @deepseek-ai/dsh-session'));
  }
  let pending = nativeSdkCache.get(ctx);
  if (pending === undefined) {
    pending = (async () => {
      const [llm, session] = await Promise.all([
        loader.import('@deepseek-ai/dsh-llm', () => {}),
        loader.import('@deepseek-ai/dsh-session', () => {}),
      ]);
      const sdk = {
        AssistantStreamAccumulator: llm.AssistantStreamAccumulator,
        BlockAssembler: llm.BlockAssembler,
        createAssistantMessage: llm.createAssistantMessage,
        createSystemMessage: llm.createSystemMessage,
        markAgentLoopRequest: typeof llm.markAgentLoopRequest === 'function' ? llm.markAgentLoopRequest : undefined,
        canonicalHeader: session.canonicalHeader,
      };
      const missing = ['AssistantStreamAccumulator', 'BlockAssembler', 'createAssistantMessage', 'createSystemMessage', 'canonicalHeader']
        .filter((key) => typeof sdk[key] !== 'function');
      if (missing.length > 0) {
        throw new Error(`CellAgent orchestration requires the native DSH modules; missing: ${missing.join(', ')}`);
      }
      return Object.freeze(sdk);
    })();
    nativeSdkCache.set(ctx, pending);
    pending.catch(() => nativeSdkCache.delete(ctx));
  }
  return pending;
}

function createAgentObject(pluginCtx, ownerCtx, session, sessionId, agentOptions, config, stateHolder) {
  let status = 'idle';
  let disposed = false;
  let maintenanceActive = false;
  let driverPromise;
  let activeController;
  let maintenanceController;
  let wakeRequested = false;
  let cancelCause;
  let selection;
  let turnCounter = 0;
  const idleWaiters = [];

  // 原生请求面的持久化基线：首个 system 节点、最近一次请求头。
  const requestState = { systemSeq: undefined, systemText: undefined, headerKey: undefined };

  const nextTurn = [];
  const nextStep = [];

  function updateState(next) {
    stateHolder.state = next;
    stateHolder.states.set(sessionId, next);
    stateHolder.lastState = next;
  }

  function isQuiescent() {
    return !driverPromise && !maintenanceActive;
  }

  function resolveIdleIfQuiescent() {
    if (!isQuiescent()) return;
    for (const resolve of idleWaiters.splice(0)) resolve();
  }

  function assembleForAgent() {
    return pluginCtx.systemPrompt.assemble({ scope: agent, agent }).then((assembly) => ({
      systemText: (assembly.sections ?? []).map((section) => section.text).join('\n\n'),
      tools: assembly.tools ?? [],
    }));
  }

  /** 打开一个原生 step：每次真实模型请求对应一个 step 生命周期。 */
  function beginStep(turnState) {
    const position = { turn: turnState.turn, step: turnState.step + 1 };
    turnState.step = position.step;
    session.append('step/start', { turn: position.turn, step: position.step });
    turnState.open = position;
    return position;
  }

  /** 关闭当前 step（幂等），保证 step/start 与 step/end 成对。 */
  function endStep(turnState) {
    const open = turnState.open;
    if (!open) return;
    turnState.open = undefined;
    session.append('step/end', { turn: open.turn, step: open.step });
  }

  /** 失败或中断时保留已收到的模型流；这是原生的 assistant/attempt 持久化形状。 */
  function settleAttempt(position, accumulator, cause) {
    try {
      session.append('assistant/attempt', {
        turn: position.turn,
        step: position.step,
        stream: accumulator.snapshot(),
      });
    } catch (settlementError) {
      throw new AggregateError([cause, settlementError], 'the model stream failed and its durable settlement was rejected', { cause });
    }
  }

  /**
   * 把实时 system prompt 投影到 surface 头部节点。
   * 与原生实现一致：首个节点追加，之后以单节点 replace 重写头部，
   * 使 Session surface 与本次请求实际使用的 prompt 保持一致。
   */
  function projectSystemPrompt(position, text, sdk) {
    if (requestState.systemSeq === undefined) {
      const appended = session.append('system/message', {
        turn: position.turn,
        step: position.step,
        message: sdk.createSystemMessage(text),
      }, { surfaceOp: 'append' });
      requestState.systemSeq = appended.seq;
      requestState.systemText = text;
      return;
    }
    if (text === requestState.systemText) return;
    const appended = session.append('system/message', {
      turn: position.turn,
      step: position.step,
      message: sdk.createSystemMessage(text),
    }, {
      surfaceOp: { op: 'replace', startSeq: requestState.systemSeq, endSeq: requestState.systemSeq },
      sourceEventSeqs: [requestState.systemSeq],
    });
    requestState.systemSeq = appended.seq;
    requestState.systemText = text;
  }

  async function runModelStep(turnState, position, prompt, options, sdk) {
    const signal = turnState.signal;
    const provider = resolveOption(agentOptions.provider);
    const model = resolveOption(agentOptions.model);
    if (!provider || !model) {
      throw new Error('CellAgent orchestration requires agentOptions.provider and agentOptions.model');
    }
    signal.throwIfAborted();

    const assembled = await assembleForAgent();
    projectSystemPrompt(position, assembled.systemText, sdk);

    // 真实人类消息只在第一 step 内落地一次；编排指令以 orchestrator source 记录。
    if (position.step === 1) {
      for (const message of turnState.pending.splice(0)) {
        session.append('user/message', message, { surfaceOp: 'append' });
      }
    }
    const promptMessage = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'orchestrator' },
    };
    session.append('user/message', promptMessage, { surfaceOp: 'append' });

    const config = { provider, model };
    const maxTokens = resolveOption(agentOptions.maxTokens);
    if (maxTokens !== undefined) config.maxTokens = maxTokens;
    const reasoningEffort = resolveOption(agentOptions.reasoningEffort);
    if (reasoningEffort !== undefined) config.reasoningEffort = reasoningEffort;

    let prepared;
    try {
      prepared = await pluginCtx.llm.prepareCall(config, signal);
    } catch (error) {
      if (!error || error.code !== 'NO_ADAPTER') throw error;
    }
    const callConfig = prepared ? prepared.config : config;
    const tools = options.tools === false ? [] : assembled.tools;
    const adapterDefaults = prepared && prepared.adapterDefaults ? prepared.adapterDefaults : undefined;
    const header = sdk.canonicalHeader({
      config: callConfig,
      ...(adapterDefaults && Object.keys(adapterDefaults).length > 0 ? { adapterDefaults } : {}),
      ...(tools.length > 0 ? { tools } : {}),
    });
    const headerKey = JSON.stringify(header);
    const reason = requestState.headerKey === undefined
      ? 'initial'
      : headerKey === requestState.headerKey ? 'series' : 'change';
    session.append('request/header', {
      header,
      reason,
      ...(reason === 'initial' ? { startsSeries: true } : {}),
    });
    requestState.headerKey = headerKey;

    // 请求消息来自真实 Session surface，与原生 Agent 使用同一条消息派生路径。
    const body = {
      ...header.config,
      messages: session.deriveMessages(),
      ...(typeof session.toolHistory === 'function' ? { toolHistory: session.toolHistory() } : {}),
      ...(header.tools === undefined ? {} : { tools: header.tools }),
      sessionId,
      signal,
    };
    const request = sdk.markAgentLoopRequest === undefined
      ? Object.freeze(body)
      : sdk.markAgentLoopRequest(Object.freeze(body));

    const stream = prepared && typeof prepared.stream === 'function'
      ? prepared.stream(request)
      : pluginCtx.llm.stream(request);
    const accumulator = new sdk.AssistantStreamAccumulator();
    const assembler = new sdk.BlockAssembler();
    let streamed = false;
    try {
      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== 'object') continue;
        signal.throwIfAborted();
        const timed = accumulator.push({ time: Date.now(), chunk });
        assembler.push(timed.chunk ?? chunk);
        streamed = true;
      }
      signal.throwIfAborted();
    } catch (error) {
      if (streamed) settleAttempt(position, accumulator, error);
      throw error;
    }

    const finish = assembler.finish;
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      settleAttempt(position, accumulator, finish);
      if (finish.kind === 'aborted') throw abortError();
      throw new Error(`model request failed: ${errorMessage(finish.failure ?? { message: 'unknown model failure' })}`);
    }

    const blocks = assembler.blocks();
    const message = sdk.createAssistantMessage({
      content: blocks,
      source: {
        provider: request.provider,
        model: request.model,
        ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }),
      },
    });
    session.append('assistant/message', {
      turn: position.turn,
      step: position.step,
      message,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
      stream: accumulator.snapshot(),
    }, { surfaceOp: 'append' });

    return {
      text: blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''),
      calls: blocks.filter((block) => block.type === 'tool-call'),
    };
  }

  /** 执行一个 step 并保证其 step/end 落地；异常路径同样收敛 step 边界。 */
  async function modelStep(turnState, sdk, prompt, options) {
    const position = beginStep(turnState);
    try {
      const response = await runModelStep(turnState, position, prompt, options, sdk);
      return { ...response, position };
    } catch (error) {
      endStep(turnState);
      throw error;
    }
  }

  async function executeTool(call, position, signal) {
    try {
      const batch = await pluginCtx.tools.execute({
        calls: [call],
        signal,
        agent,
        log: { turn: position.turn, step: position.step },
      });
      const result = batch && batch.results && batch.results[0] && batch.results[0].result;
      if (!result) return `${call.name}: no result`;
      return `${call.name} ${result.isError ? 'error' : 'ok'}:\n${contentText(result.content)}`;
    } catch (error) {
      return `${call.name} error: ${errorMessage(error)}`;
    }
  }

  function plannerPrompt(task) {
    return [
      'Task:',
      task,
      '',
      `Return an ordered JSON plan as {"steps":[{"id":"...","title":"..."}]}.`,
      `Use at most ${config.maxSubtasks ?? DEFAULT_MAX_SUBTASKS} subtasks. Do not execute the subtasks yet.`,
    ].join('\n');
  }

  function executorPrompt(step, lastToolNote) {
    const parts = [
      `Subtask ${step.index + 1}/${stateHolder.state.steps.length}: ${step.title}`,
    ];
    if (step.detail) parts.push(step.detail);
    if (lastToolNote) parts.push('', 'Previous tool result:', lastToolNote);
    parts.push('', 'Produce the final solution code for this subtask. Do not skip ahead to later subtasks.');
    return parts.join('\n');
  }

  function aggregatePrompt() {
    return 'All subtasks are complete. Aggregate the final solutions into one concise completion summary.';
  }

  async function runPipeline(task, turnState) {
    const signal = turnState.signal;
    const sdk = await importNativeSdk(pluginCtx);
    const fresh = createOrchestratorState(config);
    fresh.task = task;
    updateState(fresh);

    const planner = await modelStep(turnState, sdk, plannerPrompt(task), { tools: false });
    endStep(turnState);
    const rawPlan = parsePlan(planner.text);
    try {
      updateState(applyOrchestratorEvent(stateHolder.state, {
        type: 'plan',
        plan: rawPlan === null ? [] : rawPlan,
        maxSubtasks: config.maxSubtasks,
      }));
      stateHolder.state.planSource = 'model';
    } catch {
      updateState(applyOrchestratorEvent(stateHolder.state, {
        type: 'plan',
        plan: [{ id: 'fallback-1', title: 'Execute the task directly', detail: task }],
        maxSubtasks: config.maxSubtasks,
      }));
      stateHolder.state.planSource = 'fallback';
    }
    stateHolder.state.task = task;
    stateHolder.states.set(sessionId, stateHolder.state);

    let lastToolNote = '';
    while (stateHolder.state.phase === 'executing') {
      if (signal.aborted) throw abortError();
      const step = stateHolder.state.steps[stateHolder.state.currentIndex];
      if (!step) {
        updateState(applyOrchestratorEvent(stateHolder.state, { type: 'stop', reason: 'missing-step' }));
        break;
      }
      const response = await modelStep(turnState, sdk, executorPrompt(step, lastToolNote), {});
      try {
        if (response.calls.length > 0) {
          for (const call of response.calls) {
            lastToolNote = await executeTool(call, response.position, signal);
            if (signal.aborted) throw abortError();
          }
          const signature = response.calls.map((call) => `${call.name}:${call.arguments}`).join('|');
          updateState(applyOrchestratorEvent(stateHolder.state, { type: 'attempt', signature }));
          if (stateHolder.state.phase === 'done') break;
          continue;
        }

        updateState(applyOrchestratorEvent(stateHolder.state, { type: 'attempt' }));
        if (stateHolder.state.phase === 'done') break;
        if (typeof response.text === 'string' && response.text.trim() !== '') {
          updateState(applyOrchestratorEvent(stateHolder.state, {
            type: 'candidate',
            candidate: { ok: true, text: response.text },
          }));
          updateState(applyOrchestratorEvent(stateHolder.state, { type: 'stepDone' }));
          lastToolNote = '';
        } else {
          lastToolNote = 'The previous response was empty; provide the final code for this subtask.';
        }
      } finally {
        endStep(turnState);
      }
    }

    if (stateHolder.state.phase === 'aggregating') {
      if (signal.aborted) throw abortError();
      const aggregate = await modelStep(turnState, sdk, aggregatePrompt(), {});
      endStep(turnState);
      stateHolder.state.finalSummary = aggregate.text;
      updateState(applyOrchestratorEvent(stateHolder.state, { type: 'aggregate' }));
    }
  }

  async function runDriver() {
    // 先等创建期发布（`agent/created`）结束：它写入的权限/标题等事实必须先于
    // 本回合的 turn/start 落盘，否则会话尾部会与外部观察到的首个回合错位。
    await agent.publication;
    while (!disposed) {
      if (!wakeRequested && nextTurn.length === 0 && nextStep.length === 0) break;
      wakeRequested = false;
      const turn = ++turnCounter;
      const controller = new AbortController();
      activeController = controller;
      const turnSignal = controller.signal;
      session.append('turn/start', { turn });
      const claimed = [...nextTurn.splice(0), ...nextStep.splice(0)];
      if (claimed.length === 0) {
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
        activeController = undefined;
        if (turnSignal.aborted) break;
        continue;
      }
      const turnState = { turn, step: 0, signal: turnSignal, pending: claimed, open: undefined };
      try {
        if (agent.publicationFailure) throw agent.publicationFailure;
        const task = claimed.map(messageText).join('\n\n');
        await runPipeline(task, turnState);
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
      } catch (error) {
        if (turnSignal.aborted || disposed) {
          session.append('turn/end', {
            turn,
            reason: { kind: 'aborted', reason: cancelCause ?? { kind: 'user' } },
          });
        } else {
          session.append('turn/end', {
            turn,
            reason: { kind: 'error', error: { message: errorMessage(error), code: 'UNKNOWN' } },
          });
        }
      } finally {
        endStep(turnState);
        activeController = undefined;
      }
      if (turnSignal.aborted) break;
    }
  }

  function wake() {
    if (disposed) return;
    wakeRequested = true;
    if (maintenanceActive || driverPromise) return;
    status = 'running';
    driverPromise = (async () => {
      // Let synchronous inbox mutations (including remove-before-step) win.
      await Promise.resolve();
      try {
        await runDriver();
      } finally {
        status = 'idle';
        driverPromise = undefined;
        activeController = undefined;
        resolveIdleIfQuiescent();
      }
    })();
  }

  function send(message, target, wakeup) {
    if (disposed) return;
    if (target === 'next-turn') nextTurn.push(message);
    else nextStep.push(message);
    if (wakeup) wake();
  }

  function cancel(cause = { kind: 'user' }, options = {}) {
    if (!options.keepInbox) {
      nextTurn.length = 0;
      nextStep.length = 0;
    }
    wakeRequested = false;
    cancelCause = cause;
    if (activeController) activeController.abort(cause);
    if (maintenanceController) maintenanceController.abort(cause);
    if (isQuiescent()) resolveIdleIfQuiescent();
  }

  const agent = {
    id: sessionId,
    session,
    ctx: ownerCtx,
    options: agentOptions,
    // `agent/created` 发布任务（创建期监听器会写入会话日志）与其失败原因。
    // 由 createAgent 在 create 返回之后填入；首个回合在 turn/start 之前等待它。
    publication: Promise.resolve(),
    publicationFailure: undefined,
    model: {
      current() {
        if (selection) return { ...selection };
        const provider = resolveOption(agentOptions.provider);
        const model = resolveOption(agentOptions.model);
        return provider && model ? { provider, model } : undefined;
      },
      select(next) {
        if (!isPlainObject(next)) throw new TypeError('model selection must be an object');
        selection = {
          provider: assertNonEmptyString(next.provider, 'selection.provider'),
          model: assertNonEmptyString(next.model, 'selection.model'),
          ...next.reasoningEffort === undefined ? {} : { reasoningEffort: next.reasoningEffort },
        };
        session.append('model/selection', selection);
      },
    },
    inbox: {
      get nextTurn() { return nextTurn; },
      get nextStep() { return nextStep; },
      clear() {
        nextTurn.length = 0;
        nextStep.length = 0;
      },
      append(target, message) {
        if (target === 'next-turn') nextTurn.push(message);
        else nextStep.push(message);
      },
      prepend(target, message) {
        if (target === 'next-turn') nextTurn.unshift(message);
        else nextStep.unshift(message);
      },
      replace(messageId, message) {
        for (const list of [nextTurn, nextStep]) {
          const index = list.findIndex((entry) => entry && entry.id === messageId);
          if (index >= 0) {
            list[index] = message;
            return true;
          }
        }
        return false;
      },
      remove(messageId) {
        for (const list of [nextTurn, nextStep]) {
          const index = list.findIndex((entry) => entry && entry.id === messageId);
          if (index >= 0) {
            list.splice(index, 1);
            return true;
          }
        }
        return false;
      },
      splice(target, start, deleteCount, inserted) {
        const list = target === 'next-turn' ? nextTurn : nextStep;
        return list.splice(start, deleteCount, ...(inserted ?? []));
      },
    },
    get status() { return status; },
    cancel,
    whenIdle() {
      if (isQuiescent()) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    runMaintenance(task) {
      if (disposed) throw new Error('agent is disposed');
      if (status !== 'idle' || driverPromise || maintenanceActive) {
        throw new Error('runMaintenance requires a fully idle agent');
      }
      maintenanceActive = true;
      const controller = new AbortController();
      maintenanceController = controller;
      return (async () => {
        try {
          return await task(controller.signal);
        } finally {
          maintenanceActive = false;
          maintenanceController = undefined;
          if (wakeRequested && !disposed && !driverPromise) wake();
          resolveIdleIfQuiescent();
        }
      })();
    },
    send,
    followup(message) { send(message, 'next-turn', true); },
    steer(message) { send(message, 'next-step', true); },
    inject(message) { send(message, 'next-step', false); },
  };

  return agent;
}

/**
 * 构造替换 AgentFactory 的工厂对象。
 * 直接构造真实 Session + 原生 SDK 形状的 Agent，不递归调用 ctx.agents.create。
 */
export function createOrchestratingFactory(ctx, config = {}) {
  if (!ctx || !ctx.agents) {
    throw new Error('createOrchestratingFactory requires ctx.agents');
  }
  const registry = ctx.agents;
  const states = new Map();
  const stateHolder = { states, lastState: undefined, state: undefined };

  function stateFor(sessionId) {
    let state = states.get(sessionId);
    if (!state) {
      state = createOrchestratorState(config);
      states.set(sessionId, state);
      stateHolder.lastState = state;
    }
    return state;
  }

  function renderFor(context) {
    const scope = context && context.scope;
    const sessionId = scope && typeof scope.id === 'string' ? scope.id : undefined;
    const state = (sessionId && states.get(sessionId)) || stateHolder.lastState || createOrchestratorState(config);
    return `CellAgent hierarchical orchestration\n${renderOrchestrationStatus(state)}`;
  }

  async function createAgent(ownerCtx, options = {}) {
    if (!isPlainObject(options)) throw new TypeError('options must be an object');
    const sessionId = options.sessionId ?? randomUUID();
    const session = ctx.sessions.create(sessionId, { meta: options.meta });
    const state = stateFor(sessionId);
    stateHolder.state = state;
    stateHolder.states.set(sessionId, state);
    const agentOptions = options.agentOptions ?? {};
    const agent = createAgentObject(ctx, ownerCtx, session, sessionId, agentOptions, config, stateHolder);

    let detach;
    try {
      detach = registry.enter(agent);
      if (typeof options.setup === 'function') {
        const commit = await options.setup(agent.ctx, agent);
        if (commit && typeof commit.commit === 'function') commit.commit();
      }
    } catch (error) {
      if (typeof detach === 'function') {
        try { detach(); } catch { /* preserve the creation failure */ }
      }
      states.delete(sessionId);
      throw error;
    }

    // `agent/created` 的创建期监听器（权限事实、标题等）会写入会话日志，而宿主的
    // 会话观察者在 agents.create 返回之后才订阅 session/event。因此在 create 内
    // 等待发布会把创建期事件写进观察窗口之前，使持久日志比观察到的尾部多出事件。
    // 这里让 create 立即返回、发布在随后的宏任务里开始，首个回合在 turn/start 之前
    // 等待发布结束，从而创建期事实仍先于任何回合落盘，顺序与原生一致。
    const publication = new Promise((resolve) => {
      setTimeout(resolve, 0);
    }).then(() => registry.announce(agent, 'startup', options.signal)).catch((error) => {
      agent.publicationFailure = error instanceof Error ? error : new Error(String(error));
      if (typeof detach === 'function') {
        try { detach(); } catch { /* preserve the publication failure */ }
      }
      states.delete(sessionId);
    });
    agent.publication = publication;

    let disposed = false;
    return {
      agent,
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        agent.cancel({ kind: 'disposed' });
        await agent.whenIdle();
        if (typeof detach === 'function') detach();
        states.delete(sessionId);
      },
    };
  }

  async function resume() {
    throw new Error('CellAgent orchestration factory does not resume persisted sessions');
  }

  return Object.freeze({ createAgent, resume, stateFor, renderFor });
}

export async function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH context');
  }
  if (!ctx.agents || typeof ctx.agents.setFactory !== 'function') {
    throw new Error('apply requires ctx.agents.setFactory');
  }
  if (!ctx.systemPrompt || typeof ctx.systemPrompt.section !== 'function') {
    throw new Error('apply requires ctx.systemPrompt.section');
  }
  // 先确认原生形状模块可用，避免插件注册成功却在首次请求时失败。
  await importNativeSdk(ctx);
  const factory = createOrchestratingFactory(ctx, config);

  ctx.effect(() => ctx.agents.setFactory(factory), 'cellagent-orchestration:factory');
  ctx.effect(() => ctx.systemPrompt.section({
    name: `${PREFIX}-state`,
    order: 900,
    text: (context) => factory.renderFor(context),
  }), 'cellagent-orchestration:section');
  // async apply 的返回值会被 Cordis 当作副作用收集，因此不返回工厂对象。
}