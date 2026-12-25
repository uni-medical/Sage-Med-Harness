// LOCKED: false
export const name = 'evidence-expansion';
export const inject = ['systemPrompt', 'tools'];
export const PREFIX = 'evidenceExpansion';
export const TOOL_NAME = 'evidenceExpansion';
function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
export function shouldTriggerActiveVerification(uT, epsilonU) {
  if (!isFiniteNumber(uT) || uT < 0) throw new Error('uT must be a finite non-negative number');
  if (!isFiniteNumber(epsilonU) || epsilonU < 0) throw new Error('epsilonU must be a finite non-negative number');
  return uT > epsilonU;
}
export function validateAggregators(aggregators) {
  if (!Array.isArray(aggregators) || aggregators.length === 0) return { ok: false, errors: ['aggregators must be a non-empty array'], value: null };
  const seen = new Set();
  for (let i = 0; i < aggregators.length; i++) {
    const a = aggregators[i];
    if (a !== 'average' && a !== 'minimum') return { ok: false, errors: ['aggregators may contain only average or minimum'], value: null };
    if (seen.has(a)) return { ok: false, errors: ['duplicate aggregator: ' + a], value: null };
    seen.add(a);
  }
  return { ok: true, errors: [], value: aggregators.slice() };
}
export function validateGuidelines(guidelines, expectedSteps = null) {
  const errors = [];
  const items = [];
  let stepCount = expectedSteps;
  if (!Array.isArray(guidelines)) return { ok: false, errors: ['guidelines must be an array'], items, stepCount };
  const seen = new Set();
  for (let i = 0; i < guidelines.length; i++) {
    const g = guidelines[i];
    if (!isRecord(g)) { errors.push('guidelines[' + i + '] must be an object'); continue; }
    if (typeof g.id !== 'string' || g.id.trim() === '') { errors.push('guidelines[' + i + '].id must be a non-empty string'); continue; }
    if (seen.has(g.id)) errors.push('duplicate guideline id: ' + g.id);
    seen.add(g.id);
    if (!Array.isArray(g.ratings) || g.ratings.length === 0) { errors.push('guidelines[' + i + '].ratings must be a non-empty array'); continue; }
    if (stepCount === null) stepCount = g.ratings.length;
    else if (g.ratings.length !== stepCount) { errors.push('guidelines[' + i + '].ratings must have length ' + stepCount); continue; }
    let valid = true;
    for (let j = 0; j < g.ratings.length; j++) {
      const r = g.ratings[j];
      if (!isFiniteNumber(r) || r < 0 || r > 1) {
        errors.push('guidelines[' + i + '].ratings[' + j + '] must be a finite number in [0,1]');
        valid = false;
      }
    }
    if (valid) items.push({ id: g.id, ratings: g.ratings.slice() });
  }
  return { ok: errors.length === 0, errors, items, stepCount };
}
function stepCountOf(guidelines) {
  return Array.isArray(guidelines) && guidelines.length > 0 && Array.isArray(guidelines[0].ratings) ? guidelines[0].ratings.length : null;
}
export function evaluateEvidence(guidelines, beta, aggregators) {
  if (!isFiniteNumber(beta) || beta <= 0 || beta > 1) return { stepStatistics: null, S_T: null, error: 'invalidOrMissingBeta' };
  if (!Array.isArray(aggregators) || aggregators.length === 0) return { stepStatistics: null, S_T: null, error: 'invalidOrMissingAggregators' };
  if (!Array.isArray(guidelines) || guidelines.length === 0) return { stepStatistics: null, S_T: null, error: 'noGuidelines' };
  const T = stepCountOf(guidelines);
  if (T === null) return { stepStatistics: null, S_T: null, error: 'noGuidelines' };
  const d = aggregators.length;
  const stepStatistics = [];
  let nonFinite = false;
  for (let t = 0; t < T; t++) {
    const row = [];
    for (let k = 0; k < d; k++) {
      const a = aggregators[k];
      let s;
      if (a === 'average') {
        let sum = 0;
        for (let gi = 0; gi < guidelines.length; gi++) sum += guidelines[gi].ratings[t];
        s = sum / guidelines.length;
      } else if (a === 'minimum') {
        let minValue = 1;
        for (let gi = 0; gi < guidelines.length; gi++) {
          const r = guidelines[gi].ratings[t];
          if (r < minValue) minValue = r;
        }
        s = minValue;
      } else {
        return { stepStatistics: null, S_T: null, error: 'invalidOrMissingAggregators' };
      }
      if (!(s > 0 && s < 1)) nonFinite = true;
      row.push(s);
    }
    stepStatistics.push(row);
  }
  if (nonFinite) return { stepStatistics, S_T: null, error: 'nonFiniteLogit' };
  const S_T = new Array(d).fill(0);
  for (let t = 0; t < T; t++) {
    const weight = beta ** (T - 1 - t);
    for (let k = 0; k < d; k++) {
      const s = stepStatistics[t][k];
      S_T[k] += weight * Math.log(s / (1 - s));
    }
  }
  return { stepStatistics, S_T, error: null };
}
export function validateObservationInput(input) {
  const errors = [];
  const missingConfig = [];
  if (!isRecord(input)) return { ok: false, errors: ['input must be an object'], missingConfig, guidelines: [], stepCount: null, beta: null, aggregators: null };
  if (!isFiniteNumber(input.pT) || input.pT < 0 || input.pT > 1) errors.push('pT must be a finite number in [0,1]');
  if (!isFiniteNumber(input.uT) || input.uT < 0) errors.push('uT must be a finite non-negative number');
  if (input.epsilonU === undefined || input.epsilonU === null) missingConfig.push('epsilonU');
  else if (!isFiniteNumber(input.epsilonU) || input.epsilonU < 0) errors.push('epsilonU must be a finite non-negative number');
  if (typeof input.contextText !== 'string') errors.push('contextText must be a string');
  if (typeof input.finalAnswer !== 'string') errors.push('finalAnswer must be a string');
  const checkedGuidelines = validateGuidelines(input.guidelines, null);
  for (let i = 0; i < checkedGuidelines.errors.length; i++) errors.push(checkedGuidelines.errors[i]);
  let beta = null;
  if (input.beta === undefined || input.beta === null) missingConfig.push('beta');
  else if (!isFiniteNumber(input.beta) || input.beta <= 0 || input.beta > 1) errors.push('beta must be a finite number in (0,1]');
  else beta = input.beta;
  let aggregators = null;
  if (input.aggregators === undefined || input.aggregators === null) missingConfig.push('aggregators');
  else {
    const checkedAgg = validateAggregators(input.aggregators);
    if (!checkedAgg.ok) for (let i = 0; i < checkedAgg.errors.length; i++) errors.push(checkedAgg.errors[i]);
    else aggregators = checkedAgg.value;
  }
  return { ok: errors.length === 0 && !missingConfig.includes('epsilonU'), errors, missingConfig, guidelines: checkedGuidelines.items, stepCount: checkedGuidelines.stepCount, beta, aggregators };
}
export function processObservation(input) {
  const check = validateObservationInput(input);
  if (!check.ok) {
    const err = new Error('invalid or incomplete observation');
    err.details = check;
    throw err;
  }
  const triggered = shouldTriggerActiveVerification(input.uT, input.epsilonU);
  const evidence = evaluateEvidence(check.guidelines, check.beta, check.aggregators);
  return {
    triggered,
    status: triggered ? 'expansionRequested' : 'baseline',
    epsilonU: input.epsilonU,
    pT: input.pT,
    uT: input.uT,
    contextText: input.contextText,
    finalAnswer: input.finalAnswer,
    guidelines: check.guidelines,
    addedGuidelines: [],
    beta: check.beta,
    aggregators: check.aggregators,
    missingConfig: check.missingConfig.slice(),
    evidence,
    recalibrationPending: false
  };
}
export function addGuidelineRatings(state, newGuidelines) {
  if (!isRecord(state)) return { accepted: false, reason: 'noState' };
  if (!state.triggered) return { accepted: false, reason: 'notTriggered', state };
  if (!Array.isArray(newGuidelines) || newGuidelines.length === 0) return { accepted: false, reason: 'noNewGuidelines', state };
  const expected = stepCountOf(state.guidelines);
  const check = validateGuidelines(newGuidelines, expected);
  if (!check.ok) return { accepted: false, reason: 'invalidGuidelines', errors: check.errors, state };
  const existing = new Set(state.guidelines.map((g) => g.id));
  for (let i = 0; i < check.items.length; i++) {
    if (existing.has(check.items[i].id)) return { accepted: false, reason: 'duplicateGuidelineId', state };
  }
  const merged = state.guidelines.concat(check.items);
  const evidence = evaluateEvidence(merged, state.beta, state.aggregators);
  return { accepted: true, state: { ...state, status: 'expanded', guidelines: merged, addedGuidelines: state.addedGuidelines.concat(check.items.map((g) => g.id)), evidence, recalibrationPending: true } };
}
export function buildContextText(state) {
  if (!isRecord(state) || !state.triggered) return '';
  const ev = state['evidence'] || {};
  const lines = [
    '[' + PREFIX + ':' + state.status + ']',
    'activeVerification=true',
    'triggered=true',
    'epsilonU=' + state.epsilonU,
    'uT=' + state.uT,
    'pT=' + state.pT,
    'contextText=' + JSON.stringify(state.contextText),
    'finalAnswer=' + JSON.stringify(state.finalAnswer),
    'guidelinePool=' + state.guidelines.map((g) => g.id).join(',')
  ];
  if (state.addedGuidelines.length > 0) lines.push('addedGuidelines=' + state.addedGuidelines.join(','));
  if (state.status === 'expansionRequested') {
    lines.push('retrievalRequest=collectAdditionalGuidelinesRelevantToCurrentContextOrFinalAnswer');
    lines.push('pluginRetrievalIntegration=noneInBindings');
    lines.push('deliverRatings=tool ' + TOOL_NAME + ' operation=addRatings');
  } else {
    lines.push('recalculatedStepStatistics=' + JSON.stringify(ev.stepStatistics ?? null));
    lines.push('accumulatedEvidenceS_T=' + JSON.stringify(ev.S_T ?? null));
    if (ev.error) lines.push('evidenceError=' + ev.error);
    lines.push('calibrationReevaluation=pendingHostCalibrator');
  }
  if (state.missingConfig.length > 0) lines.push('missingConfig=' + state.missingConfig.join(','));
  return lines.join('\n');
}
function resolveStateKey(source) {
  const agent = source?.agent;
  const session = source?.session ?? agent?.session;
  const raw = session?.id ?? session?.sessionId ?? source?.sessionId ?? agent?.sessionId;
  if (raw === undefined || raw === null || raw === '') return 'default';
  return 'session:' + String(raw);
}
export function apply(ctx, config = {}) {
  const states = new Map();
  ctx.effect(() => () => { states.clear(); });
  const keyFor = (source) => resolveStateKey(source);
  ctx.systemPrompt.section({
    name: PREFIX + '-dynamic',
    order: 640,
    text: (assembleCtx) => buildContextText(states.get(keyFor(assembleCtx)))
  });
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Record a verification observation or add newly rated guidelines for active evidence expansion.',
    parameters: {
      type: 'object',
      properties: {
        operation: { type: 'string', enum: ['observe', 'addRatings', 'reset'] },
        pT: { type: 'number' },
        uT: { type: 'number' },
        epsilonU: { type: 'number' },
        contextText: { type: 'string' },
        finalAnswer: { type: 'string' },
        guidelines: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, ratings: { type: 'array', items: { type: 'number' } } }, required: ['id', 'ratings'] } },
        beta: { type: 'number' },
        aggregators: { type: 'array', items: { type: 'string', enum: ['average', 'minimum'] } },
        newGuidelines: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, ratings: { type: 'array', items: { type: 'number' } } }, required: ['id', 'ratings'] } }
      },
      required: ['operation']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => {
      if (!isRecord(args)) throw new Error('arguments must be an object');
      const key = keyFor({ agent: exec?.agent });
      if (args.operation === 'reset') {
        states.delete(key);
        return { accepted: true, cleared: true };
      }
      if (args.operation === 'observe') {
        const check = validateObservationInput(args);
        if (!check.ok) {
          return { accepted: false, reason: check.errors.length > 0 ? 'invalidInput' : 'missingConfig', errors: check.errors, missingConfig: check.missingConfig };
        }
        const state = processObservation(args);
        states.set(key, state);
        return { accepted: true, triggered: state.triggered, status: state.status, state };
      }
      if (args.operation === 'addRatings') {
        const result = addGuidelineRatings(states.get(key), args.newGuidelines);
        if (result.accepted) states.set(key, result.state);
        return result;
      }
      return { accepted: false, reason: 'unknownOperation' };
    }
  });
}