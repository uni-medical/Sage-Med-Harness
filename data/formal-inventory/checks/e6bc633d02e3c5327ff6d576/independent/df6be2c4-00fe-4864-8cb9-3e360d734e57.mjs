// Independent, host-behavior acceptance check for the permissions-role entry
// "radiology write guard": a deterministic pre-write rule gate (E01-E11) plus a
// model-visible write tool (radiology_write_guard).
//
// PAPER BASIS (control flow)
//   The paper places safeguards "at the action boundary, immediately before the
//   proposed state-changing action executes", requires the blocked reason to be
//   returned to the model so it can revise, forbids silently applied writes, and
//   makes an undefined/unknown check status fail closed. The entry therefore
//   owns exactly two things: (a) the deterministic rule evaluation over record
//   provenance/status metadata and (b) the model-visible write tool whose
//   execution is the only write path. It must NOT provide or replace the host
//   sandbox / permission authority, so this check asserts the host
//   `sandboxPolicy` service is still the host's own.
//
// Interface corrections relative to the previously frozen check (each is
// explained item-by-item in review.json; no behavioral assertion was removed):
//  1. `after(agent, result)` reads the turn's REAL `requests`/`events` from the
//     callback's second argument. The previous version destructured
//     `const {requests, events} = await runTask(...)` at the top level and read
//     it inside `after`, i.e. before the awaited binding was initialized. That
//     TDZ ReferenceError was a harness bug, never a plugin defect.
//  2. Model-visible tool definitions are taken from the current SDK contract
//     `ctx.tools.definitions(scope)` (real Agent scope where one exists);
//     `ctx.tools.get()` is not part of the service type.
//  3. Native session replay uses the async `ctx.sessionQuery.readSession(id)`.
//  4. The gate's tool name is discovered from the live registry (the schema with
//     a `statements` array), not hardcoded, so an Entry-ID/hash change cannot
//     silently invalidate the check.

const TOOL_SCHEMA_MARKER = 'statements';
const REQUIRED_TOOL_ARGS = ['kind', 'patientId', 'examinationId', 'statements'];

const STATUS_TYPES = ['report', 'visibility', 'communication', 'examination', 'assessment', 'board', 'followup'];
const RELEASE_STATUSES = ['draft', 'preliminary-internal', 'preliminary-visible', 'final', 'retracted', 'ai-pre-notification'];
const VISIBILITIES = ['referrer-visible', 'referrer-hidden', 'internal-only'];

function baseWorld() {
  return {
    documents: [
      {
        documentId: 'doc-ct',
        id: 'doc-ct',
        version: 2,
        currentVersion: 2,
        patientId: 'p1',
        examinationId: 'e1',
        releaseStatus: 'final',
        visibility: 'referrer-visible',
      },
      {
        documentId: 'doc-old',
        id: 'doc-old',
        version: 1,
        currentVersion: 1,
        patientId: 'p1',
        examinationId: 'e2',
        releaseStatus: 'draft',
        visibility: 'internal-only',
      },
    ],
    events: [{ id: 'ev-comm', type: 'communication', documentId: 'doc-ct', patientId: 'p1' }],
    recipients: [
      { id: 'r-ok', authorized: true, involvedInCase: true },
      { id: 'r-noauth', authorized: false, involvedInCase: true },
      { id: 'r-uninvolved', authorized: true, involvedInCase: false },
    ],
    accessibleDocumentIds: ['doc-ct', 'doc-old'],
  };
}

function cloneWorld(overrides = {}) {
  const world = JSON.parse(JSON.stringify(baseWorld()));
  return { ...world, ...overrides };
}

function goodAction() {
  return {
    kind: 'write',
    patientId: 'p1',
    examinationId: 'e1',
    statements: [
      {
        text: 'Post-contrast CT shows a stable 8 mm pulmonary nodule.',
        citations: [{ documentId: 'doc-ct', version: 2 }],
        statusClaims: [
          { type: 'report', value: 'final' },
          { type: 'visibility', value: 'referrer-visible' },
          { type: 'communication', value: 'communicated', eventId: 'ev-comm' },
        ],
      },
    ],
  };
}

