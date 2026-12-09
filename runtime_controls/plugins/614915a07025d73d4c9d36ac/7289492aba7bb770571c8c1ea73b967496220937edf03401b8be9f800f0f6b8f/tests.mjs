// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  validateToolSchema,
  validateToolArgs,
  createToolRegistry,
  createCaseRegistry,
  createMeasurementSpecs,
  measurementArgs,
  parseCaseContext,
  planSteps,
  integrateEvidence,
  enumerateOptions,
  evaluateOption,
  aggregateRecommendation,
  orchestrate,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Fixtures
//
// The quantitative fields (fluid / cnvFlow) are the caller-supplied measurements the
// plan tools consume. They mirror the shape the acceptance fixtures use.
// ---------------------------------------------------------------------------

const STABLE_CASE = {
  caseId: 'ut-stable-01',
  visits: [
    { visitId: 'v1', bcva: 0.5, fluid: 0, cnvFlow: 0 },
    { visitId: 'v2', bcva: 0.6, fluid: 0, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'aflibercept', intervalWeeks: 8 }],
  modalityAvailability: { oct: true, octa: true },
};

const CONFLICT_CASE = {
  caseId: 'ut-conflict-01',
  visits: [
    { visitId: 'v1', bcva: 0.4, fluid: 5, cnvFlow: 0 },
    { visitId: 'v2', bcva: 0.4, fluid: 5, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'ranibizumab', intervalWeeks: 4 }],
  modalityAvailability: { oct: true, octa: true },
};

const MISSING_MEASURE_CASE = {
  caseId: 'ut-missing-01',
  visits: [
    { visitId: 'v1', bcva: 0.5 },
    { visitId: 'v2', bcva: 0.5, fluid: 0, cnvFlow: 0 },
  ],
  treatmentHistory: [{ agent: 'aflibercept', intervalWeeks: 12 }],
  modalityAvailability: { oct: true },
};

const CONSERVATIVE_IDS = ['repeat-imaging', 'expert-review'];

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Minimal stand-in for the real DSH ctx used by unit tests: it records registrations,
 * provides a `tools.execute` that really runs the registered definitions, and captures
 * prompt contexts.
 */
function createFakeCtx() {
  const registrations = new Map();
  const contexts = [];
  const provided = new Map();
  const dispatch = [];

  const ctx = {
    tools: {
      register(definition, options) {
        if (!definition || typeof definition.name !== 'string') throw new Error('definition needs a name');
        if (registrations.has(definition.name)) throw new Error(`duplicate tool: ${definition.name}`);
        registrations.set(definition.name, { definition, options });
        return () => registrations.delete(definition.name);
      },
      definitions() {
        return [...registrations.values()].map((entry) => entry.definition);
      },
      async execute(request) {
        const calls = Array.isArray(request && request.calls) ? request.calls : [];
        const results = [];
        for (const call of calls) {
          dispatch.push({ name: call.name, args: call.arguments });
          const registered = registrations.get(call.name);
          if (!registered) {
            results.push({
              callId: call.id,
              result: { isError: true, error: { message: `unknown tool: ${call.name}` }, content: [{ type: 'text', text: `unknown tool: ${call.name}` }] },
            });
            continue;
          }
          let args;
          try {
            args = JSON.parse(call.arguments);
          } catch (err) {
            results.push({
              callId: call.id,
              result: { isError: true, error: { message: `invalid arguments: ${err.message}` }, content: [] },
            });
            continue;
          }
          try {
            const value = await registered.definition.execute(args, { callId: call.id, signal: request.signal, agent: request.agent });
            results.push({
              callId: call.id,
              result: { value, isError: false, content: registered.definition.output.render(args, value) },
            });
          } catch (err) {
            const message = err && err.message ? err.message : String(err);
            results.push({ callId: call.id, result: { isError: true, error: { message }, content: [{ type: 'text', text: message }] } });
          }
        }
        return { results, additionalContexts: [], concluded: false };
      },
    },
    systemPrompt: {
      context(entry) {
        contexts.push(entry);
      },
      async assemble() {
        return {
          contexts: contexts.map((entry) => ({
            name: entry.name,
            order: entry.order,
            text: typeof entry.text === 'function' ? entry.text(ctx) : entry.text,
          })),
        };
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
    reflect: {
      get(key) {
        return provided.get(key);
      },
    },
  };

  return { ctx, registrations, contexts, provided, dispatch };
}

// ---------------------------------------------------------------------------
// Unit tests: schema validation and registry
// ---------------------------------------------------------------------------

test('name and inject are declared', () => {
  assert.equal(name, 'amd-orchestrator');
  assert.deepEqual(inject, ['tools', 'systemPrompt']);
});

test('validateToolSchema accepts valid schema', () => {
  const r = validateToolSchema({ name: 't', input: { a: 'string' }, required: ['a'] });
  assert.equal(r.ok, true);
});

test('validateToolSchema rejects unknown type', () => {
  const r = validateToolSchema({ name: 't', input: { a: 'date' } });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('unsupported type')));
});

