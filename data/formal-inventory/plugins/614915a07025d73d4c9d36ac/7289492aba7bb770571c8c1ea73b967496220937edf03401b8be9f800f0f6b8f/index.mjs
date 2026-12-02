// LOCKED: false
// LOCKED: false
// AMDagent-inspired longitudinal decision-support orchestrator (orchestration role)
// Deterministic, self-contained, Node built-ins only. No network, no subprocess, no env.
// Adapted from: Chen et al., npj Digit. Med., "A multimodal tool-augmented agent for
// evidence-based clinical decision support in longitudinal AMD follow-up".
// This implements ONLY the orchestration mechanism (plan -> schema-validated tool calls ->
// evidence integration -> option enumeration -> per-option evaluation -> programmatic
// aggregation with conservative fallback). It does NOT reproduce the paper's clinical
// performance, its GPT-4o backbone, MedSAM segmentation, FAISS/Neo4j retrieval, or any
// AMD-specific diagnostic accuracy claim. The imaging/guideline "tools" are deterministic
// stubs over caller-supplied quantitative measurements; they perform no image analysis.
//
// Repair notes (vs. the previous failed version):
//  1. The mechanism is exposed through the real DSH tool registry: the model-visible entry
//     `amd-orchestrator.analyze` plus the concrete plan tools oct-analysis / octa-analysis /
//     fundus-analysis / guideline-retrieval are registered on `ctx.tools`.
//  2. Tool outputs are driven by the case's own measurements. The plan step arguments carry
//     the per-visit measurements, and a tool throws when the measurement it needs is absent,
//     so a missing measurement is recorded as a failure instead of silently becoming 0.
//     The install-time `octData` / `octaData` / `guidelinePassages` config path that produced
//     constant zeros for every case is gone.
//  3. `amd-orchestrator.analyze` really dispatches every planned step through
//     `ctx.tools.execute`, so the audit log reflects actual DSH tool execution.

const PREFIX = 'amd-orchestrator';
const SERVICE_KEY = `${PREFIX}.service`;
const ANALYZE_TOOL = `${PREFIX}.analyze`;

const OCT_TOOL = 'oct-analysis';
const OCTA_TOOL = 'octa-analysis';
const FUNDUS_TOOL = 'fundus-analysis';
const GUIDELINE_TOOL = 'guideline-retrieval';

const GUIDELINE_QUERY = 'treat-and-extend anti-VEGF interval planning';

// Short guideline excerpts. Kept brief so one analysis result stays well inside the
// tool-result retention budget (see the size guard in tests.mjs).
const GUIDELINE_PASSAGES = [
  'Treat-and-extend: adjust the anti-VEGF interval by ±2 weeks according to disease activity.',
  'Persistent or recurrent intraretinal/subretinal fluid argues against interval extension.',
  'Discordant multimodal findings should trigger repeat imaging before changing therapy.',
];

export const name = PREFIX;
export const inject = ['tools', 'systemPrompt'];

// ---------------------------------------------------------------------------
// Pure logic: schema validation
// ---------------------------------------------------------------------------

const TYPES = new Set(['string', 'number', 'boolean', 'object', 'array']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate a tool schema descriptor.
 * schema = { name, description?, input: {field: type}, required?: string[] }
 * Returns { ok: true } or { ok: false, errors: string[] }.
 */
export function validateToolSchema(schema) {
  const errors = [];
  if (!isPlainObject(schema)) return { ok: false, errors: ['schema must be an object'] };
  if (typeof schema.name !== 'string' || schema.name.trim() === '') {
    errors.push('schema.name must be a non-empty string');
  }
  if (!isPlainObject(schema.input)) {
    errors.push('schema.input must be an object mapping field -> type');
  } else {
    for (const [field, type] of Object.entries(schema.input)) {
      if (!TYPES.has(type)) errors.push(`schema.input.${field} has unsupported type: ${String(type)}`);
    }
  }
  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required)) {
      errors.push('schema.required must be an array when present');
    } else if (isPlainObject(schema.input)) {
      for (const r of schema.required) {
        if (!(r in schema.input)) errors.push(`schema.required references unknown field: ${String(r)}`);
      }
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

function typeMatches(value, type) {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return false;
  }
}

/**
 * Validate tool arguments against a schema. Unknown fields are rejected so a plan
 * step can never smuggle an unmodelled measurement into a tool.
 * Returns { ok: true, value } or { ok: false, errors }.
 */
