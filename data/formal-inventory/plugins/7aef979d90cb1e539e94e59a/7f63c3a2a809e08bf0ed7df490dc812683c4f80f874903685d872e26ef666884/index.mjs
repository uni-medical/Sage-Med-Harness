// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'moma-sequential-pipeline';
/**
 * This Entry is an orchestration *extension service*: it keeps the native
 * AgentFactory and only injects the native services it uses.  `tools` is
 * needed for the single model-visible trigger tool.
 */
export const inject = ['agents', 'tools'];

const PREFIX = 'momaPipeline';

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function assertPlainObject(v, label) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

/**
 * Deterministic concatenation of original text and specialist summaries,
 * mirroring m_i = t_i (+) S_1(k_i,1) (+) ... (+) S_M(k_i,M).
 * Order is preserved exactly as given; empty summaries are skipped here and
 * rejected earlier by the pipeline stage contract.
 */
export function concatModalities(originalText, summaries, options = {}) {
  if (!isNonEmptyString(originalText)) {
    throw new TypeError('originalText must be a non-empty string');
  }
  if (!Array.isArray(summaries)) {
    throw new TypeError('summaries must be an array');
  }
  const separator = typeof options.separator === 'string' ? options.separator : '\n\n';
  const parts = [originalText];
  for (let i = 0; i < summaries.length; i += 1) {
    const s = summaries[i];
    if (s === null || s === undefined) continue;
    if (typeof s !== 'string') {
      throw new TypeError(`summaries[${i}] must be a string`);
    }
    if (s.trim().length === 0) continue;
    parts.push(s);
  }
  return parts.join(separator);
}

/**
 * Validate a pipeline spec: ordered list of specialist modalities plus
 * aggregator and predictor identifiers. Returns a normalized copy.
 */
export function normalizePipelineSpec(spec) {
  assertPlainObject(spec, 'spec');
  if (!Array.isArray(spec.specialists)) {
    throw new TypeError('spec.specialists must be an array');
  }
  if (!isNonEmptyString(spec.aggregator)) {
    throw new TypeError('spec.aggregator must be a non-empty string');
  }
  if (!isNonEmptyString(spec.predictor)) {
    throw new TypeError('spec.predictor must be a non-empty string');
  }
  const seen = new Set();
  const specialists = spec.specialists.map((entry, idx) => {
    assertPlainObject(entry, `spec.specialists[${idx}]`);
    if (!isNonEmptyString(entry.modality)) {
      throw new TypeError(`spec.specialists[${idx}].modality must be a non-empty string`);
    }
    if (!isNonEmptyString(entry.agent)) {
      throw new TypeError(`spec.specialists[${idx}].agent must be a non-empty string`);
    }
    if (seen.has(entry.modality)) {
      throw new Error(`duplicate specialist modality: ${entry.modality}`);
    }
    seen.add(entry.modality);
    return { modality: entry.modality, agent: entry.agent };
  });
  return { specialists, aggregator: spec.aggregator, predictor: spec.predictor };
}

/**
 * Deterministic stage plan for a given input: which specialists run in which
 * order, then aggregator, then predictor. No dynamic routing.
 */
export function planStages(spec, input) {
  const normalized = normalizePipelineSpec(spec);
  assertPlainObject(input, 'input');
  if (!isNonEmptyString(input.text)) {
    throw new TypeError('input.text must be a non-empty string');
  }
  const modalities = input.modalities;
  if (modalities === null || typeof modalities !== 'object' || Array.isArray(modalities)) {
    throw new TypeError('input.modalities must be a plain object');
  }
  const stages = [];
  for (const s of normalized.specialists) {
    if (!Object.prototype.hasOwnProperty.call(modalities, s.modality)) {
      throw new Error(`missing modality input: ${s.modality}`);
    }
    stages.push({ kind: 'specialist', modality: s.modality, agent: s.agent });
  }
  stages.push({ kind: 'aggregator', agent: normalized.aggregator });
  stages.push({ kind: 'predictor', agent: normalized.predictor });
  return stages;
}

/**
 * Aggregator guard: when a specialist summary contradicts confirmed text
 * evidence, the confirmed evidence wins. This is a deterministic check on
 * explicit contradiction markers supplied by the caller, not an LLM call.
 */
export function resolveContradictions(confirmedText, specialistSummaries) {
  if (!isNonEmptyString(confirmedText)) {
    throw new TypeError('confirmedText must be a non-empty string');
  }
  if (!Array.isArray(specialistSummaries)) {
    throw new TypeError('specialistSummaries must be an array');
  }
  const kept = [];
  const dropped = [];
  for (let i = 0; i < specialistSummaries.length; i += 1) {
    const item = specialistSummaries[i];
    assertPlainObject(item, `specialistSummaries[${i}]`);
    if (!isNonEmptyString(item.summary)) {
      throw new TypeError(`specialistSummaries[${i}].summary must be a non-empty string`);
    }
    const contradicts = item.contradictsConfirmed === true;
    if (contradicts) {
      dropped.push({ index: i, modality: item.modality ?? null });
    } else {
      kept.push(item.summary);
    }
  }
  return { kept, dropped };
}