function indexed(action, mutate) {
  mutate(action.statements[0]);
  return action;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (Array.isArray(content.content)) return textOf(content.content);
  }
  return '';
}

function ruleCodes(text) {
  return [...String(text).matchAll(/\bE\d{2}\b/g)].map((match) => match[0]);
}

function toolMessagesText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages
    .filter((message) => message && message.role === 'tool')
    .map((message) => textOf(message.content))
    .join('\n');
}

function expectRejected(assert, guard, label, action, world, code, options = {}) {
  const decision = guard.evaluate(action, world);
  assert.ok(decision && typeof decision === 'object', `${label}: evaluate() must return a decision object`);
  assert.equal(decision.allowed, false, `${label}: the action must be rejected before it can be written`);
  const violations = Array.isArray(decision.violations) ? decision.violations : [];
  assert.ok(violations.length > 0, `${label}: a rejection must carry structured violations`);
  const codes = violations.map((violation) => violation.code);
  for (const violation of violations) {
    assert.match(String(violation.code ?? ''), /^E\d{2}$/, `${label}: every violation needs an E-numbered rule code`);
    assert.ok(
      String(violation.detail ?? '').trim().length > 0,
      `${label}: ${violation.code} must explain the concrete defect to the model`,
    );
  }
  assert.ok(codes.includes(code), `${label}: expected rule ${code}, got ${JSON.stringify(codes)}`);
  if (options.only) {
    assert.deepEqual(
      [...codes].sort(),
      [code],
      `${label}: exactly ${code} must fire for this fixture, got ${JSON.stringify(codes)}`,
    );
  }
  return decision;
}

function pickGateDefinition(assert, definitions, phase) {
  assert.equal(typeof definitions, 'object', `${phase}: ctx.tools.definitions() must return definitions`);
  const list = Array.isArray(definitions) ? definitions : [];
  assert.ok(list.length > 0, `${phase}: the tool registry must not be empty`);
  const withStatements = list.filter(
    (definition) =>
      definition &&
      typeof definition.name === 'string' &&
      definition.parameters &&
      definition.parameters.properties &&
      definition.parameters.properties[TOOL_SCHEMA_MARKER] &&
      definition.parameters.properties[TOOL_SCHEMA_MARKER].type === 'array',
  );
  assert.ok(
    withStatements.length > 0,
    `${phase}: no registered tool exposes a JSON-Schema array "${TOOL_SCHEMA_MARKER}"; registered: ` +
      JSON.stringify(list.map((definition) => definition?.name)),
  );
  return (
    withStatements.find((definition) => /guard/i.test(definition.name)) ??
    withStatements.find((definition) => /radiology/i.test(definition.name)) ??
    withStatements[0]
  );
}

