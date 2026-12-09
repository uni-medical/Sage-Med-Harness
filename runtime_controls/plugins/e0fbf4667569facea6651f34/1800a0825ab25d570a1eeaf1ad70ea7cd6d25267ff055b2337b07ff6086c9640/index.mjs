// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'pathwise-pipeline-orchestration';
export const inject = ['systemPrompt'];

const PREFIX = 'pathwisePipeline';

const PHASES = Object.freeze({
  VISUAL_PARSE: 'phase1_visual_parse',
  GRAPH_AUDIT: 'phase2_graph_audit',
  CQL_AUDIT: 'phase3_cql_audit',
  DEFINITIONS: 'phase4a_definitions',
  ROUTING: 'phase4b_routing',
});

const NODE_TYPES = Object.freeze([
  'start_block',
  'end_block',
  'criteria_block',
  'action_block',
  'decision_diamond',
  'process_block',
  'annotation',
  'other',
]);

const NODE_TYPE_SET = new Set(NODE_TYPES);

const DEFAULT_CONFIG = Object.freeze({
  temperature: 0.0,
  maxRepairIterations: 3,
  maxJourneys: 10000,
  maxNodes: 5000,
  requireDeterministicVerification: true,
});

/**
 * Render the sampling temperature with the paper's fixed one-decimal notation so
 * the prompt states `temperature 0.0` instead of a bare `0` that loses the
 * "fully deterministic sampling" contract. Results keep the numeric value.
 */
export function formatTemperature(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric.toFixed(1) : String(value);
}

// ---------------------------------------------------------------------------
// Pure logic: schema validation of the parsed flowchart graph
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateNode(node, index, errors) {
  const where = `nodes[${index}]`;
  if (!isPlainObject(node)) {
    errors.push(`${where}: node must be an object`);
    return;
  }
  if (typeof node.id !== 'string' || node.id.length === 0) {
    errors.push(`${where}.id: must be a non-empty string`);
  }
  if (typeof node.type !== 'string' || !NODE_TYPE_SET.has(node.type)) {
    errors.push(`${where}.type: must be one of ${NODE_TYPES.join(', ')}`);
  }
  if (typeof node.text !== 'string') {
    errors.push(`${where}.text: must be a string`);
  }
  const bbox = node.bbox;
  if (!isPlainObject(bbox)) {
    errors.push(`${where}.bbox: must be an object`);
  } else {
    for (const key of ['x', 'y', 'w', 'h']) {
      const val = bbox[key];
      if (!isFiniteNumber(val) || val < 0 || val > 1) {
        errors.push(`${where}.bbox.${key}: must be a finite number in [0,1]`);
      }
    }
  }
  if (node.visual !== undefined) {
    if (!isPlainObject(node.visual)) {
      errors.push(`${where}.visual: must be an object when present`);
    } else {
      for (const key of ['backgroundColor', 'borderColor', 'fontWeight', 'textCase']) {
        if (node.visual[key] !== undefined && typeof node.visual[key] !== 'string') {
          errors.push(`${where}.visual.${key}: must be a string when present`);
        }
      }
    }
  }
}

function validateEdge(edge, index, nodeIds, errors) {
  const where = `edges[${index}]`;
  if (!isPlainObject(edge)) {
    errors.push(`${where}: edge must be an object`);
    return;
  }
  if (typeof edge.source !== 'string' || edge.source.length === 0) {
    errors.push(`${where}.source: must be a non-empty string`);
  } else if (!nodeIds.has(edge.source)) {
    errors.push(`${where}.source: references unknown node '${edge.source}'`);
  }
  if (typeof edge.target !== 'string' || edge.target.length === 0) {
    errors.push(`${where}.target: must be a non-empty string`);
  } else if (!nodeIds.has(edge.target)) {
    errors.push(`${where}.target: references unknown node '${edge.target}'`);
  }
}

/**
 * Validate a candidate flowchart graph against the strict schema.
 * Returns { ok: true, graph } or { ok: false, errors }.
 * Pure function; never throws.
 */
