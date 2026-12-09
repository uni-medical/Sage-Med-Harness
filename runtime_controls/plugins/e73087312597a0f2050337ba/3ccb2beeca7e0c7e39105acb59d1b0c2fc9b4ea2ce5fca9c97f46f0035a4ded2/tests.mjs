// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import plugin, {
  NAME,
  draftPlan,
  verifyContext,
  verifyIntegrity,
  runPreExecutionCheck,
  evaluatePostExecution,
  weightedVote,
  reachConsensus,
  runDebate,
  createPipelineState,
  advanceStage,
  requestRevision,
  buildPromptSection,
  apply,
} from './index.mjs';

const TOOLS = [
  { name: 'loadEmbeddings', requiredParams: ['cellType'] },
  { name: 'retrieveTargets', requiredParams: ['disease'], alternatives: ['loadFallbackEmbeddings'] },
  { name: 'enrichPathways', requiredParams: ['genes'] },
];

const GOOD_PLAN = {
  objective: 'Nominate candidate targets for hepatoblastoma using embedding retrieval',
  steps: [
    {
      index: 0,
      objective: 'Load tumour cell embeddings for hepatoblastoma',
      tool: 'loadEmbeddings',
      params: { cellType: 'hepatoblastoma' },
    },
    {
      index: 1,
      objective: 'Retrieve candidate target genes for hepatoblastoma',
      tool: 'retrieveTargets',
      params: { disease: 'hepatoblastoma' },
    },
  ],
};

const BAD_CONTEXT_PLAN = {
  objective: 'Nominate candidates for a rare paediatric liver tumour',
  steps: [
    { index: 0, objective: 'Retrieve targets without a disease', tool: 'retrieveTargets', params: {} },
    { index: 1, objective: 'Call a tool that was never registered', tool: 'mysteryTool', params: { value: 1 } },
  ],
};

const BAD_INTEGRITY_PLAN = {
  objective: 'Find',
  steps: [
    { index: 0, objective: 'Use a hallucinated tool', tool: 'inventedTool', params: { value: 1 } },
    { index: 1, objective: 'Retrieve targets without parameters', tool: 'retrieveTargets', params: {} },
  ],
};

function createFakeContext() {
  const provided = new Map();
  const sections = [];
  const listeners = new Map();
  const ctx = {
    provided,
    sections,
    listeners,
    provide(name, value) {
      provided.set(name, value);
      return () => provided.delete(name);
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
    },
    on(name, handler) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(handler);
      return () => {};
    },
  };
  ctx.emit = (...args) => {
    const [name, ...rest] = args;
    const handlers = listeners.get(name) ?? [];
    return handlers.reduce((previous, handler) => Promise.resolve(previous).then(() => handler(...rest)), Promise.resolve(undefined));
  };
  return ctx;
}

function bashExecution(argumentsObject, agent = { name: 'agent' }) {
  return { name: 'bash', arguments: argumentsObject, agent };
}

test('draftPlan materializes required params and rejects unknown or empty tool lists', () => {
  const plan = draftPlan('Nominate targets for hepatoblastoma', TOOLS, { tools: ['loadEmbeddings'] });
  assert.deepEqual(plan.steps, [
    { index: 0, objective: 'Nominate targets for hepatoblastoma', tool: 'loadEmbeddings', params: { cellType: null } },
  ]);
  assert.throws(
    () => draftPlan('Nominate targets for hepatoblastoma', TOOLS, { tools: ['missingTool'] }),
    /unknown tool in plan draft/,
  );
  assert.throws(
    () => draftPlan('Nominate targets for hepatoblastoma', TOOLS, { tools: [] }),
    /at least one/,
  );
});

