// LOCKED: false
export const name = 'vera-review-crosscheck-gate';
export const inject = ['tools'];
export const gateToolName = 'vera_review_crosscheck_gate';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fail(message) {
  throw new TypeError(message);
}

function readString(value, field) {
  if (typeof value !== 'string') fail(field + ' must be a string');
  return value;
}

function readNonEmptyString(value, field) {
  const text = readString(value, field);
  if (text.length === 0) fail(field + ' must not be empty');
  return text;
}

function readBev(value, field) {
  if (value === 0 || value === 1) return value;
  if (value === '0') return 0;
  if (value === '1') return 1;
  fail(field + ' must be 0 or 1');
}

function parseJson(value, field) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    fail(field + ' contains invalid JSON');
  }
}

function readObjectLike(value, field) {
  const converted = parseJson(value, field);
  if (!isPlainObject(converted)) fail(field + ' must be an object');
  return converted;
}

function readArrayLike(value, field) {
  const converted = parseJson(value, field);
  if (!Array.isArray(converted)) fail(field + ' must be an array');
  return converted;
}

function normalizeReview(value) {
  const obj = readObjectLike(value, 'review');
  const bev = readBev(obj.bev, 'review.bev');
  const sev = readString(obj.sev, 'review.sev');
  return { bev: bev, sev: sev };
}

function normalizeGrounding(value) {
  const obj = readObjectLike(value, 'grounding');
  const status = readString(obj.status, 'grounding.status');
  if (status !== 'ok' && status !== 'failed' && status !== 'skipped') {
    fail('grounding.status must be ok, failed, or skipped');
  }
  if (obj.reason !== undefined) readString(obj.reason, 'grounding.reason');
  return { status: status };
}

function normalizeEvidenceChain(value) {
  return readArrayLike(value, 'evidenceChain').slice();
}

export function resolveReview(input) {
  if (!isPlainObject(input)) fail('review input must be an object');
  const answerForm = readString(input.answerForm, 'answerForm');
  if (answerForm !== 'description' && answerForm !== 'yes_no') {
    fail('answerForm must be description or yes_no');
  }
  const review = normalizeReview(input.review);
  const grounding = normalizeGrounding(input.grounding);
  const forcedBy = [];
  if (answerForm === 'description') forcedBy.push('description');
  if (grounding.status === 'failed') forcedBy.push('grounding_failed');
  const bev = forcedBy.length > 0 ? 1 : review.bev;
  return {
    cev: { bev: bev, sev: review.sev },
    forcedBy: forcedBy,
    answerForm: answerForm,
    groundingStatus: grounding.status
  };
}

function copyCev(cev) {
  return { bev: cev.bev, sev: cev.sev };
}

function copyChain(chain) {
  return chain.slice();
}

function fusionTrigger(state) {
  return {
    route: 'multi-step',
    reviewId: state.reviewId,
    answerForm: state.answerForm,
    cev: copyCev(state.cev),
    evidenceChain: copyChain(state.evidenceChain),
    crosscheckRecorded: state.ecrossAppended
  };
}

function blockedFusion(operation, reviewId, state, reason) {
  return {
    ok: true,
    operation: operation,
    reviewId: reviewId,
    action: 'fusion',
    status: 'fusion_ready',
    reviewBlocked: true,
    reason: reason,
    cev: copyCev(state.cev),
    evidenceChain: copyChain(state.evidenceChain),
    fusion: fusionTrigger(state)
  };
}

