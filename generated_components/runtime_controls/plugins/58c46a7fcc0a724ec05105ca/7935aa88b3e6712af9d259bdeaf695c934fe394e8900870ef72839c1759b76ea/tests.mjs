// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as plugin from './index.mjs';

function optionsOf(view, argument) {
  const question = view.questions.find((item) => item.argument === argument);
  return question ? question.candidates.map((item) => item.value) : [];
}

function baseInput() {
  const prefix = '{"pick":"beta","rows":3}';
  const result = prefix + 'A'.repeat(1200 - prefix.length) + 'TAIL';
  return {
    sessionId: 'unit',
    request: 'Read alpha_reader for data.csv; column: age; sort_column: score; limit: 42; turn on; named "alpha_reader"; call "filesrv"; 50%',
    tool: {
      name: 'alpha_reader',
      server: 'filesrv',
      description: 'Reads delimited tables.',
      schema: {
        type: 'object',
        properties: {
          input_path: { type: 'string', description: 'Delimited table file path' },
          column: { type: 'string', description: 'Table column to inspect' },
          sort_column: { type: 'string', description: 'Table column to sort by' },
          limit: { type: 'number', description: 'Maximum rows' },
          label: { type: 'string', description: 'Free label or search name' },
          flag: { type: 'boolean', description: 'Turns the option on or off' },
          mode: { type: 'string', enum: ['fast', 'safe'], description: 'One of: fast, safe' }
        },
        required: ['input_path', 'column']
      }
    },
    environment: { csvHeaders: { 'data.csv': ['id', 'age', 'score', 'rank'] } },
    steps: [{ call: 'previous_tool({"x":1})', result }],
    setted: []
  };
}

test('positive', () => {
  const input = baseInput();
  const view = plugin.buildQuestionState(input);
  assert.ok(view.stateText.includes('[' + plugin.sectionName + ':state]'));
  assert.ok(optionsOf(view, 'input_path').includes('data.csv'));
  assert.ok(optionsOf(view, 'column').includes('age'));
  assert.ok(optionsOf(view, 'sort_column').includes('age'));
  assert.ok(optionsOf(view, 'limit').includes(42));
  assert.ok(optionsOf(view, 'limit').includes(0.5));
  assert.ok(view.stateText.includes('previous_tool'));
  assert.ok(view.stateText.includes('{"pick":"beta"'));
  assert.ok(view.stateText.includes('A'.repeat(50)));
  assert.equal(view.stateText.includes('TAIL'), false);
  assert.equal(optionsOf(view, 'label').includes('beta'), true);
  const all = [];
  for (const question of view.questions) for (const candidate of question.candidates) all.push(candidate.value);
  assert.equal(all.includes('alpha_reader'), false);
  assert.equal(all.includes('filesrv'), false);
  const ownership = view.ownershipQuestions.find((item) => item.value === 'age');
  assert.ok(ownership);
  assert.deepEqual(ownership.arguments, ['column', 'sort_column']);
  assert.equal(plugin.ownershipAccepted(0.6999), false);
  assert.equal(plugin.ownershipAccepted(0.7), true);
  const low = plugin.resolveOwnershipAnswer(input, { value: 'age', argument: 'column', probability: 0.6999 });
  assert.equal(low.accepted, false);
  assert.equal(low.view.usedValues.some((item) => item.value === 'age'), false);
  const high = plugin.resolveOwnershipAnswer(input, { value: 'age', argument: 'column', probability: 0.7 });
  assert.equal(high.accepted, true);
  assert.deepEqual(high.view.usedValues.find((item) => item.value === 'age'), { value: 'age', used: 1, capacity: 1, exhausted: true });
  assert.equal(optionsOf(high.view, 'sort_column').includes('age'), false);
  assert.ok(high.view.stateText.includes('"age" used=1/1 exhausted'));
});

