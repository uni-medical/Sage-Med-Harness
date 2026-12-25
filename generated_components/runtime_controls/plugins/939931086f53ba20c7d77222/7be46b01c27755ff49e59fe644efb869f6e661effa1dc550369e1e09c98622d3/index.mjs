// LOCKED: false
export const name = 'med-orchestration-planloop';
export const inject = ['tools'];

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const cloneArgs = (value, label = 'args') => {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new Error(label + ' must be an object');
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = value[key];
  return copy;
};

export const parseJsonish = (value, label = 'value') => {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(label + ' must be a valid JSON string');
  }
};

export const normalizePlan = (plan) => {
  if (plan === undefined || plan === null) return [];
  if (!Array.isArray(plan)) throw new Error('plan must be an array');
  const steps = [];
  for (let index = 0; index < plan.length; index += 1) {
    const raw = plan[index];
    if (typeof raw === 'string') {
      if (raw.length === 0) throw new Error('plan step tool must not be empty');
      steps.push({ stepId: 'step-' + (index + 1), tool: raw, args: {} });
      continue;
    }
    if (!isPlainObject(raw)) throw new Error('plan step must be a string or an object');
    if (typeof raw.tool !== 'string' || raw.tool.length === 0) throw new Error('plan step requires a non-empty tool');
    const argsSource = hasOwn(raw, 'arguments') ? raw.arguments : raw.args;
    const args = cloneArgs(argsSource, 'step.args');
    const stepIdSource = hasOwn(raw, 'stepId') ? raw.stepId : (hasOwn(raw, 'id') ? raw.id : 'step-' + (index + 1));
    if (typeof stepIdSource !== 'string' || stepIdSource.length === 0) throw new Error('plan step stepId must be a non-empty string');
    steps.push({ stepId: stepIdSource, tool: raw.tool, args });
  }
  return steps;
};

const callForStep = (step) => ({ stepId: step.stepId, tool: step.tool, arguments: cloneArgs(step.args) });

export const createPlanState = (plan = [], options = {}) => {
  if (!isPlainObject(options)) throw new Error('options must be an object');
  const steps = normalizePlan(plan);
  const scopeId = typeof options.scopeId === 'string' ? options.scopeId : null;
  return {
    scopeId,
    plan: steps,
    completed: [],
    pendingOutput: null,
    nextCall: steps.length > 0 ? callForStep(steps[0]) : null,
    status: steps.length > 0 ? 'running' : 'planning',
    userRequest: null
  };
};

