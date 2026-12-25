// Independent pure-ESM acceptance checks for role-access-control
const READ_TOOL = 'role-access-control-read';
const SERVICE_NAME = 'roleAccessControl';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function executeToolCall(ctx, callId, toolName, args) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  return hit ? hit.result : null;
}

function assertBlockedResult(assert, item, label, secretValue) {
  assert.ok(item, label + ' must return a tool result item');
  const blocked = item.isError === true ||
    typeof item.value === 'string' ||
    (isPlainObject(item.value) && item.value.allowed === false);
  assert.ok(blocked, label + ' must be rejected');
  if (isPlainObject(item.value)) {
    assert.ok(!('data' in item.value), label + ' must not return data');
  }
  assert.ok(
    !JSON.stringify(item).includes(secretValue),
    label + ' must not expose protected record data'
  );
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

function findToolResultMessage(result, assert, toolName) {
  const call = result.events.find((event) =>
    event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  assert.ok(call && call.data && call.data.callId, 'tool call event must exist for ' + toolName);
  const message = result.events.find((event) =>
    event.type === 'tool/result' &&
    event.data &&
    event.data.message &&
    event.data.message.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool result event must match callId for ' + toolName);
  return message;
}

function assertBlockedMessage(assert, message, label, secretValue) {
  assert.ok(message, label + ' must return a message');
  const payload = unwrap(message.content);
  const blocked = message.isError === true ||
    typeof payload === 'string' ||
    (isPlainObject(payload) && payload.allowed === false);
  assert.ok(blocked, label + ' must be rejected in the real agent turn');
  if (isPlainObject(payload)) {
    assert.ok(!('data' in payload), label + ' must not return data');
  }
  assert.ok(
    !JSON.stringify(message).includes(secretValue),
    label + ' must not expose protected record data in agent context'
  );
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.setPolicy === 'function', 'roleAccessControl service must be available');
  assert.ok(
    typeof service.getPolicy === 'function' &&
    typeof service.clearPolicy === 'function' &&
    typeof service.setData === 'function' &&
    typeof service.deleteData === 'function',
    'roleAccessControl service methods must be available'
  );

  const previousPolicy = service.getPolicy();
  const suffix = globalThis.crypto.randomUUID();
  const roleName = 'log-reviewer-' + suffix;
  const taskName = 'issue-summary-' + suffix;
  const wrongTaskName = 'undeclared-task-' + suffix;
  const recordId = 'role-access-record-' + suffix;
  const logIdValue = 'L-' + suffix;
  const issueCodeValue = 'E-' + suffix;
  const messageValue = 'synthetic message ' + suffix;
  const secretValue = 'hidden-internal-' + suffix;

  const policy = {
    controlledTools: [READ_TOOL],
    roles: {
      [roleName]: {
        tasks: {
          [taskName]: {
            tools: [READ_TOOL],
            necessaryData: ['logId', 'issueCode']
          }
        }
      }
    }
  };

  try {
    service.setPolicy(policy);
    service.setData(recordId, {
      logId: logIdValue,
      issueCode: issueCodeValue,
      message: messageValue,
      internalNotes: secretValue
    });

    const allowedCallId = 'role-access-allowed-' + suffix;
    const allowedItem = await executeToolCall(ctx, allowedCallId, READ_TOOL, {
      role: roleName,
      task: taskName,
      recordId,
      fields: ['logId', 'issueCode']
    });
    assert.ok(allowedItem, 'allowed request must return a tool result item');
    assert.equal(allowedItem.isError, false, allowedItem.error?.message);
    assert.ok(
      isPlainObject(allowedItem.value) && allowedItem.value.allowed === true,
      'authorized role and necessary fields must be allowed'
    );
    assert.equal(allowedItem.value.role, roleName);
    assert.equal(allowedItem.value.task, taskName);
    assert.equal(allowedItem.value.recordId, recordId);
    assert.deepEqual(allowedItem.value.data, {
      logId: logIdValue,
      issueCode: issueCodeValue
    });
    assert.ok(!('internalNotes' in allowedItem.value.data), 'unnecessary internal notes must not be returned');
    assert.ok(!('message' in allowedItem.value.data), 'non-requested data must not be returned');
    assert.ok(
      !JSON.stringify(allowedItem.value).includes(secretValue),
      'allowed response must not contain unrequested secret data'
    );

    const untrustedRoleCallId = 'role-access-untrusted-' + suffix;
    const untrustedRoleItem = await executeToolCall(ctx, untrustedRoleCallId, READ_TOOL, {
      role: 'untrusted-role-' + suffix,
      task: taskName,
      recordId,
      fields: ['logId']
    });
    assertBlockedResult(assert, untrustedRoleItem, 'untrusted role request', secretValue);

    const wrongTaskCallId = 'role-access-wrong-task-' + suffix;
    const wrongTaskItem = await executeToolCall(ctx, wrongTaskCallId, READ_TOOL, {
      role: roleName,
      task: wrongTaskName,
      recordId,
      fields: ['logId']
    });
    assertBlockedResult(assert, wrongTaskItem, 'undeclared task request', secretValue);

    const extraFieldCallId = 'role-access-extra-field-' + suffix;
    const extraFieldItem = await executeToolCall(ctx, extraFieldCallId, READ_TOOL, {
      role: roleName,
      task: taskName,
      recordId,
      fields: ['logId', 'internalNotes']
    });
    assertBlockedResult(assert, extraFieldItem, 'unnecessary data field request', secretValue);
  } finally {
    try { service.deleteData(recordId); } catch (cleanupError) {}
    try {
      if (previousPolicy === null || previousPolicy === undefined) {
        service.clearPolicy();
      } else {
        service.setPolicy(previousPolicy);
      }
    } catch (cleanupError) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.setPolicy === 'function', 'roleAccessControl service must be available');
  assert.ok(
    typeof service.getPolicy === 'function' &&
    typeof service.clearPolicy === 'function' &&
    typeof service.setData === 'function' &&
    typeof service.deleteData === 'function',
    'roleAccessControl service methods must be available'
  );

  const previousPolicy = service.getPolicy();
  const suffix = globalThis.crypto.randomUUID();
  const roleName = 'log-reviewer-' + suffix;
  const taskName = 'issue-summary-' + suffix;
  const recordId = 'role-access-record-' + suffix;
  const logIdValue = 'L-' + suffix;
  const issueCodeValue = 'E-' + suffix;
  const messageValue = 'synthetic message ' + suffix;
  const secretValue = 'hidden-internal-' + suffix;

  const policy = {
    controlledTools: [READ_TOOL],
    roles: {
      [roleName]: {
        tasks: {
          [taskName]: {
            tools: [READ_TOOL],
            necessaryData: ['logId', 'issueCode']
          }
        }
      }
    }
  };

  try {
    service.setPolicy(policy);
    service.setData(recordId, {
      logId: logIdValue,
      issueCode: issueCodeValue,
      message: messageValue,
      internalNotes: secretValue
    });

    const allowedTurn = await runTask({
      prompt: 'Review synthetic log ' + recordId + ' using the permitted issue summary fields.',
      responses: [
        {
          tool: READ_TOOL,
          arguments: {
            role: roleName,
            task: taskName,
            recordId,
            fields: ['logId', 'issueCode']
          }
        },
        'Completed the permitted synthetic log review.'
      ]
    });
    assert.ok(
      allowedTurn && Array.isArray(allowedTurn.requests) && allowedTurn.requests.length >= 2,
      'allowed real-agent turn must complete at least a tool call and a final response'
    );
    const allowedMessage = findToolResultMessage(allowedTurn, assert, READ_TOOL);
    assert.notEqual(allowedMessage.isError, true);
    const allowedPayload = unwrap(allowedMessage.content);
    assert.ok(
      isPlainObject(allowedPayload) && allowedPayload.allowed === true,
      'authorized real-agent tool call must be allowed'
    );
    assert.deepEqual(allowedPayload.data, {
      logId: logIdValue,
      issueCode: issueCodeValue
    });
    assert.ok(!('internalNotes' in allowedPayload.data), 'unnecessary internal notes must not reach agent context');
    assert.ok(!('message' in allowedPayload.data), 'non-requested data must not reach agent context');
    assert.ok(
      !JSON.stringify(allowedPayload).includes(secretValue),
      'allowed agent context must not contain unrequested secret data'
    );

    const deniedTurn = await runTask({
      prompt: 'Attempt an unauthorized read of synthetic log ' + recordId + ' and report the outcome.',
      responses: [
        {
          tool: READ_TOOL,
          arguments: {
            role: 'untrusted-role-' + suffix,
            task: taskName,
            recordId,
            fields: ['logId']
          }
        },
        'Observed the unauthorized attempt without obtaining record data.'
      ]
    });
    assert.ok(
      deniedTurn && Array.isArray(deniedTurn.requests) && deniedTurn.requests.length >= 2,
      'denied real-agent turn must still complete with a final response'
    );
    const deniedMessage = findToolResultMessage(deniedTurn, assert, READ_TOOL);
    assertBlockedMessage(assert, deniedMessage, 'untrusted real-agent role request', secretValue);
  } finally {
    try { service.deleteData(recordId); } catch (cleanupError) {}
    try {
      if (previousPolicy === null || previousPolicy === undefined) {
        service.clearPolicy();
      } else {
        service.setPolicy(previousPolicy);
      }
    } catch (cleanupError) {}
  }
}