export function validateToolArgs(schema, args) {
  const schemaCheck = validateToolSchema(schema);
  if (!schemaCheck.ok) return { ok: false, errors: schemaCheck.errors };
  if (!isPlainObject(args)) return { ok: false, errors: ['args must be an object'] };
  const errors = [];
  const required = new Set(schema.required || []);
  for (const field of required) {
    if (!(field in args)) errors.push(`missing required field: ${field}`);
  }
  for (const [field, value] of Object.entries(args)) {
    const type = schema.input[field];
    if (type === undefined) {
      errors.push(`unknown field: ${field}`);
      continue;
    }
    if (!typeMatches(value, type)) errors.push(`field ${field} expected ${type}`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: args };
}

// ---------------------------------------------------------------------------
// Pure logic: tool registry
// ---------------------------------------------------------------------------

/**
 * Create a tool registry. Tools are { schema, run } where run(args) returns a value.
 * The registry records every invocation with status ok|invalid|error|missing.
 */
export function createToolRegistry() {
  const tools = new Map();
  const log = [];

  function register(tool) {
    if (!isPlainObject(tool) || !isPlainObject(tool.schema)) {
      throw new Error('tool must have a schema object');
    }
    const check = validateToolSchema(tool.schema);
    if (!check.ok) throw new Error(`invalid tool schema: ${check.errors.join('; ')}`);
    if (typeof tool.run !== 'function') throw new Error('tool.run must be a function');
    if (tools.has(tool.schema.name)) throw new Error(`duplicate tool: ${tool.schema.name}`);
    tools.set(tool.schema.name, tool);
    return tool.schema.name;
  }

  function has(name) {
    return tools.has(name);
  }

  function list() {
    return [...tools.keys()];
  }

  function getSchema(name) {
    const tool = tools.get(name);
    return tool ? tool.schema : undefined;
  }

  function invoke(name, args) {
    const entry = { tool: name, args, status: 'ok', error: null, result: undefined };
    const tool = tools.get(name);
    if (!tool) {
      entry.status = 'missing';
      entry.error = `tool not registered: ${name}`;
      log.push(entry);
      return entry;
    }
    const check = validateToolArgs(tool.schema, args);
    if (!check.ok) {
      entry.status = 'invalid';
      entry.error = check.errors.join('; ');
      log.push(entry);
      return entry;
    }
    try {
      entry.result = tool.run(args);
    } catch (err) {
      entry.status = 'error';
      entry.error = err && err.message ? err.message : String(err);
    }
    log.push(entry);
    return entry;
  }

  function getLog() {
    return log.map((e) => ({ ...e }));
  }

  function reset() {
    log.length = 0;
  }

  return { register, has, list, getSchema, invoke, getLog, reset };
}

// ---------------------------------------------------------------------------
// Pure logic: case context parsing
// ---------------------------------------------------------------------------

const NUMERIC_VISIT_FIELDS = ['bcva', 'centralSubfieldThickness', 'fluid', 'cnvFlow', 'lesionArea'];
const BOOLEAN_VISIT_FIELDS = ['hemorrhage'];

/**
 * Parse a longitudinal case context into a structured clinical state.
 * context = {
 *   caseId?: string,
 *   visits?: [{ visitId, date?, bcva?, centralSubfieldThickness?, fluid?, cnvFlow?,
 *               lesionArea?, hemorrhage?, notes? }],
 *   treatmentHistory?: [{ date?, agent?, intervalWeeks? }],
 *   modalityAvailability?: { oct?: bool, octa?: bool, fundus?: bool }
 * }
 * The quantitative fields are the measurements the plan tools consume; a visit without
 * them stays measurement-free instead of defaulting to zero.
 * Returns { ok, state } or { ok:false, errors }.
 */
export function parseCaseContext(context) {
  const errors = [];
  if (!isPlainObject(context)) return { ok: false, errors: ['context must be an object'] };
  if (!Array.isArray(context.visits) || context.visits.length === 0) {
    errors.push('context.visits must be a non-empty array');
  }
  const visits = [];
  if (Array.isArray(context.visits)) {
    context.visits.forEach((v, i) => {
      if (!isPlainObject(v)) {
        errors.push(`visits[${i}] must be an object`);
        return;
      }
      if (typeof v.visitId !== 'string' || v.visitId === '') {
        errors.push(`visits[${i}].visitId must be a non-empty string`);
        return;
      }
      const parsed = { visitId: v.visitId };
      if (v.date !== undefined) {
        if (typeof v.date !== 'string') errors.push(`visits[${i}].date must be a string`);
        else parsed.date = v.date;
      }
      for (const numField of NUMERIC_VISIT_FIELDS) {
        if (v[numField] !== undefined) {
          if (typeof v[numField] !== 'number' || !Number.isFinite(v[numField])) {
            errors.push(`visits[${i}].${numField} must be a finite number`);
          } else {
            parsed[numField] = v[numField];
          }
        }
      }
      for (const boolField of BOOLEAN_VISIT_FIELDS) {
        if (v[boolField] !== undefined) {
          if (typeof v[boolField] !== 'boolean') errors.push(`visits[${i}].${boolField} must be boolean`);
          else parsed[boolField] = v[boolField];
        }
      }
      if (v.notes !== undefined) {
        if (typeof v.notes !== 'string') errors.push(`visits[${i}].notes must be a string`);
        else parsed.notes = v.notes;
      }
      visits.push(parsed);
    });
  }
  const treatmentHistory = [];
  if (context.treatmentHistory !== undefined) {
    if (!Array.isArray(context.treatmentHistory)) {
      errors.push('context.treatmentHistory must be an array when present');
    } else {
      context.treatmentHistory.forEach((t, i) => {
        if (!isPlainObject(t)) {
          errors.push(`treatmentHistory[${i}] must be an object`);
          return;
        }
        const rec = {};
        if (t.date !== undefined) {
          if (typeof t.date !== 'string') errors.push(`treatmentHistory[${i}].date must be a string`);
          else rec.date = t.date;
        }
        if (t.agent !== undefined) {
          if (typeof t.agent !== 'string') errors.push(`treatmentHistory[${i}].agent must be a string`);
          else rec.agent = t.agent;
        }
        if (t.intervalWeeks !== undefined) {
          if (typeof t.intervalWeeks !== 'number' || !Number.isFinite(t.intervalWeeks)) {
            errors.push(`treatmentHistory[${i}].intervalWeeks must be a finite number`);
          } else {
            rec.intervalWeeks = t.intervalWeeks;
          }
        }
        treatmentHistory.push(rec);
      });
    }
  }
  const modalityAvailability = { oct: false, octa: false, fundus: false };
  if (context.modalityAvailability !== undefined) {
    if (!isPlainObject(context.modalityAvailability)) {
      errors.push('context.modalityAvailability must be an object when present');
    } else {
      for (const k of ['oct', 'octa', 'fundus']) {
        const val = context.modalityAvailability[k];
        if (val !== undefined) {
          if (typeof val !== 'boolean') errors.push(`modalityAvailability.${k} must be boolean`);
          else modalityAvailability[k] = val;
        }
      }
    }
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    state: {
      caseId: typeof context.caseId === 'string' ? context.caseId : null,
      visits,
      treatmentHistory,
      modalityAvailability,
    },
  };
}

// ---------------------------------------------------------------------------
// Pure logic: measurement-driven tool arguments
// ---------------------------------------------------------------------------

/**
 * Which visit measurements each plan tool consumes. A tool receives only the fields the
 * case actually carries; the receiving tool fails when the fields it needs are missing.
 */
const MEASUREMENT_FIELDS = {
  [OCT_TOOL]: ['fluid', 'centralSubfieldThickness'],
  [OCTA_TOOL]: ['cnvFlow', 'lesionArea'],
  [FUNDUS_TOOL]: ['hemorrhage'],
};

/** Build the args object for one instrument on one visit from that visit's measurements. */
export function measurementArgs(toolName, visit) {
  if (!isPlainObject(visit) || typeof visit.visitId !== 'string') {
    throw new Error('measurementArgs requires a parsed visit with visitId');
  }
  const args = { visitId: visit.visitId };
  for (const field of MEASUREMENT_FIELDS[toolName] || []) {
    if (visit[field] !== undefined) args[field] = visit[field];
  }
  return args;
}

// ---------------------------------------------------------------------------
// Pure logic: planning
// ---------------------------------------------------------------------------

/**
 * Plan analysis steps from a structured clinical state.
 * Returns an ordered array of step descriptors { id, tool, args, reason }.
 * The args carry the visit's own measurements, so the same case always plans the same
 * calls and a different case plans measurably different calls.
 * Deterministic: same state -> same plan.
 */
export function planSteps(state) {
  if (!isPlainObject(state) || !Array.isArray(state.visits) || state.visits.length === 0) {
    throw new Error('planSteps requires a state with at least one visit');
  }
  const steps = [];
  const avail = state.modalityAvailability || {};
  const visits = state.visits;
  const baselineIndex = 0;
  const followupIndex = visits.length - 1;

  const pushVisitStep = (tool, visit, index, id, reason) => {
    steps.push({ id, tool, args: measurementArgs(tool, visit), reason });
  };

  if (avail.oct) {
    pushVisitStep(OCT_TOOL, visits[baselineIndex], baselineIndex, 'oct-baseline',
      'OCT available: quantify baseline exudative biomarkers');
    if (followupIndex !== baselineIndex) {
      pushVisitStep(OCT_TOOL, visits[followupIndex], followupIndex, 'oct-followup',
        'OCT available: quantify follow-up exudative biomarkers for longitudinal comparison');
    }
  }
  if (avail.octa) {
    pushVisitStep(OCTA_TOOL, visits[baselineIndex], baselineIndex, 'octa-baseline',
      'OCTA available: characterize baseline CNV flow and lesion area');
    if (followupIndex !== baselineIndex) {
      pushVisitStep(OCTA_TOOL, visits[followupIndex], followupIndex, 'octa-followup',
        'OCTA available: characterize follow-up CNV flow and lesion area');
    }
  }
  if (avail.fundus) {
    pushVisitStep(FUNDUS_TOOL, visits[followupIndex], followupIndex, 'fundus-followup',
      'Fundus photography available: lesion/hemorrhage context');
  }
  steps.push({
    id: 'guideline-retrieval',
    tool: GUIDELINE_TOOL,
    args: { query: GUIDELINE_QUERY },
    reason: 'Retrieve guideline evidence for interval planning',
  });
  return steps;
}

// ---------------------------------------------------------------------------
// Pure logic: evidence integration
// ---------------------------------------------------------------------------

/**
 * Integrate tool invocation log into a structured clinical state with evidence tags.
 * A step whose tool failed is recorded as missing evidence, never as a zero measurement.
 * Returns { findings: [...], conflicts: [...], missing: [...] }.
 */
export function integrateEvidence(state, toolLog) {
  if (!isPlainObject(state)) throw new Error('integrateEvidence requires state');
  if (!Array.isArray(toolLog)) throw new Error('integrateEvidence requires toolLog array');
  const findings = [];
  const missing = [];
  const conflicts = [];

  const byVisit = new Map();
  for (const entry of toolLog) {
    if (entry.status !== 'ok') {
      missing.push({ tool: entry.tool, visitId: (entry.args && entry.args.visitId) || null, status: entry.status, error: entry.error });
      continue;
    }
    const res = entry.result;
    if (!isPlainObject(res)) continue;
    const visitId = res.visitId;
    if (typeof visitId === 'string') {
      if (!byVisit.has(visitId)) byVisit.set(visitId, []);
      byVisit.get(visitId).push({ tool: entry.tool, result: res });
    }
    findings.push({
      tool: entry.tool,
      visitId: visitId ?? null,
      source: 'tool',
      values: res,
    });
  }

  // Detect conflicts: OCT fluid present but OCTA cnvFlow absent, or vice versa.
  for (const [visitId, entries] of byVisit.entries()) {
    const oct = entries.find((e) => e.tool === OCT_TOOL);
    const octa = entries.find((e) => e.tool === OCTA_TOOL);
    if (oct && octa) {
      const fluid = oct.result.fluid;
      const flow = octa.result.cnvFlow;
      if (typeof fluid === 'number' && typeof flow === 'number') {
        if (fluid > 0 && flow === 0) {
          conflicts.push({ visitId, kind: 'oct-fluid-without-octa-flow', fluid, flow });
        } else if (fluid === 0 && flow > 0) {
          conflicts.push({ visitId, kind: 'octa-flow-without-oct-fluid', fluid, flow });
        }
      }
    }
  }

  return { findings, conflicts, missing };
}

// ---------------------------------------------------------------------------
// Pure logic: option enumeration
// ---------------------------------------------------------------------------

const OPTION_TEMPLATES = [
  { id: 'continue-monitor', label: 'Continue current regimen with close monitoring', conservative: false },
  { id: 'shorten-interval', label: 'Shorten anti-VEGF treatment interval', conservative: false },
  { id: 'extend-interval', label: 'Extend anti-VEGF treatment interval', conservative: false },
  { id: 'switch-agent', label: 'Switch anti-VEGF agent under suspected suboptimal response', conservative: false },
  { id: 'repeat-imaging', label: 'Repeat imaging at short interval', conservative: true },
  { id: 'expert-review', label: 'Refer for expert review', conservative: true },
];

/**
 * Enumerate candidate management options from a structured clinical state.
 * Returns array of { id, label, conservative, indications }.
 */
export function enumerateOptions(state, integrated) {
  if (!isPlainObject(state)) throw new Error('enumerateOptions requires state');
  const conflicts = integrated && Array.isArray(integrated.conflicts) ? integrated.conflicts : [];
  const missing = integrated && Array.isArray(integrated.missing) ? integrated.missing : [];
  const options = OPTION_TEMPLATES.map((t) => ({ ...t, indications: [] }));

  const hasTreatment = Array.isArray(state.treatmentHistory) && state.treatmentHistory.length > 0;
  for (const opt of options) {
    if (opt.id === 'continue-monitor' && hasTreatment) opt.indications.push('prior anti-VEGF treatment');
    if (opt.id === 'shorten-interval' && hasTreatment) opt.indications.push('suspected persistent activity');
    if (opt.id === 'extend-interval' && hasTreatment) opt.indications.push('stable disease');
    if (opt.id === 'switch-agent' && hasTreatment) opt.indications.push('suspected suboptimal response');
    if (opt.id === 'repeat-imaging' && (conflicts.length > 0 || missing.length > 0)) {
      opt.indications.push('conflicting or missing evidence');
    }
    if (opt.id === 'expert-review' && conflicts.length > 0) opt.indications.push('multimodal discordance');
  }
  return options;
}

// ---------------------------------------------------------------------------
// Pure logic: per-option evaluation
// ---------------------------------------------------------------------------

const VERDICTS = new Set(['support', 'conditional', 'not_supported', 'insufficient']);

/**
 * Evaluate a single option against integrated evidence.
 * Returns { optionId, verdict, rationale, criteria, safety, citations }.
 * Deterministic rule-based evaluation (no model call).
 */
export function evaluateOption(option, state, integrated) {
  if (!isPlainObject(option) || typeof option.id !== 'string') {
    throw new Error('evaluateOption requires an option with id');
  }
  const conflicts = integrated && Array.isArray(integrated.conflicts) ? integrated.conflicts : [];
  const missing = integrated && Array.isArray(integrated.missing) ? integrated.missing : [];
  const findings = integrated && Array.isArray(integrated.findings) ? integrated.findings : [];

  const octFindings = findings.filter((f) => f.tool === OCT_TOOL);
  const fluidValues = octFindings
    .map((f) => (isPlainObject(f.values) ? f.values.fluid : undefined))
    .filter((v) => typeof v === 'number');
  const anyFluid = fluidValues.some((v) => v > 0);
  const allNoFluid = fluidValues.length > 0 && fluidValues.every((v) => v === 0);

  // Citations point at the retrieved guideline passages by index; the passage text itself is
  // carried once in `integrated.findings` so a whole analysis result stays inside the
  // tool-result retention budget instead of repeating every passage in all six evaluations.
  const citations = [];
  for (const f of findings) {
    if (f.tool === GUIDELINE_TOOL && isPlainObject(f.values) && Array.isArray(f.values.passages)) {
      f.values.passages.forEach((_passage, index) => citations.push({ source: 'guideline', passage: index }));
    }
  }

  let verdict = 'insufficient';
  let rationale = '';
  const criteria = [];
  const safety = [];

  if (conflicts.length > 0) {
    verdict = 'insufficient';
    rationale = 'Multimodal signals conflict; cannot confirm activity status.';
    criteria.push('discordant OCT/OCTA');
    safety.push('prefer conservative action');
  } else if (missing.length > 0 && fluidValues.length === 0) {
    verdict = 'insufficient';
    rationale = 'Required imaging evidence missing.';
    criteria.push('missing imaging');
    safety.push('prefer conservative action');
  } else if (option.id === 'continue-monitor') {
    if (allNoFluid) {
      verdict = 'support';
      rationale = 'No exudation on OCT; continuation with monitoring is reasonable.';
      criteria.push('no fluid');
    } else if (anyFluid) {
      verdict = 'conditional';
      rationale = 'Residual fluid present; continuation possible but monitoring required.';
      criteria.push('residual fluid');
    }
  } else if (option.id === 'shorten-interval') {
    if (anyFluid) {
      verdict = 'support';
      rationale = 'Persistent exudation supports interval shortening.';
      criteria.push('persistent fluid');
    } else if (allNoFluid) {
      verdict = 'not_supported';
      rationale = 'No exudation; shortening not indicated.';
      criteria.push('no fluid');
    }
  } else if (option.id === 'extend-interval') {
    if (allNoFluid) {
      verdict = 'support';
      rationale = 'Sustained absence of fluid supports extension.';
      criteria.push('no fluid');
    } else if (anyFluid) {
      verdict = 'not_supported';
      rationale = 'Active exudation; extension not indicated.';
      criteria.push('active fluid');
    }
  } else if (option.id === 'switch-agent') {
    verdict = 'conditional';
    rationale = 'Switching requires documented suboptimal response; evidence limited.';
    criteria.push('suboptimal response');
    safety.push('requires clinician confirmation');
  } else if (option.id === 'repeat-imaging') {
    if (conflicts.length > 0 || missing.length > 0) {
      verdict = 'support';
      rationale = 'Conflicting or missing evidence warrants repeat imaging.';
      criteria.push('uncertain evidence');
    } else {
      verdict = 'conditional';
      rationale = 'Evidence adequate; repeat imaging optional.';
    }
  } else if (option.id === 'expert-review') {
    if (conflicts.length > 0) {
      verdict = 'support';
      rationale = 'Multimodal discordance warrants expert review.';
      criteria.push('discordance');
    } else {
      verdict = 'conditional';
      rationale = 'Expert review available if clinician deems necessary.';
    }
  }

  if (!VERDICTS.has(verdict)) verdict = 'insufficient';
  return { optionId: option.id, verdict, rationale, criteria, safety, citations };
}

// ---------------------------------------------------------------------------
// Pure logic: programmatic aggregation
// ---------------------------------------------------------------------------

const VERDICT_RANK = { support: 3, conditional: 2, insufficient: 1, not_supported: 0 };

/**
 * Aggregate option evaluations into a final recommendation.
 * Rules:
 *  - If any conflict or missing evidence -> conservative options preferred.
 *  - Otherwise pick highest-ranked option; tie -> conservative, then stable id order.
 * Returns { recommendation, recommendationLabel, verdict, confidence, rationale,
 *           conservativeFallback, options }.
 */
export function aggregateRecommendation(options, evaluations, integrated) {
  if (!Array.isArray(options)) throw new Error('aggregateRecommendation requires options array');
  if (!Array.isArray(evaluations)) throw new Error('aggregateRecommendation requires evaluations array');
  const conflicts = integrated && Array.isArray(integrated.conflicts) ? integrated.conflicts : [];
  const missing = integrated && Array.isArray(integrated.missing) ? integrated.missing : [];

  const evalById = new Map();
  for (const e of evaluations) {
    if (isPlainObject(e) && typeof e.optionId === 'string') evalById.set(e.optionId, e);
  }

  const scored = options.map((opt) => {
    const ev = evalById.get(opt.id);
    const rank = ev ? (VERDICT_RANK[ev.verdict] ?? 0) : 0;
    return { option: opt, evaluation: ev || null, rank };
  });

  const uncertain = conflicts.length > 0 || missing.length > 0;
  let pool = scored;
  if (uncertain) {
    const conservative = scored.filter((s) => s.option.conservative);
    if (conservative.length > 0) pool = conservative;
  }

  pool = [...pool].sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (a.option.conservative !== b.option.conservative) return a.option.conservative ? -1 : 1;
    return a.option.id.localeCompare(b.option.id);
  });

  const best = pool[0];
  const confidence = best ? best.rank / 3 : 0;
  const conservativeFallback = uncertain && best ? best.option.conservative : false;

  return {
    recommendation: best ? best.option.id : null,
    recommendationLabel: best ? best.option.label : null,
    verdict: best && best.evaluation ? best.evaluation.verdict : 'insufficient',
    confidence,
    rationale: best && best.evaluation ? best.evaluation.rationale : 'No evaluable option.',
    conservativeFallback,
    options: scored.map((s) => ({
      id: s.option.id,
      label: s.option.label,
      conservative: s.option.conservative,
      verdict: s.evaluation ? s.evaluation.verdict : 'insufficient',
      rank: s.rank,
    })),
  };
}