test('validateToolSchema rejects required referencing unknown field', () => {
  const r = validateToolSchema({ name: 't', input: { a: 'string' }, required: ['b'] });
  assert.equal(r.ok, false);
});

test('validateToolArgs rejects missing required field', () => {
  const r = validateToolArgs({ name: 't', input: { a: 'string' }, required: ['a'] }, {});
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('missing required')));
});

test('validateToolArgs rejects wrong type', () => {
  const r = validateToolArgs({ name: 't', input: { a: 'number' } }, { a: 'x' });
  assert.equal(r.ok, false);
});

test('validateToolArgs rejects unknown field', () => {
  const r = validateToolArgs({ name: 't', input: { a: 'string' } }, { a: 'x', b: 1 });
  assert.equal(r.ok, false);
});

test('registry records missing tool', () => {
  const reg = createToolRegistry();
  const entry = reg.invoke('nope', {});
  assert.equal(entry.status, 'missing');
  assert.equal(reg.getLog().length, 1);
});

test('registry records invalid args', () => {
  const reg = createToolRegistry();
  reg.register({ schema: { name: 't', input: { a: 'string' }, required: ['a'] }, run: () => 1 });
  const entry = reg.invoke('t', {});
  assert.equal(entry.status, 'invalid');
});

test('registry records tool error', () => {
  const reg = createToolRegistry();
  reg.register({ schema: { name: 't', input: {} }, run: () => { throw new Error('boom'); } });
  const entry = reg.invoke('t', {});
  assert.equal(entry.status, 'error');
  assert.equal(entry.error, 'boom');
});

test('registry rejects duplicate tool', () => {
  const reg = createToolRegistry();
  reg.register({ schema: { name: 't', input: {} }, run: () => 1 });
  assert.throws(() => reg.register({ schema: { name: 't', input: {} }, run: () => 2 }));
});

test('createCaseRegistry registers the four plan tools', () => {
  const reg = createCaseRegistry();
  assert.deepEqual(reg.list().sort(), ['fundus-analysis', 'guideline-retrieval', 'oct-analysis', 'octa-analysis']);
});

// ---------------------------------------------------------------------------
// Unit tests: parsing, planning, integration, aggregation
// ---------------------------------------------------------------------------

test('parseCaseContext rejects empty visits', () => {
  const r = parseCaseContext({ visits: [] });
  assert.equal(r.ok, false);
});

test('parseCaseContext rejects non-finite numeric field', () => {
  const r = parseCaseContext({ visits: [{ visitId: 'v1', bcva: NaN }] });
  assert.equal(r.ok, false);
});

