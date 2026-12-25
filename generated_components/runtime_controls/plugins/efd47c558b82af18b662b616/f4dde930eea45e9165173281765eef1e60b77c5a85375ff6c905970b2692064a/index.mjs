// LOCKED: false
export const name = 'context-memory';
export const inject = ['systemPrompt', 'tools'];

export const ROLES = Object.freeze({
  sourceObservation: 'source_observation',
  derivedEvidence: 'derived_evidence',
  modelInterpretation: 'model_interpretation',
  taskOutput: 'task_output'
});

const ROLE_VALUES = [
  ROLES.sourceObservation,
  ROLES.derivedEvidence,
  ROLES.modelInterpretation,
  ROLES.taskOutput
];

export const DEFAULT_EVIDENCE_POLICY = Object.freeze({
  includeSourceObservations: true,
  includeAcceptedDerivedEvidence: true,
  includeModelInterpretations: false
});

const LF = String.fromCharCode(10);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isAvailabilityValue(value) {
  return typeof value === 'boolean' || isNonEmptyString(value);
}

function emptyState() {
  return { history: [], taskOutputs: [] };
}

function normalizeState(state) {
  if (state && Array.isArray(state.history) && Array.isArray(state.taskOutputs)) {
    return { history: state.history, taskOutputs: state.taskOutputs };
  }
  return emptyState();
}

export function resolvePolicy(policy) {
  const p = policy && typeof policy === 'object' ? policy : {};
  return {
    includeSourceObservations: p.includeSourceObservations !== false,
    includeAcceptedDerivedEvidence: p.includeAcceptedDerivedEvidence !== false,
    includeModelInterpretations: p.includeModelInterpretations === true
  };
}

function normalizeRecord(input) {
  const args = input && typeof input === 'object' ? input : {};
  const role = args.role;
  if (!ROLE_VALUES.includes(role)) return { error: 'invalid_role' };
  if (!isNonEmptyString(args.content)) return { error: 'missing_content' };
  if (!isNonEmptyString(args.source)) return { error: 'missing_source' };
  if (!isNonEmptyString(args.recordedAt)) return { error: 'missing_recordedAt' };
  if (args.accepted !== undefined && typeof args.accepted !== 'boolean') return { error: 'invalid_accepted' };
  if (args.isPrediction !== undefined && typeof args.isPrediction !== 'boolean') return { error: 'invalid_isPrediction' };
  if (args.isPrediction === true && role !== ROLES.taskOutput) return { error: 'prediction_must_be_task_output' };
  if (role !== ROLES.taskOutput && !isNonEmptyString(args.observedAt)) return { error: 'missing_observedAt' };
  if (role === ROLES.derivedEvidence) {
    if (!isNonEmptyString(args.derivation)) return { error: 'missing_derivation' };
    if (!isAvailabilityValue(args.availability)) return { error: 'missing_availability' };
  }
  return {
    record: {
      role,
      content: args.content,
      source: args.source,
      observedAt: isNonEmptyString(args.observedAt) ? args.observedAt : null,
      recordedAt: args.recordedAt,
      derivation: isNonEmptyString(args.derivation) ? args.derivation : null,
      availability: isAvailabilityValue(args.availability) ? args.availability : null,
      accepted: args.accepted === true,
      isPrediction: args.isPrediction === true,
      taskId: isNonEmptyString(args.taskId) ? args.taskId : null
    }
  };
}

export function recordEvidence(state, input, config = {}) {
  const base = normalizeState(state);
  if (config?.enabled === false) {
    return { state: base, outcome: { status: 'disabled' } };
  }
  const checked = normalizeRecord(input);
  if (checked.error) {
    return { state: base, outcome: { status: 'rejected', reason: checked.error } };
  }
  const record = checked.record;
  if (record.role === ROLES.taskOutput) {
    return {
      state: { history: base.history, taskOutputs: [...base.taskOutputs, record] },
      outcome: {
        status: 'stored_task_output',
        role: ROLES.taskOutput,
        insertedAsEvent: false,
        isPrediction: record.isPrediction
      }
    };
  }
  if (record.role === ROLES.derivedEvidence && record.accepted !== true) {
    return {
      state: base,
      outcome: { status: 'not_accepted', role: record.role, insertedAsEvent: false }
    };
  }
  return {
    state: { history: [...base.history, record], taskOutputs: base.taskOutputs },
    outcome: {
      status: 'stored_in_history',
      role: record.role,
      insertedAsEvent: true,
      isPrediction: false
    }
  };
}