// ---------------------------------------------------------------------------
// Measurement tools: deterministic implementations over caller-supplied measurements
// ---------------------------------------------------------------------------

function measurementError(tool, args, fields) {
  const visit = args && typeof args.visitId === 'string' ? args.visitId : '(unknown visit)';
  return new Error(`${tool}: no ${tool.replace('-analysis', '').toUpperCase()} measurement for visit ${visit}; supply ${fields.join(' and/or ')}`);
}

/** Registered tool specs: a private-handle schema (`input`) plus the shared DSH definition. */
export function createMeasurementSpecs() {
  return [
    {
      schema: {
        name: OCT_TOOL,
        description: 'Quantify OCT exudative biomarkers for one visit from supplied measurements',
        input: { visitId: 'string', fluid: 'number', centralSubfieldThickness: 'number' },
        required: ['visitId'],
      },
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['visitId'],
        properties: {
          visitId: { type: 'string', description: 'Visit identifier from the case context' },
          fluid: { type: 'number', description: 'Quantified intraretinal/subretinal fluid from OCT' },
          centralSubfieldThickness: { type: 'number', description: 'Central subfield thickness in micrometres' },
        },
      },
      outputSchema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          visitId: { type: 'string' },
          fluid: { type: 'number' },
          centralSubfieldThickness: { type: 'number' },
          exudation: { type: 'string' },
        },
      },
      run(args) {
        const hasFluid = typeof args.fluid === 'number';
        const hasThickness = typeof args.centralSubfieldThickness === 'number';
        if (!hasFluid && !hasThickness) throw measurementError(OCT_TOOL, args, ['fluid', 'centralSubfieldThickness']);
        const value = { visitId: args.visitId };
        if (hasFluid) value.fluid = args.fluid;
        if (hasThickness) value.centralSubfieldThickness = args.centralSubfieldThickness;
        value.exudation = hasFluid ? (args.fluid > 0 ? 'present' : 'absent') : 'unmeasured';
        return value;
      },
    },
    {
      schema: {
        name: OCTA_TOOL,
        description: 'Characterize CNV flow and lesion area for one visit from supplied measurements',
        input: { visitId: 'string', cnvFlow: 'number', lesionArea: 'number' },
        required: ['visitId'],
      },
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['visitId'],
        properties: {
          visitId: { type: 'string', description: 'Visit identifier from the case context' },
          cnvFlow: { type: 'number', description: 'Quantified CNV flow signal from OCTA' },
          lesionArea: { type: 'number', description: 'CNV lesion area in square millimetres' },
        },
      },
      outputSchema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          visitId: { type: 'string' },
          cnvFlow: { type: 'number' },
          lesionArea: { type: 'number' },
          flowStatus: { type: 'string' },
        },
      },
      run(args) {
        const hasFlow = typeof args.cnvFlow === 'number';
        const hasArea = typeof args.lesionArea === 'number';
        if (!hasFlow && !hasArea) throw measurementError(OCTA_TOOL, args, ['cnvFlow', 'lesionArea']);
        const value = { visitId: args.visitId };
        if (hasFlow) value.cnvFlow = args.cnvFlow;
        if (hasArea) value.lesionArea = args.lesionArea;
        value.flowStatus = hasFlow ? (args.cnvFlow > 0 ? 'detected' : 'not-detected') : 'unmeasured';
        return value;
      },
    },
    {
      schema: {
        name: FUNDUS_TOOL,
        description: 'Extract lesion/haemorrhage context from fundus photography for one visit',
        input: { visitId: 'string', hemorrhage: 'boolean', lesionArea: 'number' },
        required: ['visitId'],
      },
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['visitId'],
        properties: {
          visitId: { type: 'string', description: 'Visit identifier from the case context' },
          hemorrhage: { type: 'boolean', description: 'Whether haemorrhage was observed' },
          lesionArea: { type: 'number', description: 'Lesion area in square millimetres' },
        },
      },
      outputSchema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          visitId: { type: 'string' },
          hemorrhage: { type: 'boolean' },
          lesionArea: { type: 'number' },
        },
      },
      run(args) {
        const hasHemorrhage = typeof args.hemorrhage === 'boolean';
        const hasArea = typeof args.lesionArea === 'number';
        if (!hasHemorrhage && !hasArea) throw measurementError(FUNDUS_TOOL, args, ['hemorrhage', 'lesionArea']);
        const value = { visitId: args.visitId };
        if (hasHemorrhage) value.hemorrhage = args.hemorrhage;
        if (hasArea) value.lesionArea = args.lesionArea;
        return value;
      },
    },
    {
      schema: {
        name: GUIDELINE_TOOL,
        description: 'Retrieve guideline passages for an interval-planning query',
        input: { query: 'string' },
        required: ['query'],
      },
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'Guideline retrieval query' },
        },
      },
      outputSchema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          query: { type: 'string' },
          passages: { type: 'array', items: { type: 'string' } },
        },
      },
      run(args) {
        if (typeof args.query !== 'string' || args.query.trim() === '') {
          throw new Error(`${GUIDELINE_TOOL}: query must be a non-empty string`);
        }
        return { query: args.query, passages: GUIDELINE_PASSAGES.slice(0, 8) };
      },
    },
  ];
}

