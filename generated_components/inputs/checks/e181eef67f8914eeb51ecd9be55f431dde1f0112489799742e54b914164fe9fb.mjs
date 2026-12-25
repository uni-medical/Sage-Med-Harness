function hasNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function resultText(item) {
  if (item === null || item === undefined) return '';
  if (item.isError) {
    const error = item.error;
    const message = error && typeof error.message === 'string' ? error.message : JSON.stringify(error);
    return message === null || message === undefined ? '' : String(message);
  }
  return JSON.stringify(item.value === undefined ? item : item.value);
}

async function invokeTool(ctx, assert, toolName, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool execution batch must include results');
  const hit = batch.results.find(entry => entry.callId === callId);
  assert.ok(hit, 'missing tool result for call ' + callId);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medPermissionsGate');
  assert.ok(service, 'medPermissionsGate service is not registered');
  assert.equal(typeof service.authorize, 'function', 'medPermissionsGate.authorize is unavailable');
  assert.equal(typeof service.configurePolicy, 'function', 'medPermissionsGate.configurePolicy is unavailable');
  assert.equal(typeof service.getPolicy, 'function', 'medPermissionsGate.getPolicy is unavailable');
  assert.equal(typeof ctx.tools.register, 'function', 'ctx.tools.register is unavailable');

  const previous = service.getPolicy();
  const suffix = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const allowRole = 'role-allow-' + suffix;
  const noPermRole = 'role-none-' + suffix;
  const wildRole = 'role-wild-' + suffix;
  const allowOperator = 'allow-' + suffix;
  const noPermOperator = 'noperm-' + suffix;
  const wildOperator = 'wild-' + suffix;
  const unregisteredOperator = 'unknown-' + suffix;
  const explicitGuestOperator = 'guest-' + suffix;
  const toolName = 'med-permissions-probe-' + suffix;
  const secondToolName = 'med-permissions-probe2-' + suffix;

  const syntheticPolicy = {
    operatorRoles: {
      [allowOperator]: allowRole,
      [noPermOperator]: noPermRole,
      [wildOperator]: wildRole,
      [explicitGuestOperator]: 'guest'
    },
    roles: {
      [allowRole]: [toolName, 'study.read'],
      [noPermRole]: ['study.list'],
      [wildRole]: ['*'],
      guest: ['*', 'study.read']
    }
  };

  let disposeProbe;
  let disposeSecond;
  let executed = 0;
  let executedSecond = 0;

  try {
    service.configurePolicy(syntheticPolicy);

    // Registered operator whose role lists the operation => allowed.
    const allowed = service.authorize({ operator: allowOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(allowed.allowed, true, 'registered operator with operation permission must be allowed');
    assert.ok(hasNonEmptyText(allowed.reason), 'allowed decision must include a reason');

    // Wildcard permission in the role grants an unlisted operation.
    const wildcardAllowed = service.authorize({ operator: wildOperator, operation: 'study.delete', context: { trace: suffix } });
    assert.equal(wildcardAllowed.allowed, true, 'wildcard role permission must allow any operation');

    // Registered role that does not list the operation => denied.
    const deniedByRole = service.authorize({ operator: noPermOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(deniedByRole.allowed, false, 'registered operator lacking operation permission must be denied');
    assert.ok(hasNonEmptyText(deniedByRole.reason), 'denied decision must include a reason');

    // Unregistered operator defaults to guest with an empty permission list.
    const unregistered = service.authorize({ operator: unregisteredOperator, operation: 'study.list', context: { trace: suffix } });
    assert.equal(unregistered.allowed, false, 'unregistered operator must default to guest and be denied');
    assert.ok(hasNonEmptyText(unregistered.reason), 'guest denial must include a reason');

    // Guest must stay empty even if a policy declares guest permissions.
    const explicitGuest = service.authorize({ operator: explicitGuestOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(explicitGuest.allowed, false, 'guest must always have an empty permission list');

    const missingOperator = service.authorize({ operation: 'study.read' });
    assert.equal(missingOperator.allowed, false, 'missing operator must be denied');
    const missingOperation = service.authorize({ operator: allowOperator });
    assert.equal(missingOperation.allowed, false, 'missing operation must be denied');

    let malformedRejected = false;
    try {
      service.configurePolicy({ operatorRoles: {}, roles: { [allowRole]: 'not-an-array' } });
    } catch (error) {
      malformedRejected = true;
    }
    assert.ok(malformedRejected || service.getPolicy() === null, 'malformed policy configuration must be rejected');
    const afterMalformed = service.authorize({ operator: allowOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(afterMalformed.allowed, false, 'malformed policy configuration must fail closed');
    assert.ok(hasNonEmptyText(afterMalformed.reason), 'fail-closed decision must include a reason');

    service.configurePolicy(syntheticPolicy);
    const loadedPolicy = service.getPolicy();
    assert.ok(loadedPolicy !== null && typeof loadedPolicy === 'object', 'configured policy must be retrievable');
    assert.equal(loadedPolicy.operatorRoles[allowOperator], allowRole, 'configured operator role mapping must be stored');
    assert.ok(Array.isArray(loadedPolicy.roles[allowRole]) && loadedPolicy.roles[allowRole].includes(toolName), 'configured role permissions must include the probe operation');

    disposeProbe = await ctx.tools.register({
      name: toolName,
      description: 'Temporary probe tool for medPermissionsGate runtime verification',
      parameters: { type: 'object', properties: { operator: { type: 'string' } }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => {
        executed += 1;
        return { executed: true, operator: args.operator };
      }
    });
    disposeSecond = await ctx.tools.register({
      name: secondToolName,
      description: 'Second temporary probe tool for medPermissionsGate runtime verification',
      parameters: { type: 'object', properties: { operator: { type: 'string' } }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => {
        executedSecond += 1;
        return { executed: true, operator: args.operator };
      }
    });

    const callPrefix = 'call-' + suffix;

    const allowItem = await invokeTool(ctx, assert, toolName, callPrefix + '-allow', { operator: allowOperator });
    assert.equal(allowItem.isError, false, allowItem.error && allowItem.error.message ? allowItem.error.message : 'allowed tool call must execute');
    assert.ok(allowItem.value, 'allowed tool call must return a value');
    assert.equal(allowItem.value.executed, true, 'allowed tool call must execute the probe');
    assert.equal(allowItem.value.operator, allowOperator, 'probe must receive the original operator');
    assert.equal(executed, 1, 'allowed tool call must execute exactly once');

    const guestItem = await invokeTool(ctx, assert, toolName, callPrefix + '-guest', { operator: unregisteredOperator });
    assert.equal(executed, 1, 'denied guest tool call must not execute the probe');
    assert.ok(hasNonEmptyText(resultText(guestItem)), 'denied guest tool call must return a rejection reason');

    const noPermItem = await invokeTool(ctx, assert, toolName, callPrefix + '-noperm', { operator: noPermOperator });
    assert.equal(executed, 1, 'denied non-permitted tool call must not execute the probe');
    assert.ok(hasNonEmptyText(resultText(noPermItem)), 'denied non-permitted tool call must return a rejection reason');

    const missingOperatorItem = await invokeTool(ctx, assert, toolName, callPrefix + '-missing', {});
    assert.equal(executed, 1, 'tool call without operator must not execute the probe');
    assert.ok(hasNonEmptyText(resultText(missingOperatorItem)), 'tool call without operator must return a rejection reason');

    // A spoofed arguments.operation must not bypass the actual tool name check.
    const spoofItem = await invokeTool(ctx, assert, secondToolName, callPrefix + '-spoof', { operator: allowOperator, operation: toolName });
    assert.equal(executedSecond, 0, 'tool guard must use the actual tool name rather than arguments.operation');
    assert.ok(hasNonEmptyText(resultText(spoofItem)), 'unauthorize tool call must return a rejection reason');

    const wildItem = await invokeTool(ctx, assert, secondToolName, callPrefix + '-wild', { operator: wildOperator });
    assert.equal(wildItem.isError, false, wildItem.error && wildItem.error.message ? wildItem.error.message : 'wildcard tool call must execute');
    assert.ok(wildItem.value, 'wildcard tool call must return a value');
    assert.equal(wildItem.value.executed, true, 'wildcard role must allow the second probe tool');
    assert.equal(wildItem.value.operator, wildOperator, 'wildcard probe must receive the original operator');
    assert.equal(executedSecond, 1, 'wildcard tool call must execute the second probe once');

    service.configurePolicy(null);
    assert.equal(service.getPolicy(), null, 'clearing the policy must clear configured gate state');
    const noPolicyItem = await invokeTool(ctx, assert, toolName, callPrefix + '-nopolicy', { operator: allowOperator });
    assert.equal(executed, 1, 'tool call without a configured policy must not execute the probe');
    assert.ok(hasNonEmptyText(resultText(noPolicyItem)), 'tool call without a configured policy must return a rejection reason');
    const noPolicyAuthorize = service.authorize({ operator: allowOperator, operation: toolName, context: { trace: suffix } });
    assert.equal(noPolicyAuthorize.allowed, false, 'authorization without a configured policy must fail closed');
  } finally {
    if (typeof disposeSecond === 'function') disposeSecond();
    if (typeof disposeProbe === 'function') disposeProbe();
    service.configurePolicy(previous === undefined ? null : previous);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medPermissionsGate');
  assert.ok(service, 'medPermissionsGate service is not registered');
  assert.equal(typeof service.authorize, 'function', 'medPermissionsGate.authorize is unavailable');
  assert.equal(typeof service.configurePolicy, 'function', 'medPermissionsGate.configurePolicy is unavailable');
  assert.equal(typeof service.getPolicy, 'function', 'medPermissionsGate.getPolicy is unavailable');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const previous = service.getPolicy();
  const suffix = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const allowOperator = 'integration-allow-' + suffix;
  const denyOperator = 'integration-guest-' + suffix;
  const allowRole = 'integration-role-' + suffix;

  try {
    service.configurePolicy({
      operatorRoles: { [allowOperator]: allowRole },
      roles: { [allowRole]: ['study.read'] }
    });

    const result = await runTask({
      prompt: 'Confirm that the permissions gate remains active for this session.',
      responses: ['Confirmed.']
    });
    assert.ok(result !== null && typeof result === 'object', 'runTask must return a task result object');
    assert.ok(Array.isArray(result.requests), 'runTask result.requests must be an array');
    assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');

    const loadedPolicy = service.getPolicy();
    assert.ok(loadedPolicy !== null && typeof loadedPolicy === 'object', 'configured permissions policy must remain loaded after the real turn');
    assert.equal(loadedPolicy.operatorRoles[allowOperator], allowRole, 'operator role mapping must persist through the real turn');
    assert.ok(Array.isArray(loadedPolicy.roles[allowRole]) && loadedPolicy.roles[allowRole].includes('study.read'), 'role permissions must persist through the real turn');

    const allowed = service.authorize({ operator: allowOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(allowed.allowed, true, 'gate must allow the registered operator with matching operation permission');
    assert.ok(hasNonEmptyText(allowed.reason), 'allowed decision must include a reason');

    const dened = service.authorize({ operator: denyOperator, operation: 'study.read', context: { trace: suffix } });
    assert.equal(dened.allowed, false, 'gate must deny an unregistered guest operator in the real turn context');
    assert.ok(hasNonEmptyText(dened.reason), 'denied decision must include a reason');
  } finally {
    service.configurePolicy(previous === undefined ? null : previous);
  }
}