export function gateStep(state, input) {
  const prior = state === undefined ? null : state;
  if (prior !== null && !isPlainObject(prior)) fail('state must be an object or null');
  if (!isPlainObject(input)) fail('operation input must be an object');
  const operation = readString(input.operation, 'operation');
  const reviewId = readNonEmptyString(input.reviewId, 'reviewId');
  if (prior !== null && prior.reviewId !== reviewId) fail('reviewId does not match state');
  if (operation === 'status') {
    if (prior === null) {
      return {
        state: null,
        result: {
          ok: true, operation: 'status', reviewId: reviewId, action: 'status', status: 'none',
          cev: null, forcedBy: [], groundingStatus: null, evidenceChain: [], ecrossAppended: false, fusion: null
        }
      };
    }
    return {
      state: prior,
      result: {
        ok: true, operation: 'status', reviewId: reviewId, action: 'status', status: prior.phase,
        cev: copyCev(prior.cev), forcedBy: prior.forcedBy.slice(), groundingStatus: prior.groundingStatus,
        evidenceChain: copyChain(prior.evidenceChain), ecrossAppended: prior.ecrossAppended,
        fusion: prior.phase === 'fusion_ready' ? fusionTrigger(prior) : null
      }
    };
  }
  if (operation === 'review') {
    if (prior !== null && prior.ecrossAppended === true) {
      return { state: prior, result: blockedFusion('review', reviewId, prior, 'second_review_blocked') };
    }
    const answerForm = readString(input.answerForm, 'answerForm');
    const resolved = resolveReview({ answerForm: answerForm, review: input.review, grounding: input.grounding });
    const evidenceChain = normalizeEvidenceChain(input.evidenceChain);
    const nextState = {
      reviewId: reviewId,
      phase: resolved.cev.bev === 1 ? 'crosscheck_requested' : 'fusion_ready',
      answerForm: resolved.answerForm,
      cev: resolved.cev,
      forcedBy: resolved.forcedBy,
      groundingStatus: resolved.groundingStatus,
      evidenceChain: evidenceChain,
      ecross: null,
      ecrossAppended: false
    };
    const base = {
      ok: true, operation: 'review', reviewId: reviewId, answerForm: nextState.answerForm,
      cev: copyCev(nextState.cev), forcedBy: nextState.forcedBy.slice(),
      groundingStatus: nextState.groundingStatus, ecrossAppended: false,
      evidenceChain: copyChain(nextState.evidenceChain)
    };
    if (nextState.cev.bev === 1) {
      return {
        state: nextState,
        result: {
          ...base,
          action: 'crosscheck',
          status: 'crosscheck_requested',
          crosscheckRequest: {
            reviewId: reviewId,
            answerForm: nextState.answerForm,
            cev: copyCev(nextState.cev),
            evidenceChain: copyChain(nextState.evidenceChain)
          },
          fusion: null
        }
      };
    }
    return {
      state: nextState,
      result: {
        ...base,
        action: 'fusion',
        status: 'fusion_ready',
        crosscheckRequest: null,
        fusion: fusionTrigger(nextState)
      }
    };
  }
  if (operation === 'crosscheck') {
    const ecross = readObjectLike(input.ecross, 'ecross');
    if (prior === null) {
      return {
        state: null,
        result: {
          ok: false, operation: 'crosscheck', reviewId: reviewId, action: 'none', status: 'none',
          ecrossAppended: false, reason: 'unknown_review', cev: null, evidenceChain: [], fusion: null
        }
      };
    }
    if (prior.ecrossAppended === true) {
      return {
        state: prior,
        result: {
          ok: true, operation: 'crosscheck', reviewId: reviewId, action: 'fusion', status: 'fusion_ready',
          cev: copyCev(prior.cev), evidenceChain: copyChain(prior.evidenceChain), ecrossAppended: false,
          reason: 'crosscheck_recorded', fusion: fusionTrigger(prior)
        }
      };
    }
    if (prior.phase !== 'crosscheck_requested') {
      return {
        state: prior,
        result: {
          ok: false, operation: 'crosscheck', reviewId: reviewId, action: 'fusion', status: prior.phase,
          cev: copyCev(prior.cev), evidenceChain: copyChain(prior.evidenceChain), ecrossAppended: false,
          reason: 'crosscheck_not_requested', fusion: fusionTrigger(prior)
        }
      };
    }
    const nextState = {
      ...prior,
      phase: 'fusion_ready',
      ecross: ecross,
      ecrossAppended: true,
      evidenceChain: prior.evidenceChain.slice()
    };
    nextState.evidenceChain.push(ecross);
    return {
      state: nextState,
      result: {
        ok: true, operation: 'crosscheck', reviewId: reviewId, action: 'fusion', status: 'fusion_ready',
        cev: copyCev(nextState.cev), evidenceChain: copyChain(nextState.evidenceChain), ecrossAppended: true,
        fusion: fusionTrigger(nextState)
      }
    };
  }
  if (operation === 'review_reentry') {
    if (prior !== null && prior.ecrossAppended === true) {
      return { state: prior, result: blockedFusion('review_reentry', reviewId, prior, 'whole_image_crosscheck_recorded') };
    }
    return {
      state: prior,
      result: {
        ok: true, operation: 'review_reentry', reviewId: reviewId, action: 'review_allowed',
        status: prior === null ? 'none' : prior.phase,
        reviewBlocked: false,
        reason: prior === null ? 'unknown_review' : 'no_crosscheck_record',
        cev: prior === null ? null : copyCev(prior.cev),
        evidenceChain: prior === null ? [] : copyChain(prior.evidenceChain),
        fusion: null
      }
    };
  }
  fail('unsupported operation: ' + operation);
}

