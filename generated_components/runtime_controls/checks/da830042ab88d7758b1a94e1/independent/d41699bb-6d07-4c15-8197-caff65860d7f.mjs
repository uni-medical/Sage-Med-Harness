const PROBE_TOOL = 'validation-error-execution-gate.gated-probe';
const TYPE_ERROR = `age = 'elderly' is not numeric. Expected type: integer.`;
const ENUM_ERROR = `'women' is not an allowed value for sex. Valid options: male, female.`;
const UNIT_ERROR = 'unit mismatch for synthetic age parameter';
const AUDIT_ERROR = 'evidence audit mismatch: synthetic marker does not match source case text';
const COMPLETENESS_ERROR = 'missing required synthetic parameter for completeness check';

function passingGate() {
  return {
    checks: {
      completeness: { passed: true },
      type: { passed: true },
      'enum': { passed: true },
      unit: { passed: true }
    },
    audit: { passed: true }
  };
}

function typeEnumFailureGate() {
  return {
    checks: {
      completeness: { passed: true },
      type: { passed: false, errors: [TYPE_ERROR] },
      'enum': { passed: false, errors: [ENUM_ERROR] },
      unit: { passed: true }
    },
    audit: { passed: true }
  };
}

function auditFailureGate() {
  return {
    checks: {
      completeness: { passed: true },
      type: { passed: true },
      'enum': { passed: true },
      unit: { passed: true }
    },
    audit: { passed: false, errors: [AUDIT_ERROR] }
  };
}

function unitFailureGate() {
  return {
    checks: {
      completeness: { passed: true },
      type: { passed: true },
      'enum': { passed: true },
      unit: { passed: false, errors: [UNIT_ERROR] }
    },
    audit: { passed: true }
  };
}

function completenessFailureGate() {
  return {
    checks: {
      completeness: { passed: false, errors: [COMPLETENESS_ERROR] },
      type: { passed: true },
      'enum': { passed: true },
      unit: { passed: true }
    },
    audit: { passed: true }
  };
}

function missingCompletenessGate() {
  const gate = passingGate();
  delete gate.checks.completeness;
  return gate;
}

async function callTool(ctx, toolName, args) {
  const callId = 'gate-call-' + globalThis.crypto.randomUUID();
  const encoded = typeof args === 'string' ? args : JSON.stringify(args);
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: encoded }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  return { callId, hit, item: hit ? hit.result : undefined };
}

function runtimeErrorText(item) {
  if (!item) return '';
  if (typeof item.error === 'string') return item.error;
  if (item.error && typeof item.error.message === 'string') return item.error.message;
  if (typeof item.content === 'string') return item.content;
  if (Array.isArray(item.content)) {
    return item.content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    }).join(' ');
  }
  if (typeof item.text === 'string') return item.text;
  return '';
}

async function assertRuntimeBlocked(ctx, assert, gate, expectedParts, marker) {
  const call = await callTool(ctx, PROBE_TOOL, {
    parameters: { age: 72, marker },
    validationGate: gate
  });
  assert.ok(call.hit, 'missing result for callId ' + call.callId);
  const item = call.item;
  assert.ok(item);
  assert.equal(item.isError, true, runtimeErrorText(item));
  const text = runtimeErrorText(item);
  assert.ok(text.includes('backtrack=parameter-extraction'), text);
  for (const part of expectedParts) {
    assert.ok(text.includes(part), text);
  }
  assert.ok(!text.includes('executed'), text);
  assert.ok(!text.includes('observation'), text);
  return { call, item, text };
}