export const replan = (state, incoming = {}, llmSignal = {}, config = {}) => {
  if (!isPlainObject(state) || !Array.isArray(state.plan)) throw new Error('state must contain a plan array');
  if (!isPlainObject(incoming)) throw new Error('incoming must be an object');
  if (llmSignal === null || llmSignal === undefined) llmSignal = {};
  if (!isPlainObject(llmSignal)) throw new Error('llmSignal must be an object');
  if (config === null || config === undefined) config = {};
  if (!isPlainObject(config)) throw new Error('config must be an object');
  let plan = normalizePlan(state.plan);
  let completed = Array.isArray(state.completed) ? state.completed.slice() : [];
  let pendingOutput = state.pendingOutput === undefined ? null : state.pendingOutput;
  let status = typeof state.status === 'string' ? state.status : (plan.length > 0 ? 'running' : 'planning');
  let userRequest = state.userRequest === undefined ? null : state.userRequest;
  const scopeId = typeof state.scopeId === 'string' ? state.scopeId : null;

  const exitRequested = incoming.exit === true || llmSignal.exit === true || incoming.kind === 'loop-exit';
  if (exitRequested) {
    return { scopeId, plan, completed, pendingOutput, nextCall: null, status: 'exited', userRequest: null };
  }
  if (status === 'paused' || status === 'exited') {
    return { scopeId, plan, completed, pendingOutput, nextCall: null, status, userRequest: status === 'paused' ? userRequest : null };
  }

  const hasStepResult = incoming.kind === 'tool-result' || hasOwn(incoming, 'output') || hasOwn(incoming, 'result') || hasOwn(incoming, 'stepId') || hasOwn(incoming, 'completedStepId');
  let completedStep = null;
  if (hasStepResult && plan.length > 0) {
    const explicitId = hasOwn(incoming, 'completedStepId') ? incoming.completedStepId : (hasOwn(incoming, 'stepId') ? incoming.stepId : null);
    if (typeof explicitId === 'string' && explicitId.length > 0) {
      let foundIndex = -1;
      for (let index = 0; index < plan.length; index += 1) {
        if (plan[index].stepId === explicitId) {
          foundIndex = index;
          break;
        }
      }
      if (foundIndex >= 0) {
        completedStep = plan[foundIndex];
        plan = plan.slice(0, foundIndex).concat(plan.slice(foundIndex + 1));
      }
    } else {
      completedStep = plan[0];
      plan = plan.slice(1);
    }
    if (completedStep) completed.push(completedStep.stepId);
  }

  if (hasOwn(incoming, 'output') || hasOwn(incoming, 'result')) {
    const value = hasOwn(incoming, 'output') ? incoming.output : incoming.result;
    const parameterNameRaw = hasOwn(incoming, 'parameterName') ? incoming.parameterName : incoming.asParameter;
    const parameterName = typeof parameterNameRaw === 'string' && parameterNameRaw.length > 0 ? parameterNameRaw : null;
    const purpose = typeof incoming.purpose === 'string' ? incoming.purpose : null;
    pendingOutput = {
      value,
      parameterName,
      purpose,
      fromStepId: completedStep ? completedStep.stepId : null
    };
  }

  const rebuildRequested = incoming.rebuild === true || llmSignal.rebuild === true;
  let rebuiltPlanValue;
  let hasRebuiltPlan = false;
  if (hasOwn(llmSignal, 'rebuiltPlan')) {
    rebuiltPlanValue = llmSignal.rebuiltPlan;
    hasRebuiltPlan = true;
  } else if (hasOwn(incoming, 'rebuiltPlan')) {
    rebuiltPlanValue = incoming.rebuiltPlan;
    hasRebuiltPlan = true;
  } else if (rebuildRequested || incoming.kind === 'replan' || llmSignal.kind === 'replan') {
    if (hasOwn(incoming, 'plan')) {
      rebuiltPlanValue = incoming.plan;
      hasRebuiltPlan = true;
    } else if (llmSignal.kind === 'replan' && hasOwn(llmSignal, 'plan')) {
      rebuiltPlanValue = llmSignal.plan;
      hasRebuiltPlan = true;
    }
  }
  if (hasRebuiltPlan) {
    plan = normalizePlan(rebuiltPlanValue);
  } else if (hasOwn(incoming, 'additionalSteps') || hasOwn(llmSignal, 'additionalSteps')) {
    const extraRaw = hasOwn(incoming, 'additionalSteps') ? incoming.additionalSteps : llmSignal.additionalSteps;
    plan = plan.concat(normalizePlan(extraRaw));
  }
  const planGenerationRequired = rebuildRequested && !hasRebuiltPlan;

  let argsPatch = null;
  const patchSource = hasOwn(incoming, 'argsPatch') ? incoming.argsPatch : (hasOwn(llmSignal, 'argsPatch') ? llmSignal.argsPatch : null);
  if (patchSource !== null && patchSource !== undefined) {
    if (!isPlainObject(patchSource)) throw new Error('argsPatch must be an object');
    argsPatch = cloneArgs(patchSource, 'argsPatch');
  }

  const needUserInfo = llmSignal.needUserInfo === true || llmSignal.requestUserInfo === true || incoming.needUserInfo === true || incoming.requestUserInfo === true;
  if (needUserInfo) {
    const questionRaw = hasOwn(llmSignal, 'question') ? llmSignal.question : incoming.question;
    const question = typeof questionRaw === 'string' ? questionRaw : null;
    return { scopeId, plan, completed, pendingOutput, nextCall: null, status: 'paused', userRequest: { type: 'user-info-request', question } };
  }

  if (planGenerationRequired || plan.length === 0) {
    return { scopeId, plan, completed, pendingOutput, nextCall: null, status: 'planning', userRequest: null };
  }

  const first = plan[0];
  const firstArgs = cloneArgs(first.args);
  if (argsPatch) {
    for (const key of Object.keys(argsPatch)) firstArgs[key] = argsPatch[key];
  }
  let nextPendingOutput = pendingOutput;
  if (pendingOutput && typeof pendingOutput.parameterName === 'string' && pendingOutput.parameterName.length > 0) {
    firstArgs[pendingOutput.parameterName] = pendingOutput.value;
    nextPendingOutput = null;
  }
  const updatedFirst = { stepId: first.stepId, tool: first.tool, args: firstArgs };
  plan = [updatedFirst].concat(plan.slice(1));
  return { scopeId, plan, completed, pendingOutput: nextPendingOutput, nextCall: callForStep(updatedFirst), status: 'running', userRequest: null };
};