test('negative', () => {
  const baseline = baseInput();
  const raw = JSON.stringify(baseline);
  assert.ok(baseline.request.includes('alpha_reader'));
  assert.ok(baseline.request.includes('42'));
  assert.equal(baseline.questions, undefined);
  assert.equal(baseline.usedValues, undefined);
  const view = plugin.buildQuestionState(baseline);
  assert.equal(JSON.stringify(baseline), raw);
  assert.ok(view.stateText.includes('[' + plugin.sectionName + ':state]'));
  const single = baseInput();
  single.tool.schema.properties = {
    input_path: { type: 'string', description: 'Delimited table file path' },
    column: { type: 'string', description: 'Table column to inspect' }
  };
  single.environment = { csvHeaders: { 'data.csv': ['age'] } };
  const singleView = plugin.buildQuestionState(single);
  assert.ok(optionsOf(singleView, 'column').includes('age'));
  assert.equal(singleView.ownershipQuestions.some((item) => item.value === 'age'), false);
  const short = baseInput();
  short.steps = [{ call: 'x', result: 'short result' }];
  const shortView = plugin.buildQuestionState(short);
  assert.ok(shortView.stateText.includes('short result'));
  assert.equal(shortView.stateText.includes('TAIL'), false);
});

test('owned value capacity equals request writes', () => {
  const input = baseInput();
  input.request = 'Use "beta" once and "beta" again; column: age';
  input.tool.schema.properties = {
    a: { type: 'string' },
    b: { type: 'string' },
    c: { type: 'string' },
    column: { type: 'string' }
  };
  input.tool.schema.required = [];
  input.environment = {};
  input.steps = [];
  input.setted = [
    { argument: 'a', value: 'beta' },
    { argument: 'b', value: 'beta' },
    { argument: 'c', value: 'beta' }
  ];
  assert.equal(plugin.countWrites(input.request, 'beta'), 2);
  assert.equal(plugin.writtenCapacity(input.request, 'beta'), 2);
  const view = plugin.buildQuestionState(input);
  assert.equal(view.settled.length, 2);
  assert.deepEqual(view.usedValues.find((item) => item.value === 'beta'), { value: 'beta', used: 2, capacity: 2, exhausted: true });
  assert.equal(optionsOf(view, 'c').includes('beta'), false);
});

test('fixed rules and schema candidates', () => {
  const input = {
    sessionId: 'rules',
    request: 'Convert 5 km to m; ratio 1/2; 50%; pick "fast"',
    tool: {
      name: 'unit_tool',
      description: 'Generic unit helper.',
      schema: {
        type: 'object',
        properties: {
          distance: { type: 'number', description: 'distance in m' },
          ratio: { type: 'number' },
          mode: { type: 'string', description: 'One of: fast, safe' }
        }
      }
    },
    environment: {},
    steps: [],
    setted: []
  };
  const view = plugin.buildQuestionState(input);
  assert.ok(optionsOf(view, 'distance').includes(5000));
  assert.ok(optionsOf(view, 'ratio').includes(0.5));
  assert.ok(optionsOf(view, 'mode').includes('fast'));
  assert.ok(optionsOf(view, 'mode').includes('safe'));
});

test('ownership threshold validation and direct settle guard', () => {
  const input = baseInput();
  assert.throws(() => plugin.ownershipAccepted(1.2));
  const direct = plugin.settleAnswer(input, { argument: 'sort_column', value: 'age' });
  assert.equal(direct.accepted, false);
  assert.equal(direct.reason, 'ownership-required');
  const normal = plugin.settleAnswer(input, { argument: 'limit', value: 42 });
  assert.equal(normal.accepted, true);
  assert.equal(optionsOf(normal.view, 'limit').includes(42), false);
  assert.ok(normal.view.usedValues.some((item) => item.value === 42 && item.exhausted));
});

test('first chars boundary', () => {
  const value = 'x'.repeat(1199) + 'TAIL';
  assert.equal(plugin.firstChars(value, 1200).length, 1200);
  assert.equal(plugin.firstChars(value, 1200).includes('TAIL'), false);
  assert.equal(plugin.firstChars('short', 1200), 'short');
});

function runtimeOptions(view, argument) {
  const question = view.questions.find((item) => item.argument === argument);
  return question ? question.candidates.map((item) => item.value) : [];
}

function runtimeService(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const found = ctx.reflect.get(plugin.serviceName);
    if (found) return found;
  }
  if (ctx && ctx[plugin.serviceName]) return ctx[plugin.serviceName];
  return null;
}