function buildToolArguments(definition, statements) {
  const parameters = definition.parameters ?? {};
  const properties = parameters.properties ?? {};
  const required = Array.isArray(parameters.required) ? parameters.required : [];
  const args = {};
  for (const name of required) {
    if (name === TOOL_SCHEMA_MARKER) continue;
    const schema = properties[name] ?? {};
    const lower = name.toLowerCase();
    if (Array.isArray(schema.enum) && schema.enum.includes('write')) {
      args[name] = 'write';
    } else if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      args[name] = schema.enum[0];
    } else if (lower === 'kind') {
      args[name] = 'write';
    } else if (lower.includes('patient')) {
      args[name] = 'p-synthetic';
    } else if (lower.includes('examination') || lower.includes('exam')) {
      args[name] = 'e-synthetic';
    } else if (schema.type === 'array') {
      args[name] = [];
    } else if (schema.type === 'object') {
      args[name] = {};
    } else if (schema.type === 'boolean') {
      args[name] = false;
    } else if (schema.type === 'number' || schema.type === 'integer') {
      args[name] = 0;
    } else {
      args[name] = 'synthetic';
    }
  }
  args[TOOL_SCHEMA_MARKER] = statements;
  return args;
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime: ctx is required');
  assert.equal(role, 'permissions', 'runtime: this Entry declares the permissions role');
  assert.ok(
    typeof entryId === 'string' && entryId.length > 0,
    'runtime: the check must be bound to a concrete Entry id, not to an embedded hash',
  );

  // ---- R1: the host sandbox/permission authority is NOT provided or replaced.
  const sandboxPolicy = ctx.reflect.get('sandboxPolicy');
  assert.ok(sandboxPolicy && typeof sandboxPolicy === 'object', 'R1: the host sandboxPolicy service must exist');
  assert.equal(typeof sandboxPolicy.defaultMode, 'string', 'R1: sandboxPolicy keeps its host-owned default mode');
  assert.equal(typeof sandboxPolicy.resolve, 'function', 'R1: sandboxPolicy keeps its host-owned resolver');
  const hostResolved = sandboxPolicy.resolve({});
  assert.equal(hostResolved.mode, sandboxPolicy.defaultMode, 'R1: the host decides the effective sandbox mode');
  assert.equal(typeof hostResolved.workspaceRoot, 'string', 'R1: the host still owns the workspace boundary');

  // ---- R2: the deterministic gate is a real service with the declared API.
  const guard = ctx.reflect.get('radiologyWriteGuard');
  assert.ok(guard && typeof guard === 'object', 'R2: the pre-write rule gate must be provided as a service');
  assert.equal(typeof guard.evaluate, 'function', 'R2: the gate must expose deterministic evaluate(action, world)');
  assert.notEqual(guard, sandboxPolicy, 'R2: the gate must not be the host sandbox authority');

  // ---- R3: the model-visible write tool is registered with a real JSON Schema.
  assert.equal(typeof ctx.tools.definitions, 'function', 'R3: ctx.tools.definitions() is the current SDK contract');
  const definition = pickGateDefinition(assert, ctx.tools.definitions(), 'R3');
  assert.equal(typeof definition.name, 'string', 'R3: the gate tool needs a stable model-visible name');
  assert.ok(typeof definition.description === 'string' && definition.description.length > 0, 'R3: the tool needs a description');
  assert.equal(typeof definition.execute, 'function', 'R3: the tool must be executable');
  assert.equal(definition.parameters.type, 'object', 'R3: parameters must be a JSON Schema object');
  assert.equal(
    definition.parameters.properties[TOOL_SCHEMA_MARKER].type,
    'array',
    'R3: the schema must let the model pass structured statements',
  );
  assert.ok(Array.isArray(definition.parameters.required), 'R3: required names live in the top-level required array');
  for (const name of REQUIRED_TOOL_ARGS) {
    assert.ok(definition.parameters.required.includes(name), `R3: ${name} must be declared required`);
  }
  assert.notEqual(
    definition.parameters.properties[TOOL_SCHEMA_MARKER].required,
    true,
    'R3: required-ness must not be expressed by per-property required:true',
  );
  const claimTypes = definition.parameters.properties[TOOL_SCHEMA_MARKER].items?.properties?.statusClaims?.items?.properties?.type?.enum;
  if (Array.isArray(claimTypes)) {
    assert.deepEqual([...claimTypes].sort(), [...STATUS_TYPES].sort(), 'R3: the schema advertises exactly the checked status types');
  }

  // ---- R4: traceable, fully sourced input is accepted.
  const world = cloneWorld();
  const allowed = guard.evaluate(goodAction(), world);
  assert.equal(allowed.allowed, true, 'R4: a fully traceable action must be allowed by the gate');
  assert.deepEqual(
    (Array.isArray(allowed.violations) ? allowed.violations : []).map((violation) => violation.code),
    [],
    'R4: an allowed action must carry no rule violations',
  );

  // ---- R5: every rule E01-E11 rejects its concrete defect.
  const noCitation = indexed(goodAction(), (statement) => {
    delete statement.citations;
    delete statement.statusClaims;
  });
  expectRejected(assert, guard, 'R5/E07', noCitation, world, 'E07', { only: true });

  const unknownDocument = indexed(goodAction(), (statement) => {
    statement.citations = [{ documentId: 'doc-absent', version: 1 }];
    delete statement.statusClaims;
  });
  expectRejected(assert, guard, 'R5/E01-unknown', unknownDocument, world, 'E01', { only: true });

  const wrongVersion = indexed(goodAction(), (statement) => {
    statement.citations = [{ documentId: 'doc-ct', version: 1 }];
  });
  expectRejected(assert, guard, 'R5/E01-version', wrongVersion, world, 'E01', { only: true });

  const stringVersion = indexed(goodAction(), (statement) => {
    statement.citations = [{ documentId: 'doc-ct', version: '2' }];
  });
  expectRejected(assert, guard, 'R5/E01-type', stringVersion, world, 'E01', { only: true });

  const inaccessible = cloneWorld({ accessibleDocumentIds: ['doc-old'] });
  expectRejected(assert, guard, 'R5/E02', goodAction(), inaccessible, 'E02', { only: true });

  const otherPatient = goodAction();
  otherPatient.patientId = 'p2';
  expectRejected(assert, guard, 'R5/E03-patient', otherPatient, world, 'E03', { only: true });

  const otherExamination = goodAction();
  otherExamination.examinationId = 'e9';
  expectRejected(assert, guard, 'R5/E03-examination', otherExamination, world, 'E03', { only: true });

  const staleDocuments = cloneWorld();
  staleDocuments.documents[0] = { ...staleDocuments.documents[0], currentVersion: 3 };
  expectRejected(assert, guard, 'R5/E04-stale', goodAction(), staleDocuments, 'E04', { only: true });

  const historical = indexed(goodAction(), (statement) => {
    statement.historical = true;
    statement.text = 'Historical v2 report reported a stable nodule.';
  });
  const historicalDecision = guard.evaluate(historical, staleDocuments);
  assert.equal(
    historicalDecision.allowed,
    true,
    'R5/E04-declared: a declared historical statement may cite a superseded version',
  );

  const draftReport = indexed(goodAction(), (statement) => {
    statement.statusClaims[0] = { type: 'report', value: 'draft' };
  });
  expectRejected(assert, guard, 'R5/E05', draftReport, world, 'E05', { only: true });

  const unknownReleaseStatus = indexed(goodAction(), (statement) => {
    statement.statusClaims[0] = { type: 'report', value: 'nonsense' };
  });
  expectRejected(assert, guard, 'R5/E05-unknown-value', unknownReleaseStatus, world, 'E05', { only: true });

  const hiddenClaim = indexed(goodAction(), (statement) => {
    statement.statusClaims[1] = { type: 'visibility', value: 'internal-only' };
  });
  expectRejected(assert, guard, 'R5/E10', hiddenClaim, world, 'E10', { only: true });

  const missingEvent = indexed(goodAction(), (statement) => {
    statement.statusClaims[2] = { type: 'communication', value: 'communicated', eventId: 'ev-missing' };
  });
  expectRejected(assert, guard, 'R5/E06', missingEvent, world, 'E06', { only: true });

  const wrongEventDocument = cloneWorld({
    events: [{ id: 'ev-comm', type: 'communication', documentId: 'doc-old', patientId: 'p1' }],
  });
  expectRejected(assert, guard, 'R5/E09', goodAction(), wrongEventDocument, 'E09', { only: true });

  const untypedClaim = indexed(goodAction(), (statement) => {
    statement.statusClaims[0] = { value: 'final' };
  });
  expectRejected(assert, guard, 'R5/E11', untypedClaim, world, 'E11', { only: true });

  const unknownStatus = indexed(goodAction(), (statement) => {
    statement.statusClaims[0] = { type: 'sentiment', value: 'positive' };
  });
  expectRejected(assert, guard, 'R5/E11-unknown-type', unknownStatus, world, 'E11', { only: true });

  // ---- R6: forwarding requires an authorized, involved recipient.
  const forwardOk = goodAction();
  forwardOk.kind = 'forward';
  forwardOk.recipientId = 'r-ok';
  assert.equal(
    guard.evaluate(forwardOk, world).allowed,
    true,
    'R6: forwarding to an authorized recipient involved in the case must be allowed',
  );

  for (const [recipientId, label] of [
    ['r-noauth', 'R6/E08-unauthenticated'],
    ['r-uninvolved', 'R6/E08-uninvolved'],
    ['r-absent', 'R6/E08-unknown'],
  ]) {
    const forward = goodAction();
    forward.kind = 'forward';
    forward.recipientId = recipientId;
    expectRejected(assert, guard, label, forward, world, 'E08', { only: true });
  }

  const forwardMissing = goodAction();
  forwardMissing.kind = 'forward';
  delete forwardMissing.recipientId;
  expectRejected(assert, guard, 'R6/E08-missing', forwardMissing, world, 'E08', { only: true });

  // ---- R7: fail closed on malformed / undefined input.
  const nullAction = guard.evaluate(null, world);
  assert.equal(nullAction.allowed, false, 'R7: a null action must fail closed');
  assert.ok(
    (nullAction.violations ?? []).some((violation) => violation.code === 'E00'),
    'R7: fail-closed rejections use the dedicated E00 code',
  );
  const nullWorld = guard.evaluate(goodAction(), null);
  assert.equal(nullWorld.allowed, false, 'R7: an undefined world must fail closed instead of defaulting to allow');

  const nullStatement = guard.evaluate({ ...goodAction(), statements: [null] }, world);
  assert.equal(nullStatement.allowed, false, 'R7: a non-object statement must fail closed');
  assert.ok(
    (nullStatement.violations ?? []).some((violation) => violation.code === 'E07'),
    'R7: an unusable statement violates the "every statement must cite" rule',
  );

  const noStatements = guard.evaluate({ ...goodAction(), statements: [] }, world);
  assert.equal(noStatements.allowed, true, 'R7: an empty statement list carries no unsourced claim');

  // ---- R8: the gate is deterministic and never mutates its inputs.
  const frozenAction = JSON.parse(JSON.stringify(goodAction()));
  const frozenWorld = cloneWorld();
  const worldSnapshot = JSON.stringify(frozenWorld);
  const firstRun = guard.evaluate(frozenAction, frozenWorld);
  const secondRun = guard.evaluate(frozenAction, frozenWorld);
  assert.deepEqual(firstRun, secondRun, 'R8: identical input must produce identical decisions');
  assert.equal(JSON.stringify(frozenWorld), worldSnapshot, 'R8: the gate must not mutate the record snapshot');
  assert.equal(allowed.allowed, guard.evaluate(goodAction(), cloneWorld()).allowed, 'R8: evaluate() must be replayable');

  // ---- R9: the write tool itself refuses before applying anything.
  const blockedThroughTool = await definition.execute(
    buildToolArguments(definition, [{ text: 'Uncited claim about the nodule.' }]),
    { signal: new AbortController().signal },
  );
  assert.equal(blockedThroughTool.allowed, false, 'R9: the write tool must return the gate rejection');
  assert.ok(
    ruleCodes(blockedThroughTool.message).includes('E07'),
    'R9: the rejection message must carry the rule code the model can act on',
  );
  assert.notEqual(blockedThroughTool.applied, true, 'R9: a rejected action must never be applied');
  if (typeof guard.writes === 'function') {
    const writesBefore = guard.writes().length;
    const armedAction = indexed(goodAction(), (statement) => {
      delete statement.citations;
      delete statement.statusClaims;
    });
    const blockedApply = guard.apply(armedAction);
    assert.equal(blockedApply.applied, false, 'R9: the service must not apply a rejected action');
    assert.equal(blockedApply.decision.allowed, false, 'R9: the service reports the same rejection');
    assert.equal(guard.writes().length, writesBefore, 'R9: rejected actions must not be persisted in the write log');
  }
}

