// LOCKED: false
export const name = 'stam-permissions-gate';
export const inject = ['tools'];

const DELETION_TOOL = 'stam-perm-permanent-deletion';
const ACCESS_TOOL = 'stam-perm-source-access';
const GATE_SERVICE = 'stamPermGate';
const RETENTION_STORE = 'HISTORY';

function normalizeDeletionPolicy(threshold, protectedClasses) {
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return null;
  if (!Array.isArray(protectedClasses) || protectedClasses.length === 0) return null;
  const classes = [];
  for (const item of protectedClasses) {
    if (typeof item !== 'string' || item.length === 0) return null;
    if (!classes.includes(item)) classes.push(item);
  }
  return { threshold, protectedClasses: classes };
}

function normalizeNoteIds(noteIds) {
  if (!Array.isArray(noteIds)) return null;
  const out = [];
  for (const noteId of noteIds) {
    if (typeof noteId !== 'string' || noteId.length === 0) return null;
    if (!out.includes(noteId)) out.push(noteId);
  }
  return out;
}

function putQuestionAuthorization(map, questionId, noteIds) {
  if (typeof questionId !== 'string' || questionId.length === 0) throw new Error('questionId must be a non-empty string');
  const normalized = normalizeNoteIds(noteIds);
  if (!normalized) throw new Error('authorization noteIds must be an array of non-empty strings');
  const set = new Set(normalized);
  map.set(questionId, set);
  return Array.from(set);
}

function loadQuestionAuthorizations(map, source) {
  if (!source) return;
  if (source instanceof Map) {
    for (const entry of source) {
      if (entry && entry.length >= 2) {
        try {
          putQuestionAuthorization(map, entry[0], entry[1]);
        } catch (error) {}
      }
    }
    return;
  }
  if (typeof source === 'object') {
    for (const questionId of Object.keys(source)) {
      try {
        putQuestionAuthorization(map, questionId, source[questionId]);
      } catch (error) {}
    }
  }
}

function deletionDeny(candidateId, reason) {
  return {
    allowed: false,
    gate: 'deletion',
    candidateId,
    reason,
    retained: { store: RETENTION_STORE, candidateId }
  };
}

export function evaluateDeletionGate(input, policy, enabled) {
  const candidateId = input && typeof input.candidateId === 'string' && input.candidateId.length > 0 ? input.candidateId : null;
  if (enabled !== true) {
    return deletionDeny(candidateId, 'deletion gate disabled; DELETE proposal does not remove memory; retained in HOSTORY');
  }
  const normalized = normalizeDeletionPolicy(policy?.threshold, policy?.protectedClasses);
  if (!normalized) {
    return deletionDeny(candidateId, 'missing or invalid calibration policy (deletionThreshold/protectedClasses); retained in HOSTORY');
  }
  if (!candidateId) return deletionDeny(null, 'missing candidateId; retained in HOSTORY');
  if (!input || typeof input.score !== 'number' || !Number.isFinite(input.score)) {
    return deletionDeny(candidateId, 'missing or invalid deletion score; retained in HOSTORY');
  }
  if (typeof input.protectionClass !== 'string' || input.protectionClass.length === 0) {
    return deletionDeny(candidateId, 'missing protectionClass; retained in HOSTORY');
  }
  if (normalized.protectedClasses.includes(input.protectionClass)) {
    return deletionDeny(candidateId, `protected class ${input.protectionClass}; retained in HOSTORY`);
  }
  if (input.score < normalized.threshold) {
    return deletionDeny(candidateId, `score ${input.score} below calibrated threshold ${normalized.threshold}; retained in HOSTORY`);
  }
  return { allowed: true, gate: 'deletion', candidateId, retained: null };
}

function visibilityDeny(questionId, candidateId, action, reason) {
  return {
    allowed: false,
    gate: 'visibility',
    questionId,
    candidateId,
    action,
    reason,
    retained: { candidateId, accessed: false, stateChanged: false }
  };
}

export function evaluateVisibilityGate(request, authorizedNotes, enabled) {
  const questionId = request && typeof request.questionId === 'string' && request.questionId.length > 0 ? request.questionId : null;
  const candidateId = request && typeof request.candidateId === 'string' && request.candidateId.length > 0 ? request.candidateId : null;
  const action = request && typeof request.action === 'string' ? request.action : null;
  if (enabled === false) {
    return {
      allowed: true,
      gate: 'visibility',
      questionId,
      candidateId,
      action,
      retained: null,
      reason: 'visibility gate disabled; unrestricted access allowed'
    };
  }
  if (enabled !== true) return visibilityDeny(questionId, candidateId, action, 'visibility gate control missing or invalid; denied');
  if (!questionId) return visibilityDeny(questionId, candidateId, action, 'missing questionId; denied');
  if (!candidateId) return visibilityDeny(questionId, null, action, 'missing candidateId; denied');
  if (action !== 'read' && action !== 'state-change') {
    return visibilityDeny(questionId, candidateId, action, 'invalid action; must be read or state-change; denied');
  }
  if (!authorizedNotes || typeof authorizedNotes.has !== 'function') {
    return visibilityDeny(questionId, candidateId, action, `missing authorization set for question ${questionId}; denied`);
  }
  const notes = request ? request.evidenceNoteIds : null;
  if (!Array.isArray(notes) || notes.length === 0) {
    return visibilityDeny(questionId, candidateId, action, 'missing visible evidence notes; denied');
  }
  for (const noteId of notes) {
    if (typeof noteId !== 'string' || noteId.length === 0) {
      return visibilityDeny(questionId, candidateId, action, 'invalid evidence note id; denied');
    }
    if (!authorizedNotes.has(noteId)) {
      return visibilityDeny(questionId, candidateId, action, `evidence note ${noteId} is not authorized or visible for question ${questionId}; denied`);
    }
  }
  return { allowed: true, gate: 'visibility', questionId, candidateId, action, retained: null };
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (error) {
      return null;
    }
  }
  return null;
}