test('parseCaseContext keeps measurements and drops absent ones', () => {
  const r = parseCaseContext(MISSING_MEASURE_CASE);
  assert.equal(r.ok, true);
  assert.equal(r.state.visits[0].fluid, undefined, 'an absent measurement must not become 0');
  assert.equal(r.state.visits[1].fluid, 0);
  assert.equal(r.state.visits[1].cnvFlow, 0);
});

test('measurementArgs carries only the visit measurements a tool consumes', () => {
  const visit = { visitId: 'v1', fluid: 5, cnvFlow: 0, bcva: 0.4 };
  assert.deepEqual(measurementArgs('oct-analysis', visit), { visitId: 'v1', fluid: 5 });
  assert.deepEqual(measurementArgs('octa-analysis', visit), { visitId: 'v1', cnvFlow: 0 });
  assert.deepEqual(measurementArgs('oct-analysis', { visitId: 'v1' }), { visitId: 'v1' });
});

test('planSteps plans longitudinal OCT and OCTA over the real visit ids', () => {
  const parsed = parseCaseContext(STABLE_CASE);
  const plan = planSteps(parsed.state);
  const octVisits = plan.filter((s) => s.tool === 'oct-analysis').map((s) => s.args.visitId);
  const octaVisits = plan.filter((s) => s.tool === 'octa-analysis').map((s) => s.args.visitId);
  assert.deepEqual(octVisits, ['v1', 'v2']);
  assert.deepEqual(octaVisits, ['v1', 'v2']);
  assert.ok(plan.some((s) => s.id === 'guideline-retrieval'));
});

test('planSteps omits OCT when unavailable and shrinks the plan', () => {
  const withOct = planSteps(parseCaseContext(STABLE_CASE).state);
  const withoutOct = planSteps(
    parseCaseContext({ ...STABLE_CASE, modalityAvailability: { oct: false, octa: true } }).state,
  );
  assert.ok(!withoutOct.some((s) => s.tool === 'oct-analysis'));
  assert.ok(withoutOct.length < withOct.length);
});

test('planSteps mirrors the measurements of the planned visit', () => {
  const plan = planSteps(parseCaseContext(CONFLICT_CASE).state);
  const octBaseline = plan.find((s) => s.id === 'oct-baseline');
  assert.equal(octBaseline.args.fluid, 5);
  const octaFollowup = plan.find((s) => s.id === 'octa-followup');
  assert.equal(octaFollowup.args.cnvFlow, 0);
});

test('integrateEvidence detects conflict when fluid>0 and flow=0', () => {
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const log = [
    { tool: 'oct-analysis', args: { visitId: 'v1' }, status: 'ok', result: { visitId: 'v1', fluid: 5 } },
    { tool: 'octa-analysis', args: { visitId: 'v1' }, status: 'ok', result: { visitId: 'v1', cnvFlow: 0 } },
  ];
  const r = integrateEvidence(state, log);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].kind, 'oct-fluid-without-octa-flow');
});

test('integrateEvidence records failed steps as missing, not as zero evidence', () => {
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const log = [{ tool: 'oct-analysis', args: { visitId: 'v1' }, status: 'error', error: 'no measurement' }];
  const r = integrateEvidence(state, log);
  assert.equal(r.missing.length, 1);
  assert.equal(r.findings.length, 0);
});

test('enumerateOptions marks conservative options on conflict', () => {
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const integrated = { findings: [], conflicts: [{ visitId: 'v1', kind: 'x' }], missing: [] };
  const opts = enumerateOptions(state, integrated);
  assert.equal(opts.length, 6);
  const repeat = opts.find((o) => o.id === 'repeat-imaging');
  assert.ok(repeat.indications.includes('conflicting or missing evidence'));
});

test('evaluateOption returns insufficient on conflict', () => {
  const opt = { id: 'continue-monitor', label: 'x', conservative: false };
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const integrated = { findings: [], conflicts: [{ visitId: 'v1', kind: 'x' }], missing: [] };
  const ev = evaluateOption(opt, state, integrated);
  assert.equal(ev.verdict, 'insufficient');
});