const pipelineParameters = {
  type: 'object',
  properties: {
    text: {
      type: 'string',
      description: 'Original clinical text. It is kept first in the deterministic concatenation.',
    },
    modalities: {
      type: 'object',
      additionalProperties: true,
      description: 'Mapping from modality name to that modality\'s input payload.',
    },
    specialists: {
      type: 'array',
      description: 'Specialist stages in execution order.',
      items: {
        type: 'object',
        properties: {
          modality: { type: 'string' },
          agent: { type: 'string' },
        },
        required: ['modality', 'agent'],
      },
    },
    aggregator: { type: 'string', description: 'Agent name resolved for the aggregator stage.' },
    predictor: { type: 'string', description: 'Agent name resolved for the predictor stage.' },
  },
  required: ['text', 'modalities', 'specialists', 'aggregator', 'predictor'],
  additionalProperties: false,
};

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const specialists = new Map();
  const events = [];
  let agentResolver = typeof config.agentResolver === 'function' ? config.agentResolver : null;

  /**
   * Register one modality handler. A modality owns exactly one stage, so a
   * repeated registration replaces the handler instead of adding a stage.
   * The returned disposer is idempotent and only removes the handler it
   * installed (a later registration for the same modality is left intact).
   */
  function registerSpecialist(modality, handler) {
    if (!isNonEmptyString(modality)) {
      throw new TypeError('modality must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError('handler must be a function');
    }
    specialists.set(modality, handler);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (specialists.get(modality) === handler) {
        specialists.delete(modality);
      }
    };
  }

  function setAgentResolver(resolver) {
    if (typeof resolver !== 'function') {
      throw new TypeError('agent resolver must be a function');
    }
    agentResolver = resolver;
  }

  function resolveStage(stage, agentName) {
    if (typeof agentResolver !== 'function') {
      throw new Error(`no agent resolver for ${stage} agent: ${agentName}`);
    }
    const fn = agentResolver(agentName, stage);
    if (typeof fn !== 'function') {
      throw new Error(`cannot resolve ${stage} agent: ${agentName}`);
    }
    return fn;
  }

  async function run(input, options = {}) {
    assertPlainObject(input, 'input');
    const spec = normalizePipelineSpec(options.spec ?? config.spec ?? {});
    const stages = planStages(spec, input);
    const runId = randomUUID();
    const summaries = [];
    const trace = [];
    let aggregated;

    for (const stage of stages) {
      if (stage.kind === 'specialist') {
        const handler = specialists.get(stage.modality);
        if (typeof handler !== 'function') {
          throw new Error(`no specialist registered for modality: ${stage.modality}`);
        }
        const out = await handler(input.modalities[stage.modality], {
          runId,
          stage: 'specialist',
          modality: stage.modality,
          agent: stage.agent,
          text: input.text,
        });
        if (!isNonEmptyString(out)) {
          throw new Error(`specialist ${stage.modality} returned empty summary`);
        }
        summaries.push(out);
        trace.push({ stage: 'specialist', modality: stage.modality, agent: stage.agent });
      } else if (stage.kind === 'aggregator') {
        const merged = concatModalities(input.text, summaries);
        // Explicit caller-provided functions remain supported for direct
        // unit/in-process use; normal turns resolve the named agent instead.
        const aggregator = typeof options.aggregator === 'function'
          ? options.aggregator
          : resolveStage('aggregator', stage.agent);
        const out = await aggregator(merged, { runId, stage: 'aggregator', agent: stage.agent });
        if (!isNonEmptyString(out)) {
          throw new Error('aggregator returned empty summary');
        }
        aggregated = out;
        trace.push({ stage: 'aggregator', agent: stage.agent });
      } else if (stage.kind === 'predictor') {
        if (!isNonEmptyString(aggregated)) {
          throw new Error('predictor stage requires non-empty aggregator output');
        }
        const predictor = typeof options.predictor === 'function'
          ? options.predictor
          : resolveStage('predictor', stage.agent);
        const prediction = await predictor(aggregated, {
          runId,
          stage: 'predictor',
          agent: stage.agent,
        });
        if (!isNonEmptyString(prediction)) {
          throw new Error('predictor returned empty prediction');
        }
        trace.push({ stage: 'predictor', agent: stage.agent });
        // Only completed runs become evaluation records; any rejection above
        // leaves the event feed untouched.
        events.push({
          runId,
          trace: trace.map((entry) => ({ ...entry })),
          prediction,
          aggregated,
        });
        return { runId, trace, prediction, aggregated };
      }
    }
    throw new Error('pipeline did not reach predictor stage');
  }

  async function executePipeline(args) {
    assertPlainObject(args, 'arguments');
    return run(
      { text: args.text, modalities: args.modalities },
      {
        spec: {
          specialists: args.specialists,
          aggregator: args.aggregator,
          predictor: args.predictor,
        },
      },
    );
  }

  const service = {
    registerSpecialist,
    setAgentResolver,
    run,
    listSpecialists: () => Array.from(specialists.keys()),
    getEvents: () => events.map((entry) => ({
      ...entry,
      trace: entry.trace.map((stage) => ({ ...stage })),
    })),
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(PREFIX, service);
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.tools.register({
      name: 'moma_pipeline',
      description:
        'Run the MoMA sequential orchestration once: specialists in the declared order, '
        + 'deterministic concatenation of the original text with their summaries, then the '
        + 'resolved aggregator and predictor agents. Returns the ordered trace, the '
        + 'concatenated/aggregated text, and the prediction.',
      parameters: pipelineParameters,
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      execute: executePipeline,
    });
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      specialists.clear();
      events.length = 0;
    });
  }
  return service;
}