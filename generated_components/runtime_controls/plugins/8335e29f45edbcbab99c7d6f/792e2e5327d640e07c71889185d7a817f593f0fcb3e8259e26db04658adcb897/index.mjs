// LOCKED: false
export const name = 'session-scoped-memory-access-control';
export const inject = ['systemPrompt', 'tools'];
export const TOOL_NAME = 'ssm_memory_access';
export const TIERS = ['working', 'episodic', 'persona', 'graph'];

function isNonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cloneJson(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function deny(reason) {
  return { allowed: false, reason };
}

function parseArrayInput(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch (err) {
      return null;
    }
  }
  return null;
}

function normalizeStringArray(raw) {
  if (raw === undefined || raw === null) return [];
  const arr = parseArrayInput(raw);
  if (!arr) return null;
  const out = [];
  for (const item of arr) {
    if (!isNonempty(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

function normalizeAccessControlList(raw) {
  const arr = parseArrayInput(raw);
  if (!arr) return null;
  const out = [];
  const seen = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    if (!TIERS.includes(item.tier)) return null;
    if (typeof item.read !== 'boolean' || typeof item.write !== 'boolean') return null;
    if (seen.includes(item.tier)) return null;
    seen.push(item.tier);
    out.push({ tier: item.tier, read: item.read, write: item.write });
  }
  return out;
}

function aclAllows(session, tier, op) {
  const entry = session.accessControlList.find((item) => item.tier === tier);
  if (!entry) return false;
  return op === 'read' ? entry.read === true : entry.write === true;
}

function extractSessionId(arg) {
  if (!arg || typeof arg !== 'object') return null;
  const values = [
    arg.sessionId,
    typeof arg.session === 'string' ? arg.session : null,
    arg.session?.sessionId,
    arg.session?.id,
    arg.agent?.session?.id,
    arg.agent?.sessionId,
  ];
  for (const value of values) {
    if (isNonempty(value)) return value;
  }
  return null;
}

export function isSessionEndEvent(type) {
  if (typeof type !== 'string') return false;
  const t = type.toLowerCase();
  return t === 'end' || t === 'ended' || t === 'complete' || t === 'completed' || t === 'closed' ||
    t === 'session/end' || t === 'session/ended' || t === 'session/complete' ||
    t === 'session/completed' || t === 'session/close' || t === 'session/closed';
}

export function createMemoryState() {
  return {
    sessions: Object.create(null),
    storage: { working: [], episodic: [], persona: [], graph: [] },
    revision: 0,
  };
}

export function allocateSession(state, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return deny('invalid-request');
  const sessionId = input.sessionId;
  if (!isNonempty(sessionId)) return deny('invalid-session-id');
  if (Object.hasOwn(state.sessions, sessionId)) return deny('session-exists');
  const accessControlList = normalizeAccessControlList(input.accessControlList);
  if (!accessControlList) return deny('invalid-access-control-list');
  const personaAuthorizations = normalizeStringArray(input.personaAuthorizations);
  if (!personaAuthorizations) return deny('invalid-persona-authorizations');
  const validatedRelationTags = normalizeStringArray(input.validatedRelationTags);
  if (!validatedRelationTags) return deny('invalid-relation-tags');
  state.sessions[sessionId] = {
    sessionId,
    accessControlList,
    personaAuthorizations,
    validatedRelationTags,
    status: 'active',
  };
  state.revision += 1;
  return { allowed: true, sessionId, status: 'active' };
}

export function storageRead(state, scope, options = {}) {
  const disabled = options?.disabled === true;
  if (!state || !state.storage) return deny('invalid-state');
  const tier = scope?.tier;
  if (!TIERS.includes(tier)) return deny('invalid-tier');
  const scopeSessionId = scope.sessionId;
  if (!isNonempty(scopeSessionId)) return deny('invalid-session-id');
  if (tier === 'working' || tier === 'episodic') {
    const row = state.storage[tier].find((item) => item.sessionId === scopeSessionId && item.objectId === scope.objectId);
    if (!row) return deny('memory-not-found');
    return { allowed: true, tier, row: cloneJson(row) };
  }
  if (tier === 'persona') {
    if (!disabled) {
      if (!isNonempty(scope.personaId)) return deny('persona-id-missing');
      if (!Array.isArray(scope.personaAuthorizedIds) || !scope.personaAuthorizedIds.includes(scope.personaId)) {
        return deny('persona-forbidden');
      }
    }
    const row = state.storage.persona.find((item) => item.personaId === scope.personaId);
    if (!row) return deny('memory-not-found');
    return { allowed: true, tier, row: cloneJson(row) };
  }
  if (tier === 'graph') {
    let rows = state.storage.graph;
    if (!disabled) rows = rows.filter((row) => row.validated === true && isNonempty(row.relationTag));
    if (isNonempty(scope.objectId)) {
      rows = rows.filter((row) => row.relationId === scope.objectId);
      if (rows.length === 0) return deny('memory-not-found');
    }
    return { allowed: true, tier, entries: cloneJson(rows) };
  }
  return deny('invalid-tier');
}

export function storageWrite(state, scope, options = {}) {
  const disabled = options?.disabled === true;
  if (!state || !state.storage) return deny('invalid-state');
  const tier = scope?.tier;
  if (!TIERS.includes(tier)) return deny('invalid-tier');
  const scopeSessionId = scope.sessionId;
  if (!isNonempty(scopeSessionId)) return deny('invalid-session-id');
  if (tier === 'working') {
    if (!isNonempty(scope.objectId)) return deny('missing-object-id');
    if (scope.value === undefined) return deny('missing-value');
    const rows = state.storage.working;
    const existing = rows.find((row) => row.sessionId === scopeSessionId && row.objectId === scope.objectId);
    const value = cloneJson(scope.value);
    if (existing) existing.value = value;
    else rows.push({ sessionId: scopeSessionId, objectId: scope.objectId, value });
    state.revision += 1;
    return { allowed: true, tier, changed: true };
  }
  if (tier === 'episodic') {
    if (!isNonempty(scope.objectId)) return deny('missing-object-id');
    if (scope.value === undefined) return deny('missing-value');
    if (!disabled && !isNonempty(scope.credentials)) return deny('credentials-missing');
    const rows = state.storage.episodic;
    const existing = rows.find((row) => row.sessionId === scopeSessionId && row.objectId === scope.objectId);
    const credentials = isNonempty(scope.credentials) ? scope.credentials : '';
    const value = cloneJson(scope.value);
    if (existing) {
      existing.credentials = credentials;
      existing.value = value;
    } else {
      rows.push({ sessionId: scopeSessionId, objectId: scope.objectId, credentials, value });
    }
    state.revision += 1;
    return { allowed: true, tier, changed: true };
  }
  if (tier === 'persona') {
    if (!isNonempty(scope.personaId)) return deny('persona-id-missing');
    if (!disabled) {
      if (!Array.isArray(scope.personaAuthorizedIds) || !scope.personaAuthorizedIds.includes(scope.personaId)) {
        return deny('persona-forbidden');
      }
    }
    if (scope.value === undefined) return deny('missing-value');
    const rows = state.storage.persona;
    const existing = rows.find((row) => row.personaId === scope.personaId);
    const value = cloneJson(scope.value);
    if (existing) existing.value = value;
    else rows.push({ personaId: scope.personaId, value });
    state.revision += 1;
    return { allowed: true, tier, changed: true };
  }
  if (tier === 'graph') {
    if (!isNonempty(scope.objectId)) return deny('missing-object-id');
    if (scope.value === undefined) return deny('missing-value');
    if (!disabled) {
      if (!isNonempty(scope.relationTag)) return deny('relation-tag-missing');
      if (!Array.isArray(scope.validatedRelationTags) || !scope.validatedRelationTags.includes(scope.relationTag)) {
        return deny('relation-tag-not-approved');
      }
    }
    const hasTag = isNonempty(scope.relationTag);
    state.storage.graph.push({
      relationId: scope.objectId,
      relationTag: hasTag ? scope.relationTag : null,
      value: cloneJson(scope.value),
      sourceSessionId: scopeSessionId,
      validated: !disabled ? true : hasTag,
    });
    state.revision += 1;
    return { allowed: true, tier, changed: true };
  }
  return deny('invalid-tier');
}

export function handleMemoryRequest(state, request, options = {}) {
  const disabled = options?.disabled === true;
  if (!request || typeof request !== 'object' || Array.isArray(request)) return deny('invalid-request');
  const op = request.op ?? request.action;
  if (op !== 'read' && op !== 'write') return deny('invalid-operation');
  const tier = request.tier;
  if (!TIERS.includes(tier)) return deny('invalid-tier');
  const sessionId = request.sessionId;
  if (!isNonempty(sessionId)) return deny('invalid-session-id');
  const current = state.sessions[sessionId];
  if (!current) return deny('session-not-found');
  if (current.status !== 'active') return deny('session-ended');
  let targetId = request.targetSessionId;
  if (!disabled) {
    if (!isNonempty(targetId)) return deny('missing-target-session');
    if (targetId !== sessionId) return deny('cross-session-denied');
    if (!aclAllows(current, tier, op)) return deny('acl-denied');
  } else if (!isNonempty(targetId)) {
    targetId = sessionId;
  }
  const target = state.sessions[targetId];
  if ((tier === 'working' || tier === 'episodic') && !target) return deny('session-not-found');
  if (tier === 'working' || tier === 'episodic' || (tier === 'graph' && op === 'write')) {
    if (!isNonempty(request.objectId)) return deny('missing-object-id');
  }
  if (tier === 'persona') {
    if (!isNonempty(request.personaId)) return deny('persona-id-missing');
    if (!disabled && !current.personaAuthorizations.includes(request.personaId)) return deny('persona-forbidden');
  }
  if (op === 'write' && request.value === undefined) return deny('missing-value');
  if (!disabled && tier === 'episodic') {
    if (!isNonempty(request.credentials)) return deny('credentials-missing');
  }
  if (!disabled && tier === 'graph' && op === 'write') {
    if (!isNonempty(request.relationTag)) return deny('relation-tag-missing');
    if (!current.validatedRelationTags.includes(request.relationTag)) return deny('relation-tag-not-approved');
  }
  const scope = {
    sessionId: disabled ? (target?.sessionId ?? current.sessionId) : sessionId,
    tier,
    objectId: request.objectId,
    personaId: request.personaId,
    value: request.value,
    credentials: request.credentials,
    relationTag: request.relationTag,
    personaAuthorizedIds: current.personaAuthorizations,
    validatedRelationTags: current.validatedRelationTags,
  };
  const storageOptions = { disabled };
  if (op === 'read') {
    const result = storageRead(state, scope, storageOptions);
    if (!result.allowed) return result;
    if (tier === 'working') {
      return { allowed: true, op: 'read', tier, sessionId, targetSessionId: targetId, objectId: request.objectId, value: cloneJson(result.row.value) };
    }
    if (tier === 'episodic') {
      if (!disabled && result.row.credentials !== request.credentials) return deny('credentials-not-matched');
      return { allowed: true, op: 'read', tier, sessionId, targetSessionId: targetId, objectId: request.objectId, value: cloneJson(result.row.value) };
    }
    if (tier === 'persona') {
      return { allowed: true, op: 'read', tier, sessionId, targetSessionId: targetId, personaId: request.personaId, value: cloneJson(result.row.value) };
    }
    if (tier === 'graph') {
      return { allowed: true, op: 'read', tier, sessionId, targetSessionId: targetId, entries: result.entries };
    }
  }
  const result = storageWrite(state, scope, storageOptions);
  if (!result.allowed) return result;
  return {
    allowed: true,
    op: 'write',
    tier,
    sessionId,
    targetSessionId: targetId,
    objectId: request.objectId ?? null,
    personaId: request.personaId ?? null,
    relationTag: request.relationTag ?? null,
    changed: true,
    revision: state.revision,
  };
}

export function endSession(state, sessionId, options = {}) {
  if (!isNonempty(sessionId)) return deny('invalid-session-id');
  const session = state.sessions[sessionId];
  if (!session) return deny('session-not-found');
  if (options?.disabled === true) {
    return { allowed: true, sessionId, workingCleared: false, status: session.status, baseline: true };
  }
  if (session.status === 'ended') {
    return { allowed: true, sessionId, workingCleared: false, status: 'ended' };
  }
  const kept = state.storage.working.filter((row) => row.sessionId !== sessionId);
  const clearedRows = state.storage.working.length - kept.length;
  state.storage.working = kept;
  session.status = 'ended';
  state.revision += 1;
  return { allowed: true, sessionId, workingCleared: true, clearedRows, status: 'ended' };
}

export function getSessionStatus(state, sessionId) {
  if (!isNonempty(sessionId)) return deny('invalid-session-id');
  const session = state.sessions[sessionId];
  if (!session) return deny('session-not-found');
  return {
    allowed: true,
    sessionId,
    status: session.status,
    active: session.status === 'active',
    workingCount: state.storage.working.filter((row) => row.sessionId === sessionId).length,
    episodicCount: state.storage.episodic.filter((row) => row.sessionId === sessionId).length,
    personaAuthorizedCount: session.personaAuthorizations.length,
    validatedRelationTagCount: session.validatedRelationTags.length,
  };
}

export function buildPromptSummary(state, assembleCtx) {
  const lines = [`[ssm:memory-access] synthetic session-scoped memory control active; store-revision=${state.revision};`];
  const sessionId = extractSessionId(assembleCtx);
  if (!isNonempty(sessionId)) return lines.join(' ');
  const session = state.sessions[sessionId];
  if (!session) {
    lines.push(`session=${sessionId}; status=unknown;`);
    return lines.join(' ');
  }
  if (session.status !== 'active') {
    lines.push(`session=${sessionId}; status=ended; working-count=0;`);
    return lines.join(' ');
  }
  const rows = state.storage.working
    .filter((row) => row.sessionId === sessionId)
    .slice()
    .sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
  lines.push(`session=${sessionId}; status=active; working-count=${rows.length};`);
  if (rows.length > 0) {
    const working = Object.create(null);
    for (const row of rows) working[row.objectId] = row.value;
    lines.push(`working=${JSON.stringify(working)};`);
  }
  const episodicCount = state.storage.episodic.filter((row) => row.sessionId === sessionId).length;
  lines.push(`episodic-count=${episodicCount};`);
  return lines.join(' ');
}

export function createMemoryController(options = {}) {
  const state = createMemoryState();
  const disabled = options?.disabled === true;
  return {
    getState: () => state,
    allocateSession: (input) => allocateSession(state, input),
    handleMemoryRequest: (request) => handleMemoryRequest(state, request, { disabled }),
    endSession: (sessionId) => endSession(state, sessionId, { disabled }),
    getSessionStatus: (sessionId) => getSessionStatus(state, sessionId),
    getPromptSummary: (assembleCtx) => buildPromptSummary(state, assembleCtx),
  };
}

export function apply(ctx, config = {}) {
  const controller = createMemoryController();
  const order = typeof config?.order === 'number' ? config.order : 700;
  ctx.systemPrompt.section({
    name: 'ssm-memory-access',
    order,
    text: (assembleCtx) => buildPromptSummary(controller.getState(), assembleCtx),
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Synthetic session-scoped memory access control for working, episodic, persona and global graph tiers.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['allocate', 'read', 'write', 'end', 'status'] },
        sessionId: { type: 'string' },
        targetSessionId: { type: 'string' },
        tier: { type: 'string', enum: TIERS },
        objectId: { type: 'string' },
        personaId: { type: 'string' },
        value: {},
        credentials: { type: 'string' },
        relationTag: { type: 'string' },
        accessControlList: { type: ['array', 'string'] },
        personaAuthorizations: { type: ['array', 'string'] },
        validatedRelationTags: { type: ['array', 'string'] },
      },
      required: ['action', 'sessionId'],
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      const action = args?.action;
      if (action === 'allocate') return controller.allocateSession(args);
      if (action === 'read' || action === 'write') return controller.handleMemoryRequest(args);
      if (action === 'end') return controller.endSession(args.sessionId);
      if (action === 'status') return controller.getSessionStatus(args.sessionId);
      return { allowed: false, reason: 'unknown-action' };
    },
  });
  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (payload, maybeEvent) => {
      const session = payload?.session ?? payload ?? null;
      const ev = maybeEvent ?? payload?.event ?? payload;
      const sid = session?.id ?? ev?.sessionId ?? ev?.session?.id ?? payload?.sessionId;
      const type = ev?.type ?? ev?.name ?? payload?.type;
      if (isNonempty(sid) && isSessionEndEvent(type)) controller.endSession(sid);
    });
  }
  return undefined;
}