test('verifyContext reports ordered issues with registry alternatives', () => {
  const report = verifyContext(BAD_CONTEXT_PLAN, TOOLS);
  assert.equal(report.ok, false);
  assert.equal(report.issues.length, 2);
  assert.equal(report.issues[0].step, 0);
  assert.equal(report.issues[0].kind, 'missing-params');
  assert.match(report.issues[0].message, /disease/);
  assert.deepEqual(report.issues[0].suggestions, ['loadFallbackEmbeddings']);
  assert.equal(report.issues[1].step, 1);
  assert.equal(report.issues[1].kind, 'unknown-tool');
  assert.match(report.issues[1].message, /mysteryTool/);
  assert.equal(verifyContext(GOOD_PLAN, TOOLS).ok, true);
});

test('verifyContext treats blank strings as missing parameters', () => {
  const report = verifyContext(
    {
      objective: 'Load embeddings for a tumour type',
      steps: [{ index: 0, objective: 'Load embeddings', tool: 'loadEmbeddings', params: { cellType: '   ' } }],
    },
    TOOLS,
  );
  assert.equal(report.ok, false);
  assert.equal(report.issues[0].kind, 'missing-params');
});

test('verifyIntegrity passes a coherent plan and fails on ambiguity, hallucination and missing parameters', () => {
  const good = verifyIntegrity(GOOD_PLAN, TOOLS);
  assert.equal(good.ok, true);
  assert.equal(good.revisionRequest, null);
  for (const criterion of Object.values(good.criteria)) {
    assert.equal(criterion.pass, true);
    assert.ok(Array.isArray(criterion.notes));
  }

  const bad = verifyIntegrity(BAD_INTEGRITY_PLAN, TOOLS);
  assert.equal(bad.ok, false);
  assert.ok(bad.revisionRequest.failedCriteria.includes('clarity'));
  assert.ok(bad.revisionRequest.failedCriteria.includes('toolUseFidelity'));
  assert.ok(bad.revisionRequest.failedCriteria.includes('parameterPrecision'));
  assert.ok(bad.revisionRequest.failedCriteria.includes('hallucinationRisk'));
  assert.match(bad.revisionRequest.message, /integrity/);
});

test('verifyIntegrity flags a plan that repeats an identical step', () => {
  const report = verifyIntegrity(
    {
      objective: 'Load embeddings twice for the same tumour type',
      steps: [
        { index: 0, objective: 'Load embeddings', tool: 'loadEmbeddings', params: { cellType: 'hepatoblastoma' } },
        { index: 1, objective: 'Load embeddings', tool: 'loadEmbeddings', params: { cellType: 'hepatoblastoma' } },
      ],
    },
    TOOLS,
  );
  assert.equal(report.criteria.logicalCoherence.pass, false);
});

test('runPreExecutionCheck rejects unknown tools and missing parameters', () => {
  assert.equal(
    runPreExecutionCheck({ index: 0, objective: 'Retrieve targets', tool: 'retrieveTargets', params: { disease: 'HCC' } }, TOOLS).ok,
    true,
  );
  assert.match(
    runPreExecutionCheck({ index: 0, objective: 'Retrieve targets', tool: 'retrieveTargets', params: {} }, TOOLS).reason,
    /disease/,
  );
  assert.match(
    runPreExecutionCheck({ index: 0, objective: 'Call nonsense', tool: 'nonsense', params: {} }, TOOLS).reason,
    /unknown tool/i,
  );
});

test('evaluatePostExecution rejects errors, blank output and short output', () => {
  assert.equal(evaluatePostExecution({ index: 0, objective: 'Retrieve candidate targets', tool: 'retrieveTargets' }, { output: 'EGFR, MYC' }).ok, true);
  const errored = evaluatePostExecution({ index: 0, objective: 'Retrieve candidate targets', tool: 'retrieveTargets' }, { output: '', error: 'timeout' });
  assert.equal(errored.ok, false);
  assert.match(errored.reasons[0], /execution error: timeout/);
  assert.equal(evaluatePostExecution({ index: 0, objective: 'Retrieve candidate targets', tool: 'retrieveTargets' }, { output: '   ' }).ok, false);
  const short = evaluatePostExecution({ index: 0, objective: 'Retrieve candidate targets', tool: 'retrieveTargets' }, { output: 'ok' }, { minOutputLength: 8 });
  assert.equal(short.ok, false);
  assert.equal(short.tool, 'retrieveTargets');
});

