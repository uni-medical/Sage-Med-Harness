// LOCKED: false
// LOCKED: false
//
// Unit tests for the OncoAgent plan/execute orchestration extension.
// `runtimeCheck(ctx, assert)` exercises the plugin against a real host context
// (service surface, model-visible tool, prompt section and executor contract).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ORDER_TEMPLATE,
  DEFAULT_PLAN_SCHEMA,
  PROMPT_SECTION,
  SERVICE_KEY,
  TOOL_NAME,
  buildOrderPrompt,
  createPlanExecuteService,
  createPlanExecuteTool,
  executePlan,
  maskDilate,
  maskFillHoles,
  maskIntersect,
  maskSmooth,
  maskSubtract,
  maskUnion,
  makeMask,
  planAndExecute,
  resolveParams,
  toLosslessJson,
  validateAgainstSchema,
  validatePlan,
} from './index.mjs';

function blockKeys(x0 = 0, y0 = 0, z0 = 0, size = 2) {
  const out = [];
  for (let x = x0; x < x0 + size; x++) {
    for (let y = y0; y < y0 + size; y++) {
      for (let z = z0; z < z0 + size; z++) out.push(`${x},${y},${z}`);
    }
  }
  return out;
}

function keys(mask) {
  return [...mask.voxels].sort();
}

function validPlan(executors) {
  return {
    executors,
    plan: [
      { id: 'gtv', op: 'segment', params: { organ: 'gtv' } },
      { id: 'oar1', op: 'segment', params: { organ: 'oar1' } },
      { id: 'oars', op: 'union', params: { masks: [{ $ref: 'oar1' }] } },
      { id: 'ctvBase', op: 'dilate', params: { mask: { $ref: 'gtv' }, margin: { x: 1, y: 0, z: 0 } } },
      { id: 'ctv', op: 'subtract', params: { minuend: { $ref: 'ctvBase' }, remove: { $ref: 'oars' } } },
      { id: 'ptv', op: 'dilate', params: { mask: { $ref: 'ctv' }, margin: { x: 0, y: 1, z: 0 } } },
    ],
  };
}

function hostExecutors() {
  return {
    segment: async ({ organ }) => makeMask(blockKeys(organ === 'gtv' ? 0 : 1, 0, 0, 2)),
    union: async ({ masks }) => masks.reduce((acc, m) => maskUnion(acc, m)),
    dilate: async ({ mask, margin }) => maskDilate(mask, margin),
    subtract: async ({ minuend, remove }) => maskSubtract(minuend, remove),
  };
}

test('validateAgainstSchema covers the documented JSON-schema subset', () => {
  assert.deepEqual(validateAgainstSchema([{ id: 'a', op: 'segment' }], DEFAULT_PLAN_SCHEMA), []);

  const missing = validateAgainstSchema([{ id: 'a' }], DEFAULT_PLAN_SCHEMA);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].path, '$[0].op');
  assert.match(missing[0].message, /required/);

  const extra = validateAgainstSchema([{ id: 'a', op: 'segment', extra: true }], DEFAULT_PLAN_SCHEMA);
  assert.equal(extra.length, 1);
  assert.equal(extra[0].path, '$[0].extra');
  assert.match(extra[0].message, /additional/);

  const empty = validateAgainstSchema([], DEFAULT_PLAN_SCHEMA);
  assert.equal(empty.length, 1);
  assert.match(empty[0].message, /minItems/);

  const notArray = validateAgainstSchema({ plan: [] }, DEFAULT_PLAN_SCHEMA);
  assert.equal(notArray.length, 1);
  assert.match(notArray[0].message, /type/);
});

test('validatePlan reports duplicates and unknown ops on otherwise valid plans', () => {
  assert.deepEqual(validatePlan([{ id: 'a', op: 'segment' }]), []);

  const dup = validatePlan([{ id: 'a', op: 'segment' }, { id: 'a', op: 'dilate' }]);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].path, '$[1].id');
  assert.match(dup[0].message, /duplicate/);

  const unknown = validatePlan([{ id: 'a', op: 'resect' }], DEFAULT_PLAN_SCHEMA, new Set(['segment']));
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].path, '$[0].op');
  assert.match(unknown[0].message, /unknown op/);
});

