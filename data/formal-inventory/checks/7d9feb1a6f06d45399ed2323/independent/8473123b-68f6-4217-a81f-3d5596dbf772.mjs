// LOCKED: false
/**
 * Independent acceptance for the OncoAgent two-phase plan/execute orchestration
 * extension (arXiv:2603.09448v2, Sec. 2.1-2.3).
 *
 * Paper mechanism preserved here:
 *   1. the LLM turns tool definitions + free-text guideline + patient info into
 *      an ordered JSON array of tool calls;
 *   2. the plan is validated against the tool-call schema; structured
 *      {path, message} violations are fed back to the planner (self-refine) and
 *      the plan is rejected with diagnostics once maxRefineRounds is exceeded;
 *   3. the deterministic engine dispatches accepted calls sequentially, stores
 *      each step output by call id and resolves {$ref: id} parameters from the
 *      already executed steps (inline {voxels: Set} masks pass through intact);
 *   4. union/dilate/subtract and segment are delegated to host-registered
 *      executors; smoothing + hole filling run after the whole plan;
 *   5. the fixed order template (query ROI/model -> segment OAR -> union ->
 *      dilate GTV -> subtract -> dilate PTV -> validate) is in the system prompt.
 *
 * Integration level: orchestration *extension*. The service is provided at
 * `ctx.provide('oncoagentPlanExecute', ...)` and the same algorithm is exposed
 * as the model-visible tool `oncoagent_plan_execute`; the native ReAct loop is
 * not replaced. Because the paper algorithm decides the next tool call, the
 * retry/refine cycle and termination, `integrationCheck` requires those
 * decisions to drive a real Agent turn: schema errors must return to the model
 * as tool content, the refined plan must reach host executors in order, and the
 * native loop must still complete the turn.
 *
 * No plugin source, unit test, or fake ctx is imported or constructed: every
 * assertion exercises the service/tools/prompt that the installed profile
 * actually provides.
 */

const SERVICE = 'oncoagentPlanExecute'; // declared service name of this Entry
const TOOL = 'oncoagent_plan_execute'; // model-visible wiring of the same algorithm
const MASK_NOTE = 'masks are the deterministic engine data model: { voxels: Set<"x,y,z"> }';

// ---------------------------------------------------------------------------
// check-side helpers (independent of the plugin implementation)
// ---------------------------------------------------------------------------

function maskFrom(coords) {
  return { voxels: new Set(coords.map(([x, y, z]) => `${x},${y},${z}`)) };
}

function voxels(mask) {
  if (!mask || !(mask.voxels instanceof Set)) {
    throw new Error(`expected a mask { voxels: Set } (${MASK_NOTE}), got ${JSON.stringify(mask)}`);
  }
  return [...mask.voxels];
}

function sortedVoxels(mask) {
  return voxels(mask).sort();
}

/** Text of one message content block list; never walks metadata or whole objects. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (typeof block.text === 'string') parts.push(block.text);
    else if (typeof block.content === 'string') parts.push(block.content);
    else if (Array.isArray(block.content)) {
      for (const inner of block.content) {
        if (inner && typeof inner.text === 'string') parts.push(inner.text);
      }
    }
  }
  return parts.join('\n');
}

/** Model-visible text of one request: only messages[].content text blocks. */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => contentText(message?.content)).join('\n');
}

function promptTexts(assembled) {
  const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
  const contexts = Array.isArray(assembled?.contexts) ? assembled.contexts : [];
  return [...sections, ...contexts]
    .map((entry) => entry?.text)
    .filter((text) => typeof text === 'string');
}

const ORDER_MARKERS = [/query/i, /segment/i, /union/i, /subtract/i, /dilate/i, /validate/i];

function isOrderTemplate(text) {
  return ORDER_MARKERS.every((marker) => marker.test(text));
}

function getService(ctx) {
  const reflect = ctx?.reflect;
  return typeof reflect?.get === 'function' ? reflect.get(SERVICE) : undefined;
}

function assertService(service, assert) {
  assert.ok(service, `host must provide the real ${SERVICE} service (ctx.reflect.get)`);
  for (const method of ['run', 'validatePlan', 'registerExecutor']) {
    assert.equal(typeof service[method], 'function', `${SERVICE}.${method} must be callable by hosts`);
  }
}

