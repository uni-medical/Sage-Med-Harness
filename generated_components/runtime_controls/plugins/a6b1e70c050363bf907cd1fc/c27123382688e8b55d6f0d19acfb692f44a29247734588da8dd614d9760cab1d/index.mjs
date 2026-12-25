// LOCKED: false
export const name = 'med-dependency-first-invocation';
export const inject = ['tools'];
export const toolName = 'medDepFirstInvoke';

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isExtractable(caseState, key) {
  return hasOwn(caseState, key) && caseState[key] !== undefined && caseState[key] !== null;
}

function validateDefinitions(definitions) {
  if (definitions === null || typeof definitions !== 'object' || Array.isArray(definitions)) {
    return false;
  }
  for (const key of Object.keys(definitions)) {
    const def = definitions[key];
    if (def === null || typeof def !== 'object' || Array.isArray(def)) {
      return false;
    }
    if (typeof def.tool !== 'string' || def.tool.length === 0) {
      return false;
    }
    if (!Array.isArray(def.requires) || !def.requires.every((item) => typeof item === 'string' && item.length > 0)) {
      return false;
    }
    if (!Array.isArray(def.outputs) || !def.outputs.every((item) => typeof item === 'string' && item.length > 0)) {
      return false;
    }
  }
  return true;
}

export function resolveDependencyPlan(input) {
  const target = input?.target;
  const definitions = input?.definitions;
  const caseState = input?.caseState;
  if (typeof target !== 'string' || target.length === 0) {
    return { status: 'blocked', reason: 'invalid_target' };
  }
  if (!validateDefinitions(definitions)) {
    return { status: 'blocked', reason: 'invalid_definitions' };
  }
  if (caseState === null || typeof caseState !== 'object' || Array.isArray(caseState)) {
    return { status: 'blocked', reason: 'invalid_case_state' };
  }
  if (!hasOwn(definitions, target)) {
    return { status: 'blocked', reason: 'unknown_target', target };
  }

  const marks = new Map();
  const stack = [];
  const order = [];
  const requirements = new Map();

  const visit = (calculator) => {
    const mark = marks.get(calculator);
    if (mark === 2) {
      return null;
    }
    if (mark === 1) {
      return { status: 'blocked', reason: 'dependency_cycle', cycle: [...stack, calculator] };
    }
    const def = definitions[calculator];
    marks.set(calculator, 1);
    stack.push(calculator);
    const reqs = [];
    for (const parameter of def.requires) {
      if (isExtractable(caseState, parameter)) {
        reqs.push({ name: parameter, source: 'case' });
        continue;
      }
      const producers = [];
      for (const candidate of Object.keys(definitions)) {
        if (definitions[candidate].outputs.includes(parameter)) {
          producers.push(candidate);
        }
      }
      if (producers.length === 0) {
        return { status: 'blocked', reason: 'missing_input', calculator, input: parameter };
      }
      if (producers.length > 1) {
        return { status: 'blocked', reason: 'ambiguous_dependency', calculator, input: parameter, producers };
      }
      const child = producers[0];
      const failure = visit(child);
      if (failure !== null) {
        return failure;
      }
      reqs.push({ name: parameter, source: 'calculator', calculator: child });
    }
    requirements.set(calculator, reqs);
    marks.set(calculator, 2);
    stack.pop();
    order.push({ calculator, tool: def.tool });
    return null;
  };

  const failure = visit(target);
  if (failure !== null) {
    return failure;
  }
  const requirementMap = {};
  for (const [calculator, reqs] of requirements) {
    requirementMap[calculator] = reqs;
  }
  return {
    status: 'ok',
    target,
    order,
    requirements: requirementMap,
    hasDependencies: order.length > 1
  };
}

export async function orchestrate(input) {
  const target = input?.target;
  const definitions = input?.definitions;
  const caseState = input?.caseState;
  const invoke = input?.invoke;
  if (typeof invoke !== 'function') {
    return { status: 'blocked', reason: 'invalid_invoker' };
  }
  const plan = resolveDependencyPlan({ target, definitions, caseState });
  if (plan.status !== 'ok') {
    return plan;
  }
  const calls = [];
  const outputs = {};
  for (const step of plan.order) {
    const reqs = plan.requirements[step.calculator];
    const args = {};
    for (const requirement of reqs) {
      if (requirement.source === 'case') {
        args[requirement.name] = caseState[requirement.name];
        continue;
      }
      const provided = outputs[requirement.calculator];
      if (provided === null || typeof provided !== 'object' || Array.isArray(provided) || !hasOwn(provided, requirement.name)) {
        return {
          status: 'blocked',
          reason: 'invalid_subcalculator_output',
          calculator: step.calculator,
          subcalculator: requirement.calculator,
          input: requirement.name,
          calls
        };
      }
      args[requirement.name] = provided[requirement.name];
    }
    let result;
    try {
      result = await invoke(step.calculator, step.tool, args);
    } catch (error) {
      return {
        status: 'blocked',
        reason: 'tool_call_failed',
        calculator: step.calculator,
        message: error instanceof Error ? error.message : String(error),
        calls
      };
    }
    if (result === null || typeof result !== 'object' || result.ok !== true || !hasOwn(result, 'value')) {
      return {
        status: 'blocked',
        reason: result?.reason ?? 'tool_call_failed',
        calculator: step.calculator,
        message: result?.message,
        calls
      };
    }
    outputs[step.calculator] = result.value;
    calls.push({ calculator: step.calculator, tool: step.tool, arguments: args });
  }
  return {
    status: 'ok',
    calls,
    outputs,
    targetOutput: outputs[target],
    hasDependencies: plan.hasDependencies
  };
}

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: toolName,
    description: 'Dependency-first calculator orchestration over host-registered synthetic tools. It resolves required inputs from synthetic case state or unique subcalculator outputs, executes subcalculators first, and invokes the target calculator last.',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        definitions: { type: 'object' },
        caseState: { type: 'object' }
      },
      required: ['target', 'definitions', 'caseState']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      return orchestrate({
        target: args.target,
        definitions: args.definitions,
        caseState: args.caseState,
        invoke: async (calculator, targetTool, calculatorArgs) => {
          const callId = globalThis.crypto.randomUUID();
          const batch = await ctx.tools.execute({
            calls: [{ type: 'tool-call', id: callId, name: targetTool, arguments: JSON.stringify(calculatorArgs) }],
            signal: exec?.signal ?? new AbortController().signal,
            ...(exec?.agent ? { agent: exec.agent } : {})
          });
          const hit = batch?.results?.find((item) => item.callId === callId);
          const result = hit?.result;
          if (result === null || result === undefined) {
            return { ok: false, reason: 'missing_tool_result', message: `no result for ${targetTool}` };
          }
          if (result.isError) {
            return { ok: false, reason: 'tool_error', message: result.error?.message ?? 'tool error' };
          }
          return { ok: true, value: result.value };
        }
      });
    }
  });
}