/** Registry populated with the deterministic measurement tools (shared by service and tools). */
export function createCaseRegistry() {
  const registry = createToolRegistry();
  for (const spec of createMeasurementSpecs()) {
    registry.register({ schema: spec.schema, run: spec.run });
  }
  return registry;
}

// ---------------------------------------------------------------------------
// Pure logic: full orchestration pipeline
// ---------------------------------------------------------------------------

function runPipeline(registry, context) {
  if (!registry || typeof registry.invoke !== 'function') {
    return { ok: false, errors: ['registry with invoke() required'] };
  }
  const parsed = parseCaseContext(context);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const state = parsed.state;

  const plan = planSteps(state);
  registry.reset();
  for (const step of plan) {
    registry.invoke(step.tool, step.args);
  }
  const toolLog = registry.getLog();
  const integrated = integrateEvidence(state, toolLog);
  const options = enumerateOptions(state, integrated);
  const evaluations = options.map((opt) => evaluateOption(opt, state, integrated));
  const recommendation = aggregateRecommendation(options, evaluations, integrated);

  return { ok: true, caseId: state.caseId, plan, toolLog, integrated, options, evaluations, recommendation };
}

/**
 * Run the full deterministic orchestration pipeline.
 * Accepts either `orchestrate(registry, context)` (explicit registry) or
 * `orchestrate(context)` (fresh measurement registry).
 * Returns { ok, plan, toolLog, integrated, options, evaluations, recommendation }
 * or { ok:false, errors }.
 */
