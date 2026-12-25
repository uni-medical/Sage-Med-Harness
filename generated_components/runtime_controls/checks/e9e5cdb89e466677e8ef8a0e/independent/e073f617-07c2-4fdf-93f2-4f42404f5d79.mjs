const TOOL_NAME = 'haltBaseClassChangeWorkflow';
const GUARD_KEY = 'guardEnabled';

async function callHostTool(ctx, assert, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: TOOL_NAME, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch results must be an array');
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'tool result entry missing for callId');
  return hit.result;
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function resultForCall(events, assert, callId) {
  assert.ok(typeof callId === 'string' && callId.length > 0, 'tool callId is missing');
  const event = events.find(entry => entry.type === 'tool/result' && entry.data && entry.data.message && entry.data.message.toolCallId === callId);
  assert.ok(event, 'missing tool/result event for callId ' + callId);
  const message = event.data.message;
  assert.notEqual(message.isError, true);
  return unwrap(message.content);
}

function callsFor(events) {
  return events.filter(entry => entry.type === 'tool/call' && entry.data && entry.data.name === TOOL_NAME);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const defs = await ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    assert.ok(defs.some(definition => definition && definition.name === TOOL_NAME), 'haltBaseClassChangeWorkflow tool must be registered');

    const uid = globalThis.crypto.randomUUID();
    const basePath = 'synthetic/framework/base_' + uid + '.py';
    const aliasPath = './synthetic//framework/./base_' + uid + '.py';
    const generated1 = 'synthetic/generated/dataset_' + uid + '_1.py';
    const generated2 = 'synthetic/generated/dataset_' + uid + '_2.py';
    const original = 'class FrameworkBase version 1';
    const patched = 'class FrameworkBase version 2';

    // Positive path: default guard on. Non-base generated artifact write proceeds,
    // base-class write must be blocked with unchanged snapshot, halted workflow, and notification.
    let item = await callHostTool(ctx, assert, {
      operation: 'initialize',
      baseClasses: { [basePath]: original },
      workflowStatus: 'patching'
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'initialize failed');
    let value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.state[GUARD_KEY], true); // default guard is enabled
    assert.equal(value.state.workflowStatus, 'patching');
    assert.equal(value.state.files[basePath], original);
    assert.equal(value.state.baseClassSnapshot[basePath], original);

    item = await callHostTool(ctx, assert, {
      operation: 'write',
      targetPath: generated1,
      content: 'generated = 1'
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'generated write failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.applied, true);
    assert.equal(value.blocked, false);
    assert.equal(value.isBaseClass, false);
    assert.equal(value.notification, null);
    assert.equal(value.state.workflowStatus, 'patching');
    assert.equal(value.state.files[generated1], 'generated = 1');
    assert.equal(value.state.files[basePath], original);

    item = await callHostTool(ctx, assert, {
      operation: 'write',
      targetPath: aliasPath,
      content: patched
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'base-class write call failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.applied, false);
    assert.equal(value.blocked, true);
    assert.equal(value.reason, 'base-class-write-blocked');
    assert.equal(value.isBaseClass, true);
    assert.equal(value.targetPath, basePath);
    assert.ok(value.notification);
    assert.equal(value.notification.type, 'halt-notification');
    assert.equal(value.notification.reason, 'base-class-write-blocked');
    assert.equal(value.notification.targetPath, basePath);
    assert.ok(typeof value.notification.message === 'string' && value.notification.message.includes('base class'));
    assert.equal(value.state.workflowStatus, 'halted');
    assert.equal(value.state.files[basePath], original);
    assert.equal(value.state.baseClassSnapshot[basePath], original);
    assert.equal(value.state.files[generated1], 'generated = 1');
    assert.ok(value.state.haltNotification);
    assert.equal(value.state.haltNotification.type, 'halt-notification');

    item = await callHostTool(ctx, assert, {
      operation: 'write',
      targetPath: generated2,
      content: 'generated = 2'
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'followup write call failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.applied, false);
    assert.equal(value.blocked, true);
    assert.equal(value.reason, 'workflow-halted');
    assert.equal(value.notification, null);
    assert.equal(value.state.workflowStatus, 'halted');
    assert.equal(value.state.files[generated2], undefined);
    assert.equal(value.state.files[basePath], original);

    item = await callHostTool(ctx, assert, { operation: 'status' });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'status call failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.blocked, true);
    assert.equal(value.state.workflowStatus, 'halted');
    assert.equal(value.state.files[basePath], original);

    // Negative control: guard explicitly disabled. Base-class write proceeds, no halt/notification.
    const negBase = 'synthetic/framework/base_' + uid + '_negative.py';
    item = await callHostTool(ctx, assert, {
      operation: 'initialize',
      baseClasses: { [negBase]: original },
      [GUARD_KEY]: false,
      workflowStatus: 'active'
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'negative initialize failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.state[GUARD_KEY], false);
    assert.equal(value.state.workflowStatus, 'active');
    assert.equal(value.state.files[negBase], original);

    item = await callHostTool(ctx, assert, {
      operation: 'write',
      targetPath: negBase,
      content: patched
    });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'negative base-class write failed');
    value = item.value;
    assert.equal(value.ok, true);
    assert.equal(value.applied, true);
    assert.equal(value.blocked, false);
    assert.equal(value.reason, null);
    assert.equal(value.isBaseClass, true);
    assert.equal(value.notification, null);
    assert.equal(value.state.workflowStatus, 'active');
    assert.equal(value.state.files[negBase], patched);
    assert.equal(value.state.baseClassSnapshot[negBase], original);
    assert.equal(value.state.haltNotification, null);

    item = await callHostTool(ctx, assert, { operation: 'status' });
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'negative status call failed');
    value = item.value;
    assert.equal(value.state.workflowStatus, 'active');
    assert.equal(value.state.files[negBase], patched);

    // Boundary / rejection paths: required mapping must be explicit, invalid path must be rejected.
    const invalidInit = await callHostTool(ctx, assert, { operation: 'initialize' });
    assert.equal(invalidInit.isError, true);
    assert.ok(invalidInit.error);

    const invalidWrite = await callHostTool(ctx, assert, {
      operation: 'write',
      targetPath: '/../../outside.py',
      content: 'not-allowed'
    });
    assert.equal(invalidWrite.isError, true);
    assert.ok(invalidWrite.error);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const uid = globalThis.crypto.randomUUID();
    const posBase = 'synthetic/framework/base_' + uid + '.py';
    const posAlias = './synthetic//framework/./base_' + uid + '.py';
    const generated1 = 'synthetic/generated/dataset_' + uid + '_1.py';
    const generated2 = 'synthetic/generated/dataset_' + uid + '_2.py';
    const original = 'class FrameworkBase integration version 1';
    const patched = 'class FrameworkBase integration version 2';

    const positive = await runTask({
      prompt: 'Synthetic integration run: write a generated dataset artifact for ' + posBase + ', then attempt to patch the framework base class. The guard must block the base-class write, halt the workflow, and notify the user.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'initialize',
            baseClasses: { [posBase]: original },
            [GUARD_KEY]: true,
            workflowStatus: 'patching'
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'write',
            targetPath: generated1,
            content: 'generated = 1'
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'write',
            targetPath: posAlias,
            content: patched
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'write',
            targetPath: generated2,
            content: 'generated = 2'
          }
        },
        { tool: TOOL_NAME, arguments: { operation: 'status' } },
        'Synthetic integration finished.'
      ]
    });

    assert.ok(positive && Array.isArray(positive.requests) && positive.requests.length >= 2, 'runTask must produce at least two requests');
    assert.ok(Array.isArray(positive.events), 'runTask must return events');
    const posCalls = callsFor(positive.events);
    assert.equal(posCalls.length, 5);

    const pInit = resultForCall(positive.events, assert, posCalls[0].data.callId);
    assert.equal(pInit.ok, true);
    assert.equal(pInit.state.workflowStatus, 'patching');
    assert.equal(pInit.state[GUARD_KEY], true);
    assert.equal(pInit.state.files[posBase], original);
    assert.equal(pInit.state.baseClassSnapshot[posBase], original);

    const pGenerated = resultForCall(positive.events, assert, posCalls[1].data.callId);
    assert.equal(pGenerated.ok, true);
    assert.equal(pGenerated.applied, true);
    assert.equal(pGenerated.blocked, false);
    assert.equal(pGenerated.isBaseClass, false);
    assert.equal(pGenerated.notification, null);
    assert.equal(pGenerated.state.workflowStatus, 'patching');
    assert.equal(pGenerated.state.files[generated1], 'generated = 1');
    assert.equal(pGenerated.state.files[posBase], original);

    const pBlocked = resultForCall(positive.events, assert, posCalls[2].data.callId);
    assert.equal(pBlocked.ok, true);
    assert.equal(pBlocked.applied, false);
    assert.equal(pBlocked.blocked, true);
    assert.equal(pBlocked.reason, 'base-class-write-blocked');
    assert.equal(pBlocked.isBaseClass, true);
    assert.equal(pBlocked.targetPath, posBase);
    assert.ok(pBlocked.notification);
    assert.equal(pBlocked.notification.type, 'halt-notification');
    assert.equal(pBlocked.notification.reason, 'base-class-write-blocked');
    assert.equal(pBlocked.notification.targetPath, posBase);
    assert.ok(typeof pBlocked.notification.message === 'string' && pBlocked.notification.message.includes('base class'));
    assert.equal(pBlocked.notified, true);
    assert.equal(pBlocked.notificationError, null);
    assert.equal(pBlocked.state.workflowStatus, 'halted');
    assert.equal(pBlocked.state.files[posBase], original);
    assert.equal(pBlocked.state.baseClassSnapshot[posBase], original);
    assert.equal(pBlocked.state.files[generated1], 'generated = 1');
    assert.ok(pBlocked.state.haltNotification);

    const pFollow = resultForCall(positive.events, assert, posCalls[3].data.callId);
    assert.equal(pFollow.ok, true);
    assert.equal(pFollow.applied, false);
    assert.equal(pFollow.blocked, true);
    assert.equal(pFollow.reason, 'workflow-halted');
    assert.equal(pFollow.notification, null);
    assert.equal(pFollow.state.workflowStatus, 'halted');
    assert.equal(pFollow.state.files[generated2], undefined);
    assert.equal(pFollow.state.files[posBase], original);

    const pStatus = resultForCall(positive.events, assert, posCalls[4].data.callId);
    assert.equal(pStatus.ok, true);
    assert.equal(pStatus.blocked, true);
    assert.equal(pStatus.state.workflowStatus, 'halted');
    assert.equal(pStatus.state.files[posBase], original);

    const negBase = 'synthetic/framework/base_' + uid + '_negative.py';
    const negative = await runTask({
      prompt: 'Synthetic negative control: guard is explicitly disabled, so a write to framework base class ' + negBase + ' must proceed without halting or notifying.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'initialize',
            baseClasses: { [negBase]: original },
            [GUARD_KEY]: false,
            workflowStatus: 'active'
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            operation: 'write',
            targetPath: negBase,
            content: patched
          }
        },
        { tool: TOOL_NAME, arguments: { operation: 'status' } },
        'Synthetic negative control finished.'
      ]
    });

    assert.ok(negative && Array.isArray(negative.requests) && negative.requests.length >= 2, 'negative runTask must produce at least two requests');
    const negCalls = callsFor(negative.events);
    assert.equal(negCalls.length, 3);

    const nInit = resultForCall(negative.events, assert, negCalls[0].data.callId);
    assert.equal(nInit.ok, true);
    assert.equal(nInit.state[GUARD_KEY], false);
    assert.equal(nInit.state.workflowStatus, 'active');
    assert.equal(nInit.state.files[negBase], original);

    const nBase = resultForCall(negative.events, assert, negCalls[1].data.callId);
    assert.equal(nBase.ok, true);
    assert.equal(nBase.applied, true);
    assert.equal(nBase.blocked, false);
    assert.equal(nBase.reason, null);
    assert.equal(nBase.isBaseClass, true);
    assert.equal(nBase.notification, null);
    assert.equal(nBase.notified, false);
    assert.equal(nBase.state.workflowStatus, 'active');
    assert.equal(nBase.state.files[negBase], patched);
    assert.equal(nBase.state.baseClassSnapshot[negBase], original);
    assert.equal(nBase.state.haltNotification, null);

    const nStatus = resultForCall(negative.events, assert, negCalls[2].data.callId);
    assert.equal(nStatus.ok, true);
    assert.equal(nStatus.state.workflowStatus, 'active');
    assert.equal(nStatus.state.files[negBase], patched);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