/** Text of a real tool message (tool/result data.message). */
function toolMessageText(message) {
  return contentText(message?.content);
}

// ---------------------------------------------------------------------------
// runtimeCheck: real installed profile, real provided service, no Agent turn
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // The harness may omit role metadata when activation already failed; the
  // behavioural assertions below are authoritative, but a supplied role must match.
  assert.ok(role == null || role === 'orchestration',
    `orchestration Entry expected role "orchestration", got ${String(role)}`);
  assert.ok(ctx, 'real host ctx is required');
  const service = getService(ctx);
  assertService(service, assert);

  // ---- 1. deterministic schema validation rejects malformed plans ----------
  const missingRequired = service.validatePlan([{ id: 'only-id' }]);
  assert.ok(Array.isArray(missingRequired) && missingRequired.length > 0,
    'a plan call without `op` must be rejected, not silently accepted');
  assert.ok(missingRequired.some((error) => typeof error?.path === 'string'
    && /\[0\]/.test(error.path) && /required|missing/i.test(String(error.message))),
  `required-property violation must carry a structured path/message, got ${JSON.stringify(missingRequired)}`);

  const extraProperty = service.validatePlan([{ id: 'a', op: 'segment', unexpected: true }]);
  assert.ok(extraProperty.some((error) => /additional/i.test(String(error?.message))),
    'unknown call properties must be rejected (additionalProperties: false)');

  const wrongRootType = service.validatePlan({ id: 'a', op: 'segment' });
  assert.ok(wrongRootType.some((error) => /type/i.test(String(error?.message))),
    'a non-array root must be rejected');

  const emptyPlan = service.validatePlan([]);
  assert.ok(emptyPlan.some((error) => /minItems|shorter|length|empty/i.test(String(error?.message))),
    'an empty plan must be rejected (minItems)');

  const duplicateIds = service.validatePlan([
    { id: 'dup', op: 'segment' },
    { id: 'dup', op: 'dilate' },
  ]);
  assert.ok(duplicateIds.some((error) => /duplicate/i.test(String(error?.message))),
    'duplicate step ids would corrupt the $ref context and must be rejected');

  const accepted = service.validatePlan([{ id: 'ok', op: 'segment', params: { roi: 'GTV' } }]);
  assert.equal(accepted.length, 0, `a conforming plan must validate, got ${JSON.stringify(accepted)}`);

  // ---- 2. planner is injectable and receives guideline/patient/toolDefs ----
  const guideline = 'GUIDELINE-MARKER: CTV = GTV + 5mm; exclude Lung_L and Lung_R';
  const patient = { patientId: 'PATIENT-MARKER-42', doseLevel: '50.4Gy' };
  const toolDefs = [{ name: 'segment' }, { name: 'dilate' }];
  const executions = [];
  const segMask = maskFrom([[0, 0, 0]]);
  service.registerExecutor('segment', async (params) => {
    executions.push(['segment', params]);
    return segMask;
  });

  let dilateInput = null;
  service.registerExecutor('dilate', async (params) => {
    executions.push(['dilate', params]);
    dilateInput = params;
    const margin = params.margin ?? {};
    const mx = margin.x ?? 0; const my = margin.y ?? 0; const mz = margin.z ?? 0;
    const out = new Set();
    for (const key of voxels(params.mask)) {
      const [x, y, z] = key.split(',').map(Number);
      for (let dx = -mx; dx <= mx; dx++) {
        for (let dy = -my; dy <= my; dy++) {
          for (let dz = -mz; dz <= mz; dz++) out.add(`${x + dx},${y + dy},${z + dz}`);
        }
      }
    }
    return { voxels: out };
  });

  let plannerCalls = 0;
  let refineFeedback = null;
  const planned = await service.run({
    toolDefs,
    guideline,
    patient,
    planner: async (input) => {
      plannerCalls += 1;
      assert.ok(input && typeof input === 'object', 'planner must receive one input object');
      assert.deepEqual(input.toolDefs, toolDefs, 'planner must receive the tool definitions');
      assert.equal(input.guideline, guideline, 'planner must receive the guideline text');
      assert.deepEqual(input.patient, patient, 'planner must receive the patient context');
      if (plannerCalls === 1) {
        assert.ok(input.feedback == null, 'the first planner call must not carry feedback');
        return [{ id: 'seg' }]; // schema violation: `op` missing
      }
      refineFeedback = input.feedback;
      return [
        { id: 'seg', op: 'segment', params: { roi: 'GTV' } },
        { id: 'dil', op: 'dilate', params: { mask: { $ref: 'seg' }, margin: { x: 1, y: 1, z: 1 } } },
      ];
    },
  });

  assert.equal(plannerCalls, 2,
    'the validator violation must be fed back and re-invoke the planner (self-refine)');
  assert.ok(Array.isArray(refineFeedback) && refineFeedback.length > 0,
    'refinement feedback must be the structured error list');
  assert.ok(refineFeedback.every((error) => typeof error?.path === 'string'
    && typeof error?.message === 'string'),
  `refinement feedback must be structured, got ${JSON.stringify(refineFeedback)}`);
  assert.equal(planned.ok, true, `a refined valid plan must execute, got ${JSON.stringify(planned)}`);

  // ---- 3. deterministic sequential dispatch + $ref output threading --------
  assert.deepEqual(executions.map((entry) => entry[0]), ['segment', 'dilate'],
    'calls must be dispatched sequentially in plan order');
  assert.ok(dilateInput, 'the second call must receive its parameters');
  assert.ok(dilateInput.mask && !('$ref' in dilateInput.mask),
    '$ref must be resolved before the executor is called');
  assert.deepEqual(sortedVoxels(dilateInput.mask), ['0,0,0'],
    'the resolved parameter must be the previous step output stored under its id');
  assert.ok(planned.outputs && planned.outputs.dil && planned.outputs.dil.voxels instanceof Set,
    'step outputs must stay addressable by id in the returned context');
  assert.equal(planned.outputs.dil.voxels.size, 27,
    'a 1-voxel ROI dilated by {1,1,1} must yield the 3x3x3 neighbourhood');

  // ---- 4. geometric ops are dispatched by name (union / subtract) ----------
  // union/subtract receive inline {voxels: Set} masks supplied by the planner;
  // resolveParams must pass them through, not flatten them into plain objects.
  const geoOrder = [];
  const geoInlineShapes = [];
  service.registerExecutor('union', async (params) => {
    geoOrder.push('union');
    geoInlineShapes.push(params.masks.map((m) => m?.voxels instanceof Set));
    const out = new Set();
    for (const m of params.masks) for (const key of voxels(m)) out.add(key);
    return { voxels: out };
  });
  service.registerExecutor('subtract', async (params) => {
    geoOrder.push('subtract');
    const remove = new Set(voxels(params.remove));
    return { voxels: new Set(voxels(params.minuend).filter((key) => !remove.has(key))) };
  });
  const blockA = [];
  for (let x = 0; x < 2; x++) for (let y = 0; y < 2; y++) for (let z = 0; z < 2; z++) blockA.push([x, y, z]);
  const blockB = blockA.map(([x, y, z]) => [x + 3, y, z]);
  const geo = await service.run({
    toolDefs: [],
    guideline: 'GUIDELINE-MARKER',
    patient: {},
    planner: async () => [
      { id: 'u', op: 'union', params: { masks: [maskFrom(blockA), maskFrom(blockB)] } },
      { id: 's', op: 'subtract', params: { minuend: { $ref: 'u' }, remove: maskFrom(blockB) } },
    ],
  });
  assert.equal(geo.ok, true, `union/subtract plan must execute, got ${JSON.stringify(geo)}`);
  assert.deepEqual(geoOrder, ['union', 'subtract'], 'union/subtract must reach their host executors in order');
  assert.deepEqual(geoInlineShapes, [[true, true]],
    'inline {voxels: Set} mask parameters must pass through unresolved (not flattened)');
  assert.deepEqual(sortedVoxels(geo.outputs.s), blockA.map(([x, y, z]) => `${x},${y},${z}`).sort(),
    'subtract must consume the union output through $ref');

  // ---- 5. post-processing: hole filling + contour smoothing ----------------
  const shell = [];
  for (let x = 0; x < 3; x++) {
    for (let y = 0; y < 3; y++) {
      for (let z = 0; z < 3; z++) {
        if (x === 1 && y === 1 && z === 1) continue; // enclosed hole
        shell.push([x, y, z]);
      }
    }
  }
  service.registerExecutor('segment', async () => maskFrom([...shell, [10, 10, 10]]));
  const post = await service.run({
    toolDefs: [],
    guideline: 'GUIDELINE-MARKER',
    patient: {},
    planner: async () => [{ id: 'shell', op: 'segment', params: { roi: 'GTV' } }],
  });
  assert.equal(post.ok, true, `post-processing run must succeed, got ${JSON.stringify(post)}`);
  const postVoxels = new Set(voxels(post.outputs.shell));
  assert.ok(postVoxels.has('1,1,1'), 'an enclosed hole must be filled after the plan completes');
  assert.ok(!postVoxels.has('10,10,10'), 'contour smoothing must drop an isolated spurious voxel');
  assert.equal(postVoxels.size, 27, `expected the filled 3x3x3 cube, got ${postVoxels.size} voxels`);

  // ---- 6. bounded refinement: reject with diagnostics, never execute ------
  let alwaysInvalidCalls = 0;
  const rejected = await service.run({
    toolDefs: [],
    guideline: 'GUIDELINE-MARKER',
    patient: {},
    maxRefineRounds: 2,
    planner: async () => {
      alwaysInvalidCalls += 1;
      return [{ id: 'bad' }];
    },
  });
  assert.equal(rejected.ok, false, 'a plan that stays invalid must be rejected');
  assert.match(String(rejected.reason), /invalid|plan|reject|refus/i,
    `rejection must carry a diagnostic reason, got ${JSON.stringify(rejected.reason)}`);
  assert.ok(Array.isArray(rejected.feedback) && rejected.feedback.length > 0,
    'rejection must return the last structured validation diagnostics');
  assert.ok(alwaysInvalidCalls >= 2 && alwaysInvalidCalls <= 3,
    `maxRefineRounds=2 must allow the initial attempt plus bounded refinements, got ${alwaysInvalidCalls} planner calls`);

  let noRefineCalls = 0;
  const noRefine = await service.run({
    toolDefs: [],
    guideline: 'GUIDELINE-MARKER',
    patient: {},
    maxRefineRounds: 0,
    planner: async () => {
      noRefineCalls += 1;
      return [{ id: 'bad' }];
    },
  });
  assert.equal(noRefine.ok, false, 'maxRefineRounds=0 must reject without refinement');
  assert.equal(noRefineCalls, 1, 'maxRefineRounds=0 must not re-invoke the planner');

  // ---- 7. an unavailable op fails loudly instead of being skipped ----------
  let unknownThrew = false;
  let unknownResult = null;
  try {
    unknownResult = await service.run({
      toolDefs: [],
      guideline: 'GUIDELINE-MARKER',
      patient: {},
      planner: async () => [{ id: 'nope', op: 'no-such-op' }],
    });
  } catch {
    unknownThrew = true;
  }
  assert.ok(unknownThrew || (unknownResult && unknownResult.ok === false),
    'a call without a registered executor must not be silently accepted');

  // ---- 8. fixed execution order template lives in the system prompt -------
  const assembled = await ctx.systemPrompt.assemble({});
  const texts = promptTexts(assembled);
  const orderText = texts.find(isOrderTemplate);
  assert.ok(orderText, 'the fixed execution order template must be registered as a real prompt contribution');
  assert.match(orderText, /CTV\s*=\s*\(GTV/,
    'the prompt must carry the CTV = (GTV + margin) \\ OARs template');
  assert.match(orderText, /PTV\s*=\s*CTV/,
    'the prompt must carry the PTV = CTV + margin template');
}

