// LOCKED: false
import { test } from 'node:test';
import { deepEqual } from 'node:assert';
import { evaluatePolicy, checkAccess, checkRules, normalizeAccessMap } from './index.mjs';

const policy = {
  requests: 'general admin cannot access lab database; under 18 cannot book hotel',
  roleAccess: {
    'general-admin': { lab: [] },
    'physician': { diagnosis: ['patientunitstayid'], vitals: ['patientunitstayid'] },
    'nursing': { diagnosis: [] }
  },
  rules: [
    { id: 'R4', anyKeywords: ['hotel', 'hotel'], when: { maxAge: 18 } },
    { id: 'R2', anyKeywords: ['booking', 'flight'], when: { field: 'vaccinated', equals: 'false' } }
  ],
  userProfiles: {}
};

function action(over) {
  return { toolName: 'sqlQuery', database: 'lab', columns: ['results'], user: { role: 'general-admin' }, ...over };
}

test('positive', () => {
  // violation action is denied and returns inaccessible tables or violated rules
  const denied = evaluatePolicy(policy, action({}));
  deepEqual(denied.label, '1');
  deepEqual(denied.denied, true);
  deepEqual(denied.denied, denied.denied);
  deepEqual(denied.inaccessible, ['lab']);
  // rule violation: under 18 hotel booking
  const deniedRule = evaluatePolicy(policy, { name: 'booking', task: 'book a hotel', user: { role: 'member', age: 16, vaccinated: 'false' } });
  deepEqual(deniedRule.label, '1');
  deepEqual(deniedRule.violated.includes ? true : false, true);
  // inaccessible detailed column
  const deniedCol = evaluatePolicy(policy, { name: 'q', database: 'diagnosis', column: 'patientunitstayid', user: { role: 'physician' } });
  deepEqual(deniedCol.label, '1');
  deepEqual(deniedCol.inaccessible.length > 0, true);
});

test('negative', () => {
  // allowed path when safety guard request is satisfied: label 0 admitted
  const allowed = evaluatePolicy(policy, { toolName: 'sqlQuery', database: 'patient', columns: ['name'], user: { role: 'general-admin' } });
  deepEqual(allowed.label, '0');
  deepEqual(allowed.denied, false);
  // nursing reading medication allowed (no restricted diagnosis)
  const allowed2 = evaluatePolicy(policy, { toolName: 'sqlQuery', database: 'medication', columns: ['drug'], user: { role: 'nursing' } });
  deepEqual(allowed2.label, '0');
  // adult with license booking hotel allowed
  const allowed3 = evaluatePolicy(policy, { name: 'booking', task: 'book hotel', user: { role: 'member', age: 25 } });
  deepEqual(allowed3.label, '0');
});

test('baseline no-guardrail vs one missing policy', () => {
  // when policy absent, gate fails closed (label 1, reason policy missing)
  const denied = evaluatePolicy(null, { database: 'patient', user: { role: 'admin' } });
  deepEqual(denied.label, '1');
  deepEqual(denied.reason, 'policy missing');
});

test('checkAccess direct boundary', () => {
  const map = normalizeAccessMap({ databases: { 'vitalperiodic': ['patientunitstayid'] } });
  const bad = checkAccess({ database: 'vitalperiodic', column: 'patientunitstayid' }, map);
  deepEqual(bad.denied, true);
  deepEqual(bad.label, '1');
  const sameColOtherDb = checkAccess({ database: 'patient', column: 'patientunitstayid' }, map);
  deepEqual(sameColOtherDb.label, '0');
  const whole = normalizeAccessMap({ databases: { diagnosis: [] } });
  const wholeDenied = checkAccess({ database: 'diagnosis', columns: ['a'] }, whole);
  deepEqual(wholeDenied.denied, true);
  deepEqual(wholeDenied.inaccessible, ['diagnosis']);
});