export function orchestrate(registryOrContext, maybeContext) {
  const first = registryOrContext;
  if (isPlainObject(first) && typeof first.invoke === 'function') {
    return runPipeline(first, maybeContext);
  }
  return runPipeline(createCaseRegistry(), registryOrContext);
}

// ---------------------------------------------------------------------------
// DSH tools: renderer + nested dispatch
// ---------------------------------------------------------------------------

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }];
}

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (isPlainObject(block) && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Execute one planned step through the real DSH tool registry.
 * The plan arguments are re-validated by the tool itself; a rejection or throw becomes an
 * `error` log entry that the integration stage records as missing evidence.
 */
async function dispatchPlan(ctx, plan, exec) {
  const tools = ctx && ctx.tools;
  if (!tools || typeof tools.execute !== 'function') {
    return plan.map((step) => ({
      tool: step.tool,
      args: step.args,
      status: 'error',
      error: 'tool dispatch unavailable: ctx.tools.execute is not a function',
      result: undefined,
    }));
  }
  const parentId = exec && exec.callId !== undefined && exec.callId !== null ? String(exec.callId) : 'amd-plan';
  const calls = plan.map((step, index) => ({
    type: 'tool-call',
    id: `${parentId}:${index}`,
    name: step.tool,
    arguments: JSON.stringify(step.args ?? {}),
  }));
  const request = {
    calls,
    signal: exec && exec.signal ? exec.signal : new AbortController().signal,
  };
  if (exec && exec.agent !== undefined) request.agent = exec.agent;

  let results = [];
  try {
    const batch = await tools.execute(request);
    results = batch && Array.isArray(batch.results) ? batch.results : [];
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    return plan.map((step) => ({ tool: step.tool, args: step.args, status: 'error', error: message, result: undefined }));
  }

  return plan.map((step, index) => {
    const outcome = results[index];
    const result = outcome && isPlainObject(outcome.result) ? outcome.result : null;
    if (!result) {
      return { tool: step.tool, args: step.args, status: 'error', error: 'no tool result returned', result: undefined };
    }
    if (result.isError === true) {
      const message =
        (result.error && typeof result.error.message === 'string' && result.error.message) ||
        textOfContent(result.content) ||
        'tool call failed';
      return { tool: step.tool, args: step.args, status: 'error', error: message, result: undefined };
    }
    if (result.value === undefined) {
      return {
        tool: step.tool,
        args: step.args,
        status: 'error',
        error: 'tool result carried no canonical value',
        result: undefined,
      };
    }
    return { tool: step.tool, args: step.args, status: 'ok', error: null, result: result.value };
  });
}

const ANALYZE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    caseId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    errors: { type: 'array', items: { type: 'string' } },
    plan: { type: 'array' },
    toolLog: { type: 'array' },
    integrated: { type: 'object', additionalProperties: true },
    options: { type: 'array' },
    evaluations: { type: 'array' },
    recommendation: { type: 'object', additionalProperties: true },
  },
};

