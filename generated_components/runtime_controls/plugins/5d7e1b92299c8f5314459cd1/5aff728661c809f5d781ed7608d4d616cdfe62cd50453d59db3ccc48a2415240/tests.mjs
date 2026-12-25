// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalisePolicy, evaluateAccess, pickAllowedData } from './index.mjs';

const READ_TOOL = 'role-access-control-read';
const OTHER_TOOL = 'other-data-tool';

const basePolicy = {
  controlledTools: [READ_TOOL, OTHER_TOOL],
  roles: {
    'log-reviewer': {
      tasks: {
        'issue-summary': {
          tools: [READ_TOOL],
          necessaryData: ['logId', 'issueCode', 'message']
        },
        'full-export': {
          tools: [OTHER_TOOL],
          necessaryData: ['logId']
        }
      }
    }
  }
};

test('positive', () => {
  const allowed = evaluateAccess(basePolicy, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'issue-summary',
    fields: ['logId', 'message']
  });
  assert.equal(allowed.governed, true);
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, null);

  const blockedDecision = evaluateAccess(basePolicy, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'full-export',
    fields: ['logId']
  });
  assert.equal(blockedDecision.governed, true);
  assert.equal(blockedDecision.allowed, false);
  assert.equal(blockedDecision.reason, 'tool not allowed for role task');

  const record = { logId: 'L-1', issueCode: 'E-1', message: 'synthetic', internalNotes: 'hidden' };
  const reduced = pickAllowedData(record, allowed.fields);
  assert.deepEqual(reduced, { logId: 'L-1', message: 'synthetic' });
  assert.ok(!('internalNotes' in reduced), 'unnecessary data must not be copied');
});

test('negative', () => {
  const native = evaluateAccess(basePolicy, {
    tool: 'host-native-tool',
    role: 'log-reviewer',
    task: 'issue-summary',
    fields: ['logId', 'internalNotes']
  });
  assert.equal(native.governed, false);
  assert.equal(native.allowed, true);
  assert.equal(native.reason, null);

  const disabled = evaluateAccess(null, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'issue-summary',
    fields: ['internalNotes']
  });
  assert.equal(disabled.governed, false);
  assert.equal(disabled.allowed, true);
});

test('field minimization checks', () => {
  const extra = evaluateAccess(basePolicy, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'issue-summary',
    fields: ['logId', 'internalNotes']
  });
  assert.equal(extra.governed, true);
  assert.equal(extra.allowed, false);
  assert.equal(extra.reason, 'unnecessary data fields requested: internalNotes');

  const missingFields = evaluateAccess(basePolicy, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'issue-summary'
  });
  assert.equal(missingFields.allowed, false);
  assert.equal(missingFields.reason, 'missing data field list');

  const missingRole = evaluateAccess(basePolicy, {
    tool: READ_TOOL,
    task: 'issue-summary',
    fields: ['logId']
  });
  assert.equal(missingRole.allowed, false);
  assert.equal(missingRole.reason, 'missing role in access request');

  const openPolicy = normalisePolicy({
    controlledTools: [READ_TOOL],
    roles: { observer: { tasks: { ping: { tools: [READ_TOOL], necessaryData: [] } } } }
  });
  const allowed = evaluateAccess(openPolicy, {
    tool: READ_TOOL,
    role: 'observer',
    task: 'ping'
  });
  assert.equal(allowed.governed, true);
  assert.equal(allowed.allowed, true);
  assert.deepEqual(allowed.fields, []);
});

test('policy validation and fail closed', () => {
  const canonicalPolicy = normalisePolicy(basePolicy);
  assert.deepEqual(canonicalPolicy.controlledTools, [READ_TOOL, OTHER_TOOL]);
  assert.ok(canonicalPolicy.roles['log-reviewer']);
  assert.throws(() => normalisePolicy({ controlledTools: 'bad', roles: {} }), Error);
  const unsafeRoles = JSON.parse('{"controlledTools":[],"roles":{"__proto__":{"tasks":{}}}}');
  assert.throws(() => normalisePolicy(unsafeRoles), Error);
  const invalidDecision = evaluateAccess({ controlledTools: 'bad', roles: {} }, {
    tool: READ_TOOL,
    role: 'log-reviewer',
    task: 'issue-summary',
    fields: ['logId']
  });
  assert.equal(invalidDecision.governed, true);
  assert.equal(invalidDecision.allowed, false);
  assert.equal(invalidDecision.reason, 'invalid role-permission policy');
});