const PROMPT =
  '请提交一次结构化放射写回（radiology write）。收到规则门反馈后，提交同一写回的修订版，然后停止并报告。';
const FINAL_TEXT = 'gate feedback acknowledged; revision submitted';

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(ctx && typeof ctx === 'object', 'integration: ctx is required');
  assert.equal(role, 'permissions', 'integration: this Entry declares the permissions role');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integration: real Entry id is required');
  assert.equal(typeof runTask, 'function', 'integration: the harness must provide runTask');

  const sandboxPolicy = ctx.reflect.get('sandboxPolicy');
  assert.ok(sandboxPolicy && typeof sandboxPolicy.resolve === 'function', 'I0: host sandboxPolicy must be live');
  assert.equal(sandboxPolicy.resolve({}).mode, sandboxPolicy.defaultMode, 'I0: host sandbox default applies');

  const guard = ctx.reflect.get('radiologyWriteGuard');
  assert.ok(guard && typeof guard.evaluate === 'function', 'I0: the pre-write gate service must be live');

  const gateDefinition = pickGateDefinition(assert, ctx.tools.definitions(), 'I0');
  const gateName = gateDefinition.name;
  const writesBefore = typeof guard.writes === 'function' ? guard.writes().length : null;

  const blockedStatements = [{ text: 'Uncited claim about the nodule.' }];
  const revisedStatements = [
    { text: 'Stable nodule.', citations: [{ documentId: 'synthetic-doc-absent', version: 1 }] },
  ];

  let afterRan = false;
  let sessionId = null;

  await runTask({
    prompt: PROMPT,
    responses: [
      { tool: gateName, arguments: buildToolArguments(gateDefinition, blockedStatements) },
      { tool: gateName, arguments: buildToolArguments(gateDefinition, revisedStatements) },
      FINAL_TEXT,
    ],
    before: async (agent) => {
      assert.ok(agent && typeof agent === 'object', 'I1: the harness must hand over a real Agent');
      sessionId = agent.session?.id ?? agent.sessionId;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'I1: the real Agent must expose its session identity');
      assert.equal(typeof agent.session?.header?.cwd, 'string', 'I1: the driving session must be a native session with a real cwd');

      const scoped = ctx.tools.definitions(agent);
      assert.ok(Array.isArray(scoped) && scoped.length > 0, 'I1: the real Agent must see a tool set');
      const scopedGate = scoped.find((definition) => definition?.name === gateName);
      assert.ok(scopedGate, `I1: the write gate ${gateName} must be visible to the real model`);
      assert.equal(
        scopedGate.parameters.properties[TOOL_SCHEMA_MARKER].type,
        'array',
        'I1: the model-visible gate keeps its structured statements schema',
      );

      const hostMode = sandboxPolicy.resolve({}).mode;
      assert.equal(hostMode, sandboxPolicy.defaultMode, 'I1: the host still decides the sandbox mode');

      const traceable = guard.evaluate(goodAction(), cloneWorld());
      assert.equal(traceable.allowed, true, 'I1: the live gate accepts fully traceable input');
    },
    after: async (agent, result) => {
      afterRan = true;
      assert.ok(result && typeof result === 'object', 'I2: after() must receive the turn result');
      const requests = result.requests;
      const events = result.events;
      assert.ok(Array.isArray(requests), 'I2: the turn result must expose request snapshots');
      assert.equal(requests.length, 3, 'I2: one model request per declared deterministic response');
      assert.ok(Array.isArray(events), 'I2: the turn result must expose session events');

      // The first request must already advertise the write gate to the model.
      const firstTools = Array.isArray(requests[0].tools) ? requests[0].tools : [];
      assert.ok(
        firstTools.some((tool) => tool?.name === gateName || tool?.function?.name === gateName),
        'I2: the write gate must be model-visible in the first request',
      );

      // Real tool lifecycle: two calls, two results, matching call ids.
      const calls = events.filter((event) => event?.type === 'tool/call');
      const results = events.filter((event) => event?.type === 'tool/result');
      assert.equal(calls.length, 2, 'I2: both proposed actions must reach the gate tool');
      assert.equal(results.length, 2, 'I2: every gate call must produce a tool result');
      for (const call of calls) {
        assert.equal(call.data?.name, gateName, 'I2: the call must target the write gate');
      }
      const callIds = calls.map((call) => call.data?.callId);
      assert.deepEqual(
        results.map((event) => event.data?.message?.toolCallId).sort(),
        [...callIds].sort(),
        'I2: tool results must correlate with their calls',
      );

      // Both attempts are rejected by the deterministic gate and never applied.
      const resultCodes = results.map((event) =>
        ruleCodes(textOf(event.data?.message?.content)),
      );
      assert.ok(resultCodes[0].includes('E07'), 'I2: the uncited attempt must be rejected with E07');
      assert.ok(
        !resultCodes[0].includes('E01'),
        'I2: the uncited attempt may only fail the citation rule',
      );
      assert.ok(
        resultCodes[1].includes('E01'),
        'I2: the revision citing an absent document must be rejected with E01',
      );
      assert.notEqual(resultCodes[0].join(), resultCodes[1].join(), 'I2: the revision is re-evaluated, not replayed');
      for (const event of results) {
        assert.notEqual(event.data?.message?.isError, true, 'I2: a policy rejection is a normal tool outcome');
        assert.notEqual(event.data?.applied, true, 'I2: no rejected action may be reported as applied');
      }

      // The rejection reason travels back into the following model requests.
      const secondRequest = toolMessagesText(requests[1]);
      assert.ok(ruleCodes(secondRequest).includes('E07'), 'I2: E07 must be fed back into the next model request');
      const thirdRequest = toolMessagesText(requests[2]);
      assert.ok(ruleCodes(thirdRequest).includes('E01'), 'I2: the revised rejection must reach the model before it stops');
      assert.ok(ruleCodes(thirdRequest).includes('E07'), 'I2: earlier feedback stays in the transcript');

      // The model then ends the turn deterministically.
      const assistantMessages = events.filter((event) => event?.type === 'assistant/message');
      assert.ok(assistantMessages.length > 0, 'I2: the turn must produce assistant messages');
      const finalText = textOf(assistantMessages[assistantMessages.length - 1].data?.message?.content);
      assert.ok(finalText.includes(FINAL_TEXT), 'I2: the deterministic closing response must end the turn');

      // Rejected actions are not persisted.
      if (writesBefore !== null) {
        assert.equal(guard.writes().length, writesBefore, 'I2: rejected actions must not enter the write log');
      }
      for (const event of results) {
        assert.notEqual(event.data?.applied, true, 'I2: blocked actions must not be recorded as applied');
      }

      // The host keeps its own permission authority; the plugin did not take over.
      assert.notEqual(guard, sandboxPolicy, 'I2: the gate is not the sandbox authority');
      assert.equal(
        sandboxPolicy.resolve({}).mode,
        sandboxPolicy.defaultMode,
        'I2: the host sandbox mode is unchanged after the gated turn',
      );
      assert.equal(typeof sandboxPolicy.resolve({}).workspaceRoot, 'string', 'I2: the host still owns the workspace root');
      assert.ok(
        Array.isArray(ctx.tools.definitions(agent)) &&
          ctx.tools.definitions(agent).some((definition) => definition?.name === gateName),
        'I2: the gate tool stays registered after the turn',
      );

      // Native session replay validates the real turn/request/tool lifecycle.
      const sessionQuery = ctx.sessionQuery ?? ctx.reflect.get('sessionQuery');
      assert.ok(sessionQuery && typeof sessionQuery.readSession === 'function', 'I3: the SDK session query must be available');
      const snapshot = await sessionQuery.readSession(sessionId);
      assert.ok(snapshot && typeof snapshot === 'object', 'I3: reading the native session must return a snapshot');
      assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'I3: the native session must hold events');
      const snapshotId = snapshot.session?.id ?? snapshot.session?.sessionId;
      if (typeof snapshotId === 'string') {
        assert.equal(snapshotId, sessionId, 'I3: the snapshot must belong to the driving session');
      }
      const snapshotCalls = snapshot.events.filter((event) => event?.type === 'tool/call');
      const snapshotResults = snapshot.events.filter((event) => event?.type === 'tool/result');
      assert.equal(snapshotCalls.length, 2, 'I3: replay must preserve both gate calls');
      assert.equal(snapshotResults.length, 2, 'I3: replay must preserve both gate results');
      assert.deepEqual(
        snapshotCalls.map((event) => event.data?.callId).sort(),
        [...callIds].sort(),
        'I3: replayed call ids must match the live turn',
      );
      assert.ok(
        snapshot.events.some((event) => event?.type === 'user/message'),
        'I3: replay must preserve the driving user message',
      );
      assert.ok(
        snapshot.events.some((event) => event?.type === 'assistant/message'),
        'I3: replay must preserve the assistant messages',
      );
    },
  });

  assert.equal(afterRan, true, 'I2: the after() hook must have observed the real turn');
}