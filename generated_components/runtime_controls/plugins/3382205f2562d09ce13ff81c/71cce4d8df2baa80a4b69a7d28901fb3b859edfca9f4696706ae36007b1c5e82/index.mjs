// LOCKED: false
export const name = 'popper-orchestration';
export const inject = ['agents', 'sessionQuery'];

const DEFAULT_KAPPA = 0.5;
const NL = String.fromCharCode(10);
const INF = 1 / 0;

function isFiniteNumber(value) {
  return typeof value === 'number' && value === value && value !== INF && value !== -INF;
}

function generateId() {
  return globalThis.crypto.randomUUID();
}

export function pToEValue(p, kappa = DEFAULT_KAPPA) {
  if (!isFiniteNumber(p) || p < 0 || p > 1) throw new Error('pValue must be a finite number in [0, 1]');
  if (!isFiniteNumber(kappa) || kappa <= 0) throw new Error('kappa must be a finite number greater than 0');
  if (p === 0) {
    if (kappa === 1) return 1;
    if (kappa > 1) return 0;
    return INF;
  }
  return kappa * (p ** (kappa - 1));
}

function isValidP(value) {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object') {
        if (typeof part.text === 'string') parts.push(part.text);
        else if (typeof part.content === 'string') parts.push(part.content);
        else if (part.content) {
          const nested = contentToText(part.content);
          if (nested) parts.push(nested);
        }
      }
    }
    return parts.join(NL);
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.content === 'string') return content.content;
    if (content.content) return contentToText(content.content);
  }
  return '';
}

function collectMessages(node, out, seen, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectMessages(item, out, seen, depth + 1);
    return;
  }
  const message = node.message && typeof node.message === 'object' ? node.message : null;
  if (message && typeof message.role === 'string' && (message.content !== undefined || typeof message.text === 'string')) {
    out.push(message);
    return;
  }
  if (typeof node.role === 'string' && (node.content !== undefined || typeof node.text === 'string')) {
    out.push(node);
    return;
  }
  const keys = ['messages', 'events', 'items', 'entries', 'turns', 'history', 'records', 'transcript', 'session', 'event'];
  for (const key of keys) {
    if (key in node) collectMessages(node[key], out, seen, depth + 1);
  }
  if (node.data) collectMessages(node.data, out, seen, depth + 1);
  if (node.payload) collectMessages(node.payload, out, seen, depth + 1);
}

export function extractAssistantText(record) {
  const messages = [];
  collectMessages(record, messages, new WeakSet(), 0);
  const texts = [];
  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : '';
    if (/^assist/i.test(role)) {
      const raw = message.content !== undefined ? message.content : message.text;
      const text = contentToText(raw);
      if (text) texts.push(text);
    }
  }
  return texts.join(NL);
}

export function extractPValue(input) {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'pValue' in input) {
    return isValidP(input.pValue) ? input.pValue : null;
  }
  const text = typeof input === 'string' ? input : extractAssistantText(input);
  if (!text) return null;
  const marker = /POPPER_RESULT[ ]*:[ ]*([{][^}]*[}])/gi;
  let last = null;
  let match = marker.exec(text);
  while (match !== null) {
    last = match[1];
    match = marker.exec(text);
  }
  if (last === null) return null;
  try {
    const obj = JSON.parse(last);
    if (obj && typeof obj === 'object' && isValidP(obj.pValue)) return obj.pValue;
  } catch (err) {
  }
  return null;
}

