// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  validateFlowchartGraph,
  auditGraph,
  buildRoutingPredicates,
  verifyArtifact,
  runPipeline,
  createOrchestrator,
  renderPipelinePrompt,
  formatTemperature,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Fixtures (expected values are hand-derived, not produced by the functions)
// ---------------------------------------------------------------------------

function node(id, type, text = '') {
  return { id, type, text, bbox: { x: 0.5, y: 0.5, w: 0.1, h: 0.1 } };
}

function linearGraph() {
  return {
    nodes: [
      node('n1', 'start_block', 'start'),
      node('n2', 'criteria_block', 'criterion'),
      node('n3', 'end_block', 'end'),
    ],
    edges: [
      { source: 'n1', target: 'n2' },
      { source: 'n2', target: 'n3' },
    ],
  };
}

function branchingGraph() {
  return {
    nodes: [
      node('s', 'start_block'),
      node('a', 'decision_diamond'),
      node('b', 'criteria_block'),
      node('e1', 'end_block'),
      node('e2', 'end_block'),
    ],
    edges: [
      { source: 's', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'a', target: 'e1' },
      { source: 'b', target: 'e2' },
    ],
  };
}

function cyclicGraph() {
  return {
    nodes: [
      node('s', 'start_block'),
      node('a', 'process_block'),
      node('b', 'process_block'),
      node('e', 'end_block'),
    ],
    edges: [
      { source: 's', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'b', target: 'a' },
      { source: 'b', target: 'e' },
    ],
  };
}

// ---------------------------------------------------------------------------
// Unit tests: schema validation
// ---------------------------------------------------------------------------

test('validateFlowchartGraph accepts a well-formed graph', () => {
  const result = validateFlowchartGraph(linearGraph());
  assert.equal(result.ok, true);
  assert.equal(result.graph.nodes.length, 3);
  assert.equal(result.graph.edges.length, 2);
});

test('validateFlowchartGraph rejects unknown node type', () => {
  const g = linearGraph();
  g.nodes[1].type = 'mystery_block';
  const result = validateFlowchartGraph(g);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('type')));
});

test('validateFlowchartGraph rejects out-of-range bbox', () => {
  const g = linearGraph();
  g.nodes[0].bbox.x = 1.5;
  const result = validateFlowchartGraph(g);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('bbox.x')));
});

test('validateFlowchartGraph rejects dangling edge endpoints', () => {
  const g = linearGraph();
  g.edges.push({ source: 'n1', target: 'ghost' });
  const result = validateFlowchartGraph(g);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('ghost')));
});

test('validateFlowchartGraph rejects duplicate node ids', () => {
  const g = linearGraph();
  g.nodes.push(node('n1', 'annotation'));
  const result = validateFlowchartGraph(g);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('duplicate')));
});

test('validateFlowchartGraph rejects non-object input', () => {
  assert.equal(validateFlowchartGraph(null).ok, false);
  assert.equal(validateFlowchartGraph('x').ok, false);
  assert.equal(validateFlowchartGraph([]).ok, false);
});

// ---------------------------------------------------------------------------
// Unit tests: deterministic DFS audit
// ---------------------------------------------------------------------------

test('auditGraph enumerates a single linear journey', () => {
  const { graph } = validateFlowchartGraph(linearGraph());
  const audit = auditGraph(graph);
  assert.equal(audit.journeyCount, 1);
  assert.deepEqual(audit.journeys[0], ['n1', 'n2', 'n3']);
  assert.equal(audit.cycleDetected, false);
  assert.equal(audit.avgSteps, 3);
});

test('auditGraph enumerates both branches', () => {
  const { graph } = validateFlowchartGraph(branchingGraph());
  const audit = auditGraph(graph);
  assert.equal(audit.journeyCount, 2);
  const asStrings = audit.journeys.map((j) => j.join('>'));
  assert.deepEqual(asStrings.sort(), ['s>a>b>e2', 's>a>e1']);
});

test('auditGraph marks cyclic re-entry with LOOP suffix', () => {
  const { graph } = validateFlowchartGraph(cyclicGraph());
  const audit = auditGraph(graph);
  assert.equal(audit.cycleDetected, true);
  const loopJourney = audit.journeys.find((j) => j.some((id) => id.endsWith('(LOOP)')));
  assert.ok(loopJourney, 'expected a LOOP-marked journey');
  assert.ok(loopJourney.includes('a(LOOP)'));
});