export function validateFlowchartGraph(candidate, options = {}) {
  const maxNodes = Number.isInteger(options.maxNodes) ? options.maxNodes : DEFAULT_CONFIG.maxNodes;
  const errors = [];
  if (!isPlainObject(candidate)) {
    return { ok: false, errors: ['graph: must be an object'] };
  }
  if (!Array.isArray(candidate.nodes)) {
    errors.push('graph.nodes: must be an array');
  }
  if (!Array.isArray(candidate.edges)) {
    errors.push('graph.edges: must be an array');
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  if (candidate.nodes.length > maxNodes) {
    errors.push(`graph.nodes: exceeds maxNodes (${candidate.nodes.length} > ${maxNodes})`);
  }
  const nodeIds = new Set();
  candidate.nodes.forEach((node, i) => {
    validateNode(node, i, errors);
    if (isPlainObject(node) && typeof node.id === 'string' && node.id.length > 0) {
      if (nodeIds.has(node.id)) {
        errors.push(`nodes[${i}].id: duplicate node id '${node.id}'`);
      }
      nodeIds.add(node.id);
    }
  });
  candidate.edges.forEach((edge, i) => validateEdge(edge, i, nodeIds, errors));
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    graph: {
      nodes: candidate.nodes.map((n) => ({
        id: n.id,
        type: n.type,
        text: n.text,
        bbox: { x: n.bbox.x, y: n.bbox.y, w: n.bbox.w, h: n.bbox.h },
        visual: n.visual ? { ...n.visual } : {},
      })),
      edges: candidate.edges.map((e) => ({ source: e.source, target: e.target })),
    },
  };
}

// ---------------------------------------------------------------------------
// Pure logic: deterministic DFS graph audit (Phase 2)
// ---------------------------------------------------------------------------

function buildAdjacency(graph) {
  const adj = new Map();
  for (const node of graph.nodes) {
    adj.set(node.id, []);
  }
  for (const edge of graph.edges) {
    adj.get(edge.source).push(edge.target);
  }
  for (const list of adj.values()) {
    list.sort();
  }
  return adj;
}

/**
 * Deterministic depth-first audit of a validated graph.
 * Enumerates journeys from start_block nodes to end_block nodes over explicit edges,
 * marking cyclic re-entry with a (LOOP) suffix. Pure function.
 */
export function auditGraph(graph, options = {}) {
  const maxJourneys = Number.isInteger(options.maxJourneys)
    ? options.maxJourneys
    : DEFAULT_CONFIG.maxJourneys;
  const adj = buildAdjacency(graph);
  const typeById = new Map(graph.nodes.map((n) => [n.id, n.type]));
  const incoming = new Map(graph.nodes.map((n) => [n.id, 0]));
  for (const edge of graph.edges) {
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1);
  }

  const starts = graph.nodes
    .filter((n) => n.type === 'start_block')
    .map((n) => n.id)
    .sort();
  const ends = new Set(
    graph.nodes.filter((n) => n.type === 'end_block').map((n) => n.id),
  );

  const orphanNodes = graph.nodes
    .filter((n) => n.type !== 'start_block' && (incoming.get(n.id) ?? 0) === 0)
    .map((n) => n.id)
    .sort();
  const deadEndNodes = graph.nodes
    .filter((n) => n.type !== 'end_block' && (adj.get(n.id) ?? []).length === 0)
    .map((n) => n.id)
    .sort();

  const journeys = [];
  let truncated = false;
  let cycleDetected = false;

  const walk = (nodeId, path, onPath) => {
    if (journeys.length >= maxJourneys) {
      truncated = true;
      return;
    }
    if (ends.has(nodeId)) {
      journeys.push([...path, nodeId]);
      return;
    }
    const next = adj.get(nodeId) ?? [];
    if (next.length === 0) {
      return;
    }
    for (const target of next) {
      if (onPath.has(target)) {
        cycleDetected = true;
        if (journeys.length >= maxJourneys) {
          truncated = true;
          return;
        }
        journeys.push([...path, nodeId, `${target}(LOOP)`]);
        continue;
      }
      onPath.add(target);
      walk(target, [...path, nodeId], onPath);
      onPath.delete(target);
      if (truncated) {
        return;
      }
    }
  };

  for (const start of starts) {
    if (journeys.length >= maxJourneys) {
      truncated = true;
      break;
    }
    walk(start, [], new Set([start]));
  }

  const lengths = journeys.map((j) => j.length);
  const avgSteps =
    lengths.length === 0
      ? 0
      : Math.round((lengths.reduce((a, b) => a + b, 0) / lengths.length) * 100) / 100;

  return {
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    startNodes: starts,
    endNodes: [...ends].sort(),
    orphanNodes,
    deadEndNodes,
    cycleDetected,
    journeys,
    journeyCount: journeys.length,
    truncated,
    avgSteps,
    nodeTypes: Object.fromEntries(
      NODE_TYPES.map((t) => [t, graph.nodes.filter((n) => n.type === t).length]),
    ),
    typeById: Object.fromEntries(typeById),
  };
}

