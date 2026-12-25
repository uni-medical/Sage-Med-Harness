// LOCKED: false
export const name = 'med-supervisory-refinement-loop-control';
export const inject = ['tools'];
export const toolName = 'medSupervisoryLoopControl';

export function supervisoryControl(enabled, state) {
  if (enabled !== true) {
    return { enabled: false, applied: false, decision: null, reason: 'disabled', nextStep: null, H: null, fixRequest: null, finalSummary: null, supervisorModifiedSummary: false };
  }
  if (!state || typeof state !== 'object') throw new Error('state must be an object');
  const { summary, dReduced, spans, tau, criteria } = state;
  if (typeof summary !== 'string') throw new Error('summary must be a string');
  if (typeof dReduced !== 'string') throw new Error('dReduced must be a string');
  if (!Array.isArray(spans)) throw new Error('spans must be an array');
  if (typeof tau !== 'number' || !Number.isFinite(tau) || tau < 0 || tau > 1) throw new Error('tau must be a number in [0,1]');
  if (!criteria || typeof criteria !== 'object') throw new Error('criteria must be an object');
  for (const key of ['furtherCorrectionRequired', 'stable', 'refinementAllowed']) {
    if (typeof criteria[key] !== 'boolean') throw new Error(`criteria.${key} must be a boolean`);
  }
  const normalized = spans.map((s) => {
    if (!s || typeof s !== 'object') throw new Error('each span must be an object');
    if (typeof s.text !== 'string' || s.text.length === 0) throw new Error('span.text must be a non-empty string');
    if (typeof s.a_j !== 'number' || !Number.isFinite(s.a_j) || s.a_j < 0 || s.a_j > 1) throw new Error('span.a_j must be a number in [0,1]');
    if (s.h_j !== 0 && s.h_j !== 1) throw new Error('span.h_j must be 0 or 1');
    const item = { text: s.text, a_j: s.a_j, h_j: s.h_j };
    if (s.spanId !== undefined) {
      if (typeof s.spanId !== 'string' || s.spanId.length === 0) throw new Error('span.spanId must be a non-empty string');
      item.spanId = s.spanId;
    }
    return item;
  });
  if (criteria.stable || !criteria.refinementAllowed || !criteria.furtherCorrectionRequired) {
    let reason = 'stable';
    if (!criteria.stable) {
      reason = !criteria.refinementAllowed ? 'refinement_not_allowed' : 'no_further_correction_required';
    }
    return { enabled: true, applied: true, decision: 'halt', reason, nextStep: 'halt', H: null, fixRequest: null, finalSummary: summary, supervisorModifiedSummary: false };
  }
  const H = normalized.filter((s) => s.h_j === 1 || s.a_j < tau).map((s) => {
    const item = { text: s.text, a_j: s.a_j, h_j: s.h_j };
    if (s.spanId !== undefined) item.spanId = s.spanId;
    return item;
  });
  return {
    enabled: true,
    applied: true,
    decision: 'continue',
    reason: 'continue',
    nextStep: 'fixagent',
    H,
    fixRequest: { dReduced, summary, H },
    finalSummary: null,
    supervisorModifiedSummary: false
  };
}

function hostSignal() {
  if (typeof AbortController === 'function') return new AbortController().signal;
  if (typeof globalThis !== 'undefined' && globalThis && typeof globalThis.AbortController === 'function') return new globalThis.AbortController().signal;
  return null;
}

function readEventState(event) {
  if (!event || typeof event !== 'object') return null;
  const candidates = [event.medSupervisoryState, event.data?.medSupervisoryState, event.payload?.medSupervisoryState];
  for (const value of candidates) {
    if (value && typeof value === 'object') return value;
  }
  return null;
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled ?? true;
  const configuredFixTool = typeof config?.fixAgentTool === 'string' && config.fixAgentTool.length > 0 ? config.fixAgentTool : null;

  const executeControl = async (args, exec) => {
    const out = supervisoryControl(enabled, args);
    if (!out.applied || out.decision !== 'continue') return out;
    const requested = typeof args?.fixAgentTool === 'string' && args.fixAgentTool.length > 0 ? args.fixAgentTool : configuredFixTool;
    if (!requested) return { ...out, fixExecuted: false, nextSummary: null, fixError: null };
    if (!exec?.signal) return { ...out, fixExecuted: false, nextSummary: null, fixError: 'host abort signal unavailable' };
    let defs = null;
    try { defs = ctx.tools.definitions(exec?.agent); } catch (e) { defs = null; }
    const hasDefs = Array.isArray(defs) && defs.length > 0;
    const listed = hasDefs && defs.some((d) => d === requested || d?.name === requested || d?.tool?.name === requested);
    if (hasDefs && !listed) return { ...out, fixExecuted: false, nextSummary: null, fixError: 'FixAgent tool not registered' };
    const callId = globalThis.crypto.randomUUID();
    const payload = {
      calls: [{ type: 'tool-call', id: callId, name: requested, arguments: JSON.stringify({ dReduced: out.fixRequest.dReduced, summary: out.fixRequest.summary, H: out.fixRequest.H }) }],
      signal: exec.signal
    };
    if (exec?.agent) payload.agent = exec.agent;
    let batch;
    try { batch = await ctx.tools.execute(payload); } catch (e) { return { ...out, fixExecuted: false, nextSummary: null, fixError: e?.message ?? 'FixAgent call failed' }; }
    const hit = batch?.results?.find((r) => r.callId === callId);
    if (!hit) return { ...out, fixExecuted: false, nextSummary: null, fixError: 'FixAgent result missing' };
    const item = hit.result;
    if (!item || item.isError) return { ...out, fixExecuted: false, nextSummary: null, fixError: item?.error?.message ?? 'FixAgent error' };
    const value = item.value;
    const nextSummary = typeof value === 'string' ? value : (typeof value?.summary === 'string' ? value.summary : null);
    if (nextSummary === null) return { ...out, fixExecuted: false, nextSummary: null, fixError: 'FixAgent returned no summary string' };
    return { ...out, fixExecuted: true, nextSummary, fixError: null };
  };

  ctx.tools.register({
    name: toolName,
    description: 'Supervisory refinement control: decides continue or halt from caller-supplied criteria, builds H={z_j: h_j=1 or a_j<tau} only when continuing, keeps the summary unchanged, returns FixAgent input routing, and optionally invokes a registered FixAgent host tool.',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'Current synthetic summary S^(t).' },
        dReduced: { type: 'string', description: 'Compressed synthetic input D_reduced.' },
        spans: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              spanId: { type: 'string' },
              text: { type: 'string' },
              a_j: { type: 'number' },
              h_j: { type: 'number' }
            },
            required: ['text', 'a_j', 'h_j']
          }
        },
        tau: { type: 'number', description: 'Caller-supplied AURA grounding threshold in [0,1]; no default.' },
        criteria: {
          type: 'object',
          properties: {
            furtherCorrectionRequired: { type: 'boolean' },
            stable: { type: 'boolean' },
            refinementAllowed: { type: 'boolean' }
          },
          required: ['furtherCorrectionRequired', 'stable', 'refinementAllowed']
        },
        fixAgentTool: { type: 'string', description: 'Optional registered host tool implementing FixAgent.' }
      },
      required: ['summary', 'dReduced', 'spans', 'tau', 'criteria']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => executeControl(args, exec)
  });

  ctx.on('session/event', async (session, event) => {
    try {
      const state = readEventState(event);
      if (!state) return;
      await executeControl(state, { signal: hostSignal() });
    } catch (e) {
      return;
    }
  }, { global: true });
}
