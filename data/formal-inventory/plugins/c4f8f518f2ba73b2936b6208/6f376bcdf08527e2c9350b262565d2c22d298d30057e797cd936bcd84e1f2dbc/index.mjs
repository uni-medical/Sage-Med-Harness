// LOCKED: false
// LOCKED: false
// LPT evaluation-feedback plugin (role: evaluationFeedback).
// No runtime imports: the generated Profile only provides the host services, so this module must
// load without any package specifier (the previous '@dsh/sdk' import aborted activation).

export const name = 'lpt-evaluation-feedback';
export const inject = ['systemPrompt', 'tools'];

const PREFIX = 'lptEval';
const TOOL_NAME = 'lpt_evaluate';
const CONTEXT_NAME = `${PREFIX}Summary`;
const SUPPORTED_KINDS = Object.freeze([
  'fingerprint',
  'patch',
  'hotspot',
  'gates',
  'score',
  'diversity',
  'calibration',
  'cross_validation',
]);

/* ---------------- 纯逻辑：结构化输出校验 ---------------- */

export const FIELD_SPECS = Object.freeze({
  key_findings: { type: 'array', minItems: 1 },
  evidence: { type: 'array' },
  protein_pairs: { type: 'array' },
  pdb_codes: { type: 'array' },
  context_hook: { type: 'string', minLength: 1 },
});

