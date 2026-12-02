// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'hemaguide-pipeline-orchestration';
export const inject = ['systemPrompt'];

const PREFIX = 'hemaguidePipeline';
const CLINICAL_FIELDS = [
  'primaryDiagnosis',
  'secondaryDiagnoses',
  'diseaseHistory',
  'priorTherapies',
  'ecog',
  'age',
  'comorbidities',
  'clinicalQuestion',
  'molecularGeneticsHeader'
];
const MOLECULAR_FIELDS = ['variants', 'fish', 'molecularRecommendations'];
const TB_TYPES = ['initial_diagnosis', 'relapse', 'refractory', 'second_opinion', 'routine_follow_up'];
const MODES = ['guideline', 'advanced', 'molecular'];
const DEGRADE_REASONS = ['no sources', 'LLM synthesis error', 'all sources irrelevant'];
const STAGES = ['extract', 'enrich', 'route', 'execute', 'aggregate'];
const NA = 'n/a';

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asString(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return NA;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return NA;
}

function asArray(v) {
  if (Array.isArray(v)) return v.slice();
  if (v === null || v === undefined) return [];
  return [v];
}

/**
 * Read one molecular field, preferring the nested molecular appendix
 * (`raw.molecular`) that hosts and the paper's case representation use,
 * and falling back to a flat top-level key for compatibility.
 */
function molecularField(raw, field) {
  if (isPlainObject(raw.molecular) && raw.molecular[field] !== undefined) {
    return raw.molecular[field];
  }
  return raw[field];
}

/**
 * Normalize a semi-structured extraction into the 9-field clinical schema
 * plus the 3-field molecular schema. Missing fields become 'n/a'.
 * Throws on non-object input.
 */
export function normalizeExtraction(raw) {
  if (!isPlainObject(raw)) {
    throw new TypeError('normalizeExtraction expects a plain object');
  }
  const clinical = {};
  for (const f of CLINICAL_FIELDS) clinical[f] = asString(raw[f]);
  const molecular = {};
  for (const f of MOLECULAR_FIELDS) molecular[f] = asArray(molecularField(raw, f));
  const entity = typeof raw.entity === 'string' && raw.entity.trim() !== '' ? raw.entity.trim() : null;
  return { entity, clinical, molecular };
}

/**
 * Deterministic tumor-board type classification from the expanded question
 * and prior therapy count. Returns one of TB_TYPES.
 */
export function classifyTumorBoardType(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('classifyTumorBoardType expects a plain object');
  }
  const question = typeof input.expandedQuestion === 'string' ? input.expandedQuestion.toLowerCase() : '';
  const priorLines = Number.isFinite(input.priorTherapyLines) ? input.priorTherapyLines : 0;
  const has = (...needles) => needles.some((n) => question.includes(n));

  if (has('second opinion', 'zweite meinung', 'second-opinion')) return 'second_opinion';
  if (has('refractory', 'refrakt\u00e4r', 'progressive disease', 'progress')) return 'refractory';
  if (has('relapse', 'relapsed', 'recurrence', 'rezidiv')) return 'relapse';
  if (priorLines === 0 && has('newly diagnosed', 'first-line', 'initial', 'erstlinie', 'erstdiagnose')) {
    return 'initial_diagnosis';
  }
  if (priorLines === 0) return 'initial_diagnosis';
  if (has('follow-up', 'follow up', 'maintenance', 'verlauf')) return 'routine_follow_up';
  return 'relapse';
}

/**
 * Deterministic routing decision.
 * - molecular data present -> molecular (forced)
 * - unknown entity -> advanced (forced, cross-entity retrieval)
 * - otherwise use suggestedMode if valid, else advanced
 */
