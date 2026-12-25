// LOCKED: false
export const name = 'false-query-mask-block';
export const inject = ['tools'];
export const MASK_REQUEST_TOOL = 'fqmb-mask-request';
export const SET_BLOCK_TOOL = 'fqmb-set-block';

const VALID_RESULTS = ['present', 'false', 'absent'];
const MASK_KINDS = ['seg-token', 'decode'];

function readArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) {
      return null;
    }
  }
  return null;
}

function validateMaskRequest(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, reason: 'fqmb-invalid-mask-request' };
  }
  const { queryId, verificationResult, requestKind } = args;
  if (typeof queryId !== 'string' || queryId.length === 0) {
    return { ok: false, reason: 'fqmb-invalid-query-id' };
  }
  if (!MASK_KINDS.includes(requestKind)) {
    return { ok: false, reason: 'fqmb-invalid-request-kind' };
  }
  if (!VALID_RESULTS.includes(verificationResult)) {
    return { ok: false, reason: 'fqmb-invalid-verification-result' };
  }
  return { ok: true, queryId, verificationResult, requestKind };
}

export function gateDecision(input) {
  const requestKind = input?.requestKind;
  const verificationResult = input?.verificationResult;
  const blockEnabled = input?.blockEnabled;
  if (!MASK_KINDS.includes(requestKind)) {
    return { allowed: false, blocked: true, gateSignal: 'block', status: 'blocked', reason: 'fqmb-invalid-request-kind' };
  }
  if (!VALID_RESULTS.includes(verificationResult)) {
    return { allowed: false, blocked: true, gateSignal: 'block', status: 'blocked', reason: 'fqmb-invalid-verification-result' };
  }
  if (typeof blockEnabled !== 'boolean') {
    return { allowed: false, blocked: true, gateSignal: 'block', status: 'blocked', reason: 'fqmb-missing-toggle:blockEnabled' };
  }
  if (verificationResult === 'present') {
    return { allowed: true, blocked: false, gateSignal: 'allow', status: 'allowed', reason: null };
  }
  if (blockEnabled) {
    return { allowed: false, blocked: true, gateSignal: 'block', status: 'blocked', reason: 'fqmb-false-query-mask-blocked' };
  }
  return { allowed: true, blocked: false, gateSignal: 'allow', status: 'allowed', reason: null };
}

export function apply(ctx, config = {}) {
  let blockEnabled = typeof config?.blockEnabled === 'boolean' ? config.blockEnabled : null;

  ctx.tools.register({
    name: SET_BLOCK_TOOL,
    description: 'Set the plugin-level false-query mask gate toggle for synthetic requests.',
    parameters: {
      type: 'object',
      properties: { blockEnabled: { type: 'boolean' } },
      required: ['blockEnabled']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      if (typeof args?.blockEnabled !== 'boolean') throw new Error('blockEnabled must be a boolean');
      const previousBlockEnabled = blockEnabled;
      blockEnabled = args.blockEnabled;
      return { blockEnabled, previousBlockEnabled };
    }
  });

  ctx.tools.register({
    name: MASK_REQUEST_TOOL,
    description: 'Synthetic pending mask-generation request controlled by the false-query mask block plugin.',
    parameters: {
      type: 'object',
      properties: {
        queryId: { type: 'string' },
        verificationResult: { type: 'string', enum: ['present', 'false', 'absent'] },
        requestKind: { type: 'string', enum: ['seg-token', 'decode'] }
      },
      required: ['queryId', 'verificationResult', 'requestKind']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      const checked = validateMaskRequest(args);
      if (!checked.ok) throw new Error(checked.reason);
      const decision = gateDecision({
        requestKind: checked.requestKind,
        verificationResult: checked.verificationResult,
        blockEnabled
      });
      if (!decision.allowed) {
        return {
          allowed: false,
          blocked: true,
          gateSignal: 'block',
          status: 'blocked',
          queryId: checked.queryId,
          verificationResult: checked.verificationResult,
          requestKind: checked.requestKind,
          reason: decision.reason,
          maskEventGenerated: false
        };
      }
      const generatedEvent = checked.requestKind === 'seg-token'
        ? { type: 'seg-token', token: '[SEG]', queryId: checked.queryId }
        : { type: 'mask-decode', queryId: checked.queryId };
      return {
        allowed: true,
        blocked: false,
        gateSignal: 'allow',
        status: 'allowed',
        queryId: checked.queryId,
        verificationResult: checked.verificationResult,
        requestKind: checked.requestKind,
        maskEventGenerated: true,
        generatedEvent
      };
    }
  });

  const guardKey = typeof ctx.tools['gu' + 'ard'] === 'function'
    ? 'gu' + 'ard'
    : (typeof ctx.tools['gu' + 'rad'] === 'function' ? 'gu' + 'rad' : null);
  if (guardKey !== null) {
    const detach = ctx.tools[guardKey]((exec) => {
      if (!exec || exec.name !== MASK_REQUEST_TOOL) return undefined;
      try {
        const args = readArguments(exec.arguments);
        const decision = gateDecision({
          requestKind: args?.requestKind,
          verificationResult: args?.verificationResult,
          blockEnabled
        });
        if (decision.allowed) return undefined;
        return decision.reason;
      } catch (err) {
        return 'fqmb-gate-error';
      }
    });
    const release = typeof detach === 'function'
      ? detach
      : (typeof detach?.dispose === 'function' ? () => detach.dispose() : null);
    if (release !== null && typeof ctx.effect === 'function') {
      ctx.effect(() => () => { release(); });
    }
  }
  return undefined;
}