test('evaluateOption supports extend-interval when no fluid', () => {
  const opt = { id: 'extend-interval', label: 'x', conservative: false };
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const integrated = {
    findings: [{ tool: 'oct-analysis', visitId: 'v1', values: { fluid: 0 } }],
    conflicts: [],
    missing: [],
  };
  const ev = evaluateOption(opt, state, integrated);
  assert.equal(ev.verdict, 'support');
});

test('evaluateOption rejects not_supported for shorten-interval when no fluid', () => {
  const opt = { id: 'shorten-interval', label: 'x', conservative: false };
  const state = { visits: [{ visitId: 'v1' }], treatmentHistory: [], modalityAvailability: {} };
  const integrated = {
    findings: [{ tool: 'oct-analysis', visitId: 'v1', values: { fluid: 0 } }],
    conflicts: [],
    missing: [],
  };
  const ev = evaluateOption(opt, state, integrated);
  assert.equal(ev.verdict, 'not_supported');
});

test('aggregateRecommendation prefers conservative on conflict', () => {
  const options = [
    { id: 'continue-monitor', label: 'a', conservative: false },
    { id: 'repeat-imaging', label: 'b', conservative: true },
  ];
  const evaluations = [
    { optionId: 'continue-monitor', verdict: 'support' },
    { optionId: 'repeat-imaging', verdict: 'support' },
  ];
  const integrated = { findings: [], conflicts: [{ visitId: 'v1', kind: 'x' }], missing: [] };
  const r = aggregateRecommendation(options, evaluations, integrated);
  assert.equal(r.recommendation, 'repeat-imaging');
  assert.equal(r.conservativeFallback, true);
});

test('aggregateRecommendation picks highest rank when no conflict', () => {
  const options = [
    { id: 'continue-monitor', label: 'a', conservative: false },
    { id: 'extend-interval', label: 'b', conservative: false },
  ];
  const evaluations = [
    { optionId: 'continue-monitor', verdict: 'conditional' },
    { optionId: 'extend-interval', verdict: 'support' },
  ];
  const integrated = { findings: [], conflicts: [], missing: [] };
  const r = aggregateRecommendation(options, evaluations, integrated);
  assert.equal(r.recommendation, 'extend-interval');
  assert.equal(r.conservativeFallback, false);
});

// ---------------------------------------------------------------------------
// Unit tests: whole pipeline (measurement-driven)
// ---------------------------------------------------------------------------

test('orchestrate rejects invalid context without a recommendation', () => {
  const r = orchestrate({ visits: [] });
  assert.equal(r.ok, false);
  assert.ok(r.errors.length > 0);
  assert.equal(r.recommendation, undefined);
  assert.equal(orchestrate(null).ok, false);
});

test('orchestrate still accepts an explicit registry (legacy two-argument form)', () => {
  const reg = createCaseRegistry();
  const r1 = orchestrate(reg, STABLE_CASE);
  const r2 = orchestrate(reg, STABLE_CASE);
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.recommendation, r2.recommendation);
  assert.deepEqual(r1.toolLog.map((e) => [e.tool, e.status]), r2.toolLog.map((e) => [e.tool, e.status]));
});

test('stable case: every planned step succeeds and no conflict is invented', () => {
  const r = orchestrate(STABLE_CASE);
  assert.equal(r.ok, true);
  assert.equal(r.toolLog.length, r.plan.length);
  assert.ok(r.toolLog.every((e) => e.status === 'ok'), JSON.stringify(r.toolLog.map((e) => e.error)));
  assert.equal(r.integrated.conflicts.length, 0);
  assert.ok(r.integrated.findings.some((f) => f.tool === 'guideline-retrieval' && f.source === 'tool'));
  assert.equal(r.recommendation.conservativeFallback, false);
  assert.ok(!CONSERVATIVE_IDS.includes(r.recommendation.recommendation));
  assert.ok(r.recommendation.confidence > 0 && r.recommendation.confidence <= 1);
});

