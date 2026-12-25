// LOCKED: false
export const name = 'med-annotation-prompt-gate';
export const inject = ['tools'];
export const PROMPT_TOOL = 'medPromptPolicySubmit';
export const PROMPT_TYPES = Object.freeze(['point', 'box', 'scribble']);

export function parsePromptInput(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch (_error) {
      return { ok: false, reason: 'prompt arguments must be valid JSON' };
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'prompt arguments must be an object' };
  }
  const type = raw.type;
  if (typeof type !== 'string' || !PROMPT_TYPES.includes(type)) {
    return { ok: false, reason: 'prompt type must be one of point, box, scribble' };
  }
  const objectId = raw.objectId;
  if (typeof objectId !== 'string' || objectId.trim().length === 0) {
    return { ok: false, reason: 'objectId must be a non-empty string' };
  }
  const points = raw.points === undefined ? [] : raw.points;
  if (!Array.isArray(points)) {
    return { ok: false, reason: 'points must be an array when provided' };
  }
  return { ok: true, prompt: { type: type, objectId: objectId, points: points.slice() } };
}

export function sessionKeyFromExec(exec) {
  const agent = exec?.agent;
  const session = agent?.session;
  if (typeof session === 'string' && session.length > 0) return session;
  const id = session?.id ?? agent?.sessionId ?? exec?.sessionId ?? exec?.session?.id;
  return typeof id === 'string' && id.length > 0 ? id : '__prompt_no_session__';
}

export function createPromptWorkspace() {
  return new Map();
}

export function getPromptHistory(workspace, sessionId, objectId) {
  const objects = workspace.get(sessionId);
  const history = objects?.get(objectId);
  return history ? history.map(entry => ({ ...entry })) : [];
}

function historySlot(workspace, sessionId, objectId) {
  let objects = workspace.get(sessionId);
  if (!objects) {
    objects = new Map();
    workspace.set(sessionId, objects);
  }
  let history = objects.get(objectId);
  if (!history) {
    history = [];
    objects.set(objectId, history);
  }
  return history;
}

export function evaluatePrompt(history, prompt, policy = {}) {
  if (policy && policy.enabled === false) {
    return { action: 'forwarded', reason: null, entry: { type: prompt.type, forwarded: true, previewed: false } };
  }
  const type = prompt.type;
  if (type === 'box') {
    if (history.length > 0) {
      return { action: 'rejected', reason: 'box is allowed only as the first prompt of an object', entry: null };
    }
    return { action: 'preview', reason: 'box is previewed on a zoomed view without sending', entry: { type: 'box', forwarded: false, previewed: true } };
  }
  if (type === 'scribble') {
    const hadScribble = history.some(entry => entry.type === 'scribble');
    if (!hadScribble) {
      return { action: 'preview', reason: 'the first scribble of an object is previewed on a zoomed view without sending', entry: { type: 'scribble', forwarded: false, previewed: true } };
    }
  }
  return { action: 'forwarded', reason: null, entry: { type: type, forwarded: true, previewed: false } };
}

function resultFor(decision, prompt) {
  const result = {
    status: decision.action,
    promptType: prompt.type,
    objectId: prompt.objectId,
    forwarded: decision.action === 'forwarded',
    previewed: decision.action === 'preview',
    reason: decision.reason
  };
  if (decision.action === 'preview') {
    const zoomedView = {
      zoomed: true,
      promptType: prompt.type,
      objectId: prompt.objectId,
      points: prompt.points.slice()
    };
    result.zoomedView = zoomedView;
    result.zoomeView = zoomedView;
  } else if (decision.action === 'forwarded') {
    result.forwardedPrompt = {
      promptType: prompt.type,
      objectId: prompt.objectId,
      points: prompt.points.slice()
    };
  }
  return result;
}

export function submitPromptToWorkspace(workspace, sessionId, input, policy = {}) {
  const checked = parsePromptInput(input);
  if (!checked.ok) throw new Error(checked.reason);
  const prompt = checked.prompt;
  const key = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '__prompt_no_session__';
  const existing = getPromptHistory(workspace, key, prompt.objectId);
  const decision = evaluatePrompt(existing, prompt, policy);
  if (decision.action !== 'rejected') {
    const history = historySlot(workspace, key, prompt.objectId);
    history.push({
      type: decision.entry.type,
      forwarded: decision.entry.forwarded,
      previewed: decision.entry.previewed,
      points: prompt.points.slice()
    });
  }
  return resultFor(decision, prompt);
}

export function guardPromptToolCall(exec, workspace, policy = {}) {
  if (!exec || exec.name !== PROMPT_TOOL) return undefined;
  const checked = parsePromptInput(exec.arguments);
  if (!checked.ok) return checked.reason;
  if (policy && policy.enabled === false) return undefined;
  const history = getPromptHistory(workspace, sessionKeyFromExec(exec), checked.prompt.objectId);
  const decision = evaluatePrompt(history, checked.prompt, policy);
  return decision.action === 'rejected' ? decision.reason : undefined;
}

export function apply(ctx, config = {}) {
  const policy = Object.freeze({ enabled: config?.enabled !== false });
  const workspace = createPromptWorkspace();
  const dispose = ctx.tools.guard(exec => guardPromptToolCall(exec, workspace, policy));
  ctx.tools.register({
    name: PROMPT_TOOL,
    description: 'Submit one interactive annotation prompt (point, box, or scribble) and apply the box-first-prompt gate and first-prompt preview policy.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['point', 'box', 'scribble'] },
        objectId: { type: 'string' },
        points: { type: 'array' }
      },
      required: ['type', 'objectId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      return submitPromptToWorkspace(workspace, sessionKeyFromExec(exec), args, policy);
    }
  });
  ctx.effect(() => () => {
    if (typeof dispose === 'function') dispose();
    workspace.clear();
  });
}
