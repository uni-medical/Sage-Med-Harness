// LOCKED: false
export const name = 'med-budget-early-stop';
export const inject = ['tools'];
export const tokenLimit = 120000;
export const stopToolName = 'medBudgetEarlyStopGate';
export const answerSynthesisToolName = 'medBudgetEarlyStopCheck';
const retrievalToolPattern = /retriev|search|fetch|query|lookup/i;
export function createBudgetState() {
  return { estimatedTokens: 0, halted: false, phase: 'retrieval', nodes: [] };
}
export function dedupContextNodes(nodes) {
  if (!Array.isArray(nodes)) {
    throw new TypeError('nodes must be an array');
  }
  const seen = new Set();
  const unique = [];
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') {
      throw new TypeError('each node must be an object');
    }
    if (typeof node.sectionId !== 'string' || node.sectionId.length === 0) {
      throw new TypeError('node.sectionId must be a non-empty string');
    }
    if (!seen.has(node.sectionId)) {
      seen.add(node.sectionId);
      unique.push(node);
    }
  }
  return unique;
}
export function applyBudget(previousState, update, options = {}) {
  const active = options?.active === undefined ? true : options.active;
  if (typeof active !== 'boolean') {
    throw new TypeError('options.active must be a boolean');
  }
  const cumulative = options?.cumulative === undefined ? true : options.cumulative;
  if (typeof cumulative !== 'boolean') {
    throw new TypeError('options.cumulative must be a boolean');
  }
  if (update === null || typeof update !== 'object') {
    throw new TypeError('update must be an object');
  }
  const incomingTokens = update.estimatedTokens;
  if (typeof incomingTokens !== 'number' || incomingTokens !== incomingTokens || incomingTokens < 0 || incomingTokens === 1 / 0) {
    throw new TypeError('update.estimatedTokens must be a non-negative finite number');
  }
  const base = previousState !== null && typeof previousState === 'object' ? previousState : createBudgetState();
  const previousTokens = typeof base.estimatedTokens === 'number' && base.estimatedTokens === base.estimatedTokens && base.estimatedTokens >= 0 && base.estimatedTokens !== 1 / 0 ? base.estimatedTokens : 0;
  const previousNodes = Array.isArray(base.nodes) ? base.nodes : [];
  const newNodes = update.nodes === undefined ? [] : dedupContextNodes(update.nodes);
  const nodes = dedupContextNodes([...previousNodes, ...newNodes]);
  const estimatedTokens = cumulative ? Math.max(previousTokens, incomingTokens) : incomingTokens;
  const halted = base.halted === true || (active && estimatedTokens > tokenLimit);
  return {
    estimatedTokens,
    halted,
    phase: halted ? 'answer-synthesis' : 'retrieval',
    nodes
  };
}
export function apply(ctx, config = {}) {
  const active = config?.active === undefined ? true : config.active;
  if (typeof active !== 'boolean') {
    throw new TypeError('config.active must be a boolean');
  }
  const cumulative = config?.cumulative === undefined ? true : config.cumulative;
  if (typeof cumulative !== 'boolean') {
    throw new TypeError('config.cumulative must be a boolean');
  }
  const states = new Map();

  function resolveKey(args, exec) {
    const agent = exec?.agent;
    const sessionId = agent?.id;
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      return `session:${sessionId}`;
    }
    if (typeof args?.sessionKey === 'string' && args.sessionKey.length > 0) {
      return `standalone:${args.sessionKey}`;
    }
    return 'standalone:__default__';
  }

  function transition(args, exec) {
    const key = resolveKey(args, exec);
    const previous = states.get(key) ?? createBudgetState();
    const nodes = args.contextNodes === undefined ? [] : args.contextNodes;
    const next = applyBudget(previous, { estimatedTokens: args.estimatedTokens, nodes }, { active, cumulative });
    states.set(key, next);
    return next;
  }

  function decisionOf(next) {
    return {
      halted: next.halted,
      phase: next.phase,
      estimatedTokens: next.estimatedTokens,
      limit: tokenLimit,
      exceeded: next.estimatedTokens > tokenLimit,
      dedupNodeCount: next.nodes.length,
      contextNodes: next.nodes,
      answerSynthesisEntry: next.halted ? { phase: 'answer-synthesis', contextNodes: next.nodes } : null
    };
  }

  ctx.tools.guard(exec => {
    if (!active || !retrievalToolPattern.test(exec.name)) return;
    const state = states.get(resolveKey(exec.arguments, exec));
    if (state?.halted) {
      return { reason: `Context budget exceeded (${state.estimatedTokens} > ${tokenLimit}); retrieval halted for answer synthesis.` };
    }
  });

  function markHalted(key, source, args, exec) {
    const previous = states.get(key) ?? createBudgetState();
    const nodes = args?.contextNodes === undefined ? previous.nodes : dedupContextNodes([...(previous.nodes ?? []), ...args.contextNodes]);
    const next = {
      ...previous,
      halted: true,
      phase: 'answer-synthesis',
      nodes
    };
    states.set(key, next);
    ctx.emit('med-budget-early-stop/halted', {
      sessionId: key,
      source,
      estimatedTokens: next.estimatedTokens,
      limit: tokenLimit,
      contextNodes: next.nodes,
      phase: next.phase
    });
    return next;
  }

  function normalizeNextTool(nextTool) {
    if (nextTool === undefined || nextTool === null) {
      return null;
    }
    if (typeof nextTool !== 'object' || Array.isArray(nextTool)) {
      throw new TypeError('nextTool must be an object');
    }
    if (typeof nextTool.name !== 'string' || nextTool.name.length === 0) {
      throw new TypeError('nextTool.name must be a non-empty string');
    }
    let toolArguments;
    if (nextTool.arguments === undefined) {
      toolArguments = {};
    } else if (typeof nextTool.arguments === 'string') {
      let parsed;
      try {
        parsed = JSON.parse(nextTool.arguments);
      } catch (error) {
        throw new TypeError('nextTool.arguments must be valid JSON');
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError('nextTool.arguments must decode to an object');
      }
      toolArguments = parsed;
    } else if (typeof nextTool.arguments === 'object' && !Array.isArray(nextTool.arguments)) {
      toolArguments = nextTool.arguments;
    } else {
      throw new TypeError('nextTool.arguments must be an object or a JSON object string');
    }
    return { name: nextTool.name, arguments: toolArguments };
  }

  const nodeSchema = {
    type: 'array',
    items: {
      type: 'object',
      properties: { sectionId: { type: 'string' } },
      required: ['sectionId']
    }
  };

  ctx.tools.register({
    name: stopToolName,
    description: '在检索预算治理中记录估算 token 数并按 sectionId 去重；启用且估算严格超过 120000 时立即停止后续检索并进入答案合成阶段，否则继续检索。若提供 nextTool，未超预算时通过宿主工具服务执行它。',
    parameters: {
      type: 'object',
      properties: {
        estimatedTokens: { type: 'number' },
        contextNodes: nodeSchema,
        sessionKey: { type: 'string' },
        nextTool: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            arguments: { anyOf: [{ type: 'object' }, { type: 'string' }] }
          },
          required: ['name']
        }
      },
      required: ['estimatedTokens']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveKey(args, exec);
      const next = transition(args, exec);
      const decision = decisionOf(next);
      if (next.halted) {
        markHalted(key, stopToolName, args, exec);
        return { ...decision, halted: true, phase: 'answer-synthesis', nextToolExecuted: false };
      }
      const nextTool = normalizeNextTool(args.nextTool);
      if (!nextTool) {
        return { ...decision, nextToolExecuted: false };
      }
      if (nextTool.name === stopToolName) {
        throw new TypeError('The retrieval gate cannot dispatch itself');
      }
      const callId = globalThis.crypto.randomUUID();
      const batchRequest = {
        calls: [{ type: 'tool-call', id: callId, name: nextTool.name, arguments: JSON.stringify(nextTool.arguments) }],
        signal: exec?.signal
      };
      if (exec?.agent) {
        batchRequest.agent = exec.agent;
        if (exec.toolSet) batchRequest.toolSet = exec.toolSet;
        // A nested service dispatch returns its own correlated result.
        // Only calls advertised by the model step belong in the root log.
      }
      let batch;
      try {
        batch = await ctx.tools.execute(batchRequest);
      } catch (error) {
        return { ...decision, nextToolExecuted: false, nextToolErrorMessage: error?.message ?? String(error) };
      }
      const hits = batch?.results;
      const hit = hits?.find(entry => entry.callId === callId);
      if (!hit?.result) throw new Error('No result for the dispatched call');
      const item = hit?.result;
      return {
        ...decision,
        nextToolExecuted: true,
        nextToolName: nextTool.name,
        nextToolCallId: callId,
        nextToolIsError: item?.isError === true,
        nextToolResult: item?.isError === true ? null : (item?.value ?? null),
        nextToolErrorMessage: item?.isError === true ? (item?.error?.message ?? 'tool error') : null
      };
    }
  });

  ctx.tools.register({
    name: answerSynthesisToolName,
    description: 'Read the current retrieval budget. Supply an updated total estimate to check whether retrieval must stop and answer synthesis must begin.',
    parameters: {
      type: 'object',
      properties: {
        estimatedTokens: { type: 'number', minimum: 0 },
        contextNodes: nodeSchema,
        sessionKey: { type: 'string' }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const key = resolveKey(args, exec);
      const previous = states.get(key) ?? createBudgetState();
      if (args.estimatedTokens === undefined) return decisionOf(previous);
      const next = transition(args, exec);
      if (next.halted && !previous.halted) markHalted(key, answerSynthesisToolName, args, exec);
      return decisionOf(next);
    }
  });

  ctx.on('session/event', (session, event) => {
    const id = session?.id;
    if (typeof id !== 'string' || !id.length) return;
    if (event?.type === 'turn/end') states.delete('session:' + id);
  }, { global: true });
}