test('conflict case: measurement-driven conflict forces conservative fallback', () => {
  const r = orchestrate(CONFLICT_CASE);
  assert.equal(r.ok, true);
  assert.equal(r.integrated.conflicts.length, 2);
  assert.equal(r.recommendation.conservativeFallback, true);
  assert.ok(CONSERVATIVE_IDS.includes(r.recommendation.recommendation));
  assert.ok(r.evaluations.some((e) => e.verdict === 'insufficient'));
  assert.notEqual(r.recommendation.recommendation, orchestrate(STABLE_CASE).recommendation.recommendation);
});

test('missing measurement: the tool fails instead of reporting a zero measurement', () => {
  const r = orchestrate(MISSING_MEASURE_CASE);
  assert.equal(r.ok, true);
  const failed = r.toolLog.filter((e) => e.status !== 'ok');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].tool, 'oct-analysis');
  assert.equal(failed[0].args.visitId, 'v1');
  assert.ok(r.integrated.missing.length > 0);
  assert.ok(!r.integrated.findings.some((f) => f.tool === 'oct-analysis' && f.visitId === 'v1'));
  assert.ok(CONSERVATIVE_IDS.includes(r.recommendation.recommendation));
});

test('the same case always yields the same plan tool sequence', () => {
  const a = orchestrate(STABLE_CASE);
  const b = orchestrate(STABLE_CASE);
  assert.deepEqual(a.plan, b.plan);
  assert.deepEqual(a.recommendation, b.recommendation);
});

// ---------------------------------------------------------------------------
// Unit tests: DSH tool registration and the model-visible entry
// ---------------------------------------------------------------------------

function setupPlugin() {
  const fake = createFakeCtx();
  const service = apply(fake.ctx);
  return { ...fake, service };
}

test('apply registers the plan tools plus the prefixed orchestration entry', () => {
  const { registrations, service } = setupPlugin();
  const names = [...registrations.keys()].sort();
  assert.deepEqual(names, [
    'amd-orchestrator.analyze',
    'fundus-analysis',
    'guideline-retrieval',
    'oct-analysis',
    'octa-analysis',
  ]);
  assert.equal(service.analyzeToolName, 'amd-orchestrator.analyze');
  assert.deepEqual(service.planToolNames, ['oct-analysis', 'octa-analysis', 'fundus-analysis', 'guideline-retrieval']);
});

test('apply provides the service and prompt guidance', async () => {
  const { ctx, provided, service } = setupPlugin();
  assert.equal(provided.get('amd-orchestrator.service'), service);
  assert.equal(ctx.reflect.get('amd-orchestrator.service'), service);
  const assembled = await ctx.systemPrompt.assemble();
  const guidance = assembled.contexts.find((c) => /amd-orchestrator/i.test(String(c.name)));
  assert.ok(guidance, 'guidance context must be registered');
  assert.match(guidance.text, /conserv|保守/i);
  assert.match(guidance.text, /amd-orchestrator\.analyze/);
});

test('registered definitions satisfy the DSH tool contract', () => {
  const { registrations } = setupPlugin();
  for (const [toolName, { definition }] of registrations) {
    assert.equal(typeof definition.description, 'string');
    assert.ok(definition.description.length > 0, `${toolName} needs a description`);
    assert.equal(definition.parameters.type, 'object');
    assert.equal(typeof definition.parameters.additionalProperties, 'boolean');
    for (const required of definition.parameters.required || []) {
      assert.ok(required in (definition.parameters.properties || {}), `${toolName}.${required} must be declared`);
    }
    assert.equal(typeof definition.output.render, 'function');
    assert.equal(typeof definition.output.schema.type, 'string');
    assert.equal(typeof definition.execute, 'function');
  }
});

