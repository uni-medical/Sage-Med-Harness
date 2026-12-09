// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name as pluginName,
  classifyChemicalQuery,
  isValidCasrn,
  normalizeIdentity,
  resolveChemicalIdentity,
  evaluatePolicy,
  downsampleSeries,
  trapezoidAuc,
  peakMetrics,
  scaleCssToPod,
  createOrchestrator,
  createOrchestratorTools,
  orchestrateInvokeToolParameters,
  orchestrateWorkflowToolParameters,
  apply,
} from './index.mjs';

const HEX64 = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// pure helpers
// ---------------------------------------------------------------------------

test('classifyChemicalQuery detects identifier kinds', () => {
  assert.equal(classifyChemicalQuery('2921-88-2').kind, 'casrn');
  assert.equal(classifyChemicalQuery('DTXSID4020458').kind, 'dtxsid');
  assert.equal(classifyChemicalQuery('CCO').kind, 'name');
  assert.equal(classifyChemicalQuery('CC(=O)NC1=CC=C(O)C=C1').kind, 'smiles');
  assert.equal(classifyChemicalQuery('RYYVLZVUVIJVGH-UHFFFAOYSA-N').kind, 'inchikey');
});

test('classifyChemicalQuery rejects empty and garbage input', () => {
  assert.throws(() => classifyChemicalQuery(''), TypeError);
  assert.throws(() => classifyChemicalQuery('   '), TypeError);
  assert.throws(() => classifyChemicalQuery('!!!@@@'), TypeError);
});

test('isValidCasrn validates check digit', () => {
  assert.equal(isValidCasrn('2921-88-2'), true);
  assert.equal(isValidCasrn('7732-18-5'), true);
  assert.equal(isValidCasrn('2921-88-3'), false);
  assert.equal(isValidCasrn('not-a-casrn'), false);
});

