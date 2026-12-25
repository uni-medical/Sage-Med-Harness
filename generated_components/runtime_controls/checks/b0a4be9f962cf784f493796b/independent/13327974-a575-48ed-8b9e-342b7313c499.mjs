const TOOL_NAME = 'decodeTimeJsonSchemaEnforce';
const SERVICE_NAME = 'decodeTimeJsonSchemaEnforceEvaluation';
const DEFAULT_SCOPE = '__decode_schema_default__';
const FIELD_NAMES = [
  'field01', 'field02', 'field03', 'field04', 'field05', 'field06', 'field07',
  'field08', 'field09', 'field10', 'field11', 'field12', 'field13', 'field14',
];

function makeSchema() {
  const properties = {};
  for (const field of FIELD_NAMES) properties[field] = { type: 'string' };
  properties.field02 = { type: 'string', enums: ['alpha', 'beta'] };
  properties.field14 = { type: 'integer', enums: [1, 2, 3] };
  return {
    type: 'object',
    required: [...FIELD_NAMES],
    properties,
    additionalProperties: false,
  };
}

function makeTrial(tag) {
  const trial = {};
  for (const field of FIELD_NAMES) trial[field] = 'ok';
  trial.field01 = (typeof tag === 'string' && tag.length > 0) ? 'trial-' + tag : 'trial';
  trial.field02 = 'alpha';
  trial.field14 = 2;
  return trial;
}

function uniqueId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function hasIssue(issues, code, path) {
  if (!Array.isArray(issues)) return false;
  return Array.from(issues).some((item) => item && item.code === code && (path === undefined || item.path === path));
}