test('the analyze entry really dispatches every planned step through ctx.tools.execute', async () => {
  const { ctx, dispatch } = setupPlugin();
  const analyze = ctx.tools.definitions().find((d) => d.name === 'amd-orchestrator.analyze');
  const payload = await analyze.execute(CONFLICT_CASE, {
    callId: 'test-call-1',
    signal: new AbortController().signal,
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.plan.length, dispatch.length, 'every plan step must be dispatched exactly once');
  assert.deepEqual(dispatch.map((d) => d.name), payload.plan.map((s) => s.tool));
  assert.equal(payload.toolLog.length, payload.plan.length);
  assert.ok(payload.toolLog.every((e) => e.status === 'ok'), JSON.stringify(payload.toolLog.map((e) => e.error)));
  assert.ok(payload.toolLog.some((e) => e.tool === 'oct-analysis' && e.result.fluid === 5));
  assert.equal(payload.integrated.conflicts.length, 2);
  assert.equal(payload.recommendation.conservativeFallback, true);
  assert.ok(CONSERVATIVE_IDS.includes(payload.recommendation.recommendation));
});

test('the analyze entry records a failed tool call as missing evidence', async () => {
  const { ctx, registrations } = setupPlugin();
  // Simulate a visit whose measurement never reached the tool.
  const analyze = registrations.get('amd-orchestrator.analyze').definition;
  const payload = await analyze.execute(MISSING_MEASURE_CASE, {
    callId: 'test-call-2',
    signal: new AbortController().signal,
  });
  assert.equal(payload.ok, true);
  assert.ok(payload.toolLog.some((e) => e.status === 'error'));
  assert.ok(payload.integrated.missing.length > 0);
  assert.ok(CONSERVATIVE_IDS.includes(payload.recommendation.recommendation));
  assert.equal(typeof ctx.tools.execute, 'function');
});

test('the analyze entry rejects an invalid case without a recommendation', async () => {
  const { ctx } = setupPlugin();
  const analyze = ctx.tools.definitions().find((d) => d.name === 'amd-orchestrator.analyze');
  const payload = await analyze.execute({ caseId: 'bad', visits: [] }, { callId: 'c3', signal: new AbortController().signal });
  assert.equal(payload.ok, false);
  assert.ok(payload.errors.length > 0);
  assert.equal(payload.recommendation, undefined);
});

test('the analyze result stays inside the tool-result retention budget', async () => {
  const { ctx } = setupPlugin();
  const analyze = ctx.tools.definitions().find((d) => d.name === 'amd-orchestrator.analyze');
  for (const [label, fixture] of [['stable', STABLE_CASE], ['conflict', CONFLICT_CASE]]) {
    const payload = await analyze.execute(fixture, { callId: `size-${label}`, signal: new AbortController().signal });
    const blocks = analyze.output.render(fixture, payload);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'text');
    assert.ok(
      blocks[0].text.length < 8192,
      `${label}: rendered result is ${blocks[0].text.length} chars and would be pruned before the next model request`,
    );
    assert.ok(blocks[0].text.includes(payload.recommendation.recommendation));
  }
});

test('the rendered result is parseable JSON carrying the recommendation', async () => {
  const { ctx } = setupPlugin();
  const analyze = ctx.tools.definitions().find((d) => d.name === 'amd-orchestrator.analyze');
  const payload = await analyze.execute(STABLE_CASE, { callId: 'json-1', signal: new AbortController().signal });
  const text = textOfContent(analyze.output.render(STABLE_CASE, payload));
  const parsed = JSON.parse(text);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.recommendation.recommendation);
  assert.equal(parsed.plan.length, parsed.toolLog.length);
});