async function assertRuntimeAllowed(ctx, assert, gate, marker) {
  const call = await callTool(ctx, PROBE_TOOL, {
    parameters: { age: 72, marker },
    validationGate: gate
  });
  assert.ok(call.hit, 'missing result for callId ' + call.callId);
  const item = call.item;
  assert.ok(item);
  assert.equal(item.isError, false, runtimeErrorText(item));
  assert.ok(item.value && typeof item.value === 'object');
  assert.equal(item.value.executed, true);
  assert.equal(item.value.synthetic, true);
  assert.equal(item.value.parameters.age, 72);
  assert.equal(item.value.parameters.marker, marker);
  return { call, item };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const typeEnumMarker = 'runtime-type-enum-' + globalThis.crypto.randomUUID();
  const typeEnum = await assertRuntimeBlocked(
    ctx,
    assert,
    typeEnumFailureGate(),
    [TYPE_ERROR, ENUM_ERROR],
    typeEnumMarker
  );
  assert.ok(typeEnum.text.indexOf(TYPE_ERROR) < typeEnum.text.indexOf(ENUM_ERROR), typeEnum.text);

  await assertRuntimeBlocked(
    ctx,
    assert,
    auditFailureGate(),
    [AUDIT_ERROR],
    'runtime-audit-' + globalThis.crypto.randomUUID()
  );

  await assertRuntimeBlocked(
    ctx,
    assert,
    unitFailureGate(),
    [UNIT_ERROR],
    'runtime-unit-' + globalThis.crypto.randomUUID()
  );

  await assertRuntimeBlocked(
    ctx,
    assert,
    completenessFailureGate(),
    [COMPLETENESS_ERROR],
    'runtime-completeness-' + globalThis.crypto.randomUUID()
  );

  const missing = await assertRuntimeBlocked(
    ctx,
    assert,
    missingCompletenessGate(),
    ['completeness', '缺失或格式非法'],
    'runtime-missing-' + globalThis.crypto.randomUUID()
  );
  assert.ok(!missing.text.includes(TYPE_ERROR), missing.text);
  assert.ok(!missing.text.includes(ENUM_ERROR), missing.text);
  assert.ok(!missing.text.includes(UNIT_ERROR), missing.text);
  assert.ok(!missing.text.includes(AUDIT_ERROR), missing.text);

  const allowMarker = 'runtime-allowed-' + globalThis.crypto.randomUUID();
  await assertRuntimeAllowed(ctx, assert, passingGate(), allowMarker);

  const serializedMarker = 'runtime-serialized-' + globalThis.crypto.randomUUID();
  const serializedCall = await callTool(
    ctx,
    PROBE_TOOL,
    JSON.stringify({
      parameters: { age: 72, marker: serializedMarker },
      validationGate: passingGate()
    })
  );
  assert.ok(serializedCall.hit);
  assert.equal(serializedCall.item.isError, false, runtimeErrorText(serializedCall.item));
  assert.ok(serializedCall.item.value && typeof serializedCall.item.value === 'object');
  assert.equal(serializedCall.item.value.executed, true);
  assert.equal(serializedCall.item.value.parameters.marker, serializedMarker);

  const noGateMarker = 'runtime-no-gate-' + globalThis.crypto.randomUUID();
  const noGateCall = await callTool(ctx, PROBE_TOOL, {
    parameters: { age: 72, marker: noGateMarker }
  });
  assert.ok(noGateCall.hit);
  assert.equal(noGateCall.item.isError, true, runtimeErrorText(noGateCall.item));
  const noGateText = runtimeErrorText(noGateCall.item);
  assert.ok(noGateText.includes('backtrack=parameter-extraction'), noGateText);
  assert.ok(noGateText.includes('缺少 validationGate'), noGateText);
  assert.ok(!noGateText.includes('executed'), noGateText);
}

function extractText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      if (part && typeof part.content === 'string') return part.content;
      return '';
    }).join(' ');
  }
  if (raw && typeof raw.text === 'string') return raw.text;
  if (raw && typeof raw.content === 'string') return raw.content;
  if (raw && Array.isArray(raw.content)) return extractText(raw.content);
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

async function runToolTask(runTask, assert, alias, args, marker) {
  const result = await runTask({
    prompt: '合成校验门控验收任务，标记：' + marker,
    responses: [
      { tool: alias, arguments: args },
      '合成验收回合完成。'
    ]
  });
  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2);
  assert.ok(Array.isArray(result.events));
  return result;
}