test('auditGraph reports orphan and dead-end nodes', () => {
  const g = {
    nodes: [
      node('s', 'start_block'),
      node('e', 'end_block'),
      node('orphan', 'process_block'),
      node('dead', 'process_block'),
    ],
    edges: [
      { source: 's', target: 'e' },
      { source: 's', target: 'dead' },
      // 'orphan' needs an outgoing edge, otherwise it is also a dead end and the
      // two reported categories would overlap.
      { source: 'orphan', target: 'e' },
    ],
  };
  const { graph } = validateFlowchartGraph(g);
  const audit = auditGraph(graph);
  assert.deepEqual(audit.orphanNodes, ['orphan']);
  assert.deepEqual(audit.deadEndNodes, ['dead']);
});

test('auditGraph respects maxJourneys and flags truncation', () => {
  const { graph } = validateFlowchartGraph(branchingGraph());
  const audit = auditGraph(graph, { maxJourneys: 1 });
  assert.equal(audit.journeyCount, 1);
  assert.equal(audit.truncated, true);
});

// ---------------------------------------------------------------------------
// Unit tests: routing predicates
// ---------------------------------------------------------------------------

test('buildRoutingPredicates conjoins intermediate node definitions', () => {
  const result = buildRoutingPredicates(
    [['s', 'a', 'e1']],
    { s: 'IsStart', a: 'IsDecision' },
  );
  assert.equal(result.predicates.length, 1);
  assert.equal(result.predicates[0].expression, 'IsStart and IsDecision');
  assert.equal(result.predicates[0].complete, true);
  assert.deepEqual(result.missingBindings, []);
});

test('buildRoutingPredicates reports missing symbol bindings', () => {
  const result = buildRoutingPredicates([['s', 'a', 'e1']], { s: 'IsStart' });
  assert.deepEqual(result.missingBindings, ['a']);
  assert.equal(result.predicates[0].complete, false);
});

test('buildRoutingPredicates rejects malformed input', () => {
  assert.throws(() => buildRoutingPredicates('nope', {}), TypeError);
  assert.throws(() => buildRoutingPredicates([], null), TypeError);
  assert.throws(() => buildRoutingPredicates([[]], {}), TypeError);
});

// ---------------------------------------------------------------------------
// Unit tests: verification gate
// ---------------------------------------------------------------------------

test('verifyArtifact returns structured verdict', () => {
  assert.deepEqual(verifyArtifact('x', () => ({ ok: true })), { ok: true, errors: [] });
  assert.deepEqual(verifyArtifact('x', () => ({ ok: false, errors: ['bad'] })), {
    ok: false,
    errors: ['bad'],
  });
});

test('verifyArtifact rejects non-function verifier and bad return shape', () => {
  assert.throws(() => verifyArtifact('x', null), TypeError);
  assert.throws(() => verifyArtifact('x', () => 'nope'), TypeError);
});

// ---------------------------------------------------------------------------
// Unit tests: pipeline
// ---------------------------------------------------------------------------

function makeStages(overrides = {}) {
  const calls = [];
  const stages = {
    async visualParse({ temperature }) {
      calls.push(['visualParse', temperature]);
      return linearGraph();
    },
    async cqlAudit({ temperature }) {
      calls.push(['cqlAudit', temperature]);
      return { nodes: [{ id: 'n2', computable: true }] };
    },
    async definitions({ temperature }) {
      calls.push(['definitions', temperature]);
      return { symbolBindings: { n1: 'IsStart', n2: 'IsCriterion' } };
    },
    async routing({ temperature }) {
      calls.push(['routing', temperature]);
      return { defines: ['Path1'] };
    },
    ...overrides,
  };
  return { stages, calls };
}

