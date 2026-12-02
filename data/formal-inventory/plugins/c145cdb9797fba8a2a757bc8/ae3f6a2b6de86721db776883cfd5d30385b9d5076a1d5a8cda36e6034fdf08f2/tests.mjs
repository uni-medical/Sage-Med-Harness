// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  buildExaminerTemplate,
  renderTemplate,
  createToolRegistry,
  registerDefaultTools,
  createOrchestrator,
  createDefaultOrchestrator,
  createListLengthExaminer,
  defaultVerifier,
  defaultSummarizer,
  buildOrchestrationToolDefinition,
  createService,
  SERVICE_NAME,
  ORCHESTRATION_TOOL_NAME,
  MAX_VERIFY_ITERATIONS,
} from './index.mjs';

/** Minimal host-like context used only to unit test `apply` in isolation. */
function createStubContext() {
  const provided = new Map();
  const tools = new Map();
  const disposers = [];
  const ctx = {
    provide(serviceName, service) {
      if (provided.has(serviceName)) {
        throw new Error(`service "${serviceName}" has been registered`);
      }
      provided.set(serviceName, service);
    },
    effect(callback) {
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer);
      return () => {};
    },
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`tool "${definition.name}" already registered`);
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
  };
  return {
    ctx,
    provided,
    tools,
    dispose() {
      for (const disposer of disposers.reverse()) disposer();
      disposers.length = 0;
    },
  };
}

test('plugin exports name and inject', () => {
  assert.equal(name, 'acp-orchestration');
  assert.deepEqual(inject, ['tools']);
});

test('buildExaminerTemplate rejects missing parts', () => {
  assert.throws(() => buildExaminerTemplate({}), TypeError);
  assert.throws(
    () => buildExaminerTemplate({ taskIntroduction: 'a', guidelines: 'b', outputFormat: 'c', examples: [] }),
    TypeError,
  );
});

test('buildExaminerTemplate freezes and renders deterministically', () => {
  const t = buildExaminerTemplate({
    taskIntroduction: 'intro',
    guidelines: 'guide',
    outputFormat: 'fmt',
    examples: ['ex1', 'ex2'],
  });
  assert.ok(Object.isFrozen(t));
  assert.ok(Object.isFrozen(t.examples));
  const rendered = renderTemplate(t);
  assert.ok(rendered.includes('## Task Introduction'));
  assert.ok(rendered.includes('## Guidelines'));
  assert.ok(rendered.includes('## Output Format'));
  assert.ok(rendered.includes('## Examples'));
  assert.ok(rendered.includes('Example 2: ex2'));
  assert.equal(rendered, renderTemplate(t));
});

test('tool registry rejects duplicate and unknown tools', () => {
  const reg = createToolRegistry();
  reg.register('a', () => 1);
  assert.throws(() => reg.register('a', () => 2), /already registered/);
  assert.throws(() => reg.call('missing', {}), /unknown tool/);
});

test('listLength counts entries', () => {
  const reg = registerDefaultTools(createToolRegistry());
  assert.equal(reg.call('listLength', { list: ['a', 'b', 'c'] }), 3);
  assert.equal(reg.call('listLength', { list: [] }), 0);
  assert.throws(() => reg.call('listLength', { list: 'x' }), TypeError);
});

test('keywordCheck finds keywords', () => {
  const reg = registerDefaultTools(createToolRegistry());
  const r = reg.call('keywordCheck', { transcript: 'cat and dog', keywords: ['cat', 'bird'] });
  assert.deepEqual(r.hits, ['cat']);
  assert.equal(r.count, 1);
});

test('dedupeList removes duplicates and blanks', () => {
  const reg = registerDefaultTools(createToolRegistry());
  assert.deepEqual(reg.call('dedupeList', { list: ['a', 'a', ' ', 'b'] }), ['a', 'b']);
});

test('countMatches counts overlap', () => {
  const reg = registerDefaultTools(createToolRegistry());
  const r = reg.call('countMatches', { observed: ['x', 'y', 'z'], expected: ['x', 'z', 'w'] });
  assert.equal(r.matched, 2);
  assert.equal(r.total, 3);
});