function sessionKeyOf(target) {
  const id = target?.id ?? target?.sessionId;
  return typeof id === 'string' && id.length > 0 ? 'session:' + id : null;
}

function stateKeyForExec(exec) {
  return sessionKeyOf(exec?.agent?.session) ?? 'session:__default__';
}

export function apply(ctx, config = {}) {
  const stateBySession = new Map();
  const closeEvents = new Set([
    'session/end', 'session/ended', 'session/close', 'session/closed', 'session/delete', 'session/deleted'
  ]);
  const off = ctx.on('session/event', (session, event) => {
    const type = event?.type;
    if (typeof type !== 'string' || !closeEvents.has(type)) return;
    const key = sessionKeyOf(session);
    if (key !== null) stateBySession.delete(key);
  });
  ctx.effect(() => () => {
    stateBySession.clear();
    if (typeof off === 'function') off();
  });
  ctx.tools.register({
    name: gateToolName,
    description: 'Runtime gate for multi-step visual evidence review. operation=review submits f, cev=(bev,sev), ROI grounding status and Evis: description or grounding failure forces bev=1 and requests one whole-image cross-check; otherwise the supplied yes/no bev is preserved. operation=crosscheck appends the host-produced ecross once to Evis and returns the fusion trigger. operation=review_reentry returns fusion and blocks re-entry after ecross exists, while allowing normal review when no ecross record exists. For multi-step only; direct route must not call this gate. Synthetic workflow state only; no clinical judgment.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['review', 'crosscheck', 'review_reentry', 'status'] },
        reviewId: { type: 'string' },
        answerForm: { type: 'string', enum: ['description', 'yes_no'] },
        review: { type: ['object', 'string'] },
        grounding: { type: ['object', 'string'] },
        evidenceChain: { type: ['array', 'string'] },
        ecross: { type: ['object', 'string'] }
      },
      required: ['operation', 'reviewId']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isPlainObject(args)) fail('arguments must be an object');
      const operation = readString(args.operation, 'operation');
      const reviewId = readNonEmptyString(args.reviewId, 'reviewId');
      const input = {
        operation: operation,
        reviewId: reviewId,
        answerForm: args.answerForm,
        review: args.review,
        grounding: args.grounding,
        evidenceChain: args.evidenceChain,
        ecross: args.ecross
      };
      const sessionKey = stateKeyForExec(exec);
      let bucket = stateBySession.get(sessionKey);
      const prior = bucket === undefined ? null : (bucket.get(reviewId) ?? null);
      const step = gateStep(prior, input);
      if (step.state !== null) {
        if (bucket === undefined) {
          bucket = new Map();
          stateBySession.set(sessionKey, bucket);
        }
        bucket.set(reviewId, step.state);
      }
      return step.result;
    }
  });
}