// ---------------------------------------------------------------------------
// Pure logic: routing predicate construction (Phase 4b)
// ---------------------------------------------------------------------------

/**
 * Build routing predicates from enumerated journeys and a node_id -> define_name map.
 * Each journey becomes a conjunction over its intermediate nodes (excluding the
 * terminal end node), matching the paper's path predicate construction.
 * Pure function.
 */
export function buildRoutingPredicates(journeys, symbolBindings) {
  if (!Array.isArray(journeys)) {
    throw new TypeError('journeys must be an array');
  }
  if (!isPlainObject(symbolBindings)) {
    throw new TypeError('symbolBindings must be an object');
  }
  const predicates = [];
  const missing = new Set();
  for (const journey of journeys) {
    if (!Array.isArray(journey) || journey.length === 0) {
      throw new TypeError('each journey must be a non-empty array of node ids');
    }
    const intermediate = journey.slice(0, -1).filter((id) => !id.endsWith('(LOOP)'));
    const defines = [];
    for (const nodeId of intermediate) {
      const defineName = symbolBindings[nodeId];
      if (typeof defineName !== 'string' || defineName.length === 0) {
        missing.add(nodeId);
        continue;
      }
      defines.push(defineName);
    }
    predicates.push({
      journey: [...journey],
      defineNames: defines,
      expression: defines.length === 0 ? 'true' : defines.join(' and '),
      complete: defines.length === intermediate.length,
    });
  }
  return { predicates, missingBindings: [...missing].sort() };
}

// ---------------------------------------------------------------------------
// Pure logic: deterministic verification gate
// ---------------------------------------------------------------------------

/**
 * Apply a deterministic verifier to a produced artifact.
 * The verifier is a pure function (artifact) => { ok: boolean, errors?: string[] }.
 * Returns a structured verdict; never throws for verifier-reported failures.
 */
export function verifyArtifact(artifact, verifier) {
  if (typeof verifier !== 'function') {
    throw new TypeError('verifier must be a function');
  }
  const result = verifier(artifact);
  if (!isPlainObject(result) || typeof result.ok !== 'boolean') {
    throw new TypeError('verifier must return { ok: boolean, errors?: string[] }');
  }
  return {
    ok: result.ok,
    errors: Array.isArray(result.errors) ? result.errors.map(String) : [],
  };
}

// ---------------------------------------------------------------------------
// Pipeline execution
// ---------------------------------------------------------------------------

function makeValidationError(errors) {
  const err = new Error(`Flowchart schema validation failed: ${errors.join('; ')}`);
  err.name = 'ValidationError';
  err.validationErrors = errors;
  return err;
}

/**
 * Run the fixed five-phase pipeline.
 *
 * stages: {
 *   visualParse: async ({input, temperature}) => candidateGraph,
 *   cqlAudit:    async ({graph, temperature}) => auditReport,
 *   definitions: async ({graph, audit, temperature}) => definitionsArtifact,
 *   routing:     async ({graph, audit, definitions, symbolBindings, temperature}) => routingArtifact,
 * }
 * verifiers: { definitions?: fn, routing?: fn }
 *
 * Phase 2 (deterministic DFS) always runs locally; Phase 3 runs in parallel with it.
 */