function hasCode(codes, code) {
  if (!Array.isArray(codes)) return false;
  return Array.from(codes).some((item) => item === code);
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

async function executeOne(ctx, assert, callId, args, agent) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: TOOL_NAME,
      arguments: JSON.stringify(args),
    }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {}),
  });
  assert.ok(batch && Array.isArray(batch.results), 'tools.execute must return results');
  const hit = batch.results.find((item) => item && item.callId === callId);
  assert.ok(hit, 'tool call result must be present for ' + callId);
  assert.ok(hit.result, 'tool call result payload must be present');
  assert.notEqual(hit.result.isError, true, hit.result.error?.message);
  return hit.result.value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');

  const suffix = globalThis.crypto.randomUUID();
  const definitions = await ctx.tools.definitions();
  assert.equal(Array.isArray(definitions), true, 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((item) => item?.name === TOOL_NAME), 'decode schema enforcer tool must be registered');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.inspect === 'function', 'evaluation service must be readable');
  assert.equal(typeof service.validate, 'function', 'evaluation service must expose validate');
  assert.equal(typeof service.release, 'function', 'evaluation service must expose release');

  const releaseTargets = [];
  try {
    const schema = makeSchema();
    const schemaAlt = makeSchema();
    schemaAlt.properties.field02.enums = ['alpha', 'gamma'];

    const rawBad = makeTrial('raw-' + suffix);
    rawBad.field02 = 'gamma';
    const rawText = JSON.stringify(rawBad);
    // rawText is routed unchanged to the real tool; its receipt is checked at the final tool result below.

    const requestId = uniqueId('rc-main');
    releaseTargets.push({ scope: DEFAULT_SCOPE, requestId });
    const invalidValue = await executeOne(ctx, assert, uniqueId('call-invalid'), {
      requestId,
      candidate: rawText,
      schema,
    });
    assert.equal(invalidValue.accepted, false, 'out-of-enum candidate must be blocked');
    assert.equal(invalidValue.event, 'constraint-rejection');
    assert.equal(invalidValue.code, 'candidate-violation');
    assert.equal(invalidValue.retry, true);
    assert.equal(invalidValue.decision, 'blocked');
    assert.equal(invalidValue.value, undefined, 'rejected raw text must not be delivered as value');
    assert.ok(hasIssue(invalidValue.issues, 'enum-violation', 'field02'), 'enum violation must be reported for field02');
    assert.equal(invalidValue.issues.length, 1, 'all 14 fields were present; only the out-of-enum field was rejected');
    assert.equal(typeof invalidValue.schemaHash, 'string', 'schema hash must be reported');
    assert.ok(invalidValue.schemaHash.length > 0, 'schema hash must be non-empty');
    const pinnedHash = invalidValue.schemaHash;

    const afterReject = service.inspect(undefined, requestId);
    assert.equal(afterReject.found, true);
    assert.equal(afterReject.requestId, requestId);
    assert.equal(afterReject.status, 'retry-required');
    assert.equal(afterReject.lastStatus, 'rejected');
    assert.equal(afterReject.attempts, 1);
    assert.equal(afterReject.retryRequired, true);
    assert.equal(afterReject.schemaHash, pinnedHash);
    assert.equal(afterReject.configError, false);
    assert.ok(hasCode(afterReject.issueCodes, 'enum-violation'));

    const good = makeTrial('good-' + suffix);
    const retryValue = await executeOne(ctx, assert, uniqueId('call-retry'), {
      requestId,
      candidate: good,
      schema: makeSchema(),
    });
    assert.equal(retryValue.accepted, true, 'qualified retry must be delivered');
    assert.equal(retryValue.event, 'schema-accepted');
    assert.equal(retryValue.code, null);
    assert.equal(retryValue.retry, false);
    assert.equal(retryValue.decision, 'delivered');
    assert.deepEqual(retryValue.value, good);
    assert.equal(Object.keys(retryValue.value).length, 14);
    assert.equal(retryValue.schemaHash, pinnedHash, 'same schema content must keep the same hash');

    const afterAccept = service.inspect(undefined, requestId);
    assert.equal(afterAccept.found, true);
    assert.equal(afterAccept.status, 'accepted');
    assert.equal(afterAccept.lastStatus, 'accepted');
    assert.equal(afterAccept.attempts, 2);
    assert.equal(afterAccept.retryRequired, false);
    assert.equal(afterAccept.schemaHash, pinnedHash);

    const conflictValue = await executeOne(ctx, assert, uniqueId('call-conflict'), {
      requestId,
      candidate: makeTrial('conflict-' + suffix),
      schema: schemaAlt,
    });
    assert.equal(conflictValue.accepted, false);
    assert.equal(conflictValue.event, 'constraint-rejection');
    assert.equal(conflictValue.code, 'schema-pinned-conflict');
    assert.equal(conflictValue.retry, false);
    assert.equal(conflictValue.configError, true);
    assert.equal(conflictValue.value, undefined);
    assert.equal(conflictValue.schemaHash, pinnedHash);
    assert.ok(hasIssue(conflictValue.issues, 'schema-pinned-conflict', '$schema'));

    const afterConflict = service.inspect(undefined, requestId);
    assert.equal(afterConflict.status, 'blocked');
    assert.equal(afterConflict.lastStatus, 'rejected');
    assert.equal(afterConflict.attempts, 3);
    assert.equal(afterConflict.retryRequired, false);
    assert.equal(afterConflict.configError, true);
    assert.equal(afterConflict.schemaHash, pinnedHash);
    assert.ok(hasCode(afterConflict.issueCodes, 'schema-pinned-conflict'));

    const missingReq = uniqueId('rc-missing');
    releaseTargets.push({ scope: DEFAULT_SCOPE, requestId: missingReq });
    const missingValue = await executeOne(ctx, assert, uniqueId('call-missing'), {
      requestId: missingReq,
      candidate: good,
      schema: null,
    });
    assert.equal(missingValue.accepted, false);
    assert.equal(missingValue.code, 'missing-schema');
    assert.equal(missingValue.missingConfig, 'schema');
    assert.equal(missingValue.event, 'constraint-rejection');
    assert.equal(missingValue.retry, false);
    assert.equal(missingValue.configError, true);
    assert.equal(missingValue.value, undefined);
    assert.equal(missingValue.schemaHash, null);
    assert.ok(hasIssue(missingValue.issues, 'missing-schema', '$schema'));

    const afterMissing = service.inspect(undefined, missingReq);
    assert.equal(afterMissing.found, true);
    assert.equal(afterMissing.status, 'blocked');
    assert.equal(afterMissing.attempts, 1);
    assert.equal(afterMissing.retryRequired, false);
    assert.equal(afterMissing.configError, true);

    const goodTextCheck = makeTrial('txt-' + suffix);
    const txtOk = service.validate(JSON.stringify(goodTextCheck), schema);
    assert.equal(txtOk.accepted, true);
    assert.deepEqual(txtOk.value, goodTextCheck);

    const missingField = makeTrial('miss-' + suffix);
    delete missingField.field09;
    const rMissingField = service.validate(missingField, schema);
    assert.equal(rMissingField.accepted, false);
    assert.equal(rMissingField.event, 'constraint-rejection');
    assert.equal(rMissingField.code, 'candidate-violation');
    assert.equal(rMissingField.retry, true);
    assert.equal(rMissingField.value, undefined);
    assert.ok(hasIssue(rMissingField.issues, 'missing-required-field', 'field09'));

    const badType = makeTrial('type-' + suffix);
    badType.field14 = 'two';
    const rType = service.validate(badType, schema);
    assert.equal(rType.accepted, false);
    assert.equal(rType.retry, true);
    assert.equal(rType.value, undefined);
    assert.ok(hasIssue(rType.issues, 'type-violation', 'field14'));
    assert.ok(hasIssue(rType.issues, 'enum-violation', 'field14'));

    const extra = makeTrial('extra-' + suffix);
    extra.extraField = 'x';
    const rExtra = service.validate(extra, schema);
    assert.equal(rExtra.accepted, false);
    assert.equal(rExtra.retry, true);
    assert.equal(rExtra.value, undefined);
    assert.ok(hasIssue(rExtra.issues, 'extra-field', 'extraField'));

    const permissive = makeSchema();
    delete permissive.additionalProperties;
    const rPermissive = service.validate(extra, permissive);
    assert.equal(rPermissive.accepted, true);
    assert.deepEqual(rPermissive.value, extra);

    const rNonJson = service.validate('{not json', schema);
    assert.equal(rNonJson.accepted, false);
    assert.equal(rNonJson.retry, true);
    assert.equal(rNonJson.value, undefined);
    assert.ok(hasIssue(rNonJson.issues, 'non-json', '$'));

    const rNotObj = service.validate('[1,2]', schema);
    assert.equal(rNotObj.accepted, false);
    assert.equal(rNotObj.value, undefined);
    assert.ok(hasIssue(rNotObj.issues, 'not-object', '$'));

    const rEnumText = service.validate(JSON.stringify(rawBad), schema);
    assert.equal(rEnumText.accepted, false);
    assert.equal(rEnumText.value, undefined);
    assert.ok(hasIssue(rEnumText.issues, 'enum-violation', 'field02'));

    const s13 = makeSchema();
    s13.required = s13.required.slice(1);
    const r13 = service.validate(good, s13);
    assert.equal(r13.accepted, false);
    assert.equal(r13.code, 'invalid-schema');
    assert.equal(r13.retry, false);
    assert.equal(r13.configError, true);
    assert.equal(r13.value, undefined);
    assert.ok(hasIssue(r13.issues, 'invalid-schema', '$schema'));

    const s15 = makeSchema();
    s15.required = [...s15.required, 'field15'];
    assert.equal(service.validate(good, s15).code, 'invalid-schema');

    const sDup = makeSchema();
    sDup.required[1] = sDup.required[0];
    assert.equal(service.validate(good, sDup).code, 'invalid-schema');

    const sNoProp = makeSchema();
    delete sNoProp.properties.field07;
    assert.equal(service.validate(good, sNoProp).code, 'invalid-schema');

    const sNoEnum = makeSchema();
    sNoEnum.properties.field02 = { type: 'string' };
    sNoEnum.properties.field14 = { type: 'integer' };
    const rNoEnum = service.validate(good, sNoEnum);
    assert.equal(rNoEnum.accepted, false);
    assert.equal(rNoEnum.code, 'invalid-schema');
    assert.equal(rNoEnum.retry, false);
    assert.equal(rNoEnum.configError, true);

    const sEmptyEnum = makeSchema();
    sEmptyEnum.properties.field02.enums = [];
    assert.equal(service.validate(good, sEmptyEnum).code, 'invalid-schema');

    const sBadType = makeSchema();
    sBadType.properties.field01.type = 'banana';
    assert.equal(service.validate(good, sBadType).code, 'invalid-schema');

    const sBadAdditional = makeSchema();
    sBadAdditional.additionalProperties = 'false';
    assert.equal(service.validate(good, sBadAdditional).code, 'invalid-schema');

    const rBadJsonSchema = service.validate(good, '{bad json');
    assert.equal(rBadJsonSchema.accepted, false);
    assert.equal(rBadJsonSchema.code, 'invalid-schema');
    assert.equal(rBadJsonSchema.retry, false);
    assert.equal(rBadJsonSchema.configError, true);

    const rArraySchema = service.validate(good, []);
    assert.equal(rArraySchema.accepted, false);
    assert.equal(rArraySchema.code, 'invalid-schema');

    const rStringSchema = service.validate(good, JSON.stringify(schema));
    assert.equal(rStringSchema.accepted, true);
    assert.deepEqual(rStringSchema.value, good);

    const rNoSchema = service.validate(good, undefined);
    assert.equal(rNoSchema.accepted, false);
    assert.equal(rNoSchema.code, 'missing-schema');
    assert.equal(rNoSchema.missingConfig, 'schema');
    assert.equal(rNoSchema.retry, false);
    assert.equal(rNoSchema.configError, true);
    assert.equal(rNoSchema.value, undefined);

    const sharedRequestId = uniqueId('rc-shared');
    const sessionAId = uniqueId('session-a');
    const sessionBId = uniqueId('session-b');
    const createdA = await ctx.agents.create({ sessionId: sessionAId });
    assert.ok(createdA && createdA.agent, 'agent A must be created');
    const createdB = await ctx.agents.create({ sessionId: sessionBId });
    assert.ok(createdB && createdB.agent, 'agent B must be created');
    const scopeA = createdA.agent.session?.id ?? createdA.agent.session?.sessionId ?? sessionAId;
    const scopeB = createdB.agent.session?.id ?? createdB.agent.session?.sessionId ?? sessionBId;
    releaseTargets.push(
      { scope: scopeA, requestId: sharedRequestId },
      { scope: scopeB, requestId: sharedRequestId },
      { scope: DEFAULT_SCOPE, requestId: sharedRequestId },
    );

    const sessionBad = makeTrial('session-a-' + suffix);
    sessionBad.field02 = 'gamma';
    const valueA = await executeOne(ctx, assert, uniqueId('call-session-a'), {
      requestId: sharedRequestId,
      candidate: sessionBad,
      schema,
    }, createdA.agent);
    assert.equal(valueA.accepted, false);
    assert.equal(valueA.code, 'candidate-violation');
    assert.equal(valueA.retry, true);

    const inspectedA = service.inspect(scopeA, sharedRequestId);
    assert.equal(inspectedA.found, true);
    assert.equal(inspectedA.status, 'retry-required');
    assert.equal(inspectedA.attempts, 1);

    const valueB = await executeOne(ctx, assert, uniqueId('call-session-b'), {
      requestId: sharedRequestId,
      candidate: makeTrial('session-b-' + suffix),
      schema: schemaAlt,
    }, createdB.agent);
    assert.equal(valueB.accepted, true, 'session B gate state must be isolated from session A');
    assert.equal(valueB.retry, false);

    const inspectedB = service.inspect(scopeB, sharedRequestId);
    assert.equal(inspectedB.found, true);
    assert.equal(inspectedB.status, 'accepted');
    assert.equal(inspectedB.attempts, 1);

    const valueDefault = await executeOne(ctx, assert, uniqueId('call-default-iso'), {
      requestId: sharedRequestId,
      candidate: makeTrial('default-' + suffix),
      schema: schemaAlt,
    });
    assert.equal(valueDefault.accepted, true, 'default slot must be isolated from sessions');
    assert.equal(valueDefault.retry, false);

    const inspectedDefault = service.inspect(undefined, sharedRequestId);
    assert.equal(inspectedDefault.found, true);
    assert.equal(inspectedDefault.status, 'accepted');
    assert.equal(inspectedDefault.attempts, 1);

    const inspectedAAgain = service.inspect(scopeA, sharedRequestId);
    assert.equal(inspectedAAgain.status, 'retry-required');
    assert.equal(inspectedAAgain.attempts, 1);
  } finally {
    if (service && typeof service.release === 'function') {
      for (const target of releaseTargets) service.release(target.scope, target.requestId);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.inspect === 'function', 'evaluation service must be readable');

  const suffix = globalThis.crypto.randomUUID();
  const requestId = uniqueId('it-main');
  const schemaA = makeSchema();
  const schemaB = makeSchema();
  schemaB.properties.field02.enums = ['alpha', 'gamma'];

  const bad = makeTrial('it-bad-' + suffix);
  bad.field02 = 'gamma';
  const good = makeTrial('it-good-' + suffix);
  const thirdCandidate = makeTrial('it-third-' + suffix);

  let sessionScope = null;
  const scopeCandidates = [DEFAULT_SCOPE];
  const captureScope = (agent) => {
    const session = agent && agent.session;
    if (!session) return;
    const raw = session.id ?? session.sessionId;
    if (typeof raw === 'string' && raw.length > 0) {
      sessionScope = raw;
      if (scopeCandidates.indexOf(raw) === -1) scopeCandidates.push(raw);
    }
  };

  let result;
  let inspected = null;
  let inspectedScope = null;
  try {
    result = await runTask({
      prompt: 'Run the decode-time JSON Schema gate checks through the tool, then confirm completion.',
      responses: [
        { tool: TOOL_NAME, arguments: { requestId, candidate: bad, schema: schemaA } },
        { tool: TOOL_NAME, arguments: { requestId, candidate: good, schema: schemaA } },
        { tool: TOOL_NAME, arguments: { requestId, candidate: thirdCandidate, schema: schemaB } },
        '完成',
      ],
      before: captureScope,
      after: captureScope,
    });

    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');
    assert.ok(result.requests.length >= 4, 'runTask must drive three tool calls and a final response');

    const extraScopes = [
      result.sessionId,
      result.session && (result.session.id ?? result.session.sessionId),
      result.agent && result.agent.session && (result.agent.session.id ?? result.agent.session.sessionId),
    ];
    for (const raw of extraScopes) {
      if (typeof raw === 'string' && raw.length > 0 && scopeCandidates.indexOf(raw) === -1) {
        scopeCandidates.push(raw);
      }
    }
    for (const event of result.events) {
      if (!event) continue;
      const raw = event.sessionId ?? event.session?.id ?? event.session?.sessionId ?? event.data?.sessionId;
      if (typeof raw === 'string' && raw.length > 0 && scopeCandidates.indexOf(raw) === -1) {
        scopeCandidates.push(raw);
      }
    }

    const calls = result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === TOOL_NAME);
    assert.equal(calls.length, 3, 'three gated tool calls must be recorded');

    const payloads = [];
    for (const call of calls) {
      const callId = call.data.callId;
      assert.ok(typeof callId === 'string' && callId.length > 0, 'tool call must have a callId');
      const hitEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === callId);
      assert.ok(hitEvent, 'tool result must match toolCallId for ' + callId);
      const message = hitEvent.data.message;
      assert.notEqual(message.isError, true, message.error?.message);
      payloads.push(unwrap(message.content));
    }

    const first = payloads[0];
    assert.ok(first && typeof first === 'object', 'first payload must be an object');
    assert.equal(first.accepted, false, 'out-of-enum candidate must be blocked in real turn');
    assert.equal(first.event, 'constraint-rejection');
    assert.equal(first.code, 'candidate-violation');
    assert.equal(first.retry, true);
    assert.equal(first.value, undefined);
    assert.ok(hasIssue(first.issues, 'enum-violation', 'field02'));
    assert.equal(typeof first.schemaHash, 'string');
    assert.ok(first.schemaHash.length > 0);
    const pinnedHash = first.schemaHash;

    const second = payloads[1];
    assert.equal(second.accepted, true, 'qualified retry must be delivered in real turn');
    assert.equal(second.event, 'schema-accepted');
    assert.equal(second.retry, false);
    assert.equal(second.code, null);
    assert.deepEqual(second.value, good);
    assert.equal(Object.keys(second.value).length, 14);
    assert.equal(second.schemaHash, pinnedHash);

    const third = payloads[2];
    assert.equal(third.accepted, false, 'changed schema on same requestId must be blocked');
    assert.equal(third.code, 'schema-pinned-conflict');
    assert.equal(third.event, 'constraint-rejection');
    assert.equal(third.retry, false);
    assert.equal(third.configError, true);
    assert.equal(third.value, undefined);
    assert.equal(third.schemaHash, pinnedHash);
    assert.ok(hasIssue(third.issues, 'schema-pinned-conflict', '$schema'));

    for (const scope of scopeCandidates) {
      const check = service.inspect(scope, requestId);
      if (check && check.found) {
        inspected = check;
        inspectedScope = scope;
        break;
      }
    }
    if (typeof sessionScope === 'string' && sessionScope.length > 0) {
      assert.ok(inspected, 'gate state must be readable for the real session');
    }
    if (inspected) {
      assert.equal(inspected.attempts, 3);
      assert.equal(inspected.status, 'blocked');
      assert.equal(inspected.lastStatus, 'rejected');
      assert.equal(inspected.retryRequired, false);
      assert.equal(inspected.configError, true);
      assert.equal(inspected.schemaHash, pinnedHash);
      assert.ok(hasCode(inspected.issueCodes, 'schema-pinned-conflict'));
    }
  } finally {
    if (service && typeof service.release === 'function') {
      const releaseScopes = new Set(scopeCandidates);
      if (sessionScope) releaseScopes.add(sessionScope);
      if (inspectedScope) releaseScopes.add(inspectedScope);
      releaseScopes.add(DEFAULT_SCOPE);
      for (const scope of releaseScopes) service.release(scope, requestId);
    }
  }
}