test('weightedVote ranks evidence by accumulated confidence', () => {
  const { ranked, totalWeight } = weightedVote([
    { source: 'backbone', text: 'keep the pathway tier', confidence: 0.1 },
    { source: 'analysis', text: 'prioritise the CRISPR screen hits', confidence: 0.8 },
    { source: 'literature', text: 'support MYC amplification', confidence: 0.3 },
  ]);
  assert.deepEqual(ranked.map((entry) => entry.source), ['analysis', 'literature', 'backbone']);
  assert.ok(Math.abs(ranked[0].weight - 0.8) < 1e-9);
  assert.ok(Math.abs(ranked[2].weight - 0.1) < 1e-9);
  assert.ok(Math.abs(totalWeight - 1.2) < 1e-9);
  assert.throws(() => weightedVote([{ source: 'analysis', text: 'x', confidence: 1.5 }]), /\[0, 1\]/);
});

test('reachConsensus requires a threshold share and abstains without weight', () => {
  const decided = reachConsensus(
    [
      { source: 'analysis', text: 'MYC is the top target', confidence: 0.9 },
      { source: 'literature', text: 'MYC already has literature support', confidence: 0.1 },
    ],
    { threshold: 0.5 },
  );
  assert.equal(decided.consensus, true);
  assert.equal(decided.winner, 'analysis');

  const split = reachConsensus([
    { source: 'analysis', text: 'MYC', confidence: 0.4 },
    { source: 'literature', text: 'MYCN', confidence: 0.3 },
    { source: 'backbone', text: 'LIN28B', confidence: 0.3 },
  ]);
  assert.equal(split.consensus, false);
  assert.equal(split.abstain, true);

  const weightless = reachConsensus([
    { source: 'analysis', text: 'MYC', confidence: 0 },
    { source: 'literature', text: 'MYCN', confidence: 0 },
  ]);
  assert.equal(weightless.abstain, true);
  assert.equal(weightless.winner, null);
  assert.throws(() => reachConsensus([{ source: 'analysis', text: 'x', confidence: 0.5 }], { threshold: 1.5 }), /\[0, 1\]/);
});

test('runDebate bumps non-leaders and never mutates its input', () => {
  const input = [
    { source: 'analysis', text: 'MYC is the top target', confidence: 0.4 },
    { source: 'literature', text: 'MYCN has stronger evidence', confidence: 0.4 },
    { source: 'backbone', text: 'LIN28B fits the lineage', confidence: 0.2 },
  ];
  const snapshot = JSON.parse(JSON.stringify(input));
  const result = runDebate(input, { threshold: 0.99, maxRounds: 1 });
  assert.equal(result.rounds, 1);
  assert.equal(result.abstain, true);
  assert.equal(result.arguments.length, 3);
  assert.deepEqual(input, snapshot);
  assert.equal(runDebate(input, { threshold: 0.99, maxRounds: 0 }).rounds, 0);
  assert.throws(() => runDebate(input, { maxRounds: -1 }), /non-negative/);
});

test('advanceStage rejects unknown stages', () => {
  const state = createPipelineState({ maxRevisions: 1 });
  assert.equal(state.stage, 'idle');
  assert.equal(advanceStage(state, 'context').stage, 'context');
  assert.throws(() => advanceStage(state, 'bogus'), /unknown stage/);
});

test('requestRevision increments until the budget is exhausted, then blocks', () => {
  let state = createPipelineState({ maxRevisions: 2 });
  state = requestRevision(state, { failedCriteria: ['clarity'], message: 'first' });
  assert.equal(state.revisions, 1);
  assert.equal(state.stage, 'plan');
  state = requestRevision(state, { failedCriteria: ['clarity'], message: 'second' });
  assert.equal(state.revisions, 2);
  const exhausted = requestRevision(state, { failedCriteria: ['clarity'], message: 'third' });
  assert.equal(exhausted.exhausted, true);
  assert.equal(exhausted.stage, 'blocked');
  assert.equal(exhausted.revisions, 2);
  assert.match(buildPromptSection(exhausted), /Pipeline stage: blocked/);
  assert.match(buildPromptSection(exhausted), /Revisions used: 2\/2/);
});