test('resolveParams substitutes nested {$ref} values from prior outputs', () => {
  const gtv = makeMask(blockKeys());
  const resolved = resolveParams(
    { masks: [{ $ref: 'gtv' }, { plain: true }], margin: { x: 1 } },
    { gtv },
  );
  assert.equal(resolved.masks[0], gtv);
  assert.deepEqual(resolved.masks[1], { plain: true });
  assert.deepEqual(resolved.margin, { x: 1 });

  assert.throws(() => resolveParams({ mask: { $ref: 'missing' } }, {}), /unresolved \$ref: missing/);
});

test('resolveParams keeps inline mask values (Set voxels) intact', () => {
  const inline = makeMask(['0,0,0']);
  const stored = makeMask(['1,0,0']);
  const resolved = resolveParams({ masks: [inline, { $ref: 'stored' }] }, { stored });
  assert.ok(resolved.masks[0].voxels instanceof Set, 'an inline mask must not be flattened into a plain object');
  assert.deepEqual(keys(resolved.masks[0]), ['0,0,0']);
  assert.equal(resolved.masks[1], stored);
});

test('mask set operations and geometric post-processing', () => {
  const a = makeMask(blockKeys(0, 0, 0, 2));
  const b = makeMask(blockKeys(1, 0, 0, 2));

  assert.equal(maskUnion(a, b).voxels.size, 12);
  assert.deepEqual(keys(maskSubtract(a, b)), keys(makeMask(['0,0,0', '0,0,1', '0,1,0', '0,1,1'])));
  assert.equal(maskIntersect(a, b).voxels.size, 4);

  const single = makeMask(['0,0,0']);
  assert.equal(maskDilate(single, { x: 1, y: 1, z: 1 }).voxels.size, 27);
  assert.equal(maskDilate(single, { x: 2, y: 0, z: 0 }).voxels.size, 5);
  assert.equal(maskDilate(single, {}).voxels.size, 1);

  // A 3x3x3 shell around a missing centre has one hole; filling restores the cube.
  const shell = makeMask(blockKeys(0, 0, 0, 1).concat([
    ...blockKeys(-1, -1, -1, 3),
  ]).filter((key) => key !== '0,0,0'));
  const filled = maskFillHoles(shell);
  assert.equal(filled.voxels.size, 27);
  assert.ok(filled.voxels.has('0,0,0'));

  // Smoothing drops isolated noise but keeps a solid block.
  const noisy = makeMask([...blockKeys(0, 0, 0, 2), '10,10,10']);
  assert.equal(maskSmooth(noisy).voxels.size, 8);
  assert.equal(maskSmooth(noisy, 0).voxels.size, 9);
});

test('executePlan dispatches in order and resolves $ref outputs by id', async () => {
  const calls = [];
  const executors = {
    segment: async (params) => {
      calls.push(['segment', params.organ]);
      return makeMask(blockKeys(0, 0, 0, 2));
    },
    dilate: async (params) => {
      calls.push(['dilate', params.margin]);
      assert.ok(params.mask.voxels instanceof Set, 'dilate receives the resolved mask');
      return maskDilate(params.mask, params.margin);
    },
  };
  const plan = [
    { id: 'gtv', op: 'segment', params: { organ: 'gtv' } },
    { id: 'ctvBase', op: 'dilate', params: { mask: { $ref: 'gtv' }, margin: { x: 1, y: 0, z: 0 } } },
  ];

  const result = await executePlan(plan, executors, { postProcess: false });
  assert.deepEqual(calls, [['segment', 'gtv'], ['dilate', { x: 1, y: 0, z: 0 }]]);
  assert.deepEqual(result.trace, [{ id: 'gtv', op: 'segment' }, { id: 'ctvBase', op: 'dilate' }]);
  assert.equal(result.outputs.ctvBase.voxels.size, 16);

  await assert.rejects(executePlan(plan, { segment: executors.segment }), /no executor registered for op "dilate"/);
});

test('post-processing smooths and fills after the whole plan completed', async () => {
  const executors = {
    segment: async () => makeMask([...blockKeys(0, 0, 0, 2), '9,9,9']),
  };
  const result = await executePlan([{ id: 'seg', op: 'segment' }], executors);
  assert.equal(result.outputs.seg.voxels.size, 8);
  assert.ok(!result.outputs.seg.voxels.has('9,9,9'));
});