function isReusable(record, policy) {
  if (!record) return false;
  if (record.isPrediction === true) return false;
  if (record.role === ROLES.sourceObservation) return policy.includeSourceObservations;
  if (record.role === ROLES.derivedEvidence) {
    return policy.includeAcceptedDerivedEvidence && record.accepted === true;
  }
  if (record.role === ROLES.modelInterpretation) return policy.includeModelInterpretations;
  return false;
}

export function assembleEvidenceContext(state, policy = DEFAULT_EVIDENCE_POLICY, enabeled = true) {
  if (enabeled === false) return '';
  const p = resolvePolicy(policy);
  const base = normalizeState(state);
  const selected = base.history.filter((record) => isReusable(record, p));
  if (selected.length === 0) return '';
  const lines = ['[ctxmemory-evidence-history]'];
  for (const record of selected) {
    lines.push(
      `role=${record.role} | source=${record.source} | observedAt=${record.observedAt ?? 'n/a'} | recordedAt=${record.recordedAt}`
    );
    lines.push(`content=${record.content}`);
    if (record.role === ROLES.derivedEvidence) {
      lines.push(
        `derivation=${record.derivation ?? 'n/a'} | availability=${String(record.availability)} | accepted=${record.accepted}`
      );
    }
  }
  return lines.join(LF);
}

function sessionIdOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const values = [
    candidate.sessionId,
    typeof candidate.session === 'string' ? candidate.session : null,
    candidate.session?.sessionId,
    candidate.session?.id,
    typeof candidate.agent?.session === 'string' ? candidate.agent.session : null,
    candidate.agent?.sessionId,
    candidate.agent?.session?.sessionId,
    candidate.agent?.session?.id,
    candidate.context?.sessionId,
    candidate.context?.session?.sessionId,
    candidate.context?.session?.id
  ];
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function keyOf(sessionId) {
  return sessionId ? `session:${sessionId}` : 'default';
}

export function apply(ctx, config = {}) {
  const enabeled = config?.enabled !== false;
  const policy = resolvePolicy(config?.evidencePolicy);
  const order = config?.order ?? 640;
  const stateStore = new Map();

  ctx.effect(() => () => {
    stateStore.clear();
  });

  ctx.tools.register({
    name: 'ctxmemory-record',
    description: '写入上下文记忆：源观测与已接受的派生证据进入历史；预测保持任务输出，不作为已发生事件写入。',
    parameters: {
      type: 'object',
      properties: {
        role: {
          type: 'string',
          enum: ROLE_VALUES,
          description: '证据角色：源观测、派生证据、模型解释或任务输出'
        },
        content: { type: 'string', description: '证据或输出的文本内容' },
        source: { type: 'string', description: '来源/出处' },
        observedAt: { type: 'string', description: '发生或观测时间；非任务输出时必填' },
        recordedAt: { type: 'string', description: '记录时间' },
        derivation: { type: 'string', description: '派生方式；派生证据必填' },
        availability: { type: 'string', description: '可用性；派生证据必填，按原样保留' },
        accepted: { type: 'boolean', description: '派生证据是否已被接受' },
        isPrediction: { type: 'boolean', description: '任务输出是否为预测' },
        taskId: { type: 'string', description: '可选任务标识' }
      },
      required: ['role', 'content', 'source', 'recordedAt']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!enabeled) return { status: 'disabled' };
      const key = keyOf(sessionIdOf(exec));
      const current = stateStore.get(key) ?? emptyState();
      const result = recordEvidence(current, args);
      if (
        result.outcome.status === 'stored_in_history' ||
        result.outcome.status === 'stored_task_output'
      ) {
        stateStore.set(key, result.state);
      }
      return result.outcome;
    }
  });

  ctx.systemPrompt.section({
    name: 'ctxmemory-evidence-history',
    order,
    text: (assembleCtx) => {
      if (!enabeled) return '';
      const key = keyOf(sessionIdOf(assembleCtx));
      const state = stateStore.get(key) ?? emptyState();
      return assembleEvidenceContext(state, policy, true);
    }
  });
}