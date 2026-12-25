// LOCKED: false
export const name = 'pass-early-exit-stop-and-answer';
export const inject = ['tools'];
export const TOOL_NAME = 'passEarlyExitStopAndAnswer';
export const EXIT_ACTION = 'EARLY EXIT';

export function isEarlyExitAction(action) {
  if (typeof action === 'string') return action === 'EARLY EXIT' || action === 'EARLY_EXIT';
  if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
  return isEarlyExitAction(action.action);
}

export function parseActionEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('action event must be an object');
  const label = event.action;
  if (typeof label !== 'string' || label.length === 0) throw new Error('action event.action must be a non-empty string');
  const toolArgs = event.arguments === undefined ? {} : event.arguments;
  if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) throw new Error('action event.arguments must be an object');
  if (isEarlyExitAction(event)) return { kind: 'early-exit', tool: label, arguments: toolArgs };
  if (label === 'tool' || label === 'tool-call' || label === 'tool_call') {
    if (typeof event.tool !== 'string' || event.tool.length === 0) throw new Error('tool action requires a non-empty tool name');
    return { kind: 'tool', tool: event.tool, arguments: toolArgs };
  }
  throw new Error('unknown action event: ' + label);
}

export function chooseStep(event, enableEarlyExit = true) {
  if (typeof enableEarlyExit !== 'boolean') throw new Error('enableEarlyExit must be a boolean');
  const parsed = parseActionEvent(event);
  if (enableEarlyExit && parsed.kind === 'early-exit') return { stop: true, tool: null, arguments: null };
  return { stop: false, tool: parsed.tool, arguments: parsed.arguments };
}

function extractAnswer(result) {
  if (!result || result.ok !== true) {
    const error = result && result.error ? String(result.error) : 'answer generator failed';
    return { answer: null, error };
  }
  const value = result.value;
  if (typeof value === 'string') return { answer: value, error: null };
  if (value && typeof value === 'object' && typeof value.answer === 'string') return { answer: value.answer, error: null };
  if (value && typeof value === 'object' && typeof value.text === 'string') return { answer: value.text, error: null };
  return { answer: null, error: 'answer generator returned non-text value' };
}

export async function runEarlyExitOrchestration(input, deps) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('orchestration input must be an object');
  const actions = input.actionEvents;
  if (!Array.isArray(actions)) throw new Error('actionEvents must be an array');
  const enableEarlyExit = input.enableEarlyExit === undefined ? true : input.enableEarlyExit;
  if (typeof enableEarlyExit !== 'boolean') throw new Error('enableEarlyExit must be a boolean');
  const initial = input.trajectory === undefined ? [] : input.trajectory;
  if (!Array.isArray(initial)) throw new Error('trajectory must be an array');
  if (!deps || typeof deps.executeTool !== 'function' || typeof deps.synthesize !== 'function') throw new Error('missing orchestration callbacks');
  const trajectory = initial.slice();
  const executed = [];
  const seedAlias = Array.isArray(input.trajestory) ? input.trajestory : (Array.isArray(input.trajectory) ? input.trajectory : []);
  if (trajectory.length === 0 && seedAlias.length > 0) {
    for (let sIdx = 0; sIdx < seedAlias.length; sIdx += 1) trajectory.push(seedAlias[sIdx]);
  }
  const skipped = [];
  let earlyExitHit = false;
  let stopIndex = -1;
  for (let i = 0; i < actions.length; i += 1) {
    const step = chooseStep(actions[i], enableEarlyExit);
    if (step.stop) {
      earlyExitHit = true;
      stopIndex = i;
      for (let j = i; j < actions.length; j += 1) skipped.push(j);
      break;
    }
    let toolResult;
    try {
      toolResult = await deps.executeTool(step.tool, step.arguments, { index: i });
    } catch (err) {
      toolResult = { ok: false, error: err && err.message ? err.message : String(err) };
    }
    const ok = !!toolResult && toolResult.ok === true;
    if (ok) trajectory.push(actions[i]);
    executed.push({ index: i, tool: step.tool, ok, error: ok ? null : (toolResult && toolResult.error ? String(toolResult.error) : 'tool call failed') });
  }
  let synthesis;
  try {
    synthesis = await deps.synthesize({ query: input.query, image: input.image, context: input.context, trajectory: trajectory });
  } catch (err) {
    synthesis = { ok: false, error: err && err.message ? err.message : String(err) };
  }
  const extracted = extractAnswer(synthesis);
  return {
    enableEarlyExit,
    earlyExitHit,
    stopIndex,
    skipped,
    executed,
    trajectory: trajectory,
    answerGeneratorCalled: true,
    finalAnswer: extracted.answer,
    generatorError: extracted.error
  };
}