test('runPipeline executes all phases at temperature 0.0', async () => {
  const { stages, calls } = makeStages();
  const result = await runPipeline('doc', stages);
  assert.equal(result.temperature, 0);
  assert.equal(result.graphAudit.journeyCount, 1);
  assert.equal(result.routingPlan.predicates[0].expression, 'IsStart and IsCriterion');
  for (const [, temp] of calls) {
    assert.equal(temp, 0);
  }
  // Phases 2 and 3 are started concurrently, so their 'ok' rows may interleave;
  // the fixed contract is the first-appearance order of the five phases.
  const firstAppearance = [];
  for (const row of result.trace) {
    if (!firstAppearance.includes(row.phase)) {
      firstAppearance.push(row.phase);
    }
  }
  assert.deepEqual(firstAppearance, [
    'phase1_visual_parse',
    'phase2_graph_audit',
    'phase3_cql_audit',
    'phase4a_definitions',
    'phase4b_routing',
  ]);
  const indexOf = (phase, status) =>
    result.trace.findIndex((row) => row.phase === phase && row.status === status);
  assert.ok(indexOf('phase1_visual_parse', 'ok') < indexOf('phase2_graph_audit', 'start'));
  assert.ok(indexOf('phase1_visual_parse', 'ok') < indexOf('phase3_cql_audit', 'start'));
});

test('runPipeline throws ValidationError on schema failure and stops', async () => {
  const { stages, calls } = makeStages({
    async visualParse() {
      return { nodes: [{ id: 'x', type: 'bogus', text: '', bbox: {} }], edges: [] };
    },
  });
  await assert.rejects(() => runPipeline('doc', stages), (err) => {
    assert.equal(err.name, 'ValidationError');
    assert.ok(Array.isArray(err.validationErrors));
    return true;
  });
  assert.equal(calls.length, 0);
});

test('runPipeline repairs definitions up to maxRepairIterations then fails', async () => {
  let attempts = 0;
  const { stages } = makeStages({
    async definitions() {
      attempts += 1;
      return { symbolBindings: {} };
    },
  });
  await assert.rejects(
    () =>
      runPipeline('doc', stages, {
        maxRepairIterations: 2,
        verifiers: { definitions: () => ({ ok: false, errors: ['syntax'] }) },
      }),
    (err) => {
      assert.equal(err.name, 'VerificationError');
      assert.deepEqual(err.verificationErrors, ['syntax']);
      return true;
    },
  );
  assert.equal(attempts, 3);
});

test('runPipeline succeeds after a repair iteration', async () => {
  let attempts = 0;
  const { stages } = makeStages({
    async definitions({ repair }) {
      attempts += 1;
      return { symbolBindings: {}, repaired: Boolean(repair) };
    },
  });
  const result = await runPipeline('doc', stages, {
    maxRepairIterations: 3,
    verifiers: { definitions: (a) => ({ ok: a.repaired === true }) },
  });
  assert.equal(attempts, 2);
  assert.equal(result.definitions.repaired, true);
});

test('runPipeline rejects missing stage functions', async () => {
  await assert.rejects(() => runPipeline('doc', {}), TypeError);
  await assert.rejects(() => runPipeline('doc', null), TypeError);
});

// ---------------------------------------------------------------------------
// Orchestrator state machine and model-facing prompt context
// ---------------------------------------------------------------------------

function branchStages(overrides = {}) {
  return {
    async visualParse() {
      return branchingGraph();
    },
    async cqlAudit() {
      return { nodes: [{ id: 'a', computable: true }] };
    },
    async definitions() {
      return { symbolBindings: { s: 'IsStart', a: 'IsDecision', b: 'IsCriterion' } };
    },
    async routing() {
      return { defines: ['Path1', 'Path2'] };
    },
    ...overrides,
  };
}

test('formatTemperature keeps the fixed one-decimal sampling notation', () => {
  assert.equal(formatTemperature(0), '0.0');
  assert.equal(formatTemperature(0.0), '0.0');
  assert.equal(formatTemperature(0.2), '0.2');
  assert.equal(formatTemperature('0'), '0.0');
  assert.equal(formatTemperature(1), '1.0');
});

test('renderPipelinePrompt starts idle with the paper fixed-pipeline facts', () => {
  const service = createOrchestrator();
  const text = renderPipelinePrompt(service.promptSnapshot());
  assert.ok(text.includes('PathWISE-style fixed pipeline is active.'));
  assert.ok(text.includes('temperature 0.0'));
  assert.ok(text.includes('deterministic verifier'));
  assert.ok(text.includes('Last run: idle'));
  assert.equal(text.includes('Enumerated journeys'), false);
  assert.equal(text.includes('Last error'), false);
});

