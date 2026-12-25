// LOCKED: false
export const name = 'eyeagent-routing-preflight';
export const inject = ['tools'];
export const PHASE = 'skill_scoped_tool_execution';
export const ROUTING_TOOL = 'eyeagent-routing-preflight-control';
export const SCOPED_TOOL = 'eyeagent-scoped-tool-execution';

const DEFAULT_KEY = 'standalone';

function requireStringArray(value, label, allowEmpty) {
  if (!Array.isArray(value)) throw new Error(label + ' must be an array');
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) throw new Error(label + ' must contain non-empty strings');
  }
  if (!allowEmpty && value.length === 0) throw new Error(label + ' must not be empty');
  return value.slice();
}

function uniquePreserve(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function sortedUnique(items) {
  return [...new Set(items)].sort();
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function parseObject(value, label) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (error) {
      throw new Error(label + ' must be valid JSON');
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error(label + ' must be an object');
  }
  return candidate;
}

function parseArray(value, label) {
  let candidate = value;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch (error) {
      throw new Error(label + ' must be valid JSON');
    }
  }
  if (!Array.isArray(candidate)) throw new Error(label + ' must be an array');
  return candidate;
}

export function normalizeSkills(input) {
  if (!Array.isArray(input)) throw new Error('skills must be an array');
  const seen = new Set();
  const result = [];
  for (let i = 0; i < input.length; i += 1) {
    const raw = input[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('skills[' + i + '] must be an object');
    if (typeof raw.id !== 'string' || raw.id.length === 0) throw new Error('skills[' + i + '].id must be a non-empty string');
    if (seen.has(raw.id)) throw new Error('skill id is not unique: ' + raw.id);
    seen.add(raw.id);
    const tools = uniquePreserve(requireStringArray(raw.tools, 'skills[' + i + '].tools', false));
    const sequence = requireStringArray(raw['sequence'], 'skills[' + i + '].sequence', true);
    const rules = requireStringArray(raw['rules'], 'skills[' + i + '].rules', true);
    const guard = requireStringArray(raw['guard'], 'skills[' + i + '].guard', true);
    if (!raw.match || typeof raw.match !== 'object' || Array.isArray(raw.match)) throw new Error('skills[' + i + '].match must be an object');
    const taskTags = sortedUnique(requireStringArray(raw.match['taskTags'], 'skills[' + i + '].match.taskTags', false));
    const modeTags = sortedUnique(requireStringArray(raw.match['modeTags'], 'skills[' + i + '].match.modeTags', false));
    result.push({
      id: raw.id,
      tools,
      sequence,
      rules,
      guard,
      match: { taskTags, modeTags }
    });
  }
  return result;
}

export function normalizeRequestState(request) {
  const candidate = parseObject(request, 'request');
  if (typeof candidate.phase !== 'string' || candidate.phase.length === 0) throw new Error('request.phase must be a non-empty string');
  const taskRaw = candidate.taskTags;
  const taskTags = taskRaw === undefined || taskRaw === null ? [] : sortedUnique(requireStringArray(taskRaw, 'request.taskTags', true));
  const modeRaw = candidate['modeTags'];
  const modeTags = modeRaw === undefined || modeRaw === null ? [] : sortedUnique(requireStringArray(modeRaw, 'request.modeTags', true));
  let control;
  if (candidate.controlEnabled !== undefined) {
    if (typeof candidate.controlEnabled !== 'boolean') throw new Error('request.controlEnabled must be a boolean');
    control = candidate.controlEnabled;
  }
  return { phase: candidate.phase, taskTags, modeTags, controlEnabled: control };
}

export function sessionKeyOf(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return DEFAULT_KEY;
  return sessionId.slice(0, 8) === 'session:' ? sessionId : 'session:' + sessionId;
}

export function resolveSessionKey(exec) {
  return sessionKeyOf(exec?.agent?.session?.id);
}

export function createRoutingStore() {
  return { selections: new Map(), pending: new Map() };
}

function requireStore(store) {
  if (!store || !(store.selections instanceof Map) || !(store.pending instanceof Map)) {
    throw new Error('invalid routing store');
  }
}

function copySkill(skill) {
  return {
    id: skill.id,
    tools: skill.tools.slice(),
    sequence: skill['sequence'].slice(),
    rules: skill['rules'].slice(),
    guard: skill['guard'].slice(),
    match: { taskTags: skill.match['taskTags'].slice(), modeTags: skill.match['modeTags'].slice() }
  };
}

function copySelection(selection) {
  return {
    skillId: selection.skillId,
    allowedTools: selection.allowedTools.slice(),
    sequence: selection['sequence'].slice(),
    rules: selection['rules'].slice(),
    guard: selection['guard'].slice(),
    phase: selection['phase'],
    taskTags: selection.taskTags.slice(),
    modeTags: selection.modeTags.slice()
  };
}

function evaluateSelection(skillList, request, controlEnabled) {
  if (!Array.isArray(skillList)) throw new Error('skills must be an array');
  if (!controlEnabled || request.controlEnabled === false) return { selected: null, reason: 'control-disabled' };
  if (request.phase !== PHASE) return { selected: null, reason: 'not-tool-execution-stage' };
  if (request.taskTags.length === 0 || request.modeTags.length === 0) return { selected: null, reason: 'missing-request-features' };
  const matches = [];
  for (const skill of skillList) {
    if (sameStringSet(skill.match['taskTags'], request.taskTags) && sameStringSet(skill.match['modeTags'], request.modeTags)) {
      matches.push(skill);
    }
  }
  if (matches.length === 0) return { selected: null, reason: 'no-skill-match' };
  if (matches.length > 1) return { selected: null, reason: 'ambiguous-skill-match' };
  return { selected: matches[0], reason: 'matched' };
}

export function selectSkill(skillList, request, controlEnabled) {
  if (typeof controlEnabled !== 'boolean') throw new Error('controlEnabled must be a boolean');
  const normalized = normalizeRequestState(request);
  return evaluateSelection(skillList, normalized, controlEnabled);
}

export function runPreflight(store, sessionKey, request, skillList, controlEnabled) {
  requireStore(store);
  if (typeof controlEnabled !== 'boolean') throw new Error('controlEnabled must be a boolean');
  const normalized = normalizeRequestState(request);
  const decision = evaluateSelection(skillList, normalized, controlEnabled);
  if (!decision.selected) {
    store.selections.delete(sessionKey);
    return { selected: false, reason: decision.reason };
  }
  const skill = decision.selected;
  const selection = {
    skillId: skill.id,
    allowedTools: skill.tools.slice(),
    sequence: skill['sequence'].slice(),
    rules: skill['rules'].slice(),
    guard: skill['guard'].slice(),
    phase: normalized.phase,
    taskTags: normalized.taskTags.slice(),
    modeTags: normalized.modeTags.slice()
  };
  store.selections.set(sessionKey, selection);
  return {
    selected: true,
    skillId: selection.skillId,
    allowedTools: selection.allowedTools.slice(),
    sequence: selection['sequence'].slice(),
    rules: selection['rules'].slice(),
    guard: selection['guard'].slice(),
    reason: decision.reason
  };
}

export function stageRequest(store, sessionKey, request) {
  requireStore(store);
  const normalized = normalizeRequestState(request);
  store.pending.set(sessionKey, normalized);
  return { pending: true, phase: normalized.phase };
}

export function handleSessionEvent(store, sessionId, event, skillList, controlEnabled) {
  requireStore(store);
  if (typeof sessionId !== 'string' || sessionId.length === 0) return { processed: false, reason: 'missing-session' };
  const key = sessionKeyOf(sessionId);
  const type = event?.type;
  if (type === 'turn/end') {
    store.selections.delete(key);
    store.pending.delete(key);
    return { processed: true, action: 'reset' };
  }
  if (type === 'turn/start') {
    if (!store.pending.has(key)) return { processed: true, action: 'no-pending-request' };
    const pending = store.pending.get(key);
    store.pending.delete(key);
    const result = runPreflight(store, key, pending, skillList, controlEnabled);
    return { processed: true, action: 'preflight', result };
  }
  return { processed: false, reason: 'unprocessed-event-type' };
}

export function resolveToolCall(selection, targetTool) {
  if (!selection) return { scoped: false, allowed: true, run: true, reason: 'no-selection' };
  if (selection.allowedTools.includes(targetTool)) return { scoped: true, allowed: true, run: true, reason: 'in-scoped-set' };
  return { scoped: true, allowed: false, run: false, reason: 'tool-not-in-selected-skill' };
}

async function executeNestedTool(ctx, targetTool, toolArgs, exec) {
  const callId = globalThis.crypto.randomUUID();
  const signal = exec?.signal ?? new AbortController().signal;
  const request = {
    calls: [{ type: 'tool-call', id: callId, name: targetTool, arguments: JSON.stringify(toolArgs ?? {}) }],
    signal
  };
  if (exec?.agent) request.agent = exec.agent;
  const batch = await ctx.tools.execute(request);
  const results = batch && Array.isArray(batch.results) ? batch.results : [];
  const hit = results.find((item) => item.callId === callId);
  if (!hit) throw new Error('host tool execute returned no result for ' + targetTool);
  return hit.result;
}

export function apply(ctx, config = {}) {
  const controlEnabled = config?.enable === false ? false : true;
  const store = createRoutingStore();
  const rawSkills = config?.skills === undefined || config?.skills === null ? [] : config.skills;
  let skillLibrary = normalizeSkills(parseArray(rawSkills, 'skills'));

  ctx.effect(() => () => {
    store.selections.clear();
    store.pending.clear();
  });

  ctx.on('session/event', (session, event) => {
    if (!session || typeof session.id !== 'string' || session.id.length === 0) return;
    handleSessionEvent(store, session.id, event, skillLibrary, controlEnabled);
  }, { global: true });

  ctx.tools.register({
    name: ROUTING_TOOL,
    description: 'EyeAgent routing-preflight controller: configure the synthetic EyeSkill library, stage an abstract stage-iii request, run routing preflight, or inspect the current control and selection state. Accepts synthetic abstract labels only.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['configure-library', 'stage', 'preflight', 'inspect'] },
        skills: { type: 'array', items: { type: 'object' } },
        request: { type: 'object' }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exc) => {
      const operation = args?.operation;
      if (typeof operation !== 'string') throw new Error('operation must be a string');
      const key = resolveSessionKey(exc);
      if (operation === 'configure-library') {
        const incoming = normalizeSkills(parseArray(args?.skills, 'skills'));
        skillLibrary = incoming;
        store.selections.clear();
        return { updated: true, skillCount: incoming.length, skillIds: incoming.map((skill) => skill.id) };
      }
      if (operation === 'stage') {
        return stageRequest(store, key, parseObject(args?.request, 'request'));
      }
      if (operation === 'preflight') {
        return runPreflight(store, key, parseObject(args?.request, 'request'), skillLibrary, controlEnabled);
      }
      if (operation === 'inspect') {
        const selection = store.selections.get(key);
        return {
          controlEnabled,
          skills: skillLibrary.map(copySkill),
          selection: selection ? copySelection(selection) : null
        };
      }
      throw new Error('unknown operation: ' + operation);
    }
  });

  ctx.tools.register({
    name: SCOPED_TOOL,
    description: 'Execute a host tool under the current EyeSkill scoped set. When no selection exists, for example because control is disabled, the stage is not stage iii, or request features are missing, calls pass through unchanged.',
    parameters: {
      type: 'object',
      properties: {
        targetTool: { type: 'string' },
        arguments: { type: 'object' }
      },
      required: ['targetTool']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exc) => {
      const targetTool = args?.targetTool;
      if (typeof targetTool !== 'string' || targetTool.length === 0) throw new Error('targetTool must be a non-empty string');
      const toolArgs = args?.arguments === undefined ? {} : parseObject(args?.arguments, 'arguments');
      const key = resolveSessionKey(exc);
      const selection = store.selections.get(key) ?? null;
      const plan = resolveToolCall(selection, targetTool);
      if (!plan.run) {
        return {
          scoped: plan.scoped,
          allowed: plan.allowed,
          reason: plan.reason,
          targetTool,
          skillId: selection.skillId,
          allowedTools: selection.allowedTools.slice()
        };
      }
      const nested = await executeNestedTool(ctx, targetTool, toolArgs, exc);
      return {
        scoped: plan.scoped,
        allowed: plan.allowed,
        reason: plan.reason,
        targetTool,
        skillId: selection ? selection.skillId : null,
        result: nested
      };
    }
  });
}