export function createRunState(options = {}) {
  const o = options || {};
  const runId = o.runId;
  if (typeof runId !== 'string' || runId.length === 0) throw new Error('runId must be a non-empty string');
  let threshold;
  if (o.threshold !== undefined && o.threshold !== null) {
    threshold = o.threshold;
  } else {
    const alpha = o.alpha;
    if (!isFiniteNumber(alpha) || alpha <= 0 || alpha >= 1) {
      throw new Error('alpha in (0, 1) or a positive threshold must be provided');
    }
    threshold = 1 / alpha;
  }
  if (!isFiniteNumber(threshold) || threshold <= 0) throw new Error('threshold must be a positive finite number');
  const maxRounds = o.maxRounds;
  if (!isFiniteNumber(maxRounds) || maxRounds < 1 || maxRounds !== Math.floor(maxRounds)) {
    throw new Error('maxRounds must be a positive integer');
  }
  const kappa = o.kappa === undefined || o.kappa === null ? DEFAULT_KAPPA : o.kappa;
  if (!isFiniteNumber(kappa) || kappa <= 0) throw new Error('kappa must be a finite number greater than 0');
  const mode = o.mode === 'manual' ? 'manual' : 'auto';
  return {
    runId: runId,
    mode: mode,
    mainHypothesis: typeof o.mainHypothesis === 'string' ? o.mainHypothesis : '',
    threshold: threshold,
    maxRounds: maxRounds,
    kappa: kappa,
    iteration: 0,
    aggregatedEvidence: 0,
    history: [],
    status: 'running',
    phase: mode === 'manual' ? 'manual' : 'idle',
    verdict: null,
    error: null,
    designText: null,
    active: null
  };
}

export function applyExecutionResult(state, pValue) {
  if (!state || typeof state !== 'object') throw new Error('run state must be an object');
  if (state.status !== 'running') throw new Error('run is not running');
  if (state.iteration >= state.maxRounds) throw new Error('run has already reached maxRounds');
  const eValue = pToEValue(pValue, state.kappa);
  const iteration = state.iteration + 1;
  const aggregatedEvidence = state.aggregatedEvidence + eValue;
  const rejectNull = aggregatedEvidence >= state.threshold;
  let decision;
  let terminal;
  if (rejectNull) {
    decision = 'rejected';
    terminal = 'evidence_threshold';
  } else if (iteration >= state.maxRounds) {
    decision = 'max_rounds';
    terminal = 'max_rounds';
  } else {
    decision = 'continue';
    terminal = null;
  }
  const history = state.history.concat([{ iteration: iteration, pValue: pValue, eValue: eValue }]);
  const verdict = decision === 'continue' ? null : {
    rejectNull: rejectNull,
    terminal: terminal,
    iteration: iteration,
    aggregatedEvidence: aggregatedEvidence,
    threshold: state.threshold
  };
  const nextState = Object.assign({}, state, {
    iteration: iteration,
    aggregatedEvidence: aggregatedEvidence,
    history: history,
    status: decision === 'continue' ? 'running' : 'stopped',
    verdict: verdict
  });
  return {
    state: nextState,
    decision: decision,
    rejectNull: rejectNull,
    eValue: eValue,
    iteration: iteration,
    aggregatedEvidence: aggregatedEvidence
  };
}

export function serializeRun(run) {
  const maybe = (value) => isFiniteNumber(value) ? value : String(value);
  const verdict = run.verdict ? {
    rejectNull: run.verdict.rejectNull,
    terminal: run.verdict.terminal,
    iteration: run.verdict.iteration,
    aggregatedEvidence: maybe(run.verdict.aggregatedEvidence),
    threshold: run.verdict.threshold
  } : null;
  return {
    runId: run.runId,
    mode: run.mode,
    mainHypothesis: run.mainHypothesis,
    threshold: run.threshold,
    maxRounds: run.maxRounds,
    kappa: run.kappa,
    iteration: run.iteration,
    aggregatedEvidence: maybe(run.aggregatedEvidence),
    history: run.history.map((item) => ({ iteration: item.iteration, pValue: item.pValue, eValue: maybe(item.eValue) })),
    status: run.status,
    phase: run.phase,
    error: run.error,
    verdict: verdict
  };
}

function buildDesignPrompt(run) {
  const lines = [
    'You are the experiment design agent for sequential falsification validation.',
    'Main hypothesis: ' + (run.mainHypothesis || '(not specified)'),
    'Round ' + (run.iteration + 1) + ' of at most ' + run.maxRounds + '.',
    'Propose one falsifiable sub-hypothesis and a concrete falsification experiment.',
    'Refine the proposal through self-critique for causality, data availability, and redundancy before returning it.',
    'Return the refined design proposal as your final response.'
  ];
  if (run.history.length > 0) {
    const historyText = run.history.map((item) => 'round ' + item.iteration + ': p=' + item.pValue + ', e=' + item.eValue).join('; ');
    lines.push('Previous round results: ' + historyText);
  }
  return lines.join(NL);
}