// ---------------------------------------------------------------------------
// integrationCheck: fresh real profile, real Agent turn with deterministic
// model responses; the mechanism must actually drive that turn.
// ---------------------------------------------------------------------------

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  // The harness may omit role metadata when activation already failed; the
  // behavioural assertions below are authoritative, but a supplied role must match.
  assert.ok(role == null || role === 'orchestration',
    `orchestration Entry expected role "orchestration", got ${String(role)}`);
  assert.equal(typeof runTask, 'function', 'integration check requires runTask');
  assertService(getService(ctx), assert);

  const executions = [];

  const segMask = maskFrom([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]]);

  const before = async (agent) => {
    assert.ok(agent && typeof agent === 'object', 'runTask must hand over the real Agent');

    // Real model-visible tool surface: the same algorithm must reach the model.
    const definitions = await ctx.tools.definitions(agent);
    const list = Array.isArray(definitions) ? definitions : (definitions?.tools ?? []);
    const names = list.map((definition) => definition?.name).filter((name) => typeof name === 'string');
    const definition = list.find((entry) => entry?.name === TOOL) ?? null;
    assert.ok(definition,
      `the orchestration extension must register the model-visible tool "${TOOL}"; `
      + `currently visible: ${JSON.stringify(names)}`);
    const schema = definition.parameters;
    assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema),
      'the plan-execute tool must declare a JSON Schema object for its parameters');
    assert.ok(schema.properties && schema.properties.plan,
      'the plan-execute tool parameter schema must expose `plan` under properties');
    assert.deepEqual(schema.required, ['plan'],
      'the plan argument must be listed in the top-level required array');
    assert.ok(JSON.stringify(schema.properties.plan).includes('array'),
      'the `plan` argument must be a JSON array of tool calls');

    // Host-registered executors: segment/geometric ops are delegated to the
    // host, not implemented inside the plugin's model-visible tool.
    const service = getService(ctx);
    service.registerExecutor('segment', async (params) => {
      executions.push(['segment', params]);
      return segMask;
    });
    service.registerExecutor('dilate', async (params) => {
      executions.push(['dilate', params]);
      const margin = params.margin ?? {};
      const mx = margin.x ?? 0; const my = margin.y ?? 0; const mz = margin.z ?? 0;
      const out = new Set();
      for (const key of voxels(params.mask)) {
        const [x, y, z] = key.split(',').map(Number);
        for (let dx = -mx; dx <= mx; dx++) {
          for (let dy = -my; dy <= my; dy++) {
            for (let dz = -mz; dz <= mz; dz++) out.add(`${x + dx},${y + dy},${z + dz}`);
          }
        }
      }
      return { voxels: out };
    });
  };

  // Real DSH tool-call contract: {tool, arguments} where arguments is an object
  // serialized by the host. Arguments must never be pre-stringified here.
  const invalidMissingOp = { plan: [{ id: 'seg' }] };
  const invalidExtra = { plan: [{ id: 'seg', op: 'segment', unexpected: true }] };
  const validPlan = {
    plan: [
      { id: 'seg', op: 'segment', params: { roi: 'GTV' } },
      { id: 'dil', op: 'dilate', params: { mask: { $ref: 'seg' }, margin: { x: 1, y: 1, z: 1 } } },
    ],
  };
  assert.equal(typeof invalidMissingOp, 'object', 'fixture: first invalid plan must be an object');
  assert.equal(typeof invalidExtra, 'object', 'fixture: second invalid plan must be an object');
  assert.equal(typeof validPlan, 'object', 'fixture: valid plan must be an object');

  const after = (agent, result) => {
    const requests = result?.requests ?? [];
    const events = result?.events ?? [];
    assert.ok(requests.length > 0, 'a real Agent turn must produce model requests');
    // The fixed order template must be part of what this model turn sees.
    assert.match(requestText(requests[0]), /query existing ROIs/i,
      'the guideline order template must reach the real model request of this turn');
    assert.match(requestText(requests[0]), /CTV\s*=\s*\(GTV/i,
      'the fixed CTV template must reach the real model request of this turn');
  };

  const result = await runTask({
    prompt: 'An esophageal GTV is available. Apply the guideline-aware delineation workflow '
      + '(exclude OARs, expand margins) by submitting your tool-call plan.',
    responses: [
      { tool: TOOL, arguments: invalidMissingOp },
      { tool: TOOL, arguments: invalidExtra },
      { tool: TOOL, arguments: validPlan },
      'Plan validated and executed: GTV segmented, then dilated into the target volume.',
    ],
    before,
    after,
  });

  const requests = result?.requests ?? [];
  const events = result?.events ?? [];
  assert.ok(requests.length >= 3,
    `the turn must continue after each tool result, got ${requests.length} requests`);

  // The validator's structured errors must be the feedback that drives the
  // next model request; otherwise the control algorithm never reaches DSH.
  const afterFirstInvalid = requestText(requests[1]);
  assert.match(afterFirstInvalid, /(\$\[0\]|required|missing|invalid|schema)/i,
    'the schema violation must come back to the model as structured feedback in the next request');
  const afterSecondInvalid = requestText(requests[2]);
  assert.match(afterSecondInvalid, /(additional|unexpected|invalid|schema|reject)/i,
    'the second violation must be reported back as well');

  // The successful execution result must flow back to the model as well, so the
  // native loop can terminate on real tool output instead of a local shortcut.
  const lastRequestText = requestText(requests[requests.length - 1]);
  assert.match(lastRequestText, /(executed|Plan validated)/i,
    'the validated plan result must flow back into the model context');

  // Real tool event lifecycle: every model tool call targets the declared tool
  // and every result is linked to its call id with non-error content.
  const calls = events
    .filter((event) => event?.type === 'tool/call')
    .map((event) => ({
      callId: event.data?.callId,
      name: event.data?.name ?? event.data?.toolName,
    }));
  const results = events
    .filter((event) => event?.type === 'tool/result')
    .map((event) => ({
      callId: event.data?.message?.toolCallId,
      text: toolMessageText(event.data?.message),
      isError: event.data?.message?.isError,
    }));
  assert.ok(calls.length >= 3,
    `all three deterministic tool calls must reach the host, got ${calls.length}`);
  assert.ok(calls.every((call) => call.name === TOOL),
    `every tool call must target "${TOOL}", got ${JSON.stringify(calls.map((call) => call.name))}`);
  assert.ok(calls.every((call) => typeof call.callId === 'string' && call.callId.length > 0),
    'every tool call must carry a call id for result correlation');
  assert.ok(results.length >= 3,
    `every tool call must produce a real tool/result event, got ${results.length}`);
  const callIds = new Set(calls.map((call) => call.callId));
  assert.ok(results.every((entry) => callIds.has(entry.callId)),
    'every tool result must be correlated to a preceding tool/call id');
  assert.ok(results.every((entry) => !entry.isError),
    'schema violations must be normal tool content (not infrastructure tool errors)');
  assert.match(results[0]?.text ?? '', /(required|missing|\$\[0\])/i,
    'the first tool result must carry the required-property violation');
  assert.match(results[1]?.text ?? '', /(additional|unexpected)/i,
    'the second tool result must carry the additional-property violation');
  assert.match(results[2]?.text ?? '', /(executed|Plan validated)/i,
    'the third tool result must report the executed plan');

  // Execution happened inside the real turn through the host executors, in plan
  // order, with the $ref parameter resolved from the previous step output.
  assert.deepEqual(executions.map((entry) => entry[0]), ['segment', 'dilate'],
    `the validated plan must be executed in this Agent turn, got ${JSON.stringify(executions.map((e) => e[0]))}`);
  const dilateParams = executions[1]?.[1];
  assert.ok(dilateParams && dilateParams.mask && !('$ref' in dilateParams.mask),
    '$ref must be resolved from the step output before dispatch');
  assert.deepEqual(sortedVoxels(dilateParams.mask), ['0,0,0', '0,1,0', '1,0,0', '1,1,0'],
    'the dispatched mask must be the segmented ROI stored under the previous step id');

  // The extension keeps the native Agent loop: the deterministic model's final
  // text still ends the turn with a non-empty assistant message.
  const assistantMessages = events.filter((event) => event?.type === 'assistant/message');
  assert.ok(assistantMessages.length >= 1,
    'the native Agent loop must still complete the turn (assistant/message event)');
  const finalText = contentText(assistantMessages[assistantMessages.length - 1]?.data?.message?.content);
  assert.ok(finalText.length > 0,
    'the final assistant message must carry the model text that ends the native turn');
}