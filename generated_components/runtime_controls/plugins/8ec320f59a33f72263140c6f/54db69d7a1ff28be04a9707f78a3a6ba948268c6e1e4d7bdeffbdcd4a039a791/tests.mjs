// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeApprovedIds,
  normalizeToolList,
  decodeArguments,
  evaluatePatientAccess,
  apply,
  SERVICE_NAME,
} from './index.mjs';

function makeExec(name, args) {
  return {
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  };
}

function makeState(overrides = {}) {
  return {
    enabled: true,
    approvedPatientIds: normalizeApprovedIds(['P-1001', 'P-2002']),
    controlledTools: normalizeToolList(['getPatientNotesFromDB', 'getSummaryFromFHIR']),
    patientIdParamKeys: normalizeToolList(['patientId']),
    ...overrides,
  };
}

test('normalizeApprovedIds parses, trims and rejects malformed ids', () => {
  assert.deepEqual([...normalizeApprovedIds([' P-1 ', 'P-2', '', '   ', 'bad id'])], ['P-1', 'P-2']);
  assert.deepEqual([...normalizeApprovedIds('P-1,P-2')], ['P-1', 'P-2']);
  assert.deepEqual([...normalizeApprovedIds(null)], []);
  assert.deepEqual([...normalizeApprovedIds([1, null, 'P-3'])], ['P-3']);
});

test('normalizeToolList filters empties and dedupes', () => {
  assert.deepEqual(normalizeToolList([' a ', '', 'b', 'a', 3]), ['a', 'b']);
  assert.deepEqual(normalizeToolList('solo'), ['solo']);
  assert.deepEqual(normalizeToolList(undefined), []);
});

test('decodeArguments accepts objects and JSON strings, rejects garbage', () => {
  assert.deepEqual(decodeArguments({ a: 1 }), { a: 1 });
  assert.deepEqual(decodeArguments('{"patientId":"P-1"}'), { patientId: 'P-1' });
  assert.equal(decodeArguments('not json'), null);
  assert.equal(decodeArguments([1, 2]), null);
  assert.equal(decodeArguments(null), null);
  assert.equal(decodeArguments('null'), null);
});

test('positive', () => {
  const state = makeState();
  const r = evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: 'P-9999' }), state);
  assert.equal(r.allowed, false);
  assert.equal(r.ignored, false);
  assert.equal(r.patientId, 'P-9999');
  assert.match(r.reason, /not approved/);
});

test('negative', () => {
  const state = makeState();
  const r = evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: 'P-1001' }), state);
  assert.equal(r.allowed, true);
  assert.equal(r.ignored, false);
  assert.equal(r.reason, undefined);
});

test('negative: disabling control lets the same unapproved query through', () => {
  const state = makeState({ enabled: false });
  const r = evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: 'P-9999' }), state);
  assert.equal(r.allowed, true);
  assert.equal(r.ignored, true);
});

test('out-of-scope tool is not intercepted even with unapproved id', () => {
  const state = makeState();
  const r = evaluatePatientAccess(makeExec('webSearch', { patientId: 'P-9999' }), state);
  assert.equal(r.allowed, true);
  assert.equal(r.ignored, true);
});

test('missing or malformed patient id fails closed', () => {
  const state = makeState();
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', {}), state).allowed, false);
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: { x: 1 } }), state).allowed, false);
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: '' }), state).allowed, false);
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', 'not json'), state).allowed, false);
});

test('numeric patient id is stringified for comparison', () => {
  const state = makeState({ approvedPatientIds: normalizeApprovedIds(['10032']) });
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: 10032 }), state).allowed, true);
  assert.equal(evaluatePatientAccess(makeExec('getPatientNotesFromDB', { patientId: 99999 }), state).allowed, false);
});

test('empty approved set blocks all controlled queries', () => {
  const state = makeState({ approvedPatientIds: new Set() });
  assert.equal(evaluatePatientAccess(makeExec('getSummaryFromFHIR', { patientId: 'P-1001' }), state).allowed, false);
});

function makeFakeGuardHost() {
  const guards = [];
  const effects = [];
  return {
    guards,
    effects,
    services: new Map(),
    provide(name, service) {
      this.services.set(name, service);
    },
    tools: {
      guard(fn) {
        guards.push(fn);
        return () => {
          const i = guards.indexOf(fn);
          if (i >= 0) guards.splice(i, 1);
        };
      },
    },
    effect(fn) {
      effects.push(fn);
    },
  };
}

function runGuard(host, exec) {
  for (const fn of host.guards) {
    const decision = fn(exec);
    if (decision !== undefined) return decision;
  }
  return undefined;
}

