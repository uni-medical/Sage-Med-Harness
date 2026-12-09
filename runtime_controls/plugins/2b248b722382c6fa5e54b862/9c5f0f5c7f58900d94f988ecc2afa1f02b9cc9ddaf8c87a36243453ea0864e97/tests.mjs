// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  DEEPRARE_TOOL_NAME,
  DEEPRARE_SECTION_NAME,
  createOrchestrationTool,
  nextSearchDepth,
  applyReflection,
  sanitizeReferences,
  createMemoryBank,
  buildPhasePlan,
  runRound,
  createOrchestrator,
  apply,
} from './index.mjs';

const newCallId = () =>
  globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `call-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function fakeHost() {
  const host = {provided: {}, tools: [], sections: [], contexts: [], effects: 0};
  host.ctx = {
    provide(key, value) { host.provided[key] = value; },
    tools: {register(definition) { host.tools.push(definition); return () => {}; }},
    systemPrompt: {
      section(section) { host.sections.push(section); return () => {}; },
      context(context) { host.contexts.push(context); return () => {}; },
    },
    effect(factory) { host.effects += 1; assert.equal(typeof factory(), 'function'); },
  };
  return host;
}

test('exports name and inject', () => {
  assert.equal(name, 'deeprare-orchestrator');
  assert.deepEqual(inject, ['agents', 'tools', 'systemPrompt']);
});

test('nextSearchDepth grows and clamps', () => {
  assert.equal(nextSearchDepth(1, 1, 5), 2);
  assert.equal(nextSearchDepth(4, 2, 5), 5);
  assert.equal(nextSearchDepth(5, 1, 5), 5);
});

test('nextSearchDepth rejects invalid input', () => {
  assert.throws(() => nextSearchDepth(0, 1, 5), TypeError);
  assert.throws(() => nextSearchDepth(1, -1, 5), TypeError);
  assert.throws(() => nextSearchDepth(1, 1, 0), TypeError);
  assert.throws(() => nextSearchDepth(1.5, 1, 5), TypeError);
});

test('applyReflection keeps support and unknown, removes refute', () => {
  const hyps = [{ disease: 'A' }, { disease: 'B' }, { disease: 'C' }];
  const verdicts = [
    { disease: 'A', verdict: 'support' },
    { disease: 'B', verdict: 'refute' },
  ];
  const { kept, removed } = applyReflection(hyps, verdicts);
  assert.deepEqual(kept.map((h) => h.disease), ['A', 'C']);
  assert.deepEqual(removed, ['B']);
});

test('applyReflection rejects bad verdict', () => {
  assert.throws(() => applyReflection([{ disease: 'A' }], [{ disease: 'A', verdict: 'maybe' }]), TypeError);
  assert.throws(() => applyReflection('x', []), TypeError);
});

test('sanitizeReferences drops malformed, non-http, duplicate', () => {
  const refs = [
    { url: 'https://a.example/x' },
    { url: 'https://a.example/x' },
    { url: 'ftp://b.example/y' },
    { url: 'not a url' },
    { url: '' },
    { url: 'http://c.example/z' },
  ];
  const { valid, dropped } = sanitizeReferences(refs);
  assert.deepEqual(valid.map((r) => r.url), ['https://a.example/x', 'http://c.example/z']);
  assert.equal(dropped.length, 4);
  assert.deepEqual(dropped.map((d) => d.reason), ['duplicate', 'non-http-protocol', 'malformed-url', 'missing-url']);
});

test('sanitizeReferences rejects non-array', () => {
  assert.throws(() => sanitizeReferences(null), TypeError);
});

test('memory bank records and dedupes by key', () => {
  const mb = createMemoryBank();
  assert.equal(mb.size(), 0);
  mb.add('knowledge-search', { key: 'k1', text: 'x' });
  assert.equal(mb.has('knowledge-search', 'k1'), true);
  assert.equal(mb.has('knowledge-search', 'k2'), false);
  assert.equal(mb.snapshot().length, 1);
  assert.throws(() => mb.add('', {}), TypeError);
});

test('buildPhasePlan includes genotype lane only when present', () => {
  const p1 = buildPhasePlan({ hasGenotype: false, searchDepth: 2 });
  assert.equal(p1.genotype.length, 0);
  assert.equal(p1.parallelLanes, 1);
  assert.deepEqual(p1.phenotype.map((s) => s.step), ['hpo-standardize', 'knowledge-search', 'case-search', 'phenotype-analyze']);
  const p2 = buildPhasePlan({ hasGenotype: true, searchDepth: 2 });
  assert.equal(p2.genotype.length, 3);
  assert.equal(p2.parallelLanes, 2);
  assert.throws(() => buildPhasePlan({ hasGenotype: 'yes', searchDepth: 2 }), TypeError);
});

test('runRound iterates when all hypotheses refuted', () => {
  const state = { searchDepth: 1, deltaN: 1, maxDepth: 5, maxIterations: 4, iteration: 0 };
  const plan = buildPhasePlan({ hasGenotype: false, searchDepth: 1 });
  const out = runRound({
    state,
    plan,
    hypotheses: [{ disease: 'A' }],
    verdicts: [{ disease: 'A', verdict: 'refute' }],
    references: [],
  });
  assert.equal(out.phase, 'collect');
  assert.equal(out.canIterate, true);
  assert.equal(out.nextDepth, 2);
  assert.deepEqual(out.kept, []);
});

test('runRound stops iterating at maxDepth', () => {
  const state = { searchDepth: 5, deltaN: 1, maxDepth: 5, maxIterations: 4, iteration: 0 };
  const plan = buildPhasePlan({ hasGenotype: false, searchDepth: 5 });
  const out = runRound({
    state,
    plan,
    hypotheses: [{ disease: 'A' }],
    verdicts: [{ disease: 'A', verdict: 'refute' }],
    references: [],
  });
  assert.equal(out.canIterate, false);
  assert.equal(out.phase, 'synthesize');
  assert.equal(out.nextDepth, 5);
});

test('runRound synthesizes when a hypothesis survives', () => {
  const state = { searchDepth: 1, deltaN: 1, maxDepth: 5, maxIterations: 4, iteration: 0 };
  const plan = buildPhasePlan({ hasGenotype: false, searchDepth: 1 });
  const out = runRound({
    state,
    plan,
    hypotheses: [{ disease: 'A' }, { disease: 'B' }],
    verdicts: [{ disease: 'B', verdict: 'refute' }],
    references: [{ url: 'https://x.example/1' }],
  });
  assert.equal(out.phase, 'synthesize');
  assert.deepEqual(out.kept.map((h) => h.disease), ['A']);
  assert.equal(out.references.length, 1);
});

test('orchestrator drives a full loop and records history', () => {
  const svc = createOrchestrator({ deltaN: 1, maxDepth: 3, maxIterations: 3, initialDepth: 1 });
  const { runId, searchDepth } = svc.start({ hasGenotype: true });
  assert.equal(searchDepth, 1);
  svc.record(runId, 'hpo-standardize', { key: 'HP:0001250' });
  const plan = svc.plan(runId);
  assert.equal(plan.parallelLanes, 2);
  const r1 = svc.advance(runId, {
    hypotheses: [{ disease: 'A' }],
    verdicts: [{ disease: 'A', verdict: 'refute' }],
    references: [],
  });
  assert.equal(r1.phase, 'collect');
  assert.equal(r1.nextDepth, 2);
  const r2 = svc.advance(runId, {
    hypotheses: [{ disease: 'B' }],
    verdicts: [{ disease: 'B', verdict: 'support' }],
    references: [{ url: 'https://omim.org/entry/1' }],
  });
  assert.equal(r2.phase, 'synthesize');
  const st = svc.status(runId);
  assert.equal(st.iteration, 2);
  assert.equal(st.memorySize, 1);
  assert.equal(st.history.length, 2);
  assert.throws(() => svc.plan('missing'), /unknown run/);
});

test('orchestrator rejects invalid config', () => {
  assert.throws(() => createOrchestrator({ deltaN: 0 }), TypeError);
  assert.throws(() => createOrchestrator({ initialDepth: 9, maxDepth: 3 }), RangeError);
});

test('apply provides service on ctx and still works with only provide/effect', () => {
  const host = fakeHost();
  const svc = apply(host.ctx, { maxDepth: 2 });
  assert.equal(host.provided.deeprareOrchestrator, svc);
  assert.equal(host.tools.length, 1);
  assert.equal(host.sections.length, 1);
  // 不注册 runtime context：宿主会把它变成额外 user/message 提醒，改变真实回合的用户消息数量。
  assert.equal(host.contexts.length, 0);
  assert.throws(() => apply({}, {}), TypeError);
});

test('apply registers a model-visible orchestration tool that advances real state', async () => {
  const host = fakeHost();
  const svc = apply(host.ctx, {});
  const [definition] = host.tools;
  assert.equal(definition.name, DEEPRARE_TOOL_NAME);
  assert.match(definition.description, /rare disease/i);
  assert.match(definition.description, /orchestrat/i);
  assert.equal(definition.parameters.type, 'object');
  assert.deepEqual(definition.parameters.required, ['runId', 'hypotheses', 'verdicts', 'references']);
  assert.equal(typeof definition.output.render, 'function');
  assert.ok(definition.output.schema, 'tool must declare an output schema');

  const value = await definition.execute(
    {
      runId: 'case-tool-1',
      hypotheses: [{ disease: 'Marfan syndrome' }],
      verdicts: [{ disease: 'Marfan syndrome', verdict: 'refute' }],
      references: [{ url: 'https://omim.org/entry/154700' }, { url: 'javascript:alert(1)' }],
    },
    {agent: {id: 'agent-1'}, callId: 'call-1', rootCallId: 'call-1', name: DEEPRARE_TOOL_NAME, arguments: {}},
  );
  assert.equal(value.runId, 'case-tool-1');
  assert.equal(value.phase, 'collect');
  assert.equal(value.iteration, 1);
  assert.equal(value.nextDepth, 2);
  assert.equal(value.canIterate, true);
  assert.deepEqual(value.removed, ['Marfan syndrome']);
  assert.deepEqual(value.kept, []);
  assert.deepEqual(value.references, ['https://omim.org/entry/154700']);
  assert.equal(value.droppedReferences.length, 1);
  assert.equal(value.memorySize, 1);
  assert.match(value.summary, /phase=collect/);
  assert.match(value.summary, /search depth N=2/);
  // The same state machine is what the service reports, not a private copy.
  assert.deepEqual(svc.status('case-tool-1'), {
    runId: 'case-tool-1', phase: 'collect', searchDepth: 2, iteration: 1, memorySize: 1,
    history: [{iteration: 1, kept: [], removed: ['Marfan syndrome'], searchDepth: 2}],
  });

  const content = definition.output.render({}, value);
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  assert.match(content[0].text, /phase=collect/);
  assert.match(content[0].text, /search depth N=2/);

  // A second round re-opens the case on demand and keeps growing depth.
  const second = await definition.execute(
    {
      runId: 'case-tool-2',
      hasGenotype: true,
      hypotheses: [{ disease: 'Loeys-Dietz syndrome' }],
      verdicts: [{ disease: 'Loeys-Dietz syndrome', verdict: 'refute' }],
      references: [],
    },
    {agent: {id: 'agent-1'}, callId: 'call-2', rootCallId: 'call-2', name: DEEPRARE_TOOL_NAME, arguments: {}},
  );
  assert.equal(second.iteration, 1);
  assert.equal(second.nextDepth, 2);
  assert.equal(svc.status('case-tool-2').phase, 'collect');
  // Reusing a run accumulates history instead of resetting it.
  const third = await definition.execute(
    {
      runId: 'case-tool-1',
      hypotheses: [{ disease: 'Ehlers-Danlos syndrome' }],
      verdicts: [{ disease: 'Ehlers-Danlos syndrome', verdict: 'support' }],
      references: [],
    },
    {agent: {id: 'agent-1'}, callId: 'call-3', rootCallId: 'call-3', name: DEEPRARE_TOOL_NAME, arguments: {}},
  );
  assert.equal(third.phase, 'synthesize');
  assert.equal(third.canIterate, false);
  assert.equal(third.iteration, 2);
  assert.deepEqual(third.kept, ['Ehlers-Danlos syndrome']);
});

test('prompt wiring reads this agent own case and never another one state', async () => {
  const host = fakeHost();
  apply(host.ctx, {});
  const [definition] = host.tools;
  const [section] = host.sections;
  // 只用 system prompt section 承载编排决策；注册 runtime context 会额外产生 user/message。
  assert.equal(host.contexts.length, 0);
  assert.equal(section.name, DEEPRARE_SECTION_NAME);
  assert.equal(typeof section.text, 'function');
  const protocol = section.text({scope: {id: 'untouched-agent'}});
  assert.match(protocol, /collect/);
  assert.match(protocol, /synthesize/);
  assert.match(protocol, /search depth/);
  assert.ok(protocol.includes(DEEPRARE_TOOL_NAME), 'protocol must name the tool the model should call');
  // The unbound agent sees the protocol only, never a default run state.
  assert.equal(protocol.includes('runId='), false);

  await definition.execute(
    {
      runId: 'case-ctx-1',
      hypotheses: [{ disease: 'Marfan syndrome' }],
      verdicts: [{ disease: 'Marfan syndrome', verdict: 'refute' }],
      references: [],
    },
    {agent: {id: 'agent-ctx'}, callId: 'ctx-1', rootCallId: 'ctx-1', name: DEEPRARE_TOOL_NAME, arguments: {}},
  );
  const text = section.text({scope: {id: 'agent-ctx'}});
  assert.ok(text.startsWith(protocol), 'dynamic state extends the protocol section instead of replacing it');
  assert.match(text, /case-ctx-1/);
  assert.match(text, /phase=collect/);
  assert.match(text, /search depth N=2/);
  assert.match(text, /iteration=1/);
  assert.match(text, /Marfan syndrome/);
  // Another agent must not inherit this case's phase/depth.
  assert.equal(section.text({scope: {id: 'other-agent'}}), protocol);
});

// ---- runtimeCheck: runs inside a real DSH profile ----
export async function runtimeCheck(ctx, assert, meta = {}) {
  // The native contract may call runtimeCheck(ctx, assert) without metadata; only assert the declared role when it is provided.
  if (meta && meta.role !== undefined) assert.equal(meta.role, 'orchestration');
  assert.ok(ctx, 'ctx is required');
  const svc = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('deeprareOrchestrator') : ctx.deeprareOrchestrator;
  assert.ok(svc, 'deeprareOrchestrator service must be provided');
  for (const method of ['start', 'plan', 'record', 'advance', 'status', 'listRuns']) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}`);
  }

  // 1. real service round-trip with a real session id
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  const runId = session.id;
  const started = svc.start({hasGenotype: false, caseId: runId});
  assert.equal(started.runId, runId);
  assert.equal(started.phase, 'collect');
  assert.equal(started.searchDepth, 1);

  svc.record(runId, 'hpo-standardize', {key: 'HP:0001250'});
  const plan = svc.plan(runId);
  assert.equal(plan.genotype.length, 0);
  assert.equal(plan.phenotype.length, 4);
  assert.equal(plan.parallelLanes, 1);

  const r1 = svc.advance(runId, {
    hypotheses: [{disease: 'X'}],
    verdicts: [{disease: 'X', verdict: 'refute'}],
    references: [{url: 'https://omim.org/entry/1'}, {url: 'javascript:alert(1)'}],
  });
  assert.equal(r1.phase, 'collect');
  assert.equal(r1.nextDepth, 2);
  assert.equal(r1.references.length, 1);
  assert.equal(r1.droppedReferences.length, 1);
  assert.equal(r1.droppedReferences[0].reason, 'non-http-protocol');

  const r2 = svc.advance(runId, {
    hypotheses: [{disease: 'Y'}],
    verdicts: [{disease: 'Y', verdict: 'support'}],
    references: [{url: 'https://orpha.net/1'}],
  });
  assert.equal(r2.phase, 'synthesize');
  assert.deepEqual(r2.kept.map((h) => h.disease), ['Y']);

  const st = svc.status(runId);
  assert.equal(st.iteration, 2);
  assert.equal(st.memorySize, 1);
  assert.equal(st.history.length, 2);

  // 2. rejection path: unknown run
  assert.throws(() => svc.plan('no-such-run'), /unknown run/);
  assert.throws(() => svc.advance('no-such-run', {hypotheses: [], verdicts: [], references: []}), /unknown run/);

  // 3. rejection path: invalid verdict
  assert.throws(
    () => svc.advance(runId, {hypotheses: [{disease: 'Z'}], verdicts: [{disease: 'Z', verdict: 'bogus'}], references: []}),
    TypeError,
  );

  // 4. termination: repeated refutation without depth budget must converge to synthesize
  const terminal = svc.start({hasGenotype: false, caseId: session.id + '-terminal'});
  assert.equal(terminal.phase, 'collect');
  let rounds = 0;
  let current = svc.status(terminal.runId);
  while (current.phase !== 'synthesize' && rounds < 12) {
    const depth = current.searchDepth;
    const out = svc.advance(terminal.runId, {
      hypotheses: [{disease: 'NF1'}],
      verdicts: [{disease: 'NF1', verdict: 'refute'}],
      references: [],
    });
    assert.ok(out.nextDepth >= depth, 'search depth must be monotonic');
    current = svc.status(terminal.runId);
    rounds += 1;
    if (!out.canIterate) break;
  }
  assert.ok(rounds <= 12, 'repeated refutation must terminate');
  assert.equal(current.phase, 'synthesize');
  const afterTermination = svc.advance(terminal.runId, {
    hypotheses: [{disease: 'NF1'}],
    verdicts: [{disease: 'NF1', verdict: 'refute'}],
    references: [],
  });
  assert.equal(afterTermination.phase, 'synthesize');
  assert.equal(afterTermination.canIterate, false);

  // 5. the model-visible tool is really registered and drives the same state machine
  const definitions = ctx.tools.definitions();
  const definition = definitions.find((d) => d.name === DEEPRARE_TOOL_NAME);
  assert.ok(definition, `${DEEPRARE_TOOL_NAME} must be registered as a model-visible tool`);
  assert.match(definition.description, /rare disease/i);
  assert.deepEqual(definition.parameters.required, ['runId', 'hypotheses', 'verdicts', 'references']);
  const schema = ctx.tools.schemas().find((s) => s.name === DEEPRARE_TOOL_NAME);
  assert.ok(schema, 'tool schema must be visible to the model');
  assert.equal(schema.parameters.type, 'object');

  const toolRunId = session.id + '-tool';
  const toolArguments = {
    runId: toolRunId,
    hypotheses: [{disease: 'Marfan syndrome'}],
    verdicts: [{disease: 'Marfan syndrome', verdict: 'refute'}],
    references: [{url: 'https://omim.org/entry/154700'}, {url: 'javascript:alert(1)'}],
  };
  const batch = await ctx.tools.execute({
    calls: [{type: 'tool-call', id: newCallId(), name: DEEPRARE_TOOL_NAME, arguments: JSON.stringify(toolArguments)}],
    signal: new AbortController().signal,
  });
  const outcome = batch.results[0].result;
  assert.equal(outcome.isError, false, `${DEEPRARE_TOOL_NAME} must succeed: ${JSON.stringify(outcome.error ?? null)}`);
  assert.equal(outcome.value.phase, 'collect');
  assert.equal(outcome.value.nextDepth, 2);
  assert.deepEqual(outcome.value.removed, ['Marfan syndrome']);
  const contentText = outcome.content.map((block) => block.text ?? '').join('\n');
  assert.match(contentText, /phase=collect/);
  assert.match(contentText, /search depth N=2/);
  const toolStatus = svc.status(toolRunId);
  assert.equal(toolStatus.searchDepth, 2);
  assert.equal(toolStatus.iteration, 1);

  // 6. the orchestration decision really enters the assembled model context
  const prompt = await ctx.systemPrompt.assemble({});
  const sectionText = (prompt.sections ?? []).map((s) => s.text ?? '').join('\n');
  assert.ok(sectionText.includes(DEEPRARE_TOOL_NAME), 'orchestration protocol must be in the system prompt');
  assert.match(sectionText, /search depth/);
  assert.match(sectionText, /synthesize/);

  // 7. native session event round-trip to prove real host wiring
  session.append('step/start', {turn: 0, step: 0});
  session.append('step/end', {turn: 0, step: 0});
  assert.ok(session.id, 'session id must exist');
}