test('renderPipelinePrompt reports a routing error without inventing a body status', () => {
  const text = renderPipelinePrompt({
    status: 'ok',
    journeyCount: 2,
    cycleDetected: false,
    lastError: 'Routing failed deterministic verification after 1 repair iteration(s): E_ROUTING_COVERAGE',
    errorAfterCompletedBody: true,
  });
  assert.ok(text.includes('Last run: ok'));
  assert.ok(text.includes('Enumerated journeys: 2; cycles detected: false.'));
  assert.ok(text.includes('Last error: Routing failed deterministic verification'));
  assert.ok(text.includes('Phase 4b routing'));
});

test('createOrchestrator records an accepted run in status and prompt', async () => {
  const service = createOrchestrator();
  const result = await service.run('branch-doc', branchStages());
  assert.equal(result.graphAudit.journeyCount, 2);
  assert.equal(result.temperature, 0);
  assert.equal(result.routingPlan.predicates.length, 2);

  const status = service.status();
  assert.equal(status.lastStatus, 'ok');
  assert.equal(status.lastJourneyCount, 2);
  assert.equal(status.lastCycleDetected, false);
  assert.equal(status.lastError, null);
  assert.equal(status.lastRunId, result.runId);

  const text = renderPipelinePrompt(service.promptSnapshot());
  assert.ok(text.includes('Last run: ok'));
  assert.ok(text.includes('Enumerated journeys: 2; cycles detected: false.'));
  assert.equal(text.includes('Last error'), false);
});

test('createOrchestrator keeps the audited body after a Phase 4b rejection', async () => {
  const service = createOrchestrator({ maxRepairIterations: 1 });
  let routingCalls = 0;
  const stages = branchStages({
    async routing() {
      routingCalls += 1;
      return { defines: [] };
    },
  });
  await assert.rejects(
    () =>
      service.run('branch-doc', stages, {
        verifiers: { routing: () => ({ ok: false, errors: ['E_ROUTING_COVERAGE'] }) },
      }),
    (err) => {
      assert.equal(err.name, 'VerificationError');
      assert.deepEqual(err.verificationErrors, ['E_ROUTING_COVERAGE']);
      return true;
    },
  );
  assert.equal(routingCalls, 2);

  const status = service.status();
  assert.equal(status.lastStatus, 'failed');
  assert.ok(status.lastError.includes('Routing failed deterministic verification'));
  // The graph was parsed and audited, so the journey enumeration stays valid.
  assert.equal(status.lastJourneyCount, 2);
  assert.equal(status.lastCycleDetected, false);

  const text = renderPipelinePrompt(service.promptSnapshot());
  assert.ok(text.includes('Last run: ok'));
  assert.ok(text.includes('Enumerated journeys: 2; cycles detected: false.'));
  assert.ok(text.includes('Last error: Routing failed deterministic verification'));
  assert.ok(text.includes('Phase 4b routing'));
});

test('createOrchestrator reports a Phase 4a rejection as a failed body', async () => {
  const service = createOrchestrator({ maxRepairIterations: 1 });
  let definitionsCalls = 0;
  const stages = branchStages({
    async definitions() {
      definitionsCalls += 1;
      return { symbolBindings: { s: 'IsStart', a: 'IsDecision', b: 'IsCriterion' } };
    },
  });
  await assert.rejects(
    () =>
      service.run('branch-doc', stages, {
        verifiers: { definitions: () => ({ ok: false, errors: ['E_DEF'] }) },
      }),
    (err) => {
      assert.equal(err.name, 'VerificationError');
      assert.deepEqual(err.verificationErrors, ['E_DEF']);
      return true;
    },
  );
  assert.equal(definitionsCalls, 2);
  const status = service.status();
  assert.equal(status.lastStatus, 'failed');
  const text = renderPipelinePrompt(service.promptSnapshot());
  assert.ok(text.includes('Last run: failed'));
  assert.ok(text.includes('Last error: Definitions failed deterministic verification'));
  assert.equal(text.includes('Enumerated journeys'), false);
  assert.equal(text.includes('Phase 4b routing'), false);
});

