// LOCKED: false
export const name = 'discrepancy-buffer-replay';
export const inject = ['systemPrompt', 'tools'];

const CONFIDENCE_MIN = 0.8;
const PLAN_CHECK_EVENT_TYPE = 'discrepancy-buffer-replay/plan-coverage-check';

export function createInitialState(control = null) {
  return {
    control: typeof control === 'boolean' ? control : null,
    buffered: [],
    lastReplayId: null
  };
}

export function setControl(state, enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');
  return { ...state, control: enabled };
}

export function validatePlanCheck(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('plan check must be an object');
  }
  if (typeof input.caseId !== 'string' || input.caseId.length === 0) {
    throw new Error('caseId must be a non-empty string');
  }
  if (!input.planEvent || typeof input.planEvent !== 'object' || Array.isArray(input.planEvent)) {
    throw new Error('planEvent must be an object');
  }
  if (typeof input.coverage_gate !== 'boolean') {
    throw new Error('coverage_gate must be a boolean');
  }
  if (typeof input.confidence !== 'number' || input.confidence !== input.confidence || input.confidence < 0 || input.confidence > 1) {
    throw new Error('confidence must be a number between 0 and 1');
  }
}

export function recordPlanCheck(state, input) {
  validatePlanCheck(input);
  if (state.control !== true) {
    return { state, allowed: false, recorded: false, reason: 'bufferReplayEnabled is not enabled' };
  }
  if (input.coverage_gate === true) {
    return { state, allowed: true, recorded: false, reason: 'coverage_gate is true' };
  }
  if (input.confidence < CONFIDENCE_MIN) {
    return { state, allowed: true, recorded: false, reason: 'confidence below 0.8' };
  }
  if (state.buffered.some((entry) => entry.caseId === input.caseId)) {
    return { state, allowed: true, recorded: false, reason: 'caseId already buffered' };
  }
  const entry = {
    caseId: input.caseId,
    planEvent: JSON.parse(JSON.stringify(input.planEvent)),
    coverage_gate: false,
    confidence: input.confidence,
    buffer_flag: true,
    replayResults: []
  };
  return {
    state: { ...state, buffered: [...state.buffered, entry] },
    allowed: true,
    recorded: true,
    reason: null
  };
}

export function triggerBufferReplay(state, replayId) {
  if (typeof replayId !== 'string' || replayId.length === 0) {
    throw new Error('replayId must be a non-empty string');
  }
  if (state.control !== true) {
    return { state, allowed: false, replayId, replayedCaseIds: [], results: [], reason: 'bufferReplayEnabled is not enabled' };
  }
  if (state.buffered.length === 0) {
    return { state, allowed: true, replayId, replayedCaseIds: [], results: [], reason: 'buffer is empty' };
  }
  const results = [];
  const buffered = state.buffered.map((entry) => {
    const result = {
      replayId,
      caseId: entry.caseId,
      status: 're-injected',
      planEvent: entry.planEvent,
      coverage_gate: entry.coverage_gate,
      confidence: entry.confidence,
      buffer_flag: entry.buffer_flag
    };
    results.push(result);
    return { ...entry, replayResults: [...entry.replayResults, result] };
  });
  return {
    state: { ...state, buffered, lastReplayId: replayId },
    allowed: true,
    replayId,
    replayedCaseIds: results.map((result) => result.caseId),
    results,
    reason: null
  };
}

export function renderPromptContext(state) {
  if (!state || state.buffered.length === 0) return '';
  const lines = [
    '[Synthetic discrepancy buffer]',
    'control=' + (state.control === true ? 'enabled' : state.control === false ? 'disabled' : 'unset'),
    'buffered=' + state.buffered.length
  ];
  for (const entry of state.buffered) {
    lines.push('- caseId=' + entry.caseId + '; coverage_gate=false; confidence=' + entry.confidence + '; buffer_flag=true; replays=' + entry.replayResults.length);
  }
  if (state.lastReplayId !== null) {
    lines.push('Targeted buffer_replay retry context');
    lines.push('run=' + state.lastReplayId);
    for (const entry of state.buffered) {
      if (entry.replayResults.some((result) => result.replayId === state.lastReplayId)) {
        lines.push('- caseId=' + entry.caseId + '; planEvent=' + JSON.stringify(entry.planEvent));
      }
    }
  }
  return lines.join('\n');
}