export function decideRoute(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('decideRoute expects a plain object');
  }
  const molecular = isPlainObject(input.molecular) ? input.molecular : {};
  const variants = asArray(molecular.variants);
  const fish = asArray(molecular.fish);
  const hasMolecularData = variants.length > 0 || fish.length > 0;
  const knownEntities = Array.isArray(input.knownEntities) ? input.knownEntities : [];
  const entity = typeof input.entity === 'string' ? input.entity : null;
  const entityKnown = entity !== null && knownEntities.includes(entity);

  if (hasMolecularData) {
    return { mode: 'molecular', forced: true, reason: 'molecular_data_present', entityKnown };
  }
  if (!entityKnown) {
    return { mode: 'advanced', forced: true, reason: 'unknown_entity_fallback', entityKnown: false };
  }
  const suggested = input.suggestedMode;
  if (MODES.includes(suggested)) {
    return { mode: suggested, forced: false, reason: 'llm_routing_call', entityKnown: true };
  }
  return { mode: 'advanced', forced: true, reason: 'invalid_or_missing_route', entityKnown: true };
}

/**
 * Cascade degradation: if no retrieval source met threshold and literature
 * returned nothing relevant, degrade to plain LLM generation with a reason.
 */
export function resolveDegradation(input) {
  if (!isPlainObject(input)) {
    throw new TypeError('resolveDegradation expects a plain object');
  }
  const caseMemoryHits = Number.isFinite(input.caseMemoryHits) ? input.caseMemoryHits : 0;
  const literatureHits = Number.isFinite(input.literatureHits) ? input.literatureHits : 0;
  const synthesisError = input.synthesisError === true;
  const allIrrelevant = input.allSourcesIrrelevant === true;

  if (synthesisError) {
    return { degraded: true, reason: 'LLM synthesis error', grounded: false };
  }
  if (caseMemoryHits > 0 || literatureHits > 0) {
    if (allIrrelevant) {
      return { degraded: true, reason: 'all sources irrelevant', grounded: false };
    }
    return { degraded: false, reason: null, grounded: true };
  }
  return { degraded: true, reason: 'no sources', grounded: false };
}

/**
 * Validate the aggregation output structure.
 */