test('normalizeIdentity fails closed without canonical key', () => {
  const r = normalizeIdentity('acetaminophen', {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-canonical-identifier');
});

test('normalizeIdentity returns canonical record and resolution path', () => {
  const r = normalizeIdentity('chlorpyrifos', { dtxsid: 'DTXSID4020458', inchikey: 'RYYVLZVUVIJVGH-UHFFFAOYSA-N' });
  assert.equal(r.ok, true);
  assert.equal(r.canonical.dtxsid, 'DTXSID4020458');
  assert.deepEqual(r.resolutionPath, ['name:chlorpyrifos', 'dtxsid:DTXSID4020458', 'inchikey:RYYVLZVUVIJVGH-UHFFFAOYSA-N']);
});

test('normalizeIdentity rejects invalid CASRN check digit', () => {
  const r = normalizeIdentity('2921-88-3', { dtxsid: 'DTXSID4020458' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'invalid-casrn-check-digit');
});

test('resolveChemicalIdentity resolves the paper case-study CASRN', async () => {
  const r = await resolveChemicalIdentity('2921-88-2');
  assert.equal(r.ok, true);
  assert.equal(r.canonical.dtxsid, 'DTXSID4020458');
  assert.equal(r.canonical.name, 'chlorpyrifos');
  assert.deepEqual(r.resolutionPath.slice(0, 2), ['casrn:2921-88-2', 'dtxsid:DTXSID4020458']);
});

test('resolveChemicalIdentity refuses an invalid CASRN before any kernel runs', async () => {
  const r = await resolveChemicalIdentity('2921-88-3');
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'identity');
  assert.match(r.refusal, /casrn|check.?digit/i);
});

test('resolveChemicalIdentity fails closed for an unknown name and a bad query', async () => {
  const unknown = await resolveChemicalIdentity('unregistered-chemical-xyz');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.refusal, 'no-canonical-identifier');
  const garbage = await resolveChemicalIdentity('!!!@@@');
  assert.equal(garbage.ok, false);
  assert.equal(garbage.stage, 'identity');
});

test('resolveChemicalIdentity honours an injected resolver and reports resolver failure', async () => {
  const r = await resolveChemicalIdentity('CCO', async () => ({ dtxsid: 'DTXSID0000001', name: 'ethanol' }));
  assert.equal(r.ok, true);
  assert.equal(r.canonical.dtxsid, 'DTXSID0000001');
  const broken = await resolveChemicalIdentity('CCO', async () => {
    throw new Error('resolver offline');
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.stage, 'identity');
  assert.match(broken.detail, /offline/);
});

test('evaluatePolicy fails closed on applicability domain', () => {
  const r = evaluatePolicy('predict_admet', { applicabilityDomain: { allowed: false, reason: 'out-of-domain' } });
  assert.equal(r.allowed, false);
  assert.equal(r.refusal, 'applicability-domain');
  assert.equal(r.reason, 'out-of-domain');
});

test('evaluatePolicy requires confirmation for critical actions', () => {
  assert.equal(evaluatePolicy('run_simulation', { criticalAction: true }).allowed, false);
  assert.equal(evaluatePolicy('run_simulation', { criticalAction: true, confirmed: true }).allowed, true);
  assert.equal(evaluatePolicy('search_chemical', {}).allowed, true);
  assert.equal(evaluatePolicy('search_chemical', { permitted: false }).refusal, 'role-based-access-control');
});

test('downsampleSeries keeps endpoints and respects limit', () => {
  const series = Array.from({ length: 1000 }, (_, i) => ({ t: i, v: i * 2 }));
  const out = downsampleSeries(series, 10);
  assert.ok(out.length <= 10);
  assert.deepEqual(out[0], series[0]);
  assert.deepEqual(out[out.length - 1], series[series.length - 1]);
  assert.deepEqual(downsampleSeries([{ t: 0, v: 1 }], 5), [{ t: 0, v: 1 }]);
  assert.throws(() => downsampleSeries(series, 1), TypeError);
  assert.throws(() => downsampleSeries('nope', 5), TypeError);
});

test('trapezoidAuc computes known area and rejects an unordered series', () => {
  const auc = trapezoidAuc([{ t: 0, v: 0 }, { t: 1, v: 2 }, { t: 2, v: 0 }]);
  assert.equal(auc, 2);
  assert.throws(() => trapezoidAuc([{ t: 0, v: 0 }]), TypeError);
  assert.throws(() => trapezoidAuc([{ t: 1, v: 0 }, { t: 0, v: 1 }]), TypeError);
});

test('peakMetrics finds Cmax and Tmax', () => {
  const m = peakMetrics([{ t: 0, v: 1 }, { t: 2, v: 5 }, { t: 4, v: 3 }]);
  assert.equal(m.cmax, 5);
  assert.equal(m.tmax, 2);
  assert.throws(() => peakMetrics([]), TypeError);
});

test('scaleCssToPod scales linearly and rejects negatives', () => {
  assert.equal(scaleCssToPod(16.08, 0.001), 0.01608);
  assert.equal(scaleCssToPod(0, 5), 0);
  assert.throws(() => scaleCssToPod(-1, 1), TypeError);
  assert.throws(() => scaleCssToPod(1, Number.NaN), TypeError);
});

// ---------------------------------------------------------------------------
// four-stage lifecycle
// ---------------------------------------------------------------------------

test('orchestrator rejects unknown tool with audit bundle', async () => {
  const o = createOrchestrator();
  const r = await o.invoke('missing_tool', {});
  assert.equal(r.ok, false);
  assert.equal(r.refusal, 'unknown-tool');
  assert.equal(o.listAuditBundles().length, 1);
  assert.equal(o.listAuditBundles()[0].outputHash, null);
});

test('orchestrator executes kernel and hashes inputs/outputs', async () => {
  const o = createOrchestrator();
  o.registerKernel('search_chemical', { version: 'kernel-1', run: async (args) => ({ dtxsid: 'DTXSID' + args.n }) });
  const r = await o.invoke('search_chemical', { n: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.output.dtxsid, 'DTXSID1');
  assert.match(r.bundle.inputsHash, HEX64);
  assert.match(r.bundle.outputHash, HEX64);
  assert.match(r.bundle.bundleHash, HEX64);
  assert.equal(r.bundle.kernelVersion, 'kernel-1');
  assert.equal(r.bundle.stage, 'executed');
});

test('orchestrator identity stage refuses before execution and records the resolution path', async () => {
  const o = createOrchestrator();
  let runs = 0;
  o.registerKernel('search_chemical', { version: 'kernel-1', run: async (args) => { runs += 1; return { echoed: args }; } });
  const bad = await o.invoke('search_chemical', { query: '2921-88-3' });
  assert.equal(bad.ok, false);
  assert.equal(bad.stage, 'identity');
  assert.match(bad.refusal, /casrn|check.?digit/i);
  assert.equal(runs, 0);
  assert.equal(bad.bundle.outputHash, null);

  const good = await o.invoke('search_chemical', { query: '2921-88-2' });
  assert.equal(good.ok, true);
  assert.equal(runs, 1);
  assert.deepEqual(good.identity.resolutionPath.slice(0, 2), ['casrn:2921-88-2', 'dtxsid:DTXSID4020458']);
  assert.match(JSON.stringify(good.bundle), /casrn:2921-88-2/);
});

test('orchestrator refuses an out-of-domain call without executing the kernel', async () => {
  const o = createOrchestrator();
  let runs = 0;
  o.registerKernel('predict_admet', { run: async () => { runs += 1; return { value: 1 }; } });
  const r = await o.invoke('predict_admet', {}, { policy: { applicabilityDomain: { allowed: false, reason: 'out-of-domain' } } });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'policy');
  assert.equal(r.refusal, 'applicability-domain');
  assert.equal(runs, 0);
  assert.equal(r.bundle.outputHash, null);
  assert.match(JSON.stringify(r.bundle), /applicability-domain/);
});

test('orchestrator enforces rate limit per bucket', async () => {
  const o = createOrchestrator({ rateLimit: 2, rateWindowMs: 60000, now: () => 1000 });
  o.registerKernel('t', { run: async () => 1 });
  assert.equal((await o.invoke('t', {}, { rateBucket: 'b' })).ok, true);
  assert.equal((await o.invoke('t', {}, { rateBucket: 'b' })).ok, true);
  const third = await o.invoke('t', {}, { rateBucket: 'b' });
  assert.equal(third.ok, false);
  assert.equal(third.refusal, 'rate-limited');
  assert.match(JSON.stringify(third.bundle), /rate-limited/);
  assert.equal((await o.invoke('t', {}, { rateBucket: 'other' })).ok, true);
  assert.ok(o.config.rateLimit > 0);
  assert.ok(o.config.jobTimeoutMs > 0);
});

test('orchestrator records a kernel error as a refusal, not as output', async () => {
  const o = createOrchestrator();
  o.registerKernel('boom', { run: async () => { throw new Error('simulation diverged'); } });
  const r = await o.invoke('boom', {});
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'execution');
  assert.match(r.reason, /diverged/);
  assert.equal(r.bundle.outputHash, null);
});

// ---------------------------------------------------------------------------
// asynchronous jobs
// ---------------------------------------------------------------------------

test('orchestrator job lifecycle reaches succeeded and exposes result', async () => {
  const o = createOrchestrator();
  o.registerKernel('run_simulation', { critical: true, run: async (args) => ({ value: args.value }) });
  const submitted = o.submitJob('run_simulation', { value: 'job' }, { policy: { confirmed: true } });
  assert.equal(submitted.state, 'queued');
  const done = await o.pollJob(submitted.jobId);
  assert.equal(done.state, 'succeeded');
  assert.ok(done.resultId);
  assert.equal(o.getResult(done.resultId).output.value, 'job');
  assert.equal((await o.pollJob(submitted.jobId)).state, 'succeeded');
});

test('orchestrator job fails closed without confirmation', async () => {
  const o = createOrchestrator();
  let runs = 0;
  o.registerKernel('run_simulation', { critical: true, run: async () => { runs += 1; return {}; } });
  const { jobId } = o.submitJob('run_simulation', {});
  const done = await o.pollJob(jobId);
  assert.equal(done.state, 'failed');
  assert.equal(done.error, 'critical-action-confirmation');
  assert.equal(done.failure.refusal, 'critical-action-confirmation');
  assert.equal(runs, 0);
});

test('orchestrator job expires past timeout', async () => {
  let t = 0;
  const o = createOrchestrator({ jobTimeoutMs: 100, now: () => t });
  o.registerKernel('t', { run: async () => 1 });
  const { jobId } = o.submitJob('t', {});
  t = 500;
  const done = await o.pollJob(jobId);
  assert.equal(done.state, 'expired');
  assert.equal(done.error, 'job-timeout');
});

test('orchestrator cancelJob stops a queued job without executing it', async () => {
  const o = createOrchestrator();
  let runs = 0;
  o.registerKernel('t', { run: async () => { runs += 1; return 1; } });
  const { jobId } = o.submitJob('t', {});
  assert.equal((await o.cancelJob(jobId)).state, 'cancelled');
  assert.equal(runs, 0);
  assert.equal((await o.pollJob(jobId)).state, 'cancelled');
});

test('orchestrator rejects unknown job and result ids', async () => {
  const o = createOrchestrator();
  await assert.rejects(() => o.pollJob('job-unknown'), /unknown/i);
  assert.throws(() => o.getResult('result-unknown'), /unknown/i);
});

// ---------------------------------------------------------------------------
// claim-check store + downsampling
// ---------------------------------------------------------------------------

test('storeClaim keeps the payload server-side and hashes it', () => {
  const o = createOrchestrator();
  const payload = { series: Array.from({ length: 200 }, (_, i) => ({ t: i, v: i % 5 })) };
  const ref = o.storeClaim(payload, { kind: 'time-series' });
  assert.match(ref.resultId, /^claim-/);
  assert.match(ref.payloadHash, HEX64);
  assert.equal(ref.payload, undefined);
  assert.deepEqual(o.getResult(ref.resultId).payload, payload);
  assert.equal(o.storeClaim(payload, { kind: 'time-series' }).payloadHash, ref.payloadHash);
  assert.notEqual(o.storeClaim({ series: [{ t: 0, v: 1 }] }).payloadHash, ref.payloadHash);
});

test('shapeSeries downsamples deterministically within the limit', () => {
  const o = createOrchestrator();
  const series = Array.from({ length: 5000 }, (_, i) => ({ t: i, v: Math.sin(i) }));
  const shaped = o.shapeSeries(series, 25);
  assert.ok(shaped.length >= 2 && shaped.length <= 25);
  assert.deepEqual(shaped[0], series[0]);
  assert.deepEqual(shaped[shaped.length - 1], series[series.length - 1]);
  assert.deepEqual(o.shapeSeries(series, 25), shaped);
  assert.equal(o.shapeSeries(series, 2).length, 2);
  assert.throws(() => o.shapeSeries('not-a-series', 5), TypeError);
});

// ---------------------------------------------------------------------------
// Algorithm-1 workflow
// ---------------------------------------------------------------------------

test('runWorkflow executes the Algorithm-1 order and feeds outputs forward', async () => {
  const o = createOrchestrator();
  const order = [];
  o.registerKernel('identity_step', { run: async (args) => { order.push('identity'); return { dtxsid: 'DTXSID4020458', query: args.query }; } });
  o.registerKernel('hazard_step', { run: async (args) => { order.push('hazard'); return { dtxsid: args.dtxsid, pod: 0.001 }; } });
  o.registerKernel('httk_step', { run: async () => { order.push('httk'); return { css: 16.08 }; } });
  const r = await o.runWorkflow([
    { tool: 'identity_step', args: { query: '2921-88-2' }, as: 'identity' },
    { tool: 'hazard_step', args: (outputs) => ({ dtxsid: outputs.identity.dtxsid }), as: 'hazard' },
    { tool: 'httk_step', args: {}, as: 'tk' },
  ]);
  assert.equal(r.ok, true);
  assert.deepEqual(order, ['identity', 'hazard', 'httk']);
  assert.equal(r.outputs.identity.dtxsid, 'DTXSID4020458');
  assert.equal(r.outputs.hazard.dtxsid, 'DTXSID4020458');
  assert.equal(r.trace.length, 3);
  for (const entry of r.trace) assert.match(entry.inputsHash, HEX64);
});

test('runWorkflow stops at the first refusal and never runs later kernels', async () => {
  const o = createOrchestrator();
  const order = [];
  o.registerKernel('ordered_a', { run: async () => { order.push('a'); return { step: 'a' }; } });
  o.registerKernel('ordered_b', { run: async () => { order.push('b'); return { step: 'b' }; } });
  o.registerKernel('ordered_c', { run: async () => { order.push('c'); return { step: 'c' }; } });
  const r = await o.runWorkflow([
    { tool: 'ordered_a', args: {}, as: 'a' },
    { tool: 'ordered_b', args: {}, as: 'b', policy: { applicabilityDomain: { allowed: false, reason: 'out-of-domain' } } },
    { tool: 'ordered_c', args: {}, as: 'c' },
  ]);
  assert.equal(r.ok, false);
  assert.deepEqual(order, ['a']);
  assert.equal(r.stoppedAt, 'b');
  assert.equal(r.refusal, 'applicability-domain');
  assert.equal(r.trace.length, 2);
  assert.equal(r.trace[1].ok, false);
  assert.equal(r.trace[1].outputHash, null);
  assert.ok(!r.outputs.c);
  assert.match(JSON.stringify(r), /applicability-domain/);
});

// ---------------------------------------------------------------------------
// model-callable tools + installation
// ---------------------------------------------------------------------------

test('tool schemas declare the required model-facing arguments', () => {
  const invoke = orchestrateInvokeToolParameters();
  assert.deepEqual(invoke.required, ['tool']);
  assert.equal(invoke.properties.tool.type, 'string');
  assert.ok(invoke.properties.args);
  assert.ok(invoke.properties.policy);
  const workflow = orchestrateWorkflowToolParameters();
  assert.deepEqual(workflow.required, ['steps']);
  assert.equal(workflow.properties.steps.type, 'array');
  assert.deepEqual(workflow.properties.steps.items.required, ['tool']);
});

test('createOrchestratorTools routes through the installed service and returns audit hashes', async () => {
  const o = createOrchestrator();
  o.registerKernel('runtime_echo', { version: 'kernel-1', run: async (args) => ({ echoed: args.value }) });
  const tools = createOrchestratorTools(o);
  assert.deepEqual(tools.map((t) => t.name), ['toxmcp_orchestrate_invoke', 'toxmcp_orchestrate_workflow']);
  const invokeTool = tools[0];
  const ok = await invokeTool.execute({ tool: 'runtime_echo', args: { value: 'abc' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.output.echoed, 'abc');
  assert.match(ok.audit.inputsHash, HEX64);
  assert.equal(ok.audit.kernelVersion, 'kernel-1');

  const refused = await invokeTool.execute({
    tool: 'runtime_echo',
    args: { value: 'abc' },
    policy: { applicabilityDomain: { allowed: false, reason: 'out-of-domain' } },
  });
  assert.equal(refused.refusal, 'applicability-domain');
  assert.equal(refused.output, undefined);
  assert.equal(refused.audit.outputHash, null);
  assert.equal(refused.identity, null);
  assert.doesNotMatch(JSON.stringify(refused), /undefined/);

  const workflowTool = tools[1];
  const stopped = await workflowTool.execute({
    steps: [
      { tool: 'runtime_echo', args: { value: 'first' }, as: 'first' },
      { tool: 'runtime_echo', args: { value: 'second' }, as: 'second', policy: { applicabilityDomain: { allowed: false } } },
    ],
  });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stoppedAt, 'second');
  assert.equal(stopped.trace.length, 2);
  assert.ok(stopped.outputs.first);
  assert.ok(!stopped.outputs.second);

  await assert.rejects(() => invokeTool.execute({}), /tool must be a non-empty string/);
  await assert.rejects(() => workflowTool.execute({ steps: [] }), /steps must be a non-empty array/);
});

test('apply registers prefixed service, prompt surfaces and tools', () => {
  const provided = {};
  const sections = [];
  const contexts = [];
  const registered = [];
  const disposers = [];
  let effects = 0;
  const ctx = {
    provide: (key, value) => { provided[key] = value; },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
    effect: (fn) => { effects += 1; disposers.push(fn()); },
  };
  const svc = apply(ctx, {});
  assert.equal(pluginName, 'toxmcp-guardrailed-orchestrator');
  assert.ok(provided.toxmcpOrchestratorService);
  assert.equal(provided.toxmcpOrchestratorService, svc);
  assert.equal(typeof svc.invoke, 'function');
  assert.equal(typeof svc.runWorkflow, 'function');
  assert.equal(effects, 1);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'toxmcpOrchestrator-guardrails');
  assert.match(sections[0].text, /four-stage guardrailed lifecycle/);
  assert.match(sections[0].text, /fail-closed/);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'toxmcpOrchestrator-policy');
  assert.match(contexts[0].text, /fail-closed/);
  assert.deepEqual(registered.map((d) => d.name), ['toxmcp_orchestrate_invoke', 'toxmcp_orchestrate_workflow']);
  for (const definition of registered) assert.equal(typeof definition.execute, 'function');
  assert.equal(disposers.length, 1);
  disposers[0]();
});