export function apply(ctx, config = {}) {
  const safeConfig = isPlainObject(config) ? config : {};
  const autoTrigger = safeConfig.autoTrigger !== false;
  const serviceName = 'medOrchestration';
  const toolName = 'med_orchestration_step';
  const states = new Map();
  const agentsByScope = new Map();
  const inFlight = new Set();

  const scopeFromAgent = (agent) => {
    if (!agent) return null;
    const sessionId = agent.session && typeof agent.session.id === 'string' ? agent.session.id : null;
    const agentId = typeof agent.id === 'string' ? agent.id : null;
    const id = sessionId && sessionId.length > 0 ? sessionId : agentId;
    return id && id.length > 0 ? 'session:' + id : null;
  };

  const clear = (scopeId) => {
    states.delete(scopeId);
    agentsByScope.delete(scopeId);
    inFlight.delete(scopeId);
  };

  const triggerNext = async (scopeId, agentHint) => {
    const state = states.get(scopeId);
    if (!state) return { triggered: false, reason: 'no-state' };
    if (state.status !== 'running' || !state.nextCall) return { triggered: false, reason: state.status };
    const call = state.nextCall;
    const agent = agentHint || agentsByScope.get(scopeId) || null;
    let callId;
    try {
      callId = globalThis.crypto.randomUUID();
    } catch (error) {
      return { triggered: false, reason: 'no-call-id' };
    }
    let signal;
    try {
      signal = new AbortController().signal;
    } catch (error) {
      return { triggered: false, reason: 'no-abort-signal' };
    }
    try {
      const batch = {
        calls: [{ type: 'tool-call', id: callId, name: call.tool, arguments: JSON.stringify(call.arguments || {}) }],
        signal
      };
      if (agent) batch.agent = agent;
      const response = await ctx.tools.execute(batch);
      let item = null;
      if (response && Array.isArray(response.results)) {
        for (const entry of response.results) {
          if (entry && entry.callId === callId) {
            item = entry;
            break;
          }
        }
      }
      if (!item) return { triggered: true, callId, tool: call.tool, found: false };
      const result = item.result || null;
      const failed = !result || result.isError === true;
      return {
        triggered: true,
        callId,
        tool: call.tool,
        found: true,
        isError: failed,
        value: failed ? null : result.value,
        error: result && result.error && typeof result.error.message === 'string' ? result.error.message : null
      };
    } catch (error) {
      return { triggered: false, reason: 'host-execute-error', error: error && error.message ? error.message : 'execute failed' };
    }
  };

  const registerPlan = (scopeId, plan) => {
    if (typeof scopeId !== 'string' || scopeId.length === 0) throw new Error('scopeId must be a non-empty string');
    const next = createPlanState(plan, { scopeId });
    states.set(scopeId, next);
    return next;
  };

  const processStep = (scopeId, stepInput = {}, llmSignal = {}) => {
    const current = states.get(scopeId);
    if (!current) return null;
    const updated = replan(current, stepInput, llmSignal, safeConfig);
    states.set(scopeId, updated);
    return updated;
  };

  const submitStep = async (scopeId, stepInput = {}, llmSignal = {}, agentHint = null) => {
    const updated = processStep(scopeId, stepInput, llmSignal);
    if (!updated) return null;
    if (updated.status === 'running' && updated.nextCall && autoTrigger) {
      const trigger = await triggerNext(scopeId, agentHint);
      return { ...updated, trigger };
    }
    return { ...updated, trigger: null };
  };

  const service = {
    name: serviceName,
    toolName,
    registerPlan,
    getState: (scopeId) => states.get(scopeId) || null,
    processStep,
    submitStep,
    triggerNext,
    clear
  };
  ctx.provide(serviceName, service);

  const execute = async (args, exec) => {
    if (!isPlainObject(args)) throw new Error('args must be an object');
    if (args.scopeId !== undefined && typeof args.scopeId !== 'string') throw new Error('scopeId must be a string');
    if (args.executeNext !== undefined && typeof args.executeNext !== 'boolean') throw new Error('executeNext must be a boolean');
    const agent = exec && exec.agent ? exec.agent : null;
    const sessionScope = scopeFromAgent(agent);
    let scopeId = sessionScope;
    if (!scopeId) {
      const rawScope = typeof args.scopeId === 'string' && args.scopeId.length > 0 ? args.scopeId : 'default';
      scopeId = 'isolated:' + rawScope;
    }
    if (agent && sessionScope) agentsByScope.set(sessionScope, agent);
    let state;
    if (args.plan !== undefined) {
      const planValue = parseJsonish(args.plan, 'plan');
      state = createPlanState(planValue, { scopeId });
    } else {
      state = states.get(scopeId) || createPlanState([], { scopeId });
    }
    const incoming = args.toolResult === undefined ? {} : parseJsonish(args.toolResult, 'toolResult');
    const signal = args.signal === undefined ? {} : parseJsonish(args.signal, 'signal');
    if (!isPlainObject(incoming)) throw new Error('toolResult must be an object');
    if (!isPlainObject(signal)) throw new Error('signal must be an object');
    const updated = replan(state, incoming, signal, safeConfig);
    states.set(scopeId, updated);
    const shouldTrigger = args.executeNext !== false && autoTrigger;
    let trigger = null;
    if (shouldTrigger && updated.status === 'running' && updated.nextCall) {
      trigger = await triggerNext(scopeId, agent);
    }
    return { ...updated, trigger };
  };

  ctx.tools.register({
    name: toolName,
    description: '在步骤边界按当前计划与工具返回更新编排状态，决定下一次目标工具调用、回到计划生成、循环退出或暂停向用户请求信息。',
    parameters: {
      type: 'object',
      properties: {
        scopeId: { type: 'string', description: '无 agent 时的隔离作用域标识；有 agent 时忽略并使用会话标识。' },
        plan: { type: ['array', 'string'], description: '计划数组或 JSON 字符串；提供时作为该作用域的当前计划。' },
        toolResult: { type: ['object', 'string'], description: '步骤边界的工具返回或重规划对象；可含 output、stepId、parameterName、additionalSteps、rebuiltPlan 等。' },
        signal: { type: ['object', 'string'], description: '上游 LLM 的显式信号；如 needUserInfo、question、exit、rebuild。' },
        executeNext: { type: 'boolean', description: '是否在生成下一调用后立即通过宿主工具服务触发；默认 true。' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute
  });

  const isBoundaryEventType = (type) => {
    const text = String(type || '').toLowerCase();
    if (text === 'turn/end' || text.includes('start')) return false;
    const stepOrTool = text.includes('step') || text.includes('tool');
    const finished = text.includes('end') || text.includes('result') || text.includes('complete') || text.includes('return');
    return stepOrTool && finished;
  };

  const extractStepInput = (event, currentState) => {
    if (!isPlainObject(event)) return null;
    let data = event;
    if (isPlainObject(event.data)) data = event.data;
    else if (isPlainObject(event.payload)) data = event.payload;
    const currentStep = currentState.plan.length > 0 ? currentState.plan[0] : null;
    const toolNameRaw = hasOwn(data, 'tool') ? data.tool : (hasOwn(data, 'toolName') ? data.toolName : (hasOwn(data, 'name') ? data.name : null));
    if (currentStep && typeof toolNameRaw === 'string' && toolNameRaw.length > 0 && toolNameRaw !== currentStep.tool) return null;
    let hasOutput = false;
    let output;
    if (hasOwn(data, 'output')) {
      output = data.output;
      hasOutput = true;
    } else if (hasOwn(data, 'result')) {
      const resultValue = data.result;
      if (isPlainObject(resultValue) && hasOwn(resultValue, 'isError') && hasOwn(resultValue, 'value')) {
        if (resultValue.isError === true) return null;
        output = resultValue.value;
      } else {
        output = resultValue;
      }
      hasOutput = true;
    } else if (hasOwn(data, 'value')) {
      output = data.value;
      hasOutput = true;
    }
    if (!hasOutput) return null;
    const stepInput = { kind: 'tool-result', output };
    const stepIdRaw = hasOwn(data, 'stepId') ? data.stepId : null;
    if (typeof stepIdRaw === 'string' && currentStep && stepIdRaw === currentStep.stepId) stepInput.stepId = stepIdRaw;
    for (const key of ['parameterName', 'purpose', 'argsPatch', 'additionalSteps', 'rebuiltPlan', 'rebuild', 'needUserInfo', 'requestUserInfo', 'question', 'exit']) {
      if (hasOwn(data, key)) stepInput[key] = data[key];
    }
    return stepInput;
  };

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload && payload.agent ? payload.agent : (payload && typeof payload.id === 'string' ? payload : null);
      const scopeId = scopeFromAgent(agent);
      if (scopeId) agentsByScope.set(scopeId, agent);
    } catch (error) {
      void error;
    }
  }, { global: true });

  ctx.on('session/event', (session, event) => {
    try {
      const scopeId = session && typeof session.id === 'string' && session.id.length > 0 ? 'session:' + session.id : null;
      if (!scopeId) return;
      const eventType = event && typeof event.type === 'string' ? event.type : '';
      if (eventType === 'session/end' || eventType === 'session/closed') {
        clear(scopeId);
        return;
      }
      if (eventType === 'turn/end') {
        const atTurnEnd = states.get(scopeId);
        if (atTurnEnd && atTurnEnd.status === 'exited') clear(scopeId);
        return;
      }
      if (!isBoundaryEventType(eventType)) return;
      const current = states.get(scopeId);
      if (!current || current.status !== 'running') return;
      const stepInput = extractStepInput(event, current);
      if (!stepInput) return;
      const updated = replan(current, stepInput, {}, safeConfig);
      states.set(scopeId, updated);
      if (autoTrigger && updated.status === 'running' && updated.nextCall && !inFlight.has(scopeId)) {
        inFlight.add(scopeId);
        const agent = agentsByScope.get(scopeId) || null;
        triggerNext(scopeId, agent).then(() => { inFlight.delete(scopeId); }, () => { inFlight.delete(scopeId); });
      }
    } catch (error) {
      void error;
    }
  }, { global: true });

  ctx.effect(() => () => {
    states.clear();
    agentsByScope.clear();
    inFlight.clear();
  });
}
