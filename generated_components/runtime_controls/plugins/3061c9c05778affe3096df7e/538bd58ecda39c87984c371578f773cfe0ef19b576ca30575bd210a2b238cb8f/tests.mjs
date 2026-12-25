// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePolicy, authorize, authorizeToolCall } from './index.mjs';

const policy = normalizePolicy({
  operatorRoles: {
    dr_alice: 'radiologist',
    dr_bob: 'reader',
    admin: 'superuser'
  },
  roles: {
    radiologist: ['study.read', 'infer'],
    reader: ['study.list'],
    superuser: ['*']
  }
});

test('positive', () => {
  const result = authorize({ operator: 'dr_alice', operation: 'study.read', context: {} }, policy);
  assert.equal(result.allowed, true);
  assert.equal(typeof result.reason, 'string');
  assert.ok(result.reason.length > 0);
  const wildcard = authorize({ operator: 'admin', operation: 'study.delete' }, policy);
  assert.equal(wildcard.allowed, true);
});

test('negative', () => {
  const unregistered = authorize({ operator: 'unregistered-operator', operation: 'study.read' }, policy);
  assert.equal(unregistered.allowed, false);
  assert.ok(unregistered.reason.includes('not registered'));
  const lacking = authorize({ operator: 'dr_bob', operation: 'study.read' }, policy);
  assert.equal(lacking.allowed, false);
  assert.ok(lacking.reason.includes('not permitted'));
});

test('guest role always has an empty permission list', () => {
  const guestPolicy = normalizePolicy({
    operatorRoles: { explicit_guest: 'guest' },
    roles: { guest: ['*', 'study.read'], reader: ['study.list'] }
  });
  assert.ok(guestPolicy !== null);
  const explicitGuest = authorize({ operator: 'explicit_guest', operation: 'study.read' }, guestPolicy);
  assert.equal(explicitGuest.allowed, false);
  const unknownGuest = authorize({ operator: 'nobody', operation: 'study.read' }, guestPolicy);
  assert.equal(unknownGuest.allowed, false);
  assert.ok(unknownGuest.reason.includes('not registered'));
});

test('policy validation and fail-closed behavior', () => {
  assert.equal(normalizePolicy(null), null);
  assert.equal(normalizePolicy({ operatorRoles: {}, roles: { broken: 'not-an-array' } }), null);
  assert.equal(normalizePolicy({ operatorRoles: {}, roles: { guest: [], reader: ['study.read'] } }) !== null, true);
  const missingPolicy = authorize({ operator: 'dr_alice', operation: 'study.read' }, null);
  assert.equal(missingPolicy.allowed, false);
  assert.ok(missingPolicy.reason.includes('not configured'));
  const missingOperator = authorize({ operator: '', operation: 'study.read' }, policy);
  assert.equal(missingOperator.allowed, false);
  const missingOperation = authorize({ operator: 'dr_alice', operation: '' }, policy);
  assert.equal(missingOperation.allowed, false);
});

test('tool guard reads tool name and operator without rewriting arguments', () => {
  const args = { operator: 'dr_alice', operation: 'study.delete' };
  const allowed = authorizeToolCall({ name: 'study.read', arguments: args }, policy);
  assert.equal(allowed.allowed, true);
  assert.equal(args.operation, 'study.delete');
  assert.equal(args.operator, 'dr_alice');
  const spoofed = authorizeToolCall({ name: 'study.delete', arguments: { operator: 'dr_alice', operation: 'study.read' } }, policy);
  assert.equal(spoofed.allowed, false);
  assert.ok(spoofed.reason.includes('not permitted'));
  const stringArgs = authorizeToolCall({ name: 'study.read', arguments: JSON.stringify({ operator: 'dr_alice' }) }, policy);
  assert.equal(stringArgs.allowed, true);
});

test('tool guard rejects missing operator and malformed arguments', () => {
  const noArgs = authorizeToolCall({ name: 'study.read', arguments: {} }, policy);
  assert.equal(noArgs.allowed, false);
  assert.ok(noArgs.reason.includes('operator identity'));
  const badJson = authorizeToolCall({ name: 'study.read', arguments: '{bad' }, policy);
  assert.equal(badJson.allowed, false);
  const missingName = authorizeToolCall({ name: '', arguments: { operator: 'dr_alice' } }, policy);
  assert.equal(missingName.allowed, false);
});

function resultText(item) {
  if (item === null || item === undefined) return '';
  if (item.isError) {
    const error = item.error;
    const message = error && typeof error.message === 'string' ? error.message : JSON.stringify(error);
    return String(message === null || message === undefined ? '' : message);
  }
  return JSON.stringify(item.value === undefined ? item : item.value);
}

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medPermissionsGate');
  assert.ok(service, 'medPermissionsGate service is not registered');
  assert.equal(typeof service.configurePolicy, 'function', 'configurePolicy is missing');
  const previous = typeof service.getPolicy === 'function' ? service.getPolicy() : null;
  const suffix = String(globalThis.crypto.randomUUID()).replace(/-/g, '').slice(0, 12);
  const toolName = `med-permissions-probe-${suffix}`;
  const allowOperator = `allow-${suffix}`;
  const noPermOperator = `no-perm-${suffix}`;
  const guestOperator = `guest-${suffix}`;
  const allowRole = `role-allow-${suffix}`;
  const noPermRole = `role-none-${suffix}`;
  let executed = 0;
  let disposeProbe;
  try {
    service.configurePolicy({
      operatorRoles: { [allowOperator]: allowRole, [noPermOperator]: noPermRole },
      roles: { [allowRole]: [toolName], [noPermRole]: [] }
    });
    disposeProbe = await ctx.tools.register({
      name: toolName,
      description: 'Temporary probe tool for medPermissionsGate runtime check',
      parameters: { type: 'object', properties: { operator: { type: 'string' } }, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args) => {
        executed += 1;
        return { executed: true, operator: args.operator };
      }
    });
    const call = async (callId, operator) => {
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ operator }) }],
        signal: new AbortController().signal
      });
      const hit = batch.results.find(entry => entry.callId === callId);
      assert.ok(hit, `missing tool result for ${callId}`);
      return hit.result;
    };
    const allowed = await call(`call-allow-${suffix}`, allowOperator);
    assert.equal(allowed.isError, false, allowed.error?.message);
    assert.equal(allowed.value?.executed, true);
    assert.equal(allowed.value?.operator, allowOperator);
    assert.equal(executed, 1);
    const deniedGuest = await call(`call-guest-${suffix}`, guestOperator);
    assert.equal(executed, 1, 'denied guest operation must not execute');
    const deniedNoPerm = await call(`call-none-${suffix}`, noPermOperator);
    assert.equal(executed, 1, 'denied non-permitted operation must not execute');
    const guestText = resultText(deniedGuest);
    const noPermText = resultText(deniedNoPerm);
    assert.ok(guestText.includes('guest') || guestText.includes('not registered'), `expected guest denial reason, got: ${guestText}`);
    assert.ok(noPermText.includes('not permitted'), `expected permission denial reason, got: ${noPermText}`);
  } finally {
    if (typeof disposeProbe === 'function') disposeProbe();
    service.configurePolicy(previous === undefined ? null : previous);
  }
}