test('buildPromptSection renders live stage, revision usage and the last failure', () => {
  let state = createPipelineState({ maxRevisions: 3 });
  assert.match(buildPromptSection(state), /Pipeline stage: idle/);
  assert.match(buildPromptSection(state), /Revisions used: 0\/3/);
  state = {
    ...state,
    executions: [{ tool: 'bash', ok: false, exitCode: 7, output: 'boom', failure: 'exit code: 7' }],
    lastFailure: 'exit code: 7',
    lastRevisionRequest: { failedCriteria: ['toolUseFidelity'], message: 'execution failed' },
  };
  const text = buildPromptSection(state);
  assert.match(text, /Pipeline stage: idle/);
  assert.match(text, /exit code: 7/);
  assert.match(text, /Last revision request: execution failed/);
});

test('apply registers exactly one prefixed pipeline service and prompt section', () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 2 });
  assert.equal(ctx.sections.length, 1);
  assert.match(ctx.sections[0].name, /medea/i);
  assert.match(ctx.sections[0].text(), /Pipeline stage: idle/);
  assert.ok(ctx.provided.has('medeaOrchestratorPipeline'));
  assert.equal(ctx.provided.get('medeaOrchestratorPipeline'), service);
  for (const op of [
    'getState',
    'advanceStage',
    'requestRevision',
    'buildPromptSection',
    'draftPlan',
    'verifyContext',
    'verifyIntegrity',
    'runPreExecutionCheck',
    'evaluatePostExecution',
    'weightedVote',
    'reachConsensus',
    'runDebate',
  ]) {
    assert.equal(typeof service[op], 'function', `${op} must be exposed`);
  }
  assert.equal(service.draftPlan, draftPlan);
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(plugin.name, NAME);
});

test('apply writes state transitions back into the live service and prompt', () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 3 });
  service.advanceStage('context');
  assert.equal(service.getState().stage, 'context');
  assert.match(ctx.sections[0].text(), /Pipeline stage: context/);
  service.requestRevision({ failedCriteria: ['clarity'], message: 'tighten the objective' });
  assert.equal(service.getState().revisions, 1);
  assert.match(ctx.sections[0].text(), /Revisions used: 1\/3/);
  const snapshot = service.getState();
  snapshot.executions.push({ tool: 'mutated' });
  assert.equal(service.getState().executions.length, 0);
});

test('tool events drive the live pipeline from execution to consensus', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 3 });
  const exec = bashExecution({ description: 'Print the MEDEA integration marker', command: "printf 'MEDEA-INTEGRATION-MARKER\\n'" });

  const decision = await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  assert.deepEqual(decision, { kind: 'allow' });
  assert.equal(service.getState().stage, 'execute');
  assert.equal(service.getState().lastPreExecution.ok, true);
  assert.equal(service.getState().planSteps.length, 1);
  assert.equal(service.getState().planSteps[0].tool, 'bash');

  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: 'MEDEA-INTEGRATION-MARKER\n' }] });
  const state = service.getState();
  assert.equal(state.stage, 'consensus');
  assert.equal(state.executions.length, 1);
  assert.equal(state.executions[0].ok, true);
  assert.equal(state.executions[0].exitCode, null);
  assert.equal(state.lastFailure, null);
  assert.match(service.buildPromptSection(), /Pipeline stage: consensus/);
  assert.match(service.buildPromptSection(), /Last tool: bash succeeded/);
});