function naturalPromptText(assembled) {
  const pieces = [];
  const visit = (node, depth) => {
    if (node === null || node === undefined || depth > 8) return;
    if (typeof node === 'string') { pieces.push(node); return; }
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    if (typeof node !== 'object') return;
    if (typeof node.text === 'string') pieces.push(node.text);
    if (typeof node.content === 'string') pieces.push(node.content);
    if (typeof node.value === 'string') pieces.push(node.value);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'text' || key === 'content' || key === 'value') continue;
      if (typeof value === 'string' || typeof value === 'object') visit(value, depth + 1);
    }
  };
  visit(assembled, 0);
  const joined = pieces.join('\n');
  if (joined.length > 0) return joined;
  try { return JSON.stringify(assembled); } catch (error) { return ''; }
}

export async function runtimeCheck(ctx, assert) {
  const service = runtimeService(ctx);
  assert.ok(service && typeof service.prepare === 'function', 'ctxmemAssembly service is mounted');
  const unique = globalThis.crypto.randomUUID();
  const sid = 'ctxmem-probe-' + unique;
  const csvPath = 'data-' + unique + '.csv';
  const prefix = '{"pick":"beta","rows":3}';
  const longResult = prefix + 'A'.repeat(1200 - prefix.length) + 'TAIL';
  const request = 'Read alpha_reader for ' + csvPath + '; column: age; sort_column: score; limit: 42; turn on; named "alpha_reader"; call "filesrv"; 50%';
  try {
    const view = service.prepare({
      sessionId: sid,
      request,
      tool: {
        name: 'alpha_reader',
        server: 'filesrv',
        description: 'Reads delimited tables.',
        schema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Delimited table file path' },
            column: { type: 'string', description: 'Table column to inspect' },
            sort_column: { type: 'string', description: 'Table column to sort by' },
            limit: { type: 'number', description: 'Maximum rows' },
            label: { type: 'string', description: 'Free label or search name' },
            flag: { type: 'boolean', description: 'Turns the option on or off' },
            mode: { type: 'string', enum: ['fast', 'safe'], description: 'One of: fast, safe' }
          },
          required: ['input_path', 'column']
        }
      },
      environment: { csvHeaders: { [csvPath]: ['id', 'age', 'score', 'rank'] } },
      steps: [{ call: 'previous_tool({"x":1})', result: longResult }],
      setted: []
    });
    assert.ok(view && Array.isArray(view.questions), 'prepare returns bounded question state');
    assert.ok(runtimeOptions(view, 'input_path').includes(csvPath));
    assert.ok(runtimeOptions(view, 'column').includes('age'));
    assert.ok(runtimeOptions(view, 'limit').includes(42));
    assert.ok(view.ownershipQuestions.some((item) => item.value === 'age'));
    const marker = '[' + plugin.sectionName + ':state]';
    const assembledFirst = naturalPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledFirst.includes(marker), 'dynamic prompt section is visible after prepare');
    assert.ok(assembledFirst.includes(csvPath));
    assert.ok(assembledFirst.includes('42'));
    assert.ok(assembledFirst.includes('A'.repeat(50)));
    assert.equal(assembledFirst.includes('TAIL'), false);
    const direct = service.settel({ sessionId: sid, argument: 'sort_column', value: 'age' });
    assert.equal(direct.accepted, false);
    assert.equal(direct.reason, 'ownership-required');
    const settledLimit = service.settel({ sessionId: sid, argument: 'limit', value: 42 });
    assert.equal(settledLimit.accepted, true);
    assert.ok(settledLimit.view.usedValues.some((item) => item.value === 42 && item.exhausted));
    const low = service.resolveOwnership({ sessionId: sid, value: 'age', argument: 'column', probability: 0.6999 });
    assert.equal(low.accepted, false);
    assert.equal(low.reason, 'below-threshold');
    const assembledLow = naturalPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(assembledLow.includes('"age" used=1/1 exhausted'), false);
    const high = service.resolveOwnership({ sessionId: sid, value: 'age', argument: 'column', probability: 0.7 });
    assert.equal(high.accepted, true);
    assert.deepEqual(high.view.usedValues.find((item) => item.value === 'age'), { value: 'age', used: 1, capacity: 1, exhausted: true });
    assert.equal(runtimeOptions(high.view, 'sort_column').includes('age'), false);
    const assembledHigh = naturalPromptText(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledHigh.includes('"age" used=1/1 exhausted'));
    assert.ok(assembledHigh.includes('"age" used=1/1 exhausted'));
    service.clear(sid);
    const assembledCleared = naturalPromptText(await ctx.systemPrompt.assemble({}));
    assert.equal(assembledCleared.includes(marker), false);
  } finally {
    service.clear(sid);
  }
}