function typeOf(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

export function validateFingerprint(obj, spec = FIELD_SPECS) {
  const errors = [];
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, errors: ['root: expected object'] };
  }
  for (const [key, rule] of Object.entries(spec)) {
    if (!(key in obj)) {
      errors.push(`${key}: missing required field`);
      continue;
    }
    const value = obj[key];
    const actual = typeOf(value);
    if (actual !== rule.type) {
      errors.push(`${key}: expected ${rule.type}, got ${actual}`);
      continue;
    }
    if (rule.type === 'array' && rule.minItems != null && value.length < rule.minItems) {
      errors.push(`${key}: expected at least ${rule.minItems} item(s), got ${value.length}`);
    }
    if (rule.type === 'string' && rule.minLength != null && value.length < rule.minLength) {
      errors.push(`${key}: expected length >= ${rule.minLength}, got ${value.length}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function buildCorrectionPrompt(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  return [
    'Your previous structured output failed validation. Fix exactly these problems and resend the full JSON object:',
    ...errors.map((e) => `- ${e}`),
  ].join('\n');
}

/* ---------------- 纯逻辑：patch 适用性分级 ---------------- */

export function classifyPatch({ hydrophobicFraction, spreadAngstrom, residueCount }) {
  if (!Number.isFinite(hydrophobicFraction) || !Number.isFinite(spreadAngstrom) || !Number.isFinite(residueCount)) {
    throw new TypeError('classifyPatch requires finite hydrophobicFraction, spreadAngstrom, residueCount');
  }
  if (hydrophobicFraction < 0 || hydrophobicFraction > 1) throw new RangeError('hydrophobicFraction must be within [0,1]');
  if (spreadAngstrom < 0) throw new RangeError('spreadAngstrom must be >= 0');
  if (residueCount < 0) throw new RangeError('residueCount must be >= 0');
  if (hydrophobicFraction >= 0.5 && spreadAngstrom <= 10 && residueCount >= 3) return 'Excellent';
  if (hydrophobicFraction >= 0.3 && spreadAngstrom <= 15) return 'Good';
  if (hydrophobicFraction >= 0.2) return 'marginal';
  return 'poor';
}

export function isHotspotCandidate(epsilonKcalPerMol, threshold = -2.0) {
  if (!Number.isFinite(epsilonKcalPerMol)) throw new TypeError('epsilonKcalPerMol must be finite');
  return epsilonKcalPerMol < threshold;
}

/* ---------------- 纯逻辑：设计硬门限 ---------------- */

export const DEFAULT_GATES = Object.freeze({
  dockRmsdMax: 5.0,
  foldRmsdMax: 2.0,
  binderPlddtMin: 0.75,
  iptmMin: 0.5,
  interfacePaeMax: 15.0,
  epitopeRecallMin: 0.5,
  hotspotEngagementMin: 0.75,
  minContactDistanceMin: 1.8,
});

export function evaluateDesignGates(design, gates = DEFAULT_GATES) {
  if (design === null || typeof design !== 'object') throw new TypeError('design must be an object');
  const failures = [];
  const check = (label, value, predicate) => {
    if (!Number.isFinite(value)) {
      failures.push(`${label}: missing or non-numeric`);
      return;
    }
    if (!predicate(value)) failures.push(`${label}: ${value}`);
  };
  check('dockRmsd', design.dockRmsd, (v) => v <= gates.dockRmsdMax);
  check('foldRmsd', design.foldRmsd, (v) => v <= gates.foldRmsdMax);
  check('binderPlddt', design.binderPlddt, (v) => v >= gates.binderPlddtMin);
  check('iptm', design.iptm, (v) => v >= gates.iptmMin);
  check('interfacePae', design.interfacePae, (v) => v <= gates.interfacePaeMax);
  check('epitopeRecall', design.epitopeRecall, (v) => v >= gates.epitopeRecallMin);
  check('hotspotEngagement', design.hotspotEngagement, (v) => v >= gates.hotspotEngagementMin);
  check('minContactDistance', design.minContactDistance, (v) => v >= gates.minContactDistanceMin);
  return { pass: failures.length === 0, failures };
}

export function compositeScore(design, weights = { z: 1, iptm: 1, ipsae: 1 }) {
  if (design === null || typeof design !== 'object') throw new TypeError('design must be an object');
  const z = Number.isFinite(design.compositeZ) ? design.compositeZ : 0;
  const iptm = Number.isFinite(design.iptm) ? design.iptm : 0;
  const ipsae = Number.isFinite(design.ipsae) ? design.ipsae : 0;
  return weights.z * z + weights.iptm * iptm + weights.ipsae * ipsae;
}

/* ---------------- 纯逻辑：序列相似度与 MMR ---------------- */

export function sequenceIdentity(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') throw new TypeError('sequenceIdentity requires two strings');
  if (a.length === 0 && b.length === 0) return 1;
  const len = Math.max(a.length, b.length);
  if (len === 0) return 1;
  let same = 0;
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== undefined && a[i] === b[i]) same += 1;
  }
  return same / len;
}

export function mmrSelect(candidates, { lambda = 0.5, maxSimilarity = 0.7, limit = Infinity } = {}) {
  if (!Array.isArray(candidates)) throw new TypeError('candidates must be an array');
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) throw new RangeError('lambda must be within [0,1]');
  if (!Number.isFinite(maxSimilarity) || maxSimilarity < 0 || maxSimilarity > 1) throw new RangeError('maxSimilarity must be within [0,1]');
  let pool = candidates
    .filter((c) => c && typeof c.sequence === 'string' && Number.isFinite(c.score))
    .slice()
    .sort((x, y) => y.score - x.score);
  const picked = [];
  const dropped = [];
  while (pool.length > 0 && picked.length < limit) {
    let bestIndex = -1;
    let bestValue = -Infinity;
    const keep = [];
    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      let maxSim = 0;
      for (const chosen of picked) {
        const sim = sequenceIdentity(cand.sequence, chosen.sequence);
        if (sim > maxSim) maxSim = sim;
      }
      if (maxSim > maxSimilarity) {
        dropped.push({ id: cand.id, reason: `similarity ${maxSim.toFixed(3)} > ${maxSimilarity}` });
        continue;
      }
      keep.push(cand);
      const value = lambda * cand.score - (1 - lambda) * maxSim;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = keep.length - 1;
      }
    }
    if (bestIndex === -1) {
      pool = [];
      break;
    }
    picked.push(keep[bestIndex]);
    pool = keep.filter((_, i) => i !== bestIndex);
  }
  return { picked, dropped };
}

/* ---------------- 纯逻辑：calibration 裁决 ---------------- */

export function calibrationVerdict({
  hits,
  aim = 50,
  pessimisticGpuHours,
  budgetGpuHours = 120,
  pessimisticHoursPerHit,
  iptmTarget = 0.7,
  iptmHitRate,
}) {
  const nums = { hits, aim, pessimisticGpuHours, budgetGpuHours };
  for (const [k, v] of Object.entries(nums)) {
    if (!Number.isFinite(v) || v < 0) throw new RangeError(`${k} must be a finite non-negative number`);
  }
  if (hits === 0) return { verdict: 'STOP', aim: 0, iptmTarget };
  const perHit = Number.isFinite(pessimisticHoursPerHit) && pessimisticHoursPerHit > 0
    ? pessimisticHoursPerHit
    : pessimisticGpuHours / hits;
  const affordableHits = Math.floor(budgetGpuHours / perHit);
  const fitsBudget = pessimisticGpuHours <= budgetGpuHours;
  const withinPartial = pessimisticGpuHours <= budgetGpuHours * 1.5;
  const minViable = Math.ceil(aim / 10);
  let nextIptmTarget = iptmTarget;
  if (Number.isFinite(iptmHitRate) && iptmHitRate > 0.5) {
    nextIptmTarget = Math.max(iptmTarget, 0.85);
  }
  if (hits >= 5 && fitsBudget) {
    return { verdict: 'SCALE_UP', aim, affordableHits, iptmTarget: nextIptmTarget };
  }
  if (hits >= 5 && withinPartial && affordableHits >= minViable) {
    return { verdict: 'SCALE_UP_PARTIAL', aim: Math.min(aim, affordableHits), affordableHits, iptmTarget: nextIptmTarget };
  }
  if (hits < 5 || affordableHits < minViable) {
    return { verdict: 'ITERATE', aim: 0, affordableHits, iptmTarget: nextIptmTarget };
  }
  return { verdict: 'STOP', aim: 0, affordableHits, iptmTarget: nextIptmTarget };
}

/* ---------------- 纯逻辑：交叉验证汇总 ---------------- */

export function crossValidate(designs, models, gates = DEFAULT_GATES) {
  if (!Array.isArray(designs)) throw new TypeError('designs must be an array');
  if (!Array.isArray(models) || models.length === 0) throw new TypeError('models must be a non-empty array');
  const perDesign = designs.map((d) => {
    const results = {};
    let allPass = true;
    for (const model of models) {
      const metrics = d && d.byModel ? d.byModel[model] : undefined;
      if (!metrics) {
        results[model] = { pass: false, failures: ['missing metrics'] };
        allPass = false;
        continue;
      }
      const r = evaluateDesignGates(metrics, gates);
      results[model] = r;
      if (!r.pass) allPass = false;
    }
    return { id: d && d.id, allPass, results };
  });
  const consistent = perDesign.filter((d) => d.allPass).length;
  return { perDesign, consistent, total: perDesign.length };
}

/* ---------------- 工具分派：模型可驱动的确定性评价算子 ---------------- */

const numberArg = (args, key) => {
  const value = args[key];
  if (!Number.isFinite(value)) throw new Error(`lpt_evaluate(${args.kind}): "${key}" must be a finite number`);
  return value;
};

const objectArg = (args, key) => {
  const value = args[key];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`lpt_evaluate(${args.kind}): "${key}" must be an object`);
  }
  return value;
};

const arrayArg = (args, key) => {
  const value = args[key];
  if (!Array.isArray(value)) throw new Error(`lpt_evaluate(${args.kind}): "${key}" must be an array`);
  return value;
};

/**
 * Run one deterministic evaluation step and return its canonical JSON value.
 * Throws for an unknown kind or unusable arguments; the host materialises that throw as an
 * isError tool result so the model can correct itself instead of the run crashing.
 * @param {unknown} args - flat {kind, ...} tool arguments.
 * @param {{recordValidation?: Function, recordGate?: Function}} [telemetry] - live counters owner.
 */
export function evaluateRequest(args, telemetry = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('lpt_evaluate requires a flat argument object with a "kind" field');
  }
  const kind = args.kind;
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new Error(`lpt_evaluate requires a string "kind"; supported kinds: ${SUPPORTED_KINDS.join(', ')}`);
  }
  switch (kind) {
    case 'fingerprint': {
      const fingerprint = objectArg(args, 'fingerprint');
      const result = validateFingerprint(fingerprint);
      if (typeof telemetry.recordValidation === 'function') telemetry.recordValidation(result);
      return {
        ok: result.ok,
        errors: result.errors,
        correction: buildCorrectionPrompt(result.errors),
      };
    }
    case 'patch': {
      const rating = classifyPatch({
        hydrophobicFraction: numberArg(args, 'hydrophobicFraction'),
        spreadAngstrom: numberArg(args, 'spreadAngstrom'),
        residueCount: numberArg(args, 'residueCount'),
      });
      return { rating };
    }
    case 'hotspot': {
      const epsilonKcalPerMol = numberArg(args, 'epsilonKcalPerMol');
      const threshold = args.threshold === undefined ? -2.0 : numberArg(args, 'threshold');
      return {
        candidate: isHotspotCandidate(epsilonKcalPerMol, threshold),
        epsilonKcalPerMol,
        threshold,
      };
    }
    case 'gates': {
      const design = objectArg(args, 'design');
      const result = evaluateDesignGates(design);
      if (typeof telemetry.recordGate === 'function') telemetry.recordGate(result);
      return { pass: result.pass, failures: result.failures };
    }
    case 'score': {
      const design = objectArg(args, 'design');
      return { score: compositeScore(design) };
    }
    case 'diversity': {
      const candidates = arrayArg(args, 'candidates');
      const options = {};
      if (args.lambda !== undefined) options.lambda = numberArg(args, 'lambda');
      if (args.maxSimilarity !== undefined) options.maxSimilarity = numberArg(args, 'maxSimilarity');
      const { picked, dropped } = mmrSelect(candidates, options);
      return {
        picked: picked.map((c) => ({ id: c.id, sequence: c.sequence, score: c.score })),
        dropped,
        lambda: options.lambda ?? 0.5,
        maxSimilarity: options.maxSimilarity ?? 0.7,
      };
    }
    case 'calibration': {
      const input = { hits: numberArg(args, 'hits') };
      input.pessimisticGpuHours = numberArg(args, 'pessimisticGpuHours');
      if (args.aim !== undefined) input.aim = numberArg(args, 'aim');
      if (args.budgetGpuHours !== undefined) input.budgetGpuHours = numberArg(args, 'budgetGpuHours');
      if (args.pessimisticHoursPerHit !== undefined) input.pessimisticHoursPerHit = numberArg(args, 'pessimisticHoursPerHit');
      if (args.iptmTarget !== undefined) input.iptmTarget = numberArg(args, 'iptmTarget');
      if (args.iptmHitRate !== undefined) input.iptmHitRate = numberArg(args, 'iptmHitRate');
      return calibrationVerdict(input);
    }
    case 'cross_validation': {
      const designs = arrayArg(args, 'designs');
      const models = arrayArg(args, 'models');
      if (models.some((m) => typeof m !== 'string' || m.length === 0)) {
        throw new Error('lpt_evaluate(cross_validation): "models" must be non-empty strings');
      }
      return crossValidate(designs, models);
    }
    default:
      throw new Error(`unknown kind "${kind}"; supported kinds: ${SUPPORTED_KINDS.join(', ')}`);
  }
}

const TOOL_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    kind: {
      type: 'string',
      enum: [...SUPPORTED_KINDS],
      description: 'Which deterministic LPT evaluation mechanism to run.',
    },
    fingerprint: { type: 'object', additionalProperties: true, description: 'Curated literature fingerprint for kind=fingerprint.' },
    hydrophobicFraction: { type: 'number', description: 'Patch hydrophobic/aromatic residue share (kind=patch).' },
    spreadAngstrom: { type: 'number', description: 'Patch C-alpha spatial spread in Angstrom (kind=patch).' },
    residueCount: { type: 'number', description: 'Number of patch residues (kind=patch).' },
    epsilonKcalPerMol: { type: 'number', description: 'Estimated per-residue binding contribution for kind=hotspot.' },
    design: { type: 'object', additionalProperties: true, description: 'Design metrics for kind=gates or kind=score.' },
    candidates: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Ranked sequences for kind=diversity.' },
    lambda: { type: 'number', description: 'MMR lambda (default 0.5).' },
    maxSimilarity: { type: 'number', description: 'MMR drop threshold (default 0.7, drop only above).' },
    hits: { type: 'number', description: 'Calibration hit count (kind=calibration).' },
    pessimisticGpuHours: { type: 'number', description: 'Pessimistic GPU hours of the calibration run.' },
    budgetGpuHours: { type: 'number', description: 'GPU-hour budget (default 120).' },
    aim: { type: 'number', description: 'Production aim (default 50).' },
    pessimisticHoursPerHit: { type: 'number', description: 'Optional measured hours per hit.' },
    iptmTarget: { type: 'number', description: 'Current iPTM success target (default 0.7).' },
    iptmHitRate: { type: 'number', description: 'Observed iPTM hit rate; >0.5 raises the target.' },
    models: { type: 'array', items: { type: 'string' }, description: 'Folding models for kind=cross_validation.' },
    designs: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Per-design per-model metrics for cross_validation.' },
  },
  required: ['kind'],
});

function buildToolDefinition(telemetry) {
  return {
    name: TOOL_NAME,
    description: [
      'Run one deterministic LPT evaluation mechanism and return its JSON verdict.',
      'kind=fingerprint validates a curated fingerprint and returns ok/errors/correction (feed correction back to yourself).',
      'kind=patch grades a surface patch (Excellent/Good/marginal/poor).',
      'kind=hotspot tests the strict epsilon < -2.0 kcal/mol hotspot cutoff.',
      'kind=gates evaluates the hard design gates and lists every failure.',
      'kind=score computes compositeZ + iptm + ipsae.',
      'kind=diversity runs MMR lambda=0.5 sequence re-ranking and drops similarity > 0.7.',
      'kind=calibration returns SCALE_UP / SCALE_UP_PARTIAL / ITERATE / STOP with aim and iPTM target.',
      'kind=cross_validation summarises per-model gate consistency.',
    ].join(' '),
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => evaluateRequest(args, telemetry),
  };
}

/* ---------------- 插件装配 ---------------- */

export function apply(ctx, config = {}) {
  const state = {
    sessions: new Map(),
    toolCalls: 0,
    toolFailures: 0,
    repeatedCalls: 0,
    validationFailures: 0,
    gateEvaluations: 0,
    gatePasses: 0,
  };

  const sessionRecord = (sessionId) => {
    let record = state.sessions.get(sessionId);
    if (!record) {
      record = { events: 0, lastSignature: null, streak: 0 };
      state.sessions.set(sessionId, record);
    }
    return record;
  };

  const service = {
    snapshot() {
      return {
        toolCalls: state.toolCalls,
        toolFailures: state.toolFailures,
        repeatedCalls: state.repeatedCalls,
        validationFailures: state.validationFailures,
        gateEvaluations: state.gateEvaluations,
        gatePasses: state.gatePasses,
        sessions: state.sessions.size,
      };
    },
    recordValidation(result) {
      if (!result || result.ok !== true) state.validationFailures += 1;
      return result;
    },
    recordGate(result) {
      state.gateEvaluations += 1;
      if (result && result.pass) state.gatePasses += 1;
      return result;
    },
    summary() {
      const s = service.snapshot();
      const passRate = `${s.gatePasses}/${s.gateEvaluations}`;
      return [
        `tool calls: ${s.toolCalls}`,
        `tool failures: ${s.toolFailures}`,
        `repeated calls: ${s.repeatedCalls}`,
        `validation failures: ${s.validationFailures}`,
        `gate pass rate: ${passRate}`,
      ].join('; ');
    },
  };

  ctx.provide(`${PREFIX}Service`, service);

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const sessionId = String((session && (session.id ?? session.sessionId)) ?? 'unknown');
    const record = sessionRecord(sessionId);
    record.events += 1;
    const data = event.data && typeof event.data === 'object' ? event.data : {};

    if (event.type === 'tool/call') {
      state.toolCalls += 1;
      const rawArguments = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? null);
      const signature = `${String(data.name ?? '')}\u0000${rawArguments}`;
      if (signature === record.lastSignature) {
        record.streak += 1;
        if (record.streak >= 2) state.repeatedCalls += 1;
      } else {
        record.lastSignature = signature;
        record.streak = 1;
      }
    } else if (event.type === 'tool/result') {
      if (data.message && data.message.isError === true) state.toolFailures += 1;
    }
  });

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register(buildToolDefinition(service));
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => `[${PREFIX}] evaluation feedback: ${service.summary()}`,
    });
  }

  return service;
}

export const TOOL = TOOL_NAME;