test('a failed shell exit consumes one revision and never unblocks', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 2 });
  const exec = bashExecution({ description: 'Run a command that exits with code 7', command: 'exit 7' });

  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: '[exit code: 7]' }] });
  let state = service.getState();
  assert.equal(state.revisions, 1);
  assert.equal(state.stage, 'plan');
  assert.equal(state.executions[0].exitCode, 7);
  assert.equal(state.executions[0].ok, false);
  assert.match(service.buildPromptSection(), /exit code: 7/);

  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: '[exit code: 7]' }] });
  state = service.getState();
  assert.equal(state.revisions, 2);
  assert.equal(state.stage, 'plan');

  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: '[exit code: 7]' }] });
  state = service.getState();
  assert.equal(state.revisions, 2);
  assert.equal(state.stage, 'blocked');
  assert.match(service.buildPromptSection(), /Pipeline stage: blocked/);

  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: '[exit code: 7]' }] });
  state = service.getState();
  assert.equal(state.revisions, 2);
  assert.equal(state.stage, 'blocked');
});

test('a successful shell run does not unblock a blocked pipeline', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 0 });
  const exec = bashExecution({ description: 'Print something useful', command: 'printf hello' });
  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: 'hello' }] });
  assert.equal(service.getState().stage, 'consensus');
  service.requestRevision({ failedCriteria: ['clarity'], message: 'budget already exhausted' });
  assert.equal(service.getState().stage, 'blocked');
  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: 'hello' }] });
  assert.equal(service.getState().stage, 'blocked');
});

test('the pre-execution gate denies shell calls that miss a required parameter', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 2 });
  const exec = bashExecution({ command: 'printf hello' });
  const decision = await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  assert.equal(decision.kind, 'deny');
  assert.match(decision.reason, /description/);
  assert.equal(service.getState().lastPreExecution.ok, false);
});

test('tool calls from outside an agent are observed as plain calls', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 2 });
  const exec = { name: 'bash', arguments: { description: 'external', command: 'true' } };
  const decision = await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  assert.equal(decision.kind, 'allow');
  await ctx.emit('tools/result', exec, { isError: false, content: [{ type: 'text', text: 'done' }] });
  assert.equal(service.getState().stage, 'idle');
  assert.equal(service.getState().executions.length, 0);
});

test('tool errors are recorded as failures and request a revision', async () => {
  const ctx = createFakeContext();
  const service = apply(ctx, { maxRevisions: 3 });
  const exec = bashExecution({ description: 'Read a file that does not exist', command: 'cat /missing' });
  await ctx.emit('tools/pre-execute', exec, async () => ({ kind: 'allow' }));
  await ctx.emit('tools/result', exec, {
    isError: true,
    error: { name: 'ToolError', code: 'TOOL_FAILED', reason: 'cat: /missing: No such file or directory' },
    content: [{ type: 'text', text: 'cat: /missing: No such file or directory' }],
  });
  const state = service.getState();
  assert.equal(state.revisions, 1);
  assert.match(state.lastFailure, /No such file or directory/);
  assert.match(service.buildPromptSection(), /Last revision request/);
});