export async function runPipeline(input, stages, options = {}) {
  const config = { ...DEFAULT_CONFIG, ...options };
  if (!isPlainObject(stages)) {
    throw new TypeError('stages must be an object');
  }
  for (const key of ['visualParse', 'cqlAudit', 'definitions', 'routing']) {
    if (typeof stages[key] !== 'function') {
      throw new TypeError(`stages.${key} must be a function`);
    }
  }
  const verifiers = isPlainObject(options.verifiers) ? options.verifiers : {};
  const runId = randomUUID();
  const trace = [];
  const record = (phase, status, detail) => {
    trace.push({ phase, status, detail: detail ?? null, at: trace.length });
  };

  // Phase 1: visual parsing + strict schema validation (hard gate)
  record(PHASES.VISUAL_PARSE, 'start');
  const candidate = await stages.visualParse({ input, temperature: config.temperature });
  const validation = validateFlowchartGraph(candidate, { maxNodes: config.maxNodes });
  if (!validation.ok) {
    record(PHASES.VISUAL_PARSE, 'failed', validation.errors);
    const err = makeValidationError(validation.errors);
    err.phase = PHASES.VISUAL_PARSE;
    err.trace = trace;
    throw err;
  }
  const graph = validation.graph;
  record(PHASES.VISUAL_PARSE, 'ok', { nodes: graph.nodes.length, edges: graph.edges.length });

  // Phases 2 and 3 run concurrently after Phase 1 succeeds: the deterministic
  // DFS audit is local CPU work while the node-computability audit is a model
  // stage, so both are started before either is awaited. Trace rows stay in a
  // fixed order (phase2 ok is recorded before phase3 ok) to keep the run record
  // deterministic.
  record(PHASES.GRAPH_AUDIT, 'start');
  record(PHASES.CQL_AUDIT, 'start');
  const [graphAudit, cqlAudit] = await Promise.all([
    (async () => auditGraph(graph, { maxJourneys: config.maxJourneys }))(),
    stages.cqlAudit({ graph, temperature: config.temperature }),
  ]);
  record(PHASES.GRAPH_AUDIT, 'ok', {
    journeys: graphAudit.journeyCount,
    cycles: graphAudit.cycleDetected,
  });
  record(PHASES.CQL_AUDIT, 'ok');

  // Phase 4a: definitions, gated by deterministic verification when required.
  record(PHASES.DEFINITIONS, 'start');
  let definitions = await stages.definitions({
    graph,
    audit: cqlAudit,
    temperature: config.temperature,
  });
  let repairIterations = 0;
  if (config.requireDeterministicVerification && typeof verifiers.definitions === 'function') {
    let verdict = verifyArtifact(definitions, verifiers.definitions);
    while (!verdict.ok && repairIterations < config.maxRepairIterations) {
      repairIterations += 1;
      definitions = await stages.definitions({
        graph,
        audit: cqlAudit,
        temperature: config.temperature,
        repair: { errors: verdict.errors, iteration: repairIterations },
      });
      verdict = verifyArtifact(definitions, verifiers.definitions);
    }
    if (!verdict.ok) {
      record(PHASES.DEFINITIONS, 'failed', verdict.errors);
      const err = new Error(
        `Definitions failed deterministic verification after ${repairIterations} repair iteration(s): ${verdict.errors.join('; ')}`,
      );
      err.name = 'VerificationError';
      err.verificationErrors = verdict.errors;
      // Phase metadata lets the orchestrator separate "the pipeline body
      // (Phases 1-4a) completed" from "a later gate rejected the artifact".
      err.phase = PHASES.DEFINITIONS;
      err.graphAudit = graphAudit;
      err.trace = trace;
      throw err;
    }
  }
  record(PHASES.DEFINITIONS, 'ok', { repairIterations });

  // Phase 4b: routing consumes symbol bindings extracted from definitions.
  record(PHASES.ROUTING, 'start');
  const symbolBindings = isPlainObject(definitions?.symbolBindings)
    ? definitions.symbolBindings
    : {};
  const routingPlan = buildRoutingPredicates(graphAudit.journeys, symbolBindings);
  let routing = await stages.routing({
    graph,
    audit: cqlAudit,
    definitions,
    symbolBindings,
    routingPlan,
    temperature: config.temperature,
  });
  if (config.requireDeterministicVerification && typeof verifiers.routing === 'function') {
    let verdict = verifyArtifact(routing, verifiers.routing);
    let routingRepairs = 0;
    while (!verdict.ok && routingRepairs < config.maxRepairIterations) {
      routingRepairs += 1;
      routing = await stages.routing({
        graph,
        audit: cqlAudit,
        definitions,
        symbolBindings,
        routingPlan,
        temperature: config.temperature,
        repair: { errors: verdict.errors, iteration: routingRepairs },
      });
      verdict = verifyArtifact(routing, verifiers.routing);
    }
    if (!verdict.ok) {
      record(PHASES.ROUTING, 'failed', verdict.errors);
      const err = new Error(
        `Routing failed deterministic verification after ${routingRepairs} repair iteration(s): ${verdict.errors.join('; ')}`,
      );
      err.name = 'VerificationError';
      err.verificationErrors = verdict.errors;
      err.phase = PHASES.ROUTING;
      err.graphAudit = graphAudit;
      err.trace = trace;
      throw err;
    }
  }
  record(PHASES.ROUTING, 'ok');

  return {
    runId,
    graph,
    graphAudit,
    cqlAudit,
    definitions,
    routing,
    routingPlan,
    trace,
    temperature: config.temperature,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator state and DSH plugin wiring
// ---------------------------------------------------------------------------

/**
 * Render the dynamic pipeline context handed to the model.
 *
 * `status`, `journeyCount` and `cycleDetected` describe the last run whose
 * deterministic pipeline body (Phases 1-4a) completed. Those are the facts the
 * model needs to author the next artifact: when a Phase 4b routing gate rejects
 * an artifact, the graph itself was still parsed and audited, so the journey
 * enumeration remains valid input for the repair. `lastError` always reports the
 * most recent attempt, Phase 4b included, so no failed gate is hidden; when the
 * failure happened after the completed body, the note below says so explicitly.
 */
export function renderPipelinePrompt(snapshot = {}) {
  const {
    status = 'idle',
    journeyCount = 0,
    cycleDetected = false,
    lastError = null,
    temperature = DEFAULT_CONFIG.temperature,
    errorAfterCompletedBody = false,
  } = snapshot ?? {};
  const lines = [
    'PathWISE-style fixed pipeline is active.',
    'Phases: 1 visual parse (schema-gated) -> 2 deterministic DFS audit || 3 node computability audit -> 4a definitions (deterministic verifier) -> 4b routing.',
    `All model stages must use temperature ${formatTemperature(temperature)}.`,
    'Non-deterministic model output is permitted only in intermediate authoring artifacts; executable artifacts must pass a deterministic verifier.',
    `Last run: ${status}.`,
  ];
  if (status === 'ok') {
    lines.push(`Enumerated journeys: ${journeyCount}; cycles detected: ${cycleDetected}.`);
  }
  if (lastError) {
    lines.push(`Last error: ${lastError}`);
    if (errorAfterCompletedBody) {
      lines.push(
        'The last error was raised by a phase after the last completed pipeline body (Phase 4b routing).',
      );
    }
  }
  return lines.join('\n');
}

/**
 * Build the orchestrator service without touching a DSH context, so its state
 * machine can be unit tested directly. `apply` provides the same service on a
 * real context and registers the prompt context.
 */
export function createOrchestrator(config = {}) {
  const merged = { ...DEFAULT_CONFIG, ...(isPlainObject(config) ? config : {}) };
  const state = {
    lastRunId: null,
    lastStatus: 'idle',
    lastJourneyCount: 0,
    lastCycleDetected: false,
    lastError: null,
  };
  // Pipeline body = Phases 1-4a. A Phase 4b routing rejection keeps the body at
  // 'ok' (the graph was parsed, audited and defined) while `status()` still
  // reports the attempt as failed with its error.
  let bodyStatus = 'idle';
  let errorAfterCompletedBody = false;

  const service = {
    phases: PHASES,
    nodeTypes: NODE_TYPES,
    config: merged,
    validateFlowchartGraph,
    auditGraph,
    buildRoutingPredicates,
    verifyArtifact,
    async run(input, stages, options = {}) {
      state.lastStatus = 'running';
      try {
        const result = await runPipeline(input, stages, { ...merged, ...options });
        state.lastRunId = result.runId;
        state.lastStatus = 'ok';
        state.lastJourneyCount = result.graphAudit.journeyCount;
        state.lastCycleDetected = result.graphAudit.cycleDetected;
        state.lastError = null;
        bodyStatus = 'ok';
        errorAfterCompletedBody = false;
        return result;
      } catch (err) {
        state.lastStatus = 'failed';
        state.lastError = err && err.message ? err.message : String(err);
        if (err && isPlainObject(err.graphAudit)) {
          state.lastJourneyCount = err.graphAudit.journeyCount;
          state.lastCycleDetected = err.graphAudit.cycleDetected;
        }
        errorAfterCompletedBody = Boolean(err) && err.phase === PHASES.ROUTING;
        bodyStatus = errorAfterCompletedBody ? 'ok' : 'failed';
        throw err;
      }
    },
    status() {
      return { ...state };
    },
    promptSnapshot() {
      return {
        status: bodyStatus,
        journeyCount: state.lastJourneyCount,
        cycleDetected: state.lastCycleDetected,
        lastError: state.lastError,
        temperature: merged.temperature,
        errorAfterCompletedBody,
      };
    },
  };

  return service;
}

export function apply(ctx, config = {}) {
  const service = createOrchestrator(config);

  ctx.provide(`${PREFIX}Orchestrator`, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: `${PREFIX}PipelineState`,
      order: 900,
      text: () => renderPipelinePrompt(service.promptSnapshot()),
    });
  }

  return service;
}