test('defaultVerifier flags missing evidence', () => {
  const v = defaultVerifier({ transcript: 'hello world' }, {
    primitives: { n: 1 },
    evidence: ['not present'],
  });
  assert.equal(v.ok, false);
  assert.ok(v.feedback.includes('not found in transcript'));
});

test('defaultVerifier accepts valid output', () => {
  const v = defaultVerifier({ transcript: 'hello world' }, {
    primitives: { n: 1, s: 'ok' },
    evidence: ['hello'],
  });
  assert.equal(v.ok, true);
});

test('orchestrator routes and verifies', () => {
  const examiners = new Map();
  examiners.set('count', {
    template: buildExaminerTemplate({
      taskIntroduction: 'count',
      guidelines: 'count items',
      outputFormat: 'json',
      examples: ['ex'],
    }),
    handler: (input, tools) => ({
      primitives: { n: tools.call('listLength', { list: input.items }) },
      evidence: [],
    }),
  });
  const orch = createDefaultOrchestrator(examiners);
  const out = orch.run([{ taskType: 'count', items: ['a', 'b'], transcript: '' }]);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].output.primitives.n, 2);
  assert.equal(out.report.verifiedCount, 1);
});

test('orchestrator rejects unknown task type', () => {
  const orch = createDefaultOrchestrator(new Map([['a', {
    template: buildExaminerTemplate({ taskIntroduction: 'i', guidelines: 'g', outputFormat: 'o', examples: ['e'] }),
    handler: () => ({ primitives: {}, evidence: [] }),
  }]]));
  assert.throws(() => orch.route('b'), /no examiner registered/);
  assert.throws(() => orch.run([{ taskType: 'b' }]), /no examiner registered/);
});

test('verification loop retries up to limit then accepts', () => {
  let calls = 0;
  const examiners = new Map();
  examiners.set('t', {
    template: buildExaminerTemplate({ taskIntroduction: 'i', guidelines: 'g', outputFormat: 'o', examples: ['e'] }),
    handler: () => {
      calls += 1;
      return { primitives: { n: calls }, evidence: [] };
    },
  });
  const orch = createOrchestrator({
    examiners,
    verifier: () => ({ ok: false, feedback: 'always bad' }),
    summarizer: defaultSummarizer,
    tools: createToolRegistry(),
    maxIterations: 2,
  });
  const out = orch.run([{ taskType: 't' }]);
  assert.equal(calls, 3);
  assert.equal(out.results[0].acceptedWithoutVerification, true);
  assert.equal(out.results[0].attempts, 3);
  assert.equal(out.results[0].lastFeedback, 'always bad');
  assert.equal(out.report.unverifiedCount, 1);
});

test('verification loop stops on success', () => {
  let calls = 0;
  const examiners = new Map();
  examiners.set('t', {
    template: buildExaminerTemplate({ taskIntroduction: 'i', guidelines: 'g', outputFormat: 'o', examples: ['e'] }),
    handler: () => {
      calls += 1;
      return { primitives: { n: calls }, evidence: [] };
    },
  });
  const orch = createOrchestrator({
    examiners,
    verifier: (input, out) => ({ ok: out.primitives.n === 2 }),
    summarizer: defaultSummarizer,
    tools: createToolRegistry(),
    maxIterations: 5,
  });
  const out = orch.run([{ taskType: 't' }]);
  assert.equal(calls, 2);
  assert.equal(out.results[0].verdict.ok, true);
});

test('apply registers prefixed service and the model-visible tool', () => {
  const stub = createStubContext();
  const svc = apply(stub.ctx, {});
  assert.ok(stub.provided.has(SERVICE_NAME));
  assert.equal(stub.provided.get(SERVICE_NAME), svc);
  assert.equal(typeof svc.createDefaultOrchestrator, 'function');
  assert.equal(svc.maxVerifyIterations, MAX_VERIFY_ITERATIONS);

  const definition = stub.tools.get(ORCHESTRATION_TOOL_NAME);
  assert.ok(definition, 'ACP orchestration tool must be registered');
  assert.match(definition.name, /acp|orchestrat|examiner/i);
  assert.match(definition.description, /acp|orchestrat|examiner/i);
  assert.equal(definition.parameters.type, 'object');
  assert.equal(definition.parameters.properties.tasks.type, 'array');
  assert.deepEqual(definition.parameters.required, ['tasks']);

  stub.dispose();
  assert.equal(stub.tools.has(ORCHESTRATION_TOOL_NAME), false, 'tool registration must be disposable');
});