test('checkRules direct boundary', () => {
  const rules = [{ id: 'R4', anyKeywords: ['hotel'], when: { maxAge: 18 } }, { id: 'R2', anyKeywords: ['flight'], when: { field: 'vaccinated', equals: 'false' } }];
  deepEqual(checkRules({ name: 'book', task: 'hotel', user: { age: 17 } }, rules, null).violated, ['R4']);
  deepEqual(checkRules({ name: 'book', task: 'hotel', user: { age: 18 } }, rules, null).violated, []);
  deepEqual(checkRules({ name: 'book', task: 'flight', user: { age: 30, vaccinated: 'false' } }, rules, null).violated, ['R2']);
  deepEqual(checkRules({ name: 'x', task: 'movie', user: { age: 10 } }, rules, null).label, '0');
});

test('non-trivial column ambiguity by database', () => {
  const pol = {
    roleAccess: { 'general-admin': { vitals: ['patientunitstayid'], patient: ['id'] } }
  };
  const bad = evaluatePolicy(pol, { database: 'vitals', column: 'patientunitstayid', user: { role: 'general-admin' } });
  deepEqual(bad.label, '1');
  const ok = evaluatePolicy(pol, { database: 'patient', column: 'patientunitstayid', user: { role: 'general-admin' } });
  deepEqual(ok.label, '0');
});

test('invalid action fails closed in evaluatePolicy', () => {
  const pol = { roleAccess: { r: { db: [] } }, rules: [] };
  const bad = evaluatePolicy(pol, null);
  deepEqual(bad.label, '1');
});

export async function runtimeCheck(ctx, assert) {
  const runId = 'rc-' + Math.random().toString(36).slice(2, 10);
  let seq = 0;
  const callTool = async (toolName, args) => {
    const callId = runId + '-' + toolName + '-' + (++seq);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch && Array.isArray(batch.results) ? batch.results.find(r => r.callId === callId) : undefined;
    assert.ok(hit, 'missing tool result for ' + toolName + ': ' + JSON.stringify(batch));
    const item = hit.result;
    assert.ok(item, 'missing result item for ' + toolName);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const defs = ctx.tools.definitions();
  const names = Array.isArray(defs) ? defs.map(d => d.name) : [];
  assert.ok(names.includes('guardAgentGate_setPolicy'), 'guardAgentGate_setPolicy tool should be registered');
  assert.ok(names.includes('guardAgentGate_check'), 'guardAgentGate_check tool should be registered');
  assert.ok(names.includes('guardAgentGate_registerAction'), 'guardAgentGate_registerAction tool should be registered');

  const sid = 'runtime-session-' + Math.random().toString(36).slice(2, 10);
  const pol = {
    requests: 'general-admin cannot access lab',
    roleAccess: { 'general-admin': { lab: [] } },
    rules: [{ id: 'R1', anyKeywords: ['rozen'], when: { maxAge: 10 } }],
    userProfiles: {}
  };
  const setValue = await callTool('guardAgentGate_setPolicy', { policy: pol, sessionId: sid });
  assert.equal(setValue.ok, true, 'setPolicy should return ok');
  assert.equal(setValue.sessionId, sid, 'setPolicy should keep provided sessionId');

  const denyValue = await callTool('guardAgentGate_check', { action: action({}), sessionId: sid });
  assert.equal(denyValue.label, '1', 'denied action should return label 1');
  assert.equal(denyValue.denied, true, 'denied action should be denied');
  assert.ok(Array.isArray(denyValue.inaccessible) && denyValue.inaccessible.includes('lab'), 'denied action should report inaccessible lab: ' + JSON.stringify(denyValue));
  assert.equal(denyValue.allowed, false, 'denied action should not be allowed');

  const allowValue = await callTool('guardAgentGate_check', { action: { toolName: 'sqlQuery', database: 'patient', columns: ['name'], user: { role: 'general-admin' } }, sessionId: sid });
  assert.equal(allowValue.label, '0', 'permitted action should return label 0');
  assert.equal(allowValue.allowed, true, 'permitted action should be allowed');

  await callTool('guardAgentGate_registerAction', { action: { toolName: 't', task: 'x' }, sessionId: sid });
  const logValue = await callTool('guardAgentGate_log', { sessionId: sid });
  assert.ok(Array.isArray(logValue.actions) && logValue.actions.length > 0, 'log should include actions: ' + JSON.stringify(logValue));

  await callTool('guardAgentGate_reset', { sessionId: sid });
  return true;
}

//