test('createOrchestrator exposes a schema gate failure without a journey count', async () => {
  const service = createOrchestrator();
  let calls = 0;
  const stages = branchStages({
    async visualParse() {
      calls += 1;
      return { nodes: [{ id: 'x', type: 'bogus', text: '', bbox: {} }], edges: [] };
    },
    async cqlAudit() {
      calls += 1;
      return {};
    },
  });
  await assert.rejects(
    () => service.run('bad-doc', stages),
    (err) => {
      assert.equal(err.name, 'ValidationError');
      assert.ok(err.validationErrors.length > 0);
      assert.equal(err.phase, 'phase1_visual_parse');
      return true;
    },
  );
  assert.equal(calls, 1);
  const status = service.status();
  assert.equal(status.lastStatus, 'failed');
  assert.ok(status.lastError.includes('Flowchart schema validation failed'));
  const text = renderPipelinePrompt(service.promptSnapshot());
  assert.ok(text.includes('Last run: failed'));
  assert.ok(text.includes('Last error: Flowchart schema validation failed'));
  assert.equal(text.includes('Enumerated journeys'), false);
});

// ---------------------------------------------------------------------------
// Runtime check against a real DSH profile context
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId } = helpers ?? {};
  assert.equal(name, 'pathwise-pipeline-orchestration');
  assert.ok(Array.isArray(inject) && inject.includes('systemPrompt'));

  // The host has already applied this plugin for the check profile, so the
  // self-test reads the installed service instead of applying it a second time
  // (a second apply would register a duplicate prompt context).
  assert.ok(
    ctx && ctx.reflect && typeof ctx.reflect.get === 'function',
    'runtimeCheck requires the real DSH host context',
  );
  const service = ctx.reflect.get('pathwisePipelineOrchestrator');
  assert.ok(service, 'the installed plugin must provide pathwisePipelineOrchestrator');
  assert.equal(typeof service.run, 'function');
  assert.equal(typeof service.status, 'function');
  assert.deepEqual(Object.values(service.phases).sort(), [
    'phase1_visual_parse',
    'phase2_graph_audit',
    'phase3_cql_audit',
    'phase4a_definitions',
    'phase4b_routing',
  ]);
  assert.ok(Array.isArray(service.nodeTypes) && service.nodeTypes.includes('decision_diamond'));
  assert.equal(service.config.temperature, 0);

  const findContext = (assembled) => {
    const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
    return contexts.find(
      (entry) => entry && typeof entry.name === 'string' && entry.name.startsWith('pathwisePipeline'),
    );
  };

  // Idle state before this check drives the pipeline.
  const idleEntry = findContext(await ctx.systemPrompt.assemble({}));
  assert.ok(idleEntry, 'the plugin must register a pathwisePipeline prompt context');
  assert.equal(typeof idleEntry.text, 'string');
  assert.ok(idleEntry.text.includes('PathWISE-style fixed pipeline is active.'));
  assert.ok(idleEntry.text.includes('temperature 0.0'));
  assert.ok(idleEntry.text.includes('deterministic verifier'));
  assert.ok(idleEntry.text.includes('Last run: idle'));

  // Real pipeline execution through the installed service.
  const result = await service.run('runtime-doc', branchStages());
  assert.equal(result.graphAudit.journeyCount, 2);
  assert.equal(result.temperature, 0);
  assert.equal(result.routingPlan.predicates.length, 2);
  assert.equal(service.status().lastStatus, 'ok');

  const okEntry = findContext(await ctx.systemPrompt.assemble({}));
  assert.ok(okEntry.text.includes('Last run: ok'));
  assert.ok(okEntry.text.includes('Enumerated journeys: 2; cycles detected: false.'));

  // Rejection path: a schema-invalid graph must throw ValidationError and the
  // prompt must expose that failure instead of a stale journey count.
  await assert.rejects(
    () =>
      service.run(
        'bad-runtime-doc',
        branchStages({
          async visualParse() {
            return { nodes: [{ id: 'x', type: 'not_a_type', text: '', bbox: {} }], edges: [] };
          },
        }),
      ),
    (err) => {
      assert.equal(err.name, 'ValidationError');
      assert.ok(err.validationErrors.length > 0);
      return true;
    },
  );
  assert.equal(service.status().lastStatus, 'failed');
  const failedEntry = findContext(await ctx.systemPrompt.assemble({}));
  assert.ok(failedEntry.text.includes('Last run: failed'));
  assert.ok(failedEntry.text.includes('Flowchart schema validation failed'));

  return { ok: true, entryId: entryId ?? null, journeys: result.graphAudit.journeyCount };
}