function buildExecutionPrompt(run) {
  return [
    'You are the experiment execution agent for sequential falsification validation.',
    'Main hypothesis: ' + (run.mainHypothesis || '(not specified)'),
    'Execute the following design proposal and produce its p-value.',
    'Design proposal:',
    run.designText || '',
    'Use only the tools and data available to you.',
    'End your final response with exactly one line: POPPER_RESULT: followed by a JSON object with key pValue and a numeric value between 0 and 1.'
  ].join(NL);
}

export function apply(ctx, config = {}) {
  const cfg = config || {};
  const runs = new Map();
  const sessionIndex = new Map();
  const routes = new WeakMap();

  // Freeze the owner's model selection before dispatch. A standalone
  // service invocation has no initiator and needs one unambiguous host.
  function childRoute(run) {
    const stored = routes.get(run);
    if (stored) return { ...stored };
    let owner = ctx.agents.currentInitiator();
    if (!owner) {
      const live = ctx.agents.list();
      if (live.length === 1 && !sessionIndex.has(live[0].id)) owner = live[0];
    }
    const selected = owner?.model.current();
    if (!selected || typeof selected.provider !== 'string' || !selected.provider.trim() ||
        typeof selected.model !== 'string' || !selected.model.trim()) {
      throw new Error('Auto mode requires a configured model on the initiating agent or a single host agent');
    }
    const route = { provider: selected.provider, model: selected.model };
    routes.set(run, route);
    return { ...route };
  }

  function disposeActive(run) {
    const active = run.active;
    run.active = null;
    if (!active) return;
    if (active.sessionId) sessionIndex.delete(active.sessionId);
    if (typeof active.dispose === 'function') {
      try { active.dispose(); } catch (err) {
      }
    }
  }

  function failRun(run, message) {
    run.status = 'failed';
    run.phase = 'failed';
    run.error = message;
    run.verdict = {
      rejectNull: null,
      terminal: 'failed',
      iteration: run.iteration,
      aggregatedEvidence: run.aggregatedEvidence,
      threshold: run.threshold
    };
    disposeActive(run);
  }

  async function dispatchDesign(run) {
    if (run.status !== 'running') return;
    const sessionId = generateId();
    run.phase = 'designing';
    sessionIndex.set(sessionId, { runId: run.runId, stage: 'design' });
    let created;
    try {
      created = await ctx.agents.create({ sessionId, agentOptions: childRoute(run) });
    } catch (err) {
      sessionIndex.delete(sessionId);
      failRun(run, 'agents.create(design) failed: ' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (run.status !== 'running') {
      sessionIndex.delete(sessionId);
      if (created && typeof created.dispose === 'function') {
        try { created.dispose(); } catch (err) {
        }
      }
      return;
    }
    run.active = { stage: 'design', sessionId: sessionId, dispose: created.dispose };
    try {
      created.agent.followup({
        id: generateId(),
        role: 'user',
        source: { kind: name },
        content: [{ type: 'text', text: buildDesignPrompt(run) }]
      });
    } catch (err) {
      failRun(run, 'followup(design) failed: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function dispatchExecution(run) {
    if (run.status !== 'running') return;
    const sessionId = generateId();
    run.phase = 'executing';
    sessionIndex.set(sessionId, { runId: run.runId, stage: 'execution' });
    let created;
    try {
      created = await ctx.agents.create({ sessionId, agentOptions: childRoute(run) });
    } catch (err) {
      sessionIndex.delete(sessionId);
      failRun(run, 'agents.create(execution) failed: ' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (run.status !== 'running') {
      sessionIndex.delete(sessionId);
      if (created && typeof created.dispose === 'function') {
        try { created.dispose(); } catch (err) {
        }
      }
      return;
    }
    run.active = { stage: 'execution', sessionId: sessionId, dispose: created.dispose };
    try {
      created.agent.followup({
        id: generateId(),
        role: 'user',
        source: { kind: name },
        content: [{ type: 'text', text: buildExecutionPrompt(run) }]
      });
    } catch (err) {
      failRun(run, 'followup(execution) failed: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function handleStageEnd(run, sessionId, stage) {
    let record;
    try {
      record = await ctx.sessionQuery.readSession(sessionId);
    } catch (err) {
      disposeActive(run);
      failRun(run, 'readSession failed: ' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (stage === 'design') {
      const text = extractAssistantText(record).trim();
      disposeActive(run);
      if (!text) {
        failRun(run, 'design agent returned no assistant text');
        return;
      }
      run.designText = text;
      await dispatchExecution(run);
      return;
    }
    const pValue = extractPValue(record);
    disposeActive(run);
    if (pValue === null) {
      failRun(run, 'execution agent returned no valid POPPER_RESULT pValue');
      return;
    }
    let result;
    try {
      result = applyExecutionResult(run, pValue);
    } catch (err) {
      failRun(run, 'applyExecutionResult failed: ' + (err && err.message ? err.message : String(err)));
      return;
    }
    Object.assign(run, result.state);
    if (result.decision === 'continue') {
      await dispatchDesign(run);
    } else {
      run.phase = 'stopped';
    }
  }

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return;
    const sessionId = session && session.id;
    if (!sessionId) return;
    const binding = sessionIndex.get(sessionId);
    if (!binding) return;
    const run = runs.get(binding.runId);
    if (!run || run.mode !== 'auto' || run.status !== 'running' || !run.active || run.active.sessionId !== sessionId) {
      sessionIndex.delete(sessionId);
      return;
    }
    if (binding.stage === 'design') {
      if (run.phase !== 'designing') return;
      run.phase = 'design_processing';
    } else if (binding.stage === 'execution') {
      if (run.phase !== 'executing') return;
      run.phase = 'execution_processing';
    } else {
      sessionIndex.delete(sessionId);
      return;
    }
    sessionIndex.delete(sessionId);
    handleStageEnd(run, sessionId, binding.stage).catch((err) => {
      failRun(run, 'turn hook failed: ' + (err && err.message ? err.message : String(err)));
    });
  }, { global: true });

  const service = {
    createRun: async (options = {}) => {
      const o = options || {};
      const state = createRunState({
        runId: typeof o.runId === 'string' && o.runId.length > 0 ? o.runId : generateId(),
        mainHypothesis: o.mainHypothesis,
        alpha: o.alpha !== undefined ? o.alpha : cfg.alpha,
        threshold: o.threshold !== undefined ? o.threshold : cfg.threshold,
        maxRounds: o.maxRounds !== undefined ? o.maxRounds : cfg.defaultMaxRounds,
        kappa: o.kappa !== undefined ? o.kappa : cfg.kappa,
        mode: o.mode
      });
      runs.set(state.runId, state);
      if (state.mode === 'auto') await dispatchDesign(state);
      return serializeRun(state);
    },
    recordResult: async (runId, pValue) => {
      const run = runs.get(runId);
      if (!run) throw new Error('unknown runId');
      if (run.mode !== 'manual') throw new Error('recordResult is only available for manual runs');
      const result = applyExecutionResult(run, pValue);
      Object.assign(run, result.state);
      return { decision: result.decision, rejectNull: result.rejectNull, run: serializeRun(run) };
    },
    getRun: (runId) => {
      const run = runs.get(runId);
      return run ? serializeRun(run) : null;
    },
    listRuns: () => Array.from(runs.values()).map((run) => serializeRun(run)),
    disposeRun: (runId) => {
      const run = runs.get(runId);
      if (!run) return false;
      disposeActive(run);
      runs.delete(runId);
      return true;
    }
  };

  ctx.provide('popperOrchestration', service);

  ctx.effect(() => () => {
    for (const run of runs.values()) disposeActive(run);
    runs.clear();
    sessionIndex.clear();
  });

  return;
}