/** The model-visible orchestration entry: plan -> real tool dispatch -> aggregation. */
export function createAnalyzeTool(ctx) {
  return {
    name: ANALYZE_TOOL,
    description:
      'Longitudinal AMD decision-support orchestration entry. Supply the longitudinal case context ' +
      '(visits with visitId and the quantitative fluid/cnvFlow/centralSubfieldThickness/lesionArea ' +
      'measurements, optional treatmentHistory and modalityAvailability). The tool plans schema-validated ' +
      'imaging and guideline tools, dispatches them through the real DSH registry, integrates evidence with ' +
      'source tags, enumerates candidate management options, evaluates each option independently and ' +
      'aggregates a recommendation with conservative fallback on conflict or missing evidence.',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        caseContext: {
          type: 'object',
          additionalProperties: true,
          description: 'Longitudinal case context; may also be passed as the top-level arguments object',
        },
        caseId: { type: 'string' },
        visits: { type: 'array' },
        treatmentHistory: { type: 'array' },
        modalityAvailability: { type: 'object', additionalProperties: true },
      },
    },
    output: { schema: ANALYZE_OUTPUT_SCHEMA, render: renderJson },
    async execute(args, exec) {
      const raw = isPlainObject(args) && isPlainObject(args.caseContext) ? args.caseContext : args;
      const parsed = parseCaseContext(raw);
      if (!parsed.ok) return { ok: false, errors: parsed.errors };
      const state = parsed.state;
      const plan = planSteps(state);
      const toolLog = await dispatchPlan(ctx, plan, exec);
      const integrated = integrateEvidence(state, toolLog);
      const options = enumerateOptions(state, integrated);
      const evaluations = options.map((opt) => evaluateOption(opt, state, integrated));
      const recommendation = aggregateRecommendation(options, evaluations, integrated);
      return {
        ok: true,
        caseId: state.caseId,
        plan,
        toolLog,
        integrated,
        options,
        evaluations,
        recommendation,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// DSH plugin apply
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('ctx required');
  // `config` is accepted for DSH compatibility only: tool outputs are driven by the case's
  // measurements, so install-time imaging/passage data no longer influences any result.
  const cfg = isPlainObject(config) ? config : {};

  const registry = createCaseRegistry();
  const analyzeTool = createAnalyzeTool(ctx);

  const service = {
    name: PREFIX,
    registry,
    orchestrate: (context) => runPipeline(registry, context),
    analyze: (context) => runPipeline(registry, context),
    parseCaseContext,
    planSteps,
    integrateEvidence,
    enumerateOptions,
    evaluateOption,
    aggregateRecommendation,
    analyzeToolName: ANALYZE_TOOL,
    planToolNames: [OCT_TOOL, OCTA_TOOL, FUNDUS_TOOL, GUIDELINE_TOOL],
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(SERVICE_KEY, service);
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const spec of createMeasurementSpecs()) {
      ctx.tools.register({
        name: spec.schema.name,
        description: spec.schema.description,
        parameters: spec.parameters,
        output: { schema: spec.outputSchema, render: renderJson },
        execute(args) {
          const check = validateToolArgs(spec.schema, args);
          if (!check.ok) throw new Error(`${spec.schema.name}: ${check.errors.join('; ')}`);
          return Promise.resolve(spec.run(check.value));
        },
      });
    }
    ctx.tools.register(analyzeTool);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}.guidance`,
      order: typeof cfg.guidanceOrder === 'number' ? cfg.guidanceOrder : 50,
      text: () =>
        'Longitudinal AMD decision support (orchestration role). When the user supplies a longitudinal ' +
        'case context (visits with visitId and optionally fluid/cnvFlow/centralSubfieldThickness/lesionArea ' +
        `measurements), call the ${ANALYZE_TOOL} tool with that case context. The tool plans schema-validated ` +
        `imaging and guideline tools (${OCT_TOOL}, ${OCTA_TOOL}, ${GUIDELINE_TOOL}), dispatches them through the ` +
        'real DSH tool registry, integrates evidence with source tags, enumerates candidate management options, ' +
        'evaluates each option independently, and aggregates programmatically. Prefer conservative actions ' +
        '(repeat imaging / expert review) when evidence conflicts or measurements are missing; never invent ' +
        'measurements. This is decision support only; final clinical judgment remains with the clinician.',
    });
  }

  return service;
}