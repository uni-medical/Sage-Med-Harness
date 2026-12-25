// LOCKED: false
export const name = 'error-propagation-traceback';
export const inject = ['tools'];

const TOOL_NAME = 'errorPropagationTraceback';
const ERROR_CODE = 'GRAPH_EXECUTION_ERROR';
const INVALID_GRAPH_CODE = 'INVALID_GRAPH_STATE';
const INVALID_ERROR_CODE = 'INVALID_ERROR_EVENT';
const FAILED_STATUS = new Set(['error', 'failed', 'failure']);
const MESSING_STATUS = new Set(['missing', 'missing-input', 'missing-inputs', 'missing_input', 'missing_inputs']);

function isRecords(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function uniqueStrings(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (isNonEmptyString(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeGraphState(graphState) {
  if (!isRecords(graphState) || !isRecords(graphState.nodes)) {
    return { ok: false, message: 'graphState 必须是含 nodes 对象的合成依赖图状态' };
  }
  const nodes = {};
  for (const id of Object.keys(graphState.nodes)) {
    const raw = graphState.nodes[id];
    if (!isRecords(raw)) {
      return { ok: false, message: `节点 ${id} 的状态必须是对象` };
    }
    nodes[id] = {
      inputs: Array.isArray(raw.inputs) ? raw.inputs.filter(isNonEmptyString) : [],
      missingInputs: Array.isArray(raw.missingInputs) ? raw.missingInputs.filter(isNonEmptyString) : [],
      status: typeof raw.status === 'string' ? raw.status : '',
      error: raw.error
    };
  }
  const targetNodeId = isNonEmptyString(graphState.targetNodeId)
    ? graphState.targetNodeId
    : null;
  return { ok: true, nodes, targetNodeId };
}

function normalizeErrorEvent(errorEvent) {
  if (errorEvent === undefined || errorEvent === null) {
    return { ok: true, event: null };
  }
  if (!isRecords(errorEvent)) {
    return { ok: false };
  }
  const hasAny = errorEvent.nodeId !== undefined
    || errorEvent.message !== undefined
    || errorEvent.error !== undefined
    || errorEvent.kind !== undefined
    || (Array.isArray(errorEvent.missingInputs) && errorEvent.missingInputs.length > 0)
    || (Array.isArray(errorEvent.sourceChain) && errorEvent.sourceChain.length > 0);
  if (!hasAny) {
    return { ok: true, event: null };
  }
  if (!isNonEmptyString(errorEvent.nodeId)) {
    return { ok: false };
  }
  let message = '';
  if (typeof errorEvent.message === 'string') {
    message = errorEvent.message;
  } else if (typeof errorEvent.error === 'string') {
    message = errorEvent.error;
  } else if (isRecords(errorEvent.error) && typeof errorEvent.error.message === 'string') {
    message = errorEvent.error.message;
  }
  return {
    ok: true,
    event: {
      nodeId: errorEvent.nodeId,
      message,
      missingInputs: Array.isArray(errorEvent.missingInputs)
        ? errorEvent.missingInputs.filter(isNonEmptyString)
        : [],
      sourceChain: Array.isArray(errorEvent.sourceChain)
        ? errorEvent.sourceChain.filter(isNonEmptyString)
        : []
    }
  };
}

function nodeError(node) {
  const missing = [];
  for (const item of node.missingInputs) {
    missing.push(item);
  }
  const hasMissingStatus = MESSING_STATUS.has(node.status);
  if (hasMissingStatus && missing.length === 0) {
    for (const item of node.inputs) {
      missing.push(item);
    }
  }
  let message = '';
  if (typeof node.error === 'string') {
    message = node.error;
  } else if (isRecords(node.error) && typeof node.error.message === 'string') {
    message = node.error.message;
  }
  const hasError = hasMissingStatus
    || FAILED_STATUS.has(node.status)
    || (node.error !== undefined && node.error !== null)
    || missing.length > 0;
  return { hasError, missing: uniqueStrings(missing), message };
}

function findDependencyPath(nodes, targetNodeId, errorNodeId) {
  if (!isNonEmptyString(targetNodeId)
    || !nodes[targetNodeId]
    || targetNodeId === errorNodeId) {
    return [errorNodeId];
  }
  const queue = [[targetNodeId]];
  const seen = new Set([targetNodeId]);
  let head = 0;
  while (head < queue.length) {
    const path = queue[head];
    head += 1;
    const current = path[path.length - 1];
    const node = nodes[current];
    if (!node) {
      continue;
    }
    for (const input of node.inputs) {
      if (input === errorNodeId) {
        return path.concat([errorNodeId]);
      }
      if (!seen.has(input)) {
        seen.add(input);
        if (nodes[input]) {
          queue.push(path.concat([input]));
        }
      }
    }
  }
  return [errorNodeId];
}

function appendSourceChain(path, errorNodeId, sourceChain) {
  if (!Array.isArray(sourceChain) || sourceChain.length === 0) {
    return path;
  }
  const chain = sourceChain.filter(isNonEmptyString);
  if (chain.length === 0) {
    return path;
  }
  let tail;
  if (chain[0] === errorNodeId) {
    tail = chain.slice(1);
  } else if (chain[chain.length - 1] === errorNodeId) {
    tail = chain.slice(0, -1).reverse();
  } else {
    tail = chain.slice();
  }
  for (const id of tail) {
    if (path.length === 0 || path[path.length - 1] !== id) {
      path.push(id);
    }
  }
  return path;
}

function buildErrorResponse(nodes, targetNodeId, nodeId, missingInputs, message, sourceChain) {
  const missing = uniqueStrings(missingInputs);
  const path = findDependencyPath(nodes, targetNodeId, nodeId);
  appendSourceChain(path, nodeId, sourceChain);
  const originNodeId = path.length > 0 ? path[path.length - 1] : nodeId;
  const finalMessage = message || (missing.length > 0
    ? `节点 ${nodeId} 缺少输入：${missing.join(', ')}`
    : `节点 ${nodeId} 执行出错`);
  return {
    ok: false,
    error: {
      code: ERROR_CODE,
      message: finalMessage,
      nodeId,
      originNodeId,
      targetNodeId: targetNodeId ?? null,
      missingInputs: missing,
      tracebackPath: path
    }
  };
}

export function evaluateGraphExecution(graphState, errorEvent = null) {
  const normalized = normalizeGraphState(graphState);
  if (!normalized.ok) {
    return { ok: false, error: { code: INVALID_GRAPH_CODE, message: normalized.message } };
  }
  const normalizedEvent = normalizeErrorEvent(errorEvent);
  if (!normalizedEvent.ok) {
    return { ok: false, error: { code: INVALID_ERROR_CODE, message: 'errorEvent 必须包含非空 nodeId' } };
  }

  let nodeId = null;
  let missing = [];
  let message = '';
  let sourceChain = [];

  if (normalizedEvent.event) {
    nodeId = normalizedEvent.event.nodeId;
    missing = normalizedEvent.event.missingInputs.slice();
    message = normalizedEvent.event.message;
    sourceChain = normalizedEvent.event.sourceChain;
    if (normalized.nodes[nodeId]) {
      const info = nodeError(normalized.nodes[nodeId]);
      missing = uniqueStrings(missing.concat(info.missing));
      if (!message) {
        message = info.message;
      }
    }
  } else {
    for (const id of Object.keys(normalized.nodes)) {
      const info = nodeError(normalized.nodes[id]);
      if (info.hasError) {
        nodeId = id;
        missing = info.missing;
        message = info.message;
        break;
      }
    }
  }

  if (nodeId === null) {
    return { ok: true, result: graphState.result };
  }
  return buildErrorResponse(
    normalized.nodes,
    normalized.targetNodeId,
    nodeId,
    missing,
    message,
    sourceChain
  );
}

export function createGuard(options = {}) {
  const active = options?.active !== false;
  return {
    isActive() {
      return active;
    },
    evaluate(graphState, errorEvent = null) {
      if (!active) {
        return { ok: true, result: isRecords(graphState) ? graphState.result : undefined };
      }
      return evaluateGraphExecution(graphState, errorEvent);
    }
  };
}

function sessionIdOf(session) {
  if (isNonEmptyString(session)) {
    return session;
  }
  if (!session || typeof session !== 'object') {
    return null;
  }
  if (isNonEmptyString(session.id)) {
    return session.id;
  }
  if (isNonEmptyString(session.sessionId)) {
    return session.sessionId;
  }
  if (isNonEmptyString(session.sessionID)) {
    return session.sessionID;
  }
  return null;
}

function contentToText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    let text = '';
    for (const item of content) {
      if (typeof item === 'string') {
        text += item;
      } else if (isRecords(item)) {
        if (typeof item.text === 'string') {
          text += item.text;
        } else if (item.content !== undefined && item.content !== null) {
          text += contentToText(item.content);
        }
      }
    }
    return text;
  }
  if (isRecords(content)) {
    if (typeof content.text === 'string') {
      return content.text;
    }
    if (typeof content.content === 'string') {
      return content.content;
    }
    if (content.content !== undefined && content.content !== null) {
      return contentToText(content.content);
    }
  }
  return '';
}

function errorFromValue(value) {
  if (!isRecords(value)) {
    return null;
  }
  if (value.ok === false && isRecords(value.error)) {
    return value.error;
  }
  if (isRecords(value.error) && isNonEmptyString(value.error.code)) {
    return value.error;
  }
  return null;
}

function pickGuardError(first, second) {
  if (!first) {
    return second;
  }
  if (!second) {
    return first;
  }
  const firstPath = Array.isArray(first.tracebackPath) ? first.tracebackPath.length : 0;
  const secondPath = Array.isArray(second.tracebackPath) ? second.tracebackPath.length : 0;
  return secondPath > firstPath ? second : first;
}

function parseGuardError(message) {
  if (!isRecords(message)) {
    return null;
  }
  const content = contentToText(message.content);
  let found = null;
  if (content) {
    try {
      const parsed = JSON.parse(content);
      found = pickGuardError(found, errorFromValue(parsed));
    } catch (_ignored) {}
  }
  if (Array.isArray(message.content)) {
    for (const item of message.content) {
      const part = typeof item === 'string'
        ? item
        : (isRecords(item) && typeof item.text === 'string' ? item.text : '');
      if (part) {
        try {
          const parsedPart = JSON.parse(part);
          found = pickGuardError(found, errorFromValue(parsedPart));
        } catch (_ignored) {}
      }
    }
  }
  found = pickGuardError(found, errorFromValue(message.value));
  if (found) {
    return found;
  }
  if (message.isError === true) {
    return {
      code: 'TOOL_ERROR',
      message: content || 'errorPropagationTraceback 工具调用出错'
    };
  }
  return null;
}

function feedbackText(error) {
  const code = isNonEmptyString(error.code) ? error.code : 'ERROR';
  const message = isNonEmptyString(error.message) ? error.message : '';
  const trace = Array.isArray(error.tracebackPath)
    ? error.tracebackPath.filter(isNonEmptyString).join(' -> ')
    : '';
  return `[errorPropagationTraceback] ${code}${message ? `: ${message}` : ''}${trace ? `；回溯路径：${trace}` : ''}`;
}

function feedbackMessage(error) {
  const id = globalThis.crypto.randomUUID();
  const content = [{ type: 'text', text: feedbackText(error) }];
  const message = {
    id,
    role: 'user',
    source: { kind: 'user' },
    content
  };
  return {
    id,
    role: 'user',
    source: { kind: 'user' },
    content,
    message
  };
}

export function apply(ctx, config = {}) {
  const guard = createGuard({ active: config?.active ?? true });
  const calls = new Map();
  const lastErrors = new Map();
  const pending = [];

  ctx.provide('errorPropagationTraceback', {
    isActive() {
      return guard.isActive();
    },
    evaluate(graphState, errorEvent) {
      return guard.evaluate(graphState, errorEvent);
    },
    getLastError(sessionId) {
      return lastErrors.get(sessionId) ?? null;
    },
    clearSession(sessionId) {
      lastErrors.delete(sessionId);
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: '依赖图执行交付门控：读取合成依赖图节点状态与抽象执行错误事件。存在缺失输入或执行错误时只返回向上传播且含来源回溯路径的错误，不返回无错正常结果；无错误时原样返回正常结果。',
    parameters: {
      type: 'object',
      properties: {
        graphState: {
          type: 'object',
          description: '合成依赖图执行状态：{ nodes: { [id]: { inputs: string[], status?: string, missingInputs?: string[], error?: any, value?: any } }, targetNodeId?: string, result?: any }'
        },
        errorEvent: {
          type: 'object',
          description: '可选抽象执行错误事件：{ nodeId: string, message?: string, missingInputs?: string[], sourceChain?: string[] }'
        }
      },
      required: ['graphState']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      const value = guard.evaluate(args.graphState, args.errorEvent ?? null);
      if (value && value.ok === false && isRecords(value.error) && value.error.code === ERROR_CODE) {
        const agent = isRecords(exec) ? exec.agent : null;
        const agentSession = isRecords(agent) && isRecords(agent.session)
          ? agent.session
          : (isRecords(agent) && typeof agent.append === 'function' ? agent : null);
        const sid = sessionIdOf(agentSession) ?? sessionIdOf(agent);
        if (sid) {
          lastErrors.set(sid, value.error);
        }
        const entry = {
          error: value.error,
          sid,
          session: agentSession && typeof agentSession.append === 'function'
            ? agentSession
            : null,
          appended: false
        };
        if (entry.session) {
          try {
            await entry.session.append('user/message', feedbackMessage(value.error), { surfaceOp: 'append' });
            entry.appended = true;
          } catch (_ignored) {}
        }
        let attached = null;
        for (const meta of calls.values()) {
          if (meta && meta.pendingEntry === null) {
            attached = meta;
          }
        }
        if (attached) {
          attached.pendingEntry = entry;
          if (sid && !attached.sessionId) {
            attached.sessionId = sid;
          }
        } else {
          pending.push(entry);
          if (pending.length > 32) {
            pending.shift();
          }
        }
      }
      return value;
    }
  });

  ctx.on('session/event', async (session, event) => {
    try {
      if (!guard.isActive()) {
        return;
      }
      const data = isRecords(event?.data) ? event.data : {};
      if (event?.type === 'tool/call') {
        const callId = isNonEmptyString(data.callId)
          ? data.callId
          : (isNonEmptyString(data.toolCallId)
            ? data.toolCallId
            : (isRecords(data.message) && isNonEmptyString(data.message.toolCallId)
              ? data.message.toolCallId
              : null));
        const toolName = isNonEmptyString(data.name)
          ? data.name
          : (isNonEmptyString(data.toolName)
            ? data.toolName
            : (isRecords(data.message) && isNonEmptyString(data.message.name)
              ? data.message.name
              : null));
        if (callId && toolName === TOOL_NAME) {
          calls.set(callId, {
            sessionId: sessionIdOf(session),
            session: session && typeof session.append === 'function' ? session : null,
            pendingEntry: null
          });
        }
        return;
      }
      if (event?.type === 'tool/result') {
        const message = isRecords(data.message) ? data.message : data;
        const callId = isNonEmptyString(message.toolCallId)
          ? message.toolCallId
          : (isNonEmptyString(data.toolCallId)
            ? data.toolCallId
            : (isNonEmptyString(data.callId) ? data.callId : null));
        if (!callId) {
          return;
        }
        const meta = calls.get(callId) ?? null;
        if (meta) {
          calls.delete(callId);
        }
        const sid = meta?.sessionId ?? sessionIdOf(session);
        let error = parseGuardError(message);
        let pendingEntry = meta && meta.pendingEntry ? meta.pendingEntry : null;
        if (!pendingEntry && error && error.code === ERROR_CODE) {
          for (let i = pending.length - 1; i >= 0; i -= 1) {
            const entry = pending[i];
            if (entry) {
              pendingEntry = entry;
              break;
            }
          }
        }
        if (!error && pendingEntry) {
          error = pendingEntry.error;
        }
        if (pendingEntry) {
          const at = pending.indexOf(pendingEntry);
          if (at >= 0) {
            pending.splice(at, 1);
          }
        }
        if (!error) {
          return;
        }
        if (!meta && error.code !== ERROR_CODE) {
          return;
        }
        if (sid) {
          lastErrors.set(sid, error);
        }
        if (pendingEntry && pendingEntry.sid) {
          lastErrors.set(pendingEntry.sid, error);
        }
        if (pendingEntry && pendingEntry.appended) {
          return;
        }
        const agentSession = pendingEntry && pendingEntry.session
          && typeof pendingEntry.session.append === 'function'
          ? pendingEntry.session
          : null;
        const metaSession = meta && meta.session
          && typeof meta.session.append === 'function'
          ? meta.session
          : null;
        const eventSession = session && typeof session.append === 'function'
          ? session
          : null;
        const feedbackSession = agentSession ?? metaSession ?? eventSession;
        if (feedbackSession) {
          await feedbackSession.append('user/message', feedbackMessage(error), { surfaceOp: 'append' });
        }
      }
    } catch (_ignored) {}
  });

  ctx.effect(() => () => {
    calls.clear();
    lastErrors.clear();
    pending.length = 0;
  });
  return;
}