// ---------------------------------------------------------------------------
// runtimeCheck: executed inside a real DSH profile with the plugin already applied.
//
// The native-contract path may omit `role`/`entryId`, so the harness role is only
// validated when the host supplies it. This must never call apply() again: the plugin
// is already installed, and re-applying would duplicate tool and prompt registrations.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, check, details = null) {
  assert.ok(ctx, 'ctx required');
  if (details && details.role !== undefined) {
    check.equal(details.role, 'orchestration', 'harness role must be orchestration');
  }

  const service = ctx.reflect.get('amd-orchestrator.service');
  check.ok(service && typeof service === 'object', 'real ctx must expose amd-orchestrator.service');
  check.equal(typeof service.orchestrate, 'function', 'service.orchestrate must be callable');

  // 1. The plan tools are really registered in the DSH registry.
  const registered = service.registry.list();
  for (const tool of ['oct-analysis', 'octa-analysis', 'guideline-retrieval']) {
    check.ok(registered.includes(tool), `service must register ${tool}`);
  }
  const definitions = ctx.tools.definitions();
  const definitionNames = definitions.map((d) => d.name);
  check.ok(definitionNames.includes('amd-orchestrator.analyze'), 'real DSH must expose the orchestration entry');
  for (const tool of ['oct-analysis', 'octa-analysis', 'guideline-retrieval']) {
    check.ok(definitionNames.includes(tool), `real DSH must expose ${tool}`);
  }

  // 2. Stable case: full execution, no conflict, non-conservative recommendation.
  const stable = service.orchestrate(STABLE_CASE);
  check.equal(stable.ok, true, 'a valid longitudinal case must be accepted');
  check.equal(stable.toolLog.length, stable.plan.length, 'every planned step must be logged');
  check.ok(stable.toolLog.every((e) => e.status === 'ok'), 'measurement tools must succeed on valid measurements');
  check.equal(stable.integrated.conflicts.length, 0, 'a stable case must not produce conflicts');
  const octVisits = stable.plan.filter((s) => s.tool === 'oct-analysis').map((s) => s.args.visitId);
  check.ok(octVisits.includes('v1') && octVisits.includes('v2'), 'longitudinal OCT must cover both visits');
  check.equal(stable.recommendation.conservativeFallback, false);
  check.ok(!CONSERVATIVE_IDS.includes(stable.recommendation.recommendation));
  check.ok(stable.recommendation.confidence > 0 && stable.recommendation.confidence <= 1);

  // 3. Modality availability changes the plan.
  const noOct = service.orchestrate({ ...STABLE_CASE, caseId: 'rc-no-oct', modalityAvailability: { oct: false, octa: true } });
  check.equal(noOct.ok, true);
  check.ok(!noOct.plan.some((s) => s.tool === 'oct-analysis'), 'OCT steps must disappear when OCT is unavailable');
  check.ok(noOct.plan.length < stable.plan.length);

  // 4. Conflict case: measurement-driven conflict -> conservative fallback.
  const conflict = service.orchestrate(CONFLICT_CASE);
  check.equal(conflict.ok, true);
  check.ok(conflict.integrated.conflicts.length >= 1, 'OCT fluid without OCTA flow must be detected as conflict');
  check.equal(conflict.recommendation.conservativeFallback, true);
  check.ok(CONSERVATIVE_IDS.includes(conflict.recommendation.recommendation));
  check.ok(conflict.evaluations.some((e) => e.verdict === 'insufficient'));
  check.notEqual(conflict.recommendation.recommendation, stable.recommendation.recommendation);

  // 5. Missing measurement: recorded as failure, never as a zero measurement.
  const missing = service.orchestrate(MISSING_MEASURE_CASE);
  check.equal(missing.ok, true);
  check.ok(
    missing.integrated.missing.length > 0 || missing.toolLog.some((e) => e.status !== 'ok'),
    'a missing measurement must be recorded as missing/failed',
  );
  check.ok(CONSERVATIVE_IDS.includes(missing.recommendation.recommendation));

  // 6. Invalid context is rejected without a recommendation.
  const invalid = service.orchestrate({ visits: [] });
  check.equal(invalid.ok, false);
  check.ok(Array.isArray(invalid.errors) && invalid.errors.length > 0);
  check.equal(invalid.recommendation, undefined);
  check.equal(service.orchestrate(null).ok, false);

  // 7. Determinism.
  const again = service.orchestrate(STABLE_CASE);
  check.deepEqual(again.recommendation, stable.recommendation);
  check.deepEqual(again.toolLog.map((e) => [e.tool, e.status]), stable.toolLog.map((e) => [e.tool, e.status]));

  // 8. The model-visible entry really runs through the real tool registry.
  const analyze = definitions.find((d) => d.name === 'amd-orchestrator.analyze');
  const executed = await analyze.execute(CONFLICT_CASE, {
    callId: 'runtime-check-analyze',
    signal: new AbortController().signal,
  });
  check.equal(executed.ok, true, 'the entry must accept a valid case');
  check.equal(executed.toolLog.length, executed.plan.length);
  check.ok(executed.toolLog.every((e) => e.status === 'ok'), 'real dispatch must succeed for planned steps');
  check.equal(executed.recommendation.conservativeFallback, true);

  // 9. Prompt guidance is part of the real assembled prompt.
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const entries = [...(assembled.contexts || []), ...(assembled.sections || [])];
    const guidance = entries.find((c) => c && /amd-orchestrator/i.test(String(c.name || '')));
    check.ok(guidance, 'the orchestrator prompt context must reach the real prompt');
    check.match(String(guidance.text || ''), /conserv|保守/i);
  }
}