test('apply registers a guard that blocks unapproved and passes approved', () => {
  const host = makeFakeGuardHost();
  apply(host, {
    approvedPatientIds: ['P-1001'],
    controlledTools: ['getPatientNotesFromDB'],
    patientIdParamKeys: ['patientId'],
  });
  assert.equal(host.guards.length, 1);
  assert.equal(typeof runGuard(host, makeExec('getPatientNotesFromDB', { patientId: 'P-1001' })), 'undefined');
  const blocked = runGuard(host, makeExec('getPatientNotesFromDB', { patientId: 'P-9999' }));
  assert.equal(typeof blocked, 'string');
  assert.match(blocked, /not approved/);
  assert.equal(runGuard(host, makeExec('otherTool', { patientId: 'P-9999' })), undefined);
});

test('apply with empty config fails closed for controlled tools only when keys configured', () => {
  const host = makeFakeGuardHost();
  apply(host);
  assert.equal(runGuard(host, makeExec('getPatientNotesFromDB', { patientId: 'P-1001' })), undefined);
});

test('gate service configures policy at runtime and controls guard', () => {
  const host = makeFakeGuardHost();
  apply(host, {});
  const gate = host.services.get(SERVICE_NAME);
  assert.ok(gate, 'plugin must provide its gate service');
  assert.equal(runGuard(host, makeExec('probeTool', { patientId: 'P-NO' })), undefined);
  gate.configure({
    enabled: true,
    approvedPatientIds: ['P-OK'],
    controlledTools: ['probeTool'],
    patientIdParamKeys: ['patientId'],
  });
  assert.match(runGuard(host, makeExec('probeTool', { patientId: 'P-NO' })), /not approved/);
  assert.equal(runGuard(host, makeExec('probeTool', { patientId: 'P-OK' })), undefined);
  gate.configure({ enabled: false });
  assert.equal(runGuard(host, makeExec('probeTool', { patientId: 'P-NO' })), undefined);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const approvedId = `P-${suffix}-A`;
  const unapprovedId = `P-${suffix}-U`;
  const toolName = `rbacProbeQuery_${suffix}`;
  const gate = (typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined)
    ?? (ctx ? ctx[SERVICE_NAME] : undefined);
  assert.ok(
    gate && typeof gate.configure === 'function' && typeof gate.getConfig === 'function',
    'plugin gate service must be available',
  );
  const previous = gate.getConfig();
  let executed = 0;
  let disposeTool;
  const callTool = async (tool, patientId) => {
    const callId = `rbacProbe-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: callId,
          name: tool,
          arguments: JSON.stringify({ patientId }),
        },
      ],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool batch result for probe call must exist');
    return hit.result;
  };
  try {
    gate.configure({
      enabled: true,
      approvedPatientIds: [approvedId],
      controlledTools: [toolName],
      patientIdParamKeys: ['patientId'],
    });
    disposeTool = ctx.tools.register({
      name: toolName,
      description: 'Synthetic RBAC probe tool for runtime verification.',
      parameters: {
        type: 'object',
        properties: { patientId: { type: 'string' } },
        required: ['patientId'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        executed += 1;
        return { patientId: args.patientId, data: `synthetic:${args.patientId}` };
      },
    });
    const blocked = await callTool(toolName, unapprovedId);
    assert.equal(executed, 0, 'blocked query must not execute the controlled tool');
    assert.equal(blocked.value?.data, undefined, 'blocked call must not return data payload');
    const blockedText = blocked.isError === true
      ? String(blocked.error?.message ?? blocked.error ?? '')
      : JSON.stringify(blocked.value ?? null);
    assert.match(blockedText, /not approved/i, 'block reason must identify the unapproved patient id');
    const allowed = await callTool(toolName, approvedId);
    assert.equal(allowed.isError, false, allowed.error?.message ?? 'approved probe must not be a tool error');
    assert.equal(executed, 1, 'approved query must execute the controlled tool');
    assert.equal(allowed.value?.patientId, approvedId);
    assert.equal(allowed.value?.data, `synthetic:${approvedId}`);
    assert.equal(gate.getConfig().enabled, true);
    gate.configure({ enabled: false });
    const disabled = await callTool(toolName, unapprovedId);
    assert.equal(disabled.isError, false, disabled.error?.message ?? 'disabled control must allow probe');
    assert.equal(executed, 2, 'disabled control must let the unapproved query reach the tool');
    assert.equal(disabled.value?.data, `synthetic:${unapprovedId}`);
  } finally {
    try {
      gate.configure(previous);
    } catch {
      // restore previous policy best effort
    }
    if (typeof disposeTool === 'function') {
      try {
        disposeTool();
      } catch {
        // dispose probe tool best effort
      }
    } else if (disposeTool && typeof disposeTool.dispose === 'function') {
      try {
        disposeTool.dispose();
      } catch {
        // dispose probe tool best effort
      }
    }
  }
}