// ---------------------------------------------------------------------------
// real runtime check (installed host ctx; never re-applies the plugin)
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, info = {}) {
  const service = ctx.reflect?.get ? ctx.reflect.get('toxmcpOrchestratorService') : ctx.toxmcpOrchestratorService;
  assert.ok(service, 'orchestrator service must be provided on the real ctx');
  for (const method of ['registerKernel', 'invoke', 'submitJob', 'pollJob', 'cancelJob', 'getResult', 'storeClaim', 'shapeSeries', 'runWorkflow', 'listAuditBundles']) {
    assert.equal(typeof service[method], 'function', 'service is missing ' + method + '()');
  }

  let runs = 0;
  service.registerKernel('runtime_echo', { version: 'runtime-1', run: async (args) => { runs += 1; return { echoed: args.value }; } });
  const ok = await service.invoke('runtime_echo', { value: 'abc' }, { rateBucket: 'runtime-check' });
  assert.equal(ok.ok, true);
  assert.equal(ok.output.echoed, 'abc');
  assert.match(ok.bundle.inputsHash, HEX64);
  assert.match(ok.bundle.outputHash, HEX64);
  const replay = await service.invoke('runtime_echo', { value: 'abc' }, { rateBucket: 'runtime-check' });
  assert.equal(replay.bundle.inputsHash, ok.bundle.inputsHash);
  assert.equal(replay.bundle.outputHash, ok.bundle.outputHash, 'identical inputs must reproduce the same audit output hash');
  assert.equal(runs, 2, 'a replayed invoke executes the kernel again; the service does not cache results');

  const runsBeforeRefusal = runs;
  const refused = await service.invoke('runtime_echo', { value: 'abc' }, { rateBucket: 'runtime-check', policy: { applicabilityDomain: { allowed: false } } });
  assert.equal(refused.ok, false);
  assert.equal(refused.refusal, 'applicability-domain');
  assert.equal(runs, runsBeforeRefusal, 'a policy refusal must not execute the kernel');
  assert.equal(refused.bundle.outputHash, null);

  const identityRefused = await service.invoke('runtime_echo', { query: '2921-88-3' }, { rateBucket: 'runtime-check' });
  assert.equal(identityRefused.ok, false);
  assert.match(identityRefused.refusal, /casrn|check.?digit/i);
  assert.equal(runs, runsBeforeRefusal, 'an identity refusal must not execute the kernel');

  const missing = await service.invoke('runtime_absent_tool', {});
  assert.equal(missing.ok, false);
  assert.equal(missing.refusal, 'unknown-tool');

  service.registerKernel('runtime_critical', { critical: true, run: async () => ({ ran: true }) });
  const unconfirmed = await service.invoke('runtime_critical', {}, { rateBucket: 'runtime-check' });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.refusal, 'critical-action-confirmation');
  const confirmed = await service.invoke('runtime_critical', {}, { rateBucket: 'runtime-check', policy: { confirmed: true } });
  assert.equal(confirmed.ok, true);

  const beforeBundles = service.listAuditBundles().length;
  assert.ok(beforeBundles > 0);
  assert.ok(service.listAuditBundles().some((bundle) => bundle.refusal === 'applicability-domain'));

  const submitted = service.submitJob('runtime_echo', { value: 'job' }, { rateBucket: 'runtime-check' });
  const done = await service.pollJob(submitted.jobId);
  assert.equal(done.state, 'succeeded');
  assert.equal(service.getResult(done.resultId).output.echoed, 'job');
  assert.equal((await service.pollJob(submitted.jobId)).state, 'succeeded');

  const cancelledJob = service.submitJob('runtime_echo', { value: 'cancel' }, { rateBucket: 'runtime-check' });
  assert.equal((await service.cancelJob(cancelledJob.jobId)).state, 'cancelled');

  const claim = service.storeClaim({ series: Array.from({ length: 300 }, (_, i) => ({ t: i, v: i % 3 })) }, { kind: 'time-series' });
  assert.match(claim.payloadHash, HEX64);
  assert.equal(claim.payload, undefined);
  assert.equal(service.getResult(claim.resultId).payload.series.length, 300);

  const series = Array.from({ length: 5000 }, (_, i) => ({ t: i, v: Math.sin(i) }));
  const shaped = service.shapeSeries(series, 25);
  assert.ok(shaped.length >= 2 && shaped.length <= 25);
  assert.deepEqual(shaped[0], series[0]);
  assert.deepEqual(shaped[shaped.length - 1], series[series.length - 1]);

  service.registerKernel('runtime_identity', { run: async () => ({ dtxsid: 'DTXSID4020458' }) });
  service.registerKernel('runtime_hazard', { run: async () => ({ pod: 0.001 }) });
  service.registerKernel('runtime_httk', { run: async () => ({ css: 16.08 }) });
  const workflow = await service.runWorkflow(
    [
      { tool: 'runtime_identity', args: { query: '2921-88-2' }, as: 'identity' },
      { tool: 'runtime_hazard', args: {}, as: 'hazard' },
      { tool: 'runtime_httk', args: {}, as: 'tk' },
    ],
    { rateBucket: 'runtime-workflow' },
  );
  assert.equal(workflow.ok, true);
  assert.equal(workflow.outputs.identity.dtxsid, 'DTXSID4020458');
  assert.equal(workflow.outputs.tk.css, 16.08);

  const stopped = await service.runWorkflow(
    [
      { tool: 'runtime_identity', args: { query: '2921-88-2' }, as: 'identity' },
      { tool: 'runtime_hazard', args: {}, as: 'hazard', policy: { applicabilityDomain: { allowed: false, reason: 'out-of-domain' } } },
      { tool: 'runtime_httk', args: {}, as: 'tk' },
    ],
    { rateBucket: 'runtime-workflow' },
  );
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stoppedAt, 'hazard');
  assert.equal(stopped.trace.length, 2);
  assert.ok(!stopped.outputs.tk);

  const auditBundles = service.listAuditBundles();
  assert.ok(auditBundles.length > beforeBundles);
  assert.ok(auditBundles.every((bundle) => typeof bundle.bundleHash === 'string' && HEX64.test(bundle.bundleHash)));

  const definitions = typeof ctx.tools?.definitions === 'function' ? ctx.tools.definitions(info.agent) : [];
  assert.ok(definitions.length > 0, 'the host tool registry must expose definitions');
  const invokeDefinition = definitions.find((definition) => definition?.parameters?.properties?.tool);
  assert.ok(invokeDefinition, 'the invoke tool must be registered in the host tool registry');
  assert.ok(invokeDefinition.parameters.required.includes('tool'));
  const workflowDefinition = definitions.find((definition) => definition?.parameters?.properties?.steps);
  assert.ok(workflowDefinition, 'the workflow tool must be registered in the host tool registry');
  assert.ok(workflowDefinition.parameters.required.includes('steps'));

  const assembled = await ctx.systemPrompt.assemble({});
  const texts = [];
  for (const entry of [...(assembled.sections ?? []), ...(assembled.contexts ?? [])]) {
    if (typeof entry?.text === 'string') texts.push(entry.text);
  }
  assert.ok(
    texts.some((text) => text.includes('four-stage guardrailed lifecycle')),
    'guardrail section must appear in assembled prompt',
  );
  assert.ok(
    texts.some((text) => /fail[\s-]?closed/i.test(text)),
    'guardrail text must state the fail-closed policy',
  );
}