// ---------------------------------------------------------------------------
// integrationCheck: a real Agent turn in a fresh profile, driven by runTask.
// Only run when the host supplies runTask.
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, check, details = null) {
  check.ok(ctx, 'ctx required');
  if (details && details.role !== undefined) {
    check.equal(details.role, 'orchestration', 'harness role must be orchestration');
  }
  const runTask = details && details.runTask;
  check.equal(typeof runTask, 'function', 'runTask must be provided by the host');

  const names = ctx.tools.definitions().map((d) => d.name);
  const analyzeName = names.includes('amd-orchestrator.analyze') ? 'amd-orchestrator.analyze' : null;
  check.ok(analyzeName, 'the orchestration entry must be registered before the turn');

  const run = await runTask({
    prompt: 'AMD longitudinal follow-up case (JSON): ' + JSON.stringify(CONFLICT_CASE) + '\nRun the deterministic orchestration.',
    responses: [{ tool: analyzeName, arguments: CONFLICT_CASE }, 'Reported the orchestration result.'],
  });
  const events = Array.isArray(run.events) ? run.events : [];
  const call = events.find((e) => e.type === 'tool/call' && e.data && e.data.name === analyzeName);
  check.ok(call, 'the agent turn must really call the orchestration entry');
  const result = events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId,
  );
  check.ok(result, 'the orchestration entry must produce a real tool/result');
  const text = textOfContent(result.data.message.content);
  const payload = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  check.equal(payload.ok, true);
  check.equal(payload.toolLog.length, payload.plan.length);
  check.ok(payload.toolLog.every((e) => e.status === 'ok'));
  check.ok(payload.integrated.conflicts.length >= 1);
  check.equal(payload.recommendation.conservativeFallback, true);
  check.ok(CONSERVATIVE_IDS.includes(payload.recommendation.recommendation));
  for (const step of payload.plan) {
    check.ok(names.includes(step.tool), `planned tool ${step.tool} must be a real registered tool`);
  }
  const requests = Array.isArray(run.requests) ? run.requests : [];
  check.ok(requests.length >= 2, 'a model request must follow the tool result');
  const lastRequest = requests[requests.length - 1];
  const requestText = (lastRequest.messages || [])
    .map((m) => textOfContent(m && m.content))
    .filter(Boolean)
    .join('\n');
  check.ok(requestText.includes(String(payload.recommendation.recommendation)), 'the recommendation must reach the next model request');
}