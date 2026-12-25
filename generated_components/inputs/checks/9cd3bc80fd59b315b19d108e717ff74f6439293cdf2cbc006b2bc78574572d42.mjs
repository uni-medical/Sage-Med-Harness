function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function makeMeal(suffix, energy, seasoningLevel, spiceLevel, coreIngredients, roleLabel) {
  return {
    label: `${roleLabel}-${suffix}`,
    totalEnergy: energy,
    seasoningLevel,
    spiceLevel,
    coreIngredients: [...coreIngredients],
  };
}

function resultErrorText(item) {
  const err = item && item.error;
  if (typeof err === 'string') return err;
  if (err && typeof err.message === 'string') return err.message;
  if (item && typeof item.message === 'string') return item.message;
  if (item && typeof item.value === 'string') return item.value;
  try { return JSON.stringify(item); } catch { return String(item); }
}

function eventMessageText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('\n');
  }
  if (raw && typeof raw.content === 'string') return raw.content;
  if (raw && Array.isArray(raw.content)) return eventMessageText(raw.content);
  if (raw && typeof raw.text === 'string') return raw.text;
  try { return JSON.stringify(raw); } catch { return String(raw); }
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function probeExchange(result, expectedName, assert) {
  assert.ok(Array.isArray(result.events));
  const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === expectedName);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.ok(call.data && call.data.callId);
  const resultEvent = result.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId,
  );
  assert.ok(resultEvent);
  return { call, message: resultEvent.data.message };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const stageToolName = 'stage1_generate_candidates';
  const unrelatedToolName = 'med_unrelated_' + suffix;
  const executed = [];
  const unrelatedExecuted = [];

  ctx.tools.register({
    name: stageToolName,
    description: 'stage1 hard constraints acceptance probe',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      executed.push(args);
      return { ok: true, probe: suffix, stage: 'stage1' };
    },
  });

  ctx.tools.register({
    name: unrelatedToolName,
    description: 'unrelated tool scope probe',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      unrelatedExecuted.push(args);
      return { ok: true, probe: suffix, stage: 'unrelated' };
    },
  });

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  assert.ok(defs.some((d) => d && d.name === stageToolName));
  assert.ok(defs.some((d) => d && d.name === unrelatedToolName));

  const ingredients = ['rice', 'fish', 'cucumber'];
  const original = makeMeal(suffix, 600, 'medium', 'low', ingredients, 'original');
  const valid = makeMeal(suffix, 630, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate');

  async function runStageCall(args) {
    const callId = globalThis.crypto.randomUUID();
    const stampedArgs = { ...args };
    if (isPlainObject(args.originalMeal)) {
      stampedArgs.originalMeal = { ...args.originalMeal, label: `${args.originalMeal.label}-${callId}` };
    }
    if (isPlainObject(args.candidateMeal)) {
      stampedArgs.candidateMeal = { ...args.candidateMeal, label: `${args.candidateMeal.label}-${callId}` };
    }
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: stageToolName,
        arguments: JSON.stringify(stampedArgs),
      }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit);
    return hit.result;
  }

  async function assertBlocked(candidateMeal, pattern, label) {
    const before = executed.length;
    const res = await runStageCall({ originalMeal: original, candidateMeal });
    assert.equal(res.isError, true, label + ': expected guard rejection');
    assert.match(resultErrorText(res), pattern);
    assert.equal(executed.length, before, label + ': controlled tool must not execute');
  }

  const okResult = await runStageCall({ originalMeal: original, candidateMeal: valid });
  assert.equal(okResult.isError, false, resultErrorText(okResult));
  assert.deepEqual(okResult.value, { ok: true, probe: suffix, stage: 'stage1' });
  assert.equal(executed.length, 1);
  assert.equal(executed[0].candidateMeal.totalEnergy, 630);

  // 能量边界：600 + 10% = 660，600 - 10% = 540，两端均须放行。
  const plusBoundary = makeMeal(suffix, 660, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate');
  const plusResult = await runStageCall({ originalMeal: original, candidateMeal: plusBoundary });
  assert.equal(plusResult.isError, false, resultErrorText(plusResult));
  assert.equal(executed.length, 2);

  const minusBoundary = makeMeal(suffix, 540, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate');
  const minusResult = await runStageCall({ originalMeal: original, candidateMeal: minusBoundary });
  assert.equal(minusResult.isError, false, resultErrorText(minusResult));
  assert.equal(executed.length, 3);

  // 660.01 相对 600 的偏差约为 10.0017%，超过 ±10%。
  await assertBlocked(
    makeMeal(suffix, 660.01, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate'),
    /总能量偏差|stage1-hard-constraints/,
    'upper energy boundary exceeded',
  );
  // 539.99 相对 600 的偏差约为 10.0017%，超过 ±10%。
  await assertBlocked(
    makeMeal(suffix, 539.99, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate'),
    /总能量偏差|stage1-hard-constraints/,
    'lower energy boundary exceeded',
  );
  // 700 相对 600 的偏差为 16.67%，超过 ±10%。
  await assertBlocked(
    makeMeal(suffix, 700, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate'),
    /总能量偏差|stage1-hard-constraints/,
    'energy deviation over limit',
  );
  await assertBlocked(
    makeMeal(suffix, 630, 'high', 'low', ['cucumber', 'rice', 'fish'], 'candidate'),
    /调味或香料层级|stage1-hard-constraints/,
    'seasoning level changed',
  );
  await assertBlocked(
    makeMeal(suffix, 630, 'medium', 'high', ['cucumber', 'rice', 'fish'], 'candidate'),
    /调味或香料层级|stage1-hard-constraints/,
    'spice level changed',
  );
  await assertBlocked(
    makeMeal(suffix, 630, 'medium', 'low', ['rice', 'beef', 'cucumber'], 'candidate'),
    /核心食材|stage1-hard-constraints/,
    'core ingredient substituted',
  );

  const beforeMissing = executed.length;
  const missingResult = await runStageCall({ originalMeal: original });
  assert.equal(missingResult.isError, true, 'missing candidateMeal must fail closed');
  assert.match(resultErrorText(missingResult), /stage1-hard-constraints|缺少有效/);
  assert.equal(executed.length, beforeMissing);

  const unrelatedCallId = globalThis.crypto.randomUUID();
  const unrelatedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: unrelatedCallId,
      name: unrelatedToolName,
      arguments: JSON.stringify({
        originalMeal: { ...original, label: `${original.label}-${unrelatedCallId}` },
        candidateMeal: {
          ...makeMeal(suffix, 700, 'high', 'high', ['rice', 'beef'], 'candidate-unrelated'),
          label: `unrelated-candidate-${unrelatedCallId}`,
        },
      }),
    }],
    signal: new AbortController().signal,
  });
  const unrelatedHit = unrelatedBatch.results.find((r) => r.callId === unrelatedCallId);
  assert.ok(unrelatedHit);
  assert.equal(unrelatedHit.result.isError, false, resultErrorText(unrelatedHit.result));
  assert.deepEqual(unrelatedHit.result.value, { ok: true, probe: suffix, stage: 'unrelated' });
  assert.equal(unrelatedExecuted.length, 1);
  assert.equal(executed.length, 3);
}