function guardReason(decision) {
  if (decision && decision.allowed === true) return undefined;
  const gate = decision && decision.gate ? decision.gate : 'permissions';
  const reason = decision && decision.reason ? decision.reason : 'denied';
  return `stamPerm ${gate} gate blocked: ${reason}`;
}

function renderToolResult(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

export function apply(ctx, config = {}) {
  const safeConfig = config && typeof config === 'object' ? config : {};
  let deletionGateEnabled = safeConfig.deletionGateEnabled !== false;
  let visibilityGateEnabled = safeConfig.visibilityGateEnabled !== false;
  let deletionPolicy = normalizeDeletionPolicy(safeConfig.deletionThreshold, safeConfig.protectedClasses);
  const questionAuthorizations = new Map();
  loadQuestionAuthorizations(questionAuthorizations, safeConfig.questionAuthorizations);

  const deletionDecision = (args) => evaluateDeletionGate(args, deletionPolicy, deletionGateEnabled);
  const visibilityDecision = (args) => {
    const questionId = args && typeof args.questionId === 'string' && args.questionId.length > 0 ? args.questionId : '';
    return evaluateVisibilityGate(args, questionAuthorizations.get(questionId), visibilityGateEnabled);
  };

  const gateService = {
    setControl(control, enabled) {
      if (control !== 'deletion' && control !== 'visibility') throw new Error('control must be deletion or visibility');
      if (typeof enabled !== 'boolean') throw new Error('control enabled must be a boolean');
      if (control === 'deletion') deletionGateEnabled = enabled;
      else visibilityGateEnabled = enabled;
      return { deletionGateEnabled, visibilityGateEnabled };
    },
    setDeletionPolicy(policy = {}) {
      const normalized = normalizeDeletionPolicy(policy?.threshold, policy?.protectedClasses);
      if (!normalized) throw new Error('missing or invalid host deletion policy: deletionThreshold/protectedClasses');
      deletionPolicy = normalized;
      return { deletionThreshold: normalized.threshold, protectedClasses: Array.from(normalized.protectedClasses) };
    },
    setQuestionAuthorization(questionId, noteIds) {
      return putQuestionAuthorization(questionAuthorizations, questionId, noteIds);
    },
    getConfiguration() {
      return {
        deletionGateEnabled,
        visibilityGateEnabled,
        deletionThreshold: deletionPolicy ? deletionPolicy.threshold : null,
        protectedClasses: deletionPolicy ? Array.from(deletionPolicy.protectedClasses) : []
      };
    },
    evaluateDeletion(input) {
      return deletionDecision(input);
    },
    evaluateVisibility(input) {
      return visibilityDecision(input);
    }
  };

  ctx.provide(GATE_SERVICE, gateService);

  ctx.tools.register({
    name: DELETION_TOOL,
    description: '在永久删除执行前请求保守删除门控：仅当宿主配置阈值有效、候选评分达到阈值且保护类不受保护时放行；否则拦截并保留在 HISTORY。',
    parameters: {
      type: 'object',
      properties: {
        candidateId: { type: 'string' },
        score: { type: 'number' },
        protectionClass: { type: 'string' },
        updaterProposedDelete: { type: 'boolean' }
      },
      required: ['candidateId', 'score', 'protectionClass']
    },
    output: { schema: {}, render: renderToolResult },
    execute: async (args) => {
      const decision = deletionDecision(args);
      if (decision.allowed !== true) throw new Error(guardReason(decision));
      return decision;
    }
  });

  ctx.tools.register({
    name: ACCESS_TOOL,
    description: '在源笔记读取或记忆状态变化前请求授权可见性门控：仅当该题授权集合存在且所有证据笔记均在授权集合内时放行；否则拒绝并保持状态不变。',
    parameters: {
      type: 'object',
      properties: {
        questionId: { type: 'string' },
        candidateId: { type: 'string' },
        action: { type: 'string', enum: ['read', 'state-change'] },
        evidenceNoteIds: { type: 'array', items: { type: 'string' } }
      },
      required: ['questionId', 'candidateId', 'action', 'evidenceNoteIds']
    },
    output: { schema: {}, render: renderToolResult },
    execute: async (args) => {
      const decision = visibilityDecision(args);
      if (decision.allowed !== true) throw new Error(guardReason(decision));
      return decision;
    }
  });

  const disposeGuard = ctx.tools.guard((exec) => {
    try {
      const toolName = exec && typeof exec.name === 'string' ? exec.name : '';
      if (toolName !== DELETION_TOOL && toolName !== ACCESS_TOOL) return undefined;
      const args = parseToolArguments(exec ? exec.arguments : null);
      const decision = toolName === DELETION_TOOL ? deletionDecision(args) : visibilityDecision(args);
      return decision.allowed === true ? undefined : guardReason(decision);
    } catch (error) {
      return `stamPerm gate blocked (fail closed): ${error instanceof Error ? error.message : String(error)}`;
    }
  });

  ctx.effect(() => () => {
    if (typeof disposeGuard === 'function') disposeGuard();
  });
}