let state = createInitialState();

function extractPlanCheckEvent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.type !== PLAN_CHECK_EVENT_TYPE) return null;
  const data = event.data && typeof event.data === 'object' ? event.data : event;
  return {
    caseId: data.caseId,
    planEvent: data.planEvent,
    coverage_gate: data.coverage_gate,
    confidence: data.confidence
  };
}

export function apply(ctx, config = {}) {
  if (typeof config?.bufferReplayEnabled === 'boolean') {
    state = setControl(state, config.bufferReplayEnabled);
  }

  ctx.on('session/event', (_session, event) => {
    const payload = extractPlanCheckEvent(event);
    if (!payload) return;
    try {
      state = recordPlanCheck(state, payload).state;
    } catch (error) {
      void error;
    }
  });

  ctx.systemPrompt.section({
    name: 'discrepancy-buffer-replay-prompt',
    order: 900,
    text: (_assembleCtx) => renderPromptContext(state)
  });

  ctx.tools.register({
    name: 'discrepancy_buffer_control',
    description: 'Explicitly set the synthetic discrepancy-buffer/replay control flag. The paper does not fix a default switch value, so callers must set it before buffer writes or replay.',
    parameters: {
      type: 'object',
      properties: {
        enabled: {
          type: 'boolean',
          description: 'true enables buffer writes and buffer_replay; false disables both without mutating existing buffer entries or replay results.'
        }
      },
      required: ['enabled']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be a boolean');
      state = setControl(state, args.enabled);
      return { ok: true, enabled: args.enabled };
    }
  });

  ctx.tools.register({
    name: 'discrepancy_buffer_record',
    description: 'Handle one synthetic planning coverage-check event through the shared discrepancy-buffer rule. Records the case only when control is enabled, coverage_gate is false, and confidence is at least 0.8.',
    parameters: {
      type: 'object',
      properties: {
        caseId: { type: 'string', description: 'Abstract synthetic case identifier.' },
        planEvent: { type: 'object', description: 'Abstract synthetic plan event to buffer (no personal records).' },
        coverage_gate: { type: 'boolean', description: 'Gate result from the synthetic planner.' },
        confidence: { type: 'number', description: 'Planner confidence in the closed range [0, 1].' }
      },
      required: ['caseId', 'planEvent', 'coverage_gate', 'confidence']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      validatePlanCheck(args);
      const result = recordPlanCheck(state, args);
      state = result.state;
      return {
        allowed: result.allowed,
        recorded: result.recorded,
        caseId: args.caseId,
        buffer_flag: result.recorded,
        bufferedCount: state.buffered.length,
        reason: result.reason
      };
    }
  });

  ctx.tools.register({
    name: 'discrepancy_buffer_replay',
    description: 'Trigger an independent synthetic buffer_replay run through the shared discrepancy-buffer rule. Re-injects only currently buffered cases into the targeted retry prompt context and appends verifiable per-case re-injection records.',
    parameters: {
      type: 'object',
      properties: {},
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async () => {
      const replayId = globalThis.crypto.randomUUID();
      const result = triggerBufferReplay(state, replayId);
      state = result.state;
      return {
        allowed: result.allowed,
        replayed: result.replayedCaseIds.length > 0,
        replayId,
        replayedCaseIds: result.replayedCaseIds,
        results: result.results,
        bufferedCount: state.buffered.length,
        reason: result.reason
      };
    }
  });
}
