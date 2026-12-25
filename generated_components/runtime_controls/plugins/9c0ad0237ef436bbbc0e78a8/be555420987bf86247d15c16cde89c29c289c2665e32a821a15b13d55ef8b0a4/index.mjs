// LOCKED: false
export const name = 'patient-set-scope-guard';
export const inject = ['tools'];
export const TOOL_NAME = 'patientSetScopeGuard';

export function normalizePatientId(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

export function normalizePatientSet(values) {
  if (!Array.isArray(values)) {
    return { ok: false, ids: [], reason: 'patientIds must be an array' };
  }
  const ids = [];
  const seen = new Set();
  for (const value of values) {
    const id = normalizePatientId(value);
    if (id === null) {
      return { ok: false, ids: [], reason: 'patientIds contains an invalid abstract patient identifier' };
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ok: true, ids };
}

export function evaluateScopeGuard({
  scopeGuardEnabled = true,
  action = '',
  planId = '',
  planFound = false,
  planPatientIds = [],
  patientId = null
} = {}) {
  if (!scopeGuardEnabled) {
    return { allowed: true };
  }
  if (action === 'setPlan') {
    return { allowed: true };
  }
  if (action !== 'readRecord') {
    return { allowed: false, reason: 'patientSetScopeGuard: unsupported or missing action' };
  }
  const normalizedPatient = normalizePatientId(patientId);
  if (normalizedPatient === null) {
    return { allowed: false, reason: 'patientSetScopeGuard: candidate record lacks a valid abstract patientId' };
  }
  if (!planFound) {
    return {
      allowed: false,
      patientId: normalizedPatient,
      reason: 'patientSetScopeGuard: plan ' + String(planId) + ' not found'
    };
  }
  const scope = planPatientIds instanceof Set
    ? planPatientIds
    : new Set(normalizePatientSet(planPatientIds).ids);
  if (!scope.has(normalizedPatient)) {
    return {
      allowed: false,
      patientId: normalizedPatient,
      reason: 'patientSetScopeGuard: patient ' + normalizedPatient + ' is outside plan P'
    };
  }
  return { allowed: true, patientId: normalizedPatient };
}

function readToolArguments(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw === 'string') {
    try {
      const obj = JSON.parse(raw);
      if (obj !== null && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj;
      }
    } catch (_error) {}
  }
  return null;
}

export function apply(ctx, config = {}) {
  const scopeGuardEnabled = config?.scopeGuardEnabled ?? true;
  const plans = new Map();
  const disposers = [];

  const tool = {
    name: TOOL_NAME,
    description: 'Abstract patient-scope guard. action setPlan stores the plan patient set P under a generated opaque planId; action readRecord is allowed by the host tool guard only when planId exists and patientId belongs to P. Out-of-P records are denied before execute.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['setPlan', 'readRecord'] },
        planId: { type: 'string' },
        patientIds: { type: 'array' },
        patientId: { type: ['string', 'number'] },
        record: {}
      },
      required: ['action']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (args?.action === 'setPlan') {
        if (!Array.isArray(args.patientIds)) {
          throw new Error('patientSetScopeGuard: setPlan requires patientIds array');
        }
        const normalized = normalizePatientSet(args.patientIds);
        if (!normalized.ok) {
          throw new Error('patientSetScopeGuard: ' + normalized.reason);
        }
        const planId = globalThis.crypto.randomUUID();
        plans.set(planId, new Set(normalized.ids));
        return {
          action: 'setPlan',
          planId,
          patientCount: normalized.ids.length,
        };
      }
      if (args?.action === 'readRecord') {
        const patientId = normalizePatientId(args.patientId);
        if (patientId === null) {
          throw new Error('patientSetScopeGuard: readRecord requires patientId');
        }
        const planId = typeof args.planId === 'string' ? args.planId : null;
        return {
          action: 'readRecord',
          planId,
          patientId,
          ...(args.record === undefined ? {} : {record: args.record}),
        };
      }
      throw new Error('patientSetScopeGuard: unsupported action');
    }
  };

  const disposeTool = ctx.tools.register(tool);
  if (typeof disposeTool === 'function') {
    disposers.push(disposeTool);
  }

  if (scopeGuardEnabled) {
    const guard = (exec) => {
      if (!exec || exec.name !== TOOL_NAME) {
        return undefined;
      }
      const args = readToolArguments(exec.arguments);
      if (args === null) {
        return 'patientSetScopeGuard: invalid arguments';
      }
      const action = typeof args.action === 'string' ? args.action : '';
      const planId = typeof args.planId === 'string' ? args.planId : '';
      const planSet = action === 'readRecord' && planId.length > 0 ? plans.get(planId) : undefined;
      const decision = evaluateScopeGuard({
        scopeGuardEnabled: true,
        action,
        planId,
        planFound: planSet !== undefined,
        planPatientIds: planSet ?? [],
        patientId: args.patientId
      });
      return decision.allowed ? undefined : (decision.reason ?? 'patientSetScopeGuard: denied');
    };
    const disposeGuard = ctx.tools.guard(guard);
    if (typeof disposeGuard === 'function') {
      disposers.push(disposeGuard);
    }
  }

  ctx.effect(() => () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch (_error) {}
    }
    plans.clear();
  });
}