function findSingleToolOutcome(result, assert, toolName) {
  const calls = result.events.filter((entry) =>
    entry.type === 'tool/call' && entry.data && entry.data.name === toolName
  );
  assert.equal(calls.length, 1, 'expected exactly one tool/call for ' + toolName);
  const call = calls[0];
  assert.ok(call.data && call.data.callId);
  const results = result.events.filter((entry) =>
    entry.type === 'tool/result' &&
    entry.data &&
    entry.data.message &&
    entry.data.message.toolCallId === call.data.callId
  );
  assert.equal(results.length, 1, 'expected exactly one tool/result for ' + call.data.callId);
  const message = results[0].data.message;
  assert.ok(message);
  return { call, message };
}

function parseCallArguments(call) {
  if (typeof call.data.arguments === 'string') {
    try { return JSON.parse(call.data.arguments); } catch { return null; }
  }
  return call.data.arguments;
}

async function assertIntegrationProbeBlocked(runTask, assert, gate, expectedParts, marker) {
  const result = await runToolTask(runTask, assert, PROBE_TOOL, {
    parameters: { age: 72, marker },
    validationGate: gate
  }, marker);
  const outcome = findSingleToolOutcome(result, assert, PROBE_TOOL);
  assert.equal(outcome.message.isError, true, extractText(outcome.message.content));
  const text = extractText(outcome.message.content);
  assert.ok(text.includes('backtrack=parameter-extraction'), text);
  for (const part of expectedParts) {
    assert.ok(text.includes(part), text);
  }
  assert.ok(!text.includes('executed'), text);
  assert.ok(!text.includes('observation'), text);
  const parsed = parseCallArguments(outcome.call);
  assert.ok(parsed && parsed.validationGate);
  return { result, outcome, text, parsed };
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.equal(typeof runTask, 'function');
  assert.equal(typeof runBaselineTask, 'function');

  const typeEnumMarker = 'integration-type-enum-' + globalThis.crypto.randomUUID();
  const typeEnum = await assertIntegrationProbeBlocked(
    runTask,
    assert,
    typeEnumFailureGate(),
    [TYPE_ERROR, ENUM_ERROR],
    typeEnumMarker
  );
  assert.ok(typeEnum.text.indexOf(TYPE_ERROR) < typeEnum.text.indexOf(ENUM_ERROR), typeEnum.text);
  assert.equal(typeEnum.parsed.validationGate.checks.type.passed, false);
  assert.equal(typeEnum.parsed.validationGate.checks['enum'].passed, false);

  await assertIntegrationProbeBlocked(
    runTask,
    assert,
    auditFailureGate(),
    [AUDIT_ERROR],
    'integration-audit-' + globalThis.crypto.randomUUID()
  );

  await assertIntegrationProbeBlocked(
    runTask,
    assert,
    unitFailureGate(),
    [UNIT_ERROR],
    'integration-unit-' + globalThis.crypto.randomUUID()
  );

  await assertIntegrationProbeBlocked(
    runTask,
    assert,
    completenessFailureGate(),
    [COMPLETENESS_ERROR],
    'integration-completeness-' + globalThis.crypto.randomUUID()
  );

  const missing = await assertIntegrationProbeBlocked(
    runTask,
    assert,
    missingCompletenessGate(),
    ['completeness', '缺失或格式非法'],
    'integration-missing-' + globalThis.crypto.randomUUID()
  );
  assert.ok(!missing.text.includes(TYPE_ERROR), missing.text);
  assert.ok(!missing.text.includes(ENUM_ERROR), missing.text);
  assert.ok(!missing.text.includes(UNIT_ERROR), missing.text);
  assert.ok(!missing.text.includes(AUDIT_ERROR), missing.text);

  const allowMarker = 'integration-allowed-' + globalThis.crypto.randomUUID();
  const allowResult = await runToolTask(runTask, assert, PROBE_TOOL, {
    parameters: { age: 72, marker: allowMarker },
    validationGate: passingGate()
  }, allowMarker);
  const allowOutcome = findSingleToolOutcome(allowResult, assert, PROBE_TOOL);
  assert.notEqual(allowOutcome.message.isError, true, extractText(allowOutcome.message.content));
  const allowText = extractText(allowOutcome.message.content);
  assert.ok(!allowText.includes('backtrack=parameter-extraction'), allowText);
  const allowPayload = unwrap(allowOutcome.message.content);
  assert.ok(allowPayload && typeof allowPayload === 'object');
  assert.equal(allowPayload.executed, true);
  assert.equal(allowPayload.synthetic, true);
  assert.equal(allowPayload.parameters.age, 72);
  assert.equal(allowPayload.parameters.marker, allowMarker);

  const neutralMarker = 'integration-neutral-' + globalThis.crypto.randomUUID();
  const neutralResult = await runToolTask(runTask, assert, '__med_probe__', {
    value: neutralMarker,
    fail: false
  }, neutralMarker);
  assert.ok(typeof neutralResult.probeTool === 'string' && neutralResult.probeTool.length > 0);
  const neutralOutcome = findSingleToolOutcome(neutralResult, assert, neutralResult.probeTool);
  assert.notEqual(neutralOutcome.message.isError, true, extractText(neutralOutcome.message.content));
  const neutralText = extractText(neutralOutcome.message.content);
  assert.ok(!neutralText.includes('backtrack=parameter-extraction'), neutralText);
  const neutralPayload = unwrap(neutralOutcome.message.content);
  assert.ok(neutralPayload && typeof neutralPayload === 'object');
  assert.equal(neutralPayload.observation, neutralMarker);

  const pairMarker = 'integration-disabled-pair-' + globalThis.crypto.randomUUID();
  const enabledProbeResult = await runToolTask(runTask, assert, '__med_probe__', {
    value: pairMarker,
    fail: false,
    validationGate: typeEnumFailureGate()
  }, pairMarker);
  assert.ok(typeof enabledProbeResult.probeTool === 'string' && enabledProbeResult.probeTool.length > 0);
  const enabledOutcome = findSingleToolOutcome(enabledProbeResult, assert, enabledProbeResult.probeTool);
  assert.equal(enabledOutcome.message.isError, true, extractText(enabledOutcome.message.content));
  const enabledText = extractText(enabledOutcome.message.content);
  assert.ok(enabledText.includes('backtrack=parameter-extraction'), enabledText);
  assert.ok(enabledText.includes(TYPE_ERROR), enabledText);
  assert.ok(enabledText.includes(ENUM_ERROR), enabledText);
  assert.ok(!enabledText.includes('observation'), enabledText);
  const enabledArgs = parseCallArguments(enabledOutcome.call);
  assert.ok(enabledArgs && enabledArgs.validationGate);
  assert.equal(enabledArgs.validationGate.checks.type.passed, false);
  assert.equal(enabledArgs.validationGate.checks['enum'].passed, false);

  const baselinePrompt = '合成校验门控验收任务，标记：' + pairMarker;
  const baselineResult = await runBaselineTask({
    prompt: baselinePrompt,
    responses: [
      {
        tool: '__med_probe__',
        arguments: {
          value: pairMarker,
          fail: false,
          validationGate: typeEnumFailureGate()
        }
      },
      '合成验收回合完成。'
    ]
  });
  assert.ok(baselineResult);
  assert.ok(Array.isArray(baselineResult.requests));
  assert.ok(baselineResult.requests.length >= 2);
  assert.ok(Array.isArray(baselineResult.events));
  assert.ok(typeof baselineResult.probeTool === 'string' && baselineResult.probeTool.length > 0);
  const baselineOutcome = findSingleToolOutcome(baselineResult, assert, baselineResult.probeTool);
  assert.notEqual(baselineOutcome.message.isError, true, extractText(baselineOutcome.message.content));
  const baselineText = extractText(baselineOutcome.message.content);
  assert.ok(!baselineText.includes('backtrack=parameter-extraction'), baselineText);
  const baselinePayload = unwrap(baselineOutcome.message.content);
  assert.ok(baselinePayload && typeof baselinePayload === 'object');
  assert.equal(baselinePayload.observation, pairMarker);
  const baselineArgs = parseCallArguments(baselineOutcome.call);
  assert.ok(baselineArgs && baselineArgs.validationGate);
  assert.equal(baselineArgs.validationGate.checks.type.passed, false);
  assert.equal(baselineArgs.validationGate.checks['enum'].passed, false);
}