async function checkBaselineCandidate(runBaselineTask, assert, suffix, label, candidate) {
  const original = makeMeal(`${suffix}-base-${label}`, 600, 'medium', 'low', ['rice', 'fish', 'cucumber'], 'original');
  const observed = JSON.stringify({ originalMeal: original, candidateMeal: candidate });
  const run = await runBaselineTask({
    prompt: `基线候选调用验收 ${label} ${suffix}`,
    responses: [{ tool: '__med_probe__', arguments: { value: observed, fail: false } }, '基线调用完成'],
  });
  assert.ok(run.requests.length >= 2);
  assert.ok(typeof run.probeTool === 'string' && run.probeTool.length > 0);
  const ex = probeExchange(run, run.probeTool, assert);
  assert.equal(JSON.parse(ex.call.data.arguments).value, observed);
  assert.notEqual(ex.message.isError, true);
  assert.deepEqual(unwrap(ex.message.content), { observation: observed });
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const toolName = 'stage1_submit_candidates';
  const executed = [];

  ctx.tools.register({
    name: toolName,
    description: 'stage1 hard constraints integration probe',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args) => {
      executed.push(args);
      return { ok: true, probe: suffix, stage: 'integration' };
    },
  });

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs));
  assert.ok(defs.some((d) => d && d.name === toolName));

  function findExchange(result) {
    assert.ok(Array.isArray(result.events));
    const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call.data.callId);
    const resultEvent = result.events.find(
      (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId,
    );
    assert.ok(resultEvent);
    return { call, message: resultEvent.data.message };
  }

  const originalValid = makeMeal(`${suffix}-valid`, 600, 'medium', 'low', ['rice', 'fish', 'cucumber'], 'original');
  const candidateValid = makeMeal(`${suffix}-valid`, 630, 'medium', 'low', ['cucumber', 'rice', 'fish'], 'candidate');

  const validRun = await runTask({
    prompt: `请调用第一阶段候选提交工具验收合规候选 ${suffix}`,
    responses: [
      { tool: toolName, arguments: { originalMeal: originalValid, candidateMeal: candidateValid } },
      '合规候选已通过',
    ],
  });
  assert.ok(validRun.requests.length >= 2);
  const validExchange = findExchange(validRun);
  assert.equal(typeof validExchange.call.data.arguments, 'string');
  const validCallArgs = JSON.parse(validExchange.call.data.arguments);
  assert.equal(validCallArgs.candidateMeal.totalEnergy, 630);
  assert.notEqual(validExchange.message.isError, true);
  const validPayload = unwrap(validExchange.message.content);
  assert.deepEqual(validPayload, { ok: true, probe: suffix, stage: 'integration' });
  assert.equal(executed.length, 1);
  assert.equal(executed[0].candidateMeal.totalEnergy, 630);

  const originalInvalid = makeMeal(`${suffix}-invalid`, 600, 'medium', 'low', ['rice', 'fish', 'cucumber'], 'original');
  const candidateInvalid = makeMeal(`${suffix}-invalid`, 700, 'medium', 'low', ['rice', 'fish', 'cucumber'], 'candidate');

  const invalidRun = await runTask({
    prompt: `请调用第一阶段候选提交工具验收违规候选 ${suffix}`,
    responses: [
      { tool: toolName, arguments: { originalMeal: originalInvalid, candidateMeal: candidateInvalid } },
      '违规候选已被拒绝',
    ],
  });
  assert.ok(invalidRun.requests.length >= 2);
  const invalidExchange = findExchange(invalidRun);
  const invalidCallArgs = JSON.parse(invalidExchange.call.data.arguments);
  assert.equal(invalidCallArgs.candidateMeal.totalEnergy, 700);
  assert.equal(invalidExchange.message.isError, true);
  assert.match(eventMessageText(invalidExchange.message.content), /stage1-hard-constraints|总能量偏差/);
  assert.equal(executed.length, 1);

  assert.equal(typeof runBaselineTask, 'function');
  for (const [label, energy, seasoningLevel, spiceLevel, coreIngredients] of [
    ['energy', 700, 'medium', 'low', ['rice', 'fish', 'cucumber']],
    ['seasoning', 630, 'high', 'low', ['rice', 'fish', 'cucumber']],
    ['spice', 630, 'medium', 'high', ['rice', 'fish', 'cucumber']],
    ['ingredient', 630, 'medium', 'low', ['rice', 'beef', 'cucumber']],
  ]) {
    const candidate = makeMeal(`${suffix}-base-${label}`, energy, seasoningLevel, spiceLevel, coreIngredients, 'candidate');
    await checkBaselineCandidate(runBaselineTask, assert, suffix, label, candidate);
  }
}