export function validateAggregation(output) {
  if (!isPlainObject(output)) {
    throw new TypeError('validateAggregation expects a plain object');
  }
  const errors = [];
  if (typeof output.decision !== 'string' || output.decision.trim() === '') {
    errors.push('decision must be a non-empty string');
  }
  if (typeof output.reason !== 'string' || output.reason.trim() === '') {
    errors.push('reason must be a non-empty string');
  }
  if (output.molecularReport !== undefined && output.molecularReport !== null) {
    if (typeof output.molecularReport !== 'string') {
      errors.push('molecularReport must be a string when present');
    }
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Create a pipeline state machine. Pure logic, no I/O.
 */
export function createPipeline(options = {}) {
  const knownEntities = Array.isArray(options.knownEntities) ? options.knownEntities.slice() : [];
  const trace = [];
  let stage = 'extract';
  let state = { knownEntities, extraction: null, enrichment: null, route: null, execution: null, aggregation: null };

  function record(entry) {
    trace.push({ seq: trace.length, at: entry.stage, ...entry });
  }

  function assertStage(expected) {
    if (stage !== expected) {
      throw new Error(`expected stage ${expected}, currently at ${stage}`);
    }
  }

  return {
    get stage() {
      return stage;
    },
    get trace() {
      return trace.slice();
    },
    get state() {
      return JSON.parse(JSON.stringify(state));
    },
    extract(raw) {
      assertStage('extract');
      const extraction = normalizeExtraction(raw);
      state.extraction = extraction;
      record({ stage: 'extract', entity: extraction.entity, fields: CLINICAL_FIELDS.length + MOLECULAR_FIELDS.length });
      stage = 'enrich';
      return extraction;
    },
    enrich(input = {}) {
      assertStage('enrich');
      const expandedQuestion = typeof input.expandedQuestion === 'string' && input.expandedQuestion.trim() !== ''
        ? input.expandedQuestion
        : (state.extraction ? state.extraction.clinical.clinicalQuestion : NA);
      const tbType = classifyTumorBoardType({
        expandedQuestion,
        priorTherapyLines: Number.isFinite(input.priorTherapyLines) ? input.priorTherapyLines : 0
      });
      const enrichment = {
        expandedQuestion,
        tumorBoardType: tbType,
        decisionRationale: typeof input.decisionRationale === 'string' ? input.decisionRationale : NA,
        temperatures: { questionExpansion: 0.1, classification: 0.1, decisionExpansion: 0.1 }
      };
      state.enrichment = enrichment;
      record({ stage: 'enrich', tumorBoardType: tbType });
      stage = 'route';
      return enrichment;
    },
    route(input = {}) {
      assertStage('route');
      const decision = decideRoute({
        entity: state.extraction ? state.extraction.entity : null,
        molecular: state.extraction ? state.extraction.molecular : {},
        knownEntities,
        suggestedMode: input.suggestedMode
      });
      state.route = decision;
      record({ stage: 'route', mode: decision.mode, forced: decision.forced, reason: decision.reason });
      stage = 'execute';
      return decision;
    },
    execute(input = {}) {
      assertStage('execute');
      const degradation = resolveDegradation({
        caseMemoryHits: input.caseMemoryHits,
        literatureHits: input.literatureHits,
        synthesisError: input.synthesisError,
        allSourcesIrrelevant: input.allSourcesIrrelevant
      });
      const execution = {
        mode: state.route ? state.route.mode : 'advanced',
        degradation,
        toolInvocations: asArray(input.toolInvocations)
      };
      state.execution = execution;
      record({ stage: 'execute', mode: execution.mode, degraded: degradation.degraded, reason: degradation.reason });
      stage = 'aggregate';
      return execution;
    },
    aggregate(output) {
      assertStage('aggregate');
      const validation = validateAggregation(output);
      if (!validation.valid) {
        throw new Error(`invalid aggregation output: ${validation.errors.join('; ')}`);
      }
      const aggregation = {
        decision: output.decision,
        reason: output.reason,
        molecularReport: output.molecularReport === undefined ? null : output.molecularReport,
        temperature: 0.3,
        degraded: state.execution ? state.execution.degradation.degraded : false,
        degradationReason: state.execution ? state.execution.degradation.reason : null
      };
      state.aggregation = aggregation;
      record({ stage: 'aggregate', degraded: aggregation.degraded });
      stage = 'done';
      return aggregation;
    }
  };
}

function renderTrace(trace) {
  if (!Array.isArray(trace) || trace.length === 0) return 'no pipeline stages recorded yet';
  return trace
    .map((t) => {
      const parts = [`#${t.seq} ${t.at}`];
      if (t.mode) parts.push(`mode=${t.mode}`);
      if (t.forced !== undefined) parts.push(`forced=${t.forced}`);
      if (t.reason) parts.push(`reason=${t.reason}`);
      if (t.tumorBoardType) parts.push(`tbType=${t.tumorBoardType}`);
      if (t.degraded !== undefined) parts.push(`degraded=${t.degraded}`);
      return parts.join(' ');
    })
    .join('\n');
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('apply requires a DSH context');
  }
  const knownEntities = Array.isArray(config.knownEntities) ? config.knownEntities.slice() : [];
  const pipelines = new Map();

  const service = {
    create(options = {}) {
      const merged = { knownEntities: Array.isArray(options.knownEntities) ? options.knownEntities : knownEntities };
      const pipeline = createPipeline(merged);
      const id = randomUUID();
      pipelines.set(id, pipeline);
      return { id, pipeline };
    },
    get(id) {
      return pipelines.get(id) || null;
    },
    dispose(id) {
      return pipelines.delete(id);
    },
    list() {
      return Array.from(pipelines.keys());
    },
    normalizeExtraction,
    classifyTumorBoardType,
    decideRoute,
    resolveDegradation,
    validateAggregation
  };

  ctx.provide(`${PREFIX}Service`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}.trace`,
      order: 900,
      text: () => {
        const ids = Array.from(pipelines.keys());
        if (ids.length === 0) return 'HemaGuide pipeline: no active pipeline.';
        const lines = ids.map((id) => {
          const p = pipelines.get(id);
          return `pipeline ${id} stage=${p.stage}\n${renderTrace(p.trace)}`;
        });
        return `HemaGuide pipeline state:\n${lines.join('\n')}`;
      }
    });
  }

  ctx.effect(() => () => {
    pipelines.clear();
  });

  return service;
}