test('planAndExecute validates, feeds errors back and refines within bounds', async () => {
  const requests = [];
  const { plan, executors } = validPlan(hostExecutors());
  let attempts = 0;
  const result = await planAndExecute({
    toolDefs: [{ name: 'segment' }],
    guideline: 'TV = GTV + 5mm; OARs subtracted.',
    patient: { id: 'p1' },
    executors,
    planner: async (request) => {
      requests.push(request);
      attempts++;
      return attempts === 1 ? [{ id: 'seg' }] : plan;
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].feedback, null);
  assert.deepEqual(requests[0].toolDefs, [{ name: 'segment' }]);
  assert.equal(requests[0].guideline, 'TV = GTV + 5mm; OARs subtracted.');
  assert.deepEqual(requests[0].patient, { id: 'p1' });
  assert.equal(requests[1].feedback[0].path, '$[0].op');
  assert.match(requests[1].feedback[0].message, /required/);
  assert.equal(result.ok, true);
  assert.equal(result.rounds, 1);
  assert.deepEqual(Object.keys(result.outputs), ['gtv', 'oar1', 'oars', 'ctvBase', 'ctv', 'ptv']);
  assert.equal(result.outputs.ctv.voxels.size, 8);
  assert.equal(result.outputs.ptv.voxels.size, 16);
});

test('planAndExecute rejects invalid plans without dispatching and honours the round bound', async () => {
  const dispatched = [];
  const executors = { segment: async () => { dispatched.push('segment'); return makeMask(blockKeys()); } };

  let calls = 0;
  const rejected = await planAndExecute({
    planner: async () => { calls++; return [{ id: 'seg', op: 'segment', extra: true }]; },
    executors,
    maxRefineRounds: 1,
  });
  assert.equal(calls, 2);
  assert.equal(rejected.ok, false);
  assert.match(rejected.reason, /invalid plan rejected after 2 planner attempt/);
  assert.equal(rejected.feedback[0].path, '$[0].extra');
  assert.deepEqual(dispatched, []);

  let once = 0;
  const zero = await planAndExecute({
    planner: async () => { once++; return [{ id: 'seg' }]; },
    executors,
    maxRefineRounds: 0,
  });
  assert.equal(once, 1);
  assert.equal(zero.ok, false);
  assert.deepEqual(dispatched, []);

  await assert.rejects(planAndExecute({ planner: async () => [] , maxRefineRounds: -1 }), /maxRefineRounds/);
  await assert.rejects(planAndExecute({}), /planner/);
});

test('order prompt keeps the fixed seven steps and CTV/PTV templates', () => {
  const text = buildOrderPrompt();
  assert.equal(DEFAULT_ORDER_TEMPLATE.length, 7);
  assert.equal((text.match(/^\d+\. /gm) ?? []).length, 7);
  assert.ok(text.includes('query existing ROIs and segmentation models'));
  assert.ok(text.includes('CTV = (GTV + m_ctv) \\ OARs; PTV = CTV + m_ptv'));
  assert.ok(text.indexOf('segment:') < text.indexOf('subtract:'), 'order is segment before subtract');
});

test('createPlanExecuteTool returns validation feedback and executes valid plans', async () => {
  const service = createPlanExecuteService({ executors: hostExecutors() });
  const tool = createPlanExecuteTool(service);
  assert.equal(tool.name, TOOL_NAME);
  assert.deepEqual(tool.parameters.required, ['plan']);
  assert.equal(tool.parameters.additionalProperties, false);

  const invalid = await tool.execute({ plan: [{ id: 'seg' }] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.status, 'invalid-plan');
  assert.match(invalid.text, /\$\[0\]\.op/);
  assert.match(invalid.text, /required/);
  assert.equal(tool.output.schema.constructor, Object);

  const valid = await tool.execute({
    plan: [
      { id: 'seg', op: 'segment', params: { organ: 'gtv' } },
      { id: 'ctv', op: 'dilate', params: { mask: { $ref: 'seg' }, margin: { x: 1, y: 0, z: 0 } } },
    ],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.status, 'executed');
  assert.match(valid.text, /Plan validated and executed in order: seg\(segment\)/);
  assert.equal(valid.outputs.ctv.voxels.length, 16);
  assert.deepEqual(valid.trace, [{ id: 'seg', op: 'segment' }, { id: 'ctv', op: 'dilate' }]);

  const blocks = tool.output.render({}, valid);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.ok(blocks[0].text.includes('Plan validated and executed'));
});

test('toLosslessJson projects masks into sorted voxel arrays', () => {
  const projected = toLosslessJson({
    mask: makeMask(['1,0,0', '0,0,0']),
    trace: [{ id: 'a', op: 'segment' }],
  });
  assert.deepEqual(projected.mask.voxels, ['0,0,0', '1,0,0']);
  assert.deepEqual(projected.trace, [{ id: 'a', op: 'segment' }]);
});

// Host-runtime contract check: run against a real profile context where the
// plugin was activated (service, prompt section, tools registry).
export async function runtimeCheck(ctx, check) {
  check.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  const service = ctx[SERVICE_KEY];
  check.ok(service, `${SERVICE_KEY} service must be provided by the plugin`);
  for (const method of ['run', 'validatePlan', 'execute', 'registerExecutor', 'listExecutors', 'buildOrderPrompt']) {
    check.equal(typeof service[method], 'function', `${SERVICE_KEY}.${method} must be callable`);
  }
  check.deepEqual(service.listExecutors(), [], 'the host starts with no registered executor');

  // The mechanism is reachable from a real Agent turn through a model-visible tool.
  const definitions = ctx.tools.definitions();
  check.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const definition = definitions.find((entry) => entry.name === TOOL_NAME);
  check.ok(definition, `${TOOL_NAME} must be registered as a model-visible tool`);
  check.deepEqual(definition.parameters.required, ['plan']);
  check.equal(definition.parameters.properties.plan.type, 'array');

  // The guideline order prompt reaches the assembled system prompt.
  const assembly = await ctx.systemPrompt.assemble({});
  const section = assembly.sections.find((entry) => entry.name === PROMPT_SECTION);
  check.ok(section, `${PROMPT_SECTION} must contribute a prompt section`);
  check.equal((section.text.match(/^\d+\. /gm) ?? []).length, 7);
  check.ok(section.text.includes('query existing ROIs and segmentation models'));
  check.ok(section.text.includes('CTV = (GTV + m_ctv) \\ OARs; PTV = CTV + m_ptv'));

  // Executors registered by the host drive the deterministic engine.
  service.registerExecutor('segment', async ({ organ }) => makeMask(blockKeys(organ === 'gtv' ? 0 : 1, 0, 0, 2)));
  service.registerExecutor('union', async ({ masks }) => masks.reduce((acc, m) => maskUnion(acc, m)));
  service.registerExecutor('dilate', async ({ mask, margin }) => maskDilate(mask, margin));
  service.registerExecutor('subtract', async ({ minuend, remove }) => maskSubtract(minuend, remove));
  check.deepEqual(service.listExecutors().sort(), ['dilate', 'segment', 'subtract', 'union']);

  const { plan } = validPlan(hostExecutors());
  const requests = [];
  const result = await service.run({
    toolDefs: [{ name: 'segment' }],
    guideline: 'CTV = (GTV + m_ctv) \\ OARs; PTV = CTV + m_ptv',
    patient: { id: 'runtime-check' },
    planner: async (request) => {
      requests.push(request);
      return requests.length === 1 ? [{ id: 'gtv' }] : plan;
    },
  });
  check.equal(requests.length, 2, 'one planner attempt plus one bounded refinement');
  check.equal(requests[0].feedback, null);
  check.match(requests[1].feedback[0].message, /required/);
  check.equal(result.ok, true);
  check.equal(result.outputs.ctv.voxels.size, 8);
  check.equal(result.outputs.ptv.voxels.size, 16);
  check.deepEqual(result.trace.map((step) => step.id), ['gtv', 'oar1', 'oars', 'ctvBase', 'ctv', 'ptv']);

  // Schema violations are reported instead of thrown, so the model can refine.
  const tool = ctx.tools.definitions().find((entry) => entry.name === TOOL_NAME);
  const invalid = await tool.execute({ plan: [{ id: 'seg' }] });
  check.equal(invalid.ok, false);
  check.match(invalid.text, /\$\[0\]\.op/);
}