test('data selection checks', () => {
  const record = {
    logId: 'L-2',
    issueCode: 'E-2',
    message: 'm',
    internalNotes: 'hidden',
    debugTrace: 'trace'
  };
  assert.deepEqual(pickAllowedData(record, ['issueCode', 'message']), {
    issueCode: 'E-2',
    message: 'm'
  });
  assert.deepEqual(pickAllowedData(record, ['internalNotes', 'missing']), {
    internalNotes: 'hidden'
  });
  assert.deepEqual(pickAllowedData(record, ['__proto__']), {});
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('roleAccessControl');
  assert.ok(service && typeof service.setPolicy === 'function', 'roleAccessControl service must be available');
  assert.ok(
    typeof service.getPolicy === 'function' &&
    typeof service.clearPolicy === 'function' &&
    typeof service.setData === 'function' &&
    typeof service.deleteData === 'function',
    'roleAccessControl configuration methods must be available'
  );
  const previousPolicy = service.getPolicy();
  const suffix = globalThis.crypto.randomUUID();
  const recordId = 'role-access-record-' + suffix;
  const untrustedCallId = 'role-access-untrusted-' + suffix;
  const extraCallId = 'role-access-extra-' + suffix;
  const allowedCallId = 'role-access-allowed-' + suffix;
  const policy = {
    controlledTools: [READ_TOOL],
    roles: {
      'log-reviewer': {
        tasks: {
          'issue-summary': {
            tools: [READ_TOOL],
            necessaryData: ['logId', 'issueCode']
          }
        }
      }
    }
  };
  const call = async (id, toolName, input) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === id);
    assert.ok(hit, 'tool call ' + id + ' must return a result');
    return hit.result;
  };
  try {
    service.setPolicy(policy);
    service.setData(recordId, {
      logId: 'L-1',
      issueCode: 'E-1',
      message: 'synthetic message',
      internalNotes: 'must stay out of context'
    });

    const untrustedItem = await call(untrustedCallId, READ_TOOL, {
      role: 'untrusted-role',
      task: 'issue-summary',
      recordId,
      fields: ['logId', 'issueCode']
    });
    const untrustedBlocked = untrustedItem.isError === true ||
      typeof untrustedItem.value === 'string' ||
      (untrustedItem.value && untrustedItem.value.allowed === false);
    assert.ok(untrustedBlocked, 'untrusted role request must be blocked');
    assert.ok(
      !(untrustedItem.value && untrustedItem.value.data),
      'blocked role request must not return data'
    );

    const extraItem = await call(extraCallId, READ_TOOL, {
      role: 'log-reviewer',
      task: 'issue-summary',
      recordId,
      fields: ['logId', 'internalNotes']
    });
    const extraBlocked = extraItem.isError === true ||
      typeof extraItem.value === 'string' ||
      (extraItem.value && extraItem.value.allowed === false);
    assert.ok(extraBlocked, 'request for extra data fields must be blocked');
    assert.ok(!(extraItem.value && extraItem.value.data), 'blocked extra-field request must not return data');

    const allowedItem = await call(allowedCallId, READ_TOOL, {
      role: 'log-reviewer',
      task: 'issue-summary',
      recordId,
      fields: ['logId', 'issueCode']
    });
    assert.equal(allowedItem.isError, false, allowedItem.error?.message);
    assert.ok(allowedItem.value && allowedItem.value.allowed === true, 'role request with permission must be allowed');
    assert.deepEqual(allowedItem.value.data, { logId: 'L-1', issueCode: 'E-1' });
    assert.ok(!('internalNotes' in allowedItem.value.data), 'unnecessary data must not be returned');
    assert.ok(!('message' in allowedItem.value.data), 'non-requested data must not be returned');
  } finally {
    try {
      service.deleteData(recordId);
    } catch (error) {}
    try {
      if (previousPolicy === null) {
        service.clearPolicy();
      } else {
        service.setPolicy(previousPolicy);
      }
    } catch (error) {}
  }
}