/**
 * Runtime contract exercised by the DSH plugin probe: the real host context must
 * expose the orchestration service, its prompt section must re-render live
 * state, and every published pipeline operation must behave as documented.
 * `meta` is intentionally optional because the probe calls this hook with `{}`.
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  if (meta && typeof meta === 'object' && meta.role !== undefined) {
    assert.equal(meta.role, 'orchestration');
  }

  const readService = (name) => {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const value = ctx.reflect.get(name);
      if (value !== undefined) return value;
    }
    return ctx[name];
  };
  const service = readService('medeaOrchestratorPipeline') ?? readService('medeaOrchestrator');
  assert.ok(service && typeof service === 'object', 'orchestration service must be registered');

  const operations = [
    'getState',
    'advanceStage',
    'requestRevision',
    'buildPromptSection',
    'draftPlan',
    'verifyContext',
    'verifyIntegrity',
    'runPreExecutionCheck',
    'evaluatePostExecution',
    'weightedVote',
    'reachConsensus',
    'runDebate',
  ];
  for (const operation of operations) {
    assert.equal(typeof service[operation], 'function', `${operation} must be exposed by the service`);
  }

  const initial = service.getState();
  assert.equal(initial.stage, 'idle');
  assert.equal(initial.revisions, 0);
  assert.ok(Number.isInteger(initial.maxRevisions) && initial.maxRevisions >= 0);

  const pipelineSections = (assembly) => (assembly.sections ?? []).filter(
    (section) => section && typeof section.name === 'string' && /medea/i.test(section.name),
  );
  const firstAssembly = await ctx.systemPrompt.assemble({});
  const firstSections = pipelineSections(firstAssembly);
  assert.equal(firstSections.length, 1, 'exactly one MEDEA prompt section must be assembled');
  assert.match(firstSections[0].text, /Pipeline stage: idle/);
  assert.match(firstSections[0].text, /Revisions used: 0\/\d+/);

  service.advanceStage('context');
  const advancedAssembly = await ctx.systemPrompt.assemble({});
  const advancedSections = pipelineSections(advancedAssembly);
  assert.equal(advancedSections.length, 1);
  assert.match(advancedSections[0].text, /Pipeline stage: context/);
  assert.notEqual(advancedSections[0].text, firstSections[0].text, 'prompt section must re-render live state');

  const plan = service.draftPlan('Nominate targets for hepatoblastoma', TOOLS, { tools: ['loadEmbeddings'] });
  assert.equal(plan.steps.length, 1);
  assert.deepEqual(plan.steps[0].params, { cellType: null });
  assert.equal(service.verifyContext(plan, TOOLS).ok, false);
  assert.equal(service.verifyContext(GOOD_PLAN, TOOLS).ok, true);
  assert.equal(service.verifyIntegrity(GOOD_PLAN, TOOLS).ok, true);
  assert.equal(service.verifyIntegrity(BAD_INTEGRITY_PLAN, TOOLS).ok, false);
  assert.equal(service.runPreExecutionCheck(GOOD_PLAN.steps[1], TOOLS).ok, true);
  assert.match(service.runPreExecutionCheck(BAD_CONTEXT_PLAN.steps[1], TOOLS).reason, /unknown tool/i);
  assert.equal(service.evaluatePostExecution(GOOD_PLAN.steps[0], { output: 'MYC, MYCN' }).ok, true);
  assert.equal(service.evaluatePostExecution(GOOD_PLAN.steps[0], { output: '' }).ok, false);

  const vote = service.weightedVote([
    { source: 'analysis', text: 'MYC is the top target', confidence: 0.8 },
    { source: 'literature', text: 'MYCN has literature support', confidence: 0.3 },
  ]);
  assert.equal(vote.ranked[0].source, 'analysis');
  assert.ok(vote.totalWeight > 1);
  const consensus = service.reachConsensus([
    { source: 'analysis', text: 'MYC is the top target', confidence: 0.9 },
    { source: 'literature', text: 'MYCN has literature support', confidence: 0.1 },
  ]);
  assert.equal(consensus.consensus, true);
  assert.equal(consensus.winner, 'analysis');
  const debate = service.runDebate([
    { source: 'analysis', text: 'MYC is the top target', confidence: 0.4 },
    { source: 'literature', text: 'MYCN has literature support', confidence: 0.4 },
    { source: 'backbone', text: 'LIN28B fits the lineage', confidence: 0.2 },
  ], { threshold: 0.99, maxRounds: 1 });
  assert.equal(debate.rounds, 1);
  assert.equal(debate.arguments.length, 3);

  for (let attempt = 0; attempt < initial.maxRevisions; attempt += 1) {
    service.requestRevision({ failedCriteria: ['clarity'], message: `runtime revision ${attempt + 1}` });
  }
  const used = service.getState();
  assert.equal(used.revisions, initial.maxRevisions);
  service.requestRevision({ failedCriteria: ['clarity'], message: 'runtime revision overflow' });
  const blocked = service.getState();
  assert.equal(blocked.stage, 'blocked');
  assert.equal(blocked.revisions, initial.maxRevisions);
  assert.match(service.buildPromptSection(), /Pipeline stage: blocked/);
  assert.throws(() => service.advanceStage('bogus'), /unknown stage/);
  assert.ok(operations.length > 0);
}