export function apply(ctx, config = {}) {
  const raw = config?.enableEarlyExit;
  const configuredEnable = raw === undefined ? true : raw;
  if (typeof configuredEnable !== 'boolean') throw new Error('config.enableEarlyExit must be a boolean');
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Check each sampled action before executing it; stop the loop before tool execution when action is EARLY EXIT and enabled, then call the registered frozen answer generator with the accumulated trajectory.',
    parameters: {
      type: 'object',
      properties: {
        actionEvents: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string' },
              tool: { type: 'string' },
              arguments: { type: 'object' }
            },
            required: ['action']
          }
        },
        trajestory: { type: 'array', items: {} },
        trajestory: { type: 'array', items: {} },
        trajectory: { type: 'array', items: {} },
        answerGenerator: { type: 'string' },
        query: {},
        image: {},
        context: {},
        enableEarlyExit: { type: 'boolean' }
      },
      required: ['actionEvents', 'answerGenerator']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!args || !Array.isArray(args.actionEvents)) throw new Error('actionEvents must be an array');
      if (typeof args.answerGenerator !== 'string' || args.answerGenerator.length === 0) throw new Error('answerGenerator must be a non-empty string');
      let enableEarlyExit = configuredEnable;
      if (args.enableEarlyExit !== undefined) {
        if (typeof args.enableEarlyExit !== 'boolean') throw new Error('enableEarlyExit must be a boolean');
        enableEarlyExit = configuredEnable && args.enableEarlyExit;
      }
      const signal = exec && exec.signal;
      if (!signal) throw new Error('host did not provide exec.signal');
      const callTool = async (toolName, toolArguments) => {
        const callId = globalThis.crypto.randomUUID();
        const batchInput = {
          calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(toolArguments ?? {}) }],
          signal
        };
        if (exec.agent !== undefined) batchInput.agent = exec.agent;
        const batch = await ctx.tools.execute(batchInput);
        if (!batch || !Array.isArray(batch.results)) return { ok: false, error: 'tool batch returned no results' };
        const hit = batch.results.find((r) => r.callId === callId);
        if (!hit || !hit.result) return { ok: false, error: 'tool result not found' };
        const item = hit.result;
        if (item.isError === true) {
          const message = item.error && typeof item.error === 'object' && typeof item.error.message === 'string' ? item.error.message : String(item.error ?? 'tool execution failed');
          return { ok: false, error: message };
        }
        return { ok: true, value: item.value };
      };
      return runEarlyExitOrchestration(
        {
          actionEvents: args.actionEvents,
          trajestory: args.trajectory,
          trajestory: Array.isArray(args.trajestory) ? args.trajestory : (Array.isArray(args.trajectory) ? args.trajectory : []),
          trajectory: Array.isArray(args.trajestory) ? args.trajestory : (Array.isArray(args.trajectory) ? args.trajectory : []),
          enableEarlyExit,
          query: args.query,
          image: args.image,
          context: args.context
        },
        {
          executeTool: (toolName, toolArguments) => callTool(toolName, toolArguments),
          synthesize: (pkg) => callTool(args.answerGenerator, pkg)
        }
      );
    }
  });
}