test('default examiner quantifies only through registered tools', () => {
  const toolCalls = [];
  const tools = {
    call(toolName, args) {
      toolCalls.push([toolName, args]);
      return args.list.length;
    },
  };
  const examiner = createListLengthExaminer();
  assert.ok(Object.isFrozen(examiner.template));
  const output = examiner.handler({ items: ['alpha', 'beta'] }, tools);
  assert.deepEqual(toolCalls, [['listLength', { list: ['alpha', 'beta'] }]]);
  assert.equal(output.primitives.n, 2);
  assert.deepEqual(output.evidence, ['alpha', 'beta']);
});

test('orchestration tool routes a good and a bad task through verification', async () => {
  const service = createService();
  const definition = buildOrchestrationToolDefinition(service);

  const good = { taskType: 'listLength', transcript: 'alpha beta', items: ['alpha', 'beta'] };
  const bad = { taskType: 'listLength', transcript: 'alpha beta', items: ['alpha', 'ghost'] };
  const value = await definition.execute({ tasks: [good, bad] }, {});

  assert.equal(value.results.length, 2);
  assert.equal(value.results[0].verdict.ok, true);
  assert.equal(value.results[0].attempts, 1);
  assert.equal(value.results[0].output.primitives.n, 2);
  assert.equal(value.results[1].verdict.ok, false);
  assert.equal(value.results[1].attempts, MAX_VERIFY_ITERATIONS + 1);
  assert.equal(value.results[1].acceptedWithoutVerification, true);
  assert.match(value.results[1].lastFeedback, /evidence not found/);
  assert.equal(value.report.taskCount, 2);
  assert.equal(value.report.verifiedCount, 1);
  assert.equal(value.report.unverifiedCount, 1);

  // The rendered value must round-trip through the declared output render.
  const blocks = definition.output.render({ tasks: [good, bad] }, value);
  assert.deepEqual(JSON.parse(blocks[0].text), value);

  await assert.rejects(
    () => definition.execute({ tasks: [] }, {}),
    /non-empty array/,
  );
  await assert.rejects(
    () => definition.execute({ tasks: [{ taskType: 'missing' }] }, {}),
    /no examiner registered/,
  );
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'the plugin must provide ' + SERVICE_NAME);
  assert.equal(service.maxVerifyIterations, MAX_VERIFY_ITERATIONS);

  const definitions = ctx.tools.definitions();
  const definition = definitions.find(
    (d) => /acp|orchestrat|examiner/i.test(d.name) && d.parameters && d.parameters.properties && d.parameters.properties.tasks,
  );
  assert.ok(definition, 'the ACP orchestration tool must be model-visible');

  const good = { taskType: 'listLength', transcript: 'alpha beta', items: ['alpha', 'beta'] };
  const bad = { taskType: 'listLength', transcript: 'alpha beta', items: ['alpha', 'ghost'] };
  const value = await definition.execute({ tasks: [good, bad] }, {});

  assert.equal(value.results.length, 2, 'both tasks must be routed');
  assert.equal(value.results[0].verdict.ok, true, 'good task must verify');
  assert.equal(value.results[0].output.primitives.n, 2, 'listLength primitive must be 2');
  assert.equal(value.results[1].verdict.ok, false, 'bad task must fail verification');
  assert.equal(
    value.results[1].attempts,
    MAX_VERIFY_ITERATIONS + 1,
    'verification must stop after the retry cap',
  );
  assert.equal(value.results[1].acceptedWithoutVerification, true, 'capped task is accepted unverified');
  assert.match(value.results[1].lastFeedback, /evidence not found/);
  assert.equal(value.report.taskCount, 2, 'report aggregates both tasks');
  assert.equal(value.report.verifiedCount, 1, 'report counts verified tasks');
  assert.equal(value.report.unverifiedCount, 1, 'report counts unverified tasks');
}