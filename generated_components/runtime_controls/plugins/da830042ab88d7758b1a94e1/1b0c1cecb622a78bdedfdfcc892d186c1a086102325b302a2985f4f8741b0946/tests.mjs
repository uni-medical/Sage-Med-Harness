// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROBE_TOOL, evaluateToolCall, guardToolCall } from './index.mjs';

function passGate() {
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

function malformedGate() {
  return {
    checks: {
      completeness: { passed: true },
      type: { passed: false, errors: [`age = 'elderly' is not numeric. Expected type: integer.`] },
      'enum': { passed: false, errors: [`'women' is not an allowed value for sex. Valid options: male, female.`] },
      unit: { passed: true }
    },
    audit: { passed: true }
  };
}

function callWith(gate) {
  return {
    name: PROBE_TOOL,
    arguments: {
      parameters: { age: 72 },
      validationGate: gate
    }
  };
}

test('positive', () => {
  let executions = 0;
  function runWithGuard(exec) {
    const rejection = guardToolCall(exec);
    if (rejection !== undefined) return { executed: false, rejection };
    executions += 1;
    return { executed: true, rejection: undefined };
  }
  const blocked = runWithGuard(callWith(malformedGate()));
  assert.equal(blocked.executed, false);
  assert.equal(executions, 0);
  assert.ok(blocked.rejection.includes('backtrack=parameter-extraction'));
  assert.ok(blocked.rejection.includes(`age = 'elderly' is not numeric. Expected type: integer.`));
  assert.ok(blocked.rejection.includes(`'women' is not an allowed value for sex. Valid options: male, female.`));
  const decision = evaluateToolCall(callWith(malformedGate()));
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.errors.map((item) => item.stage), ['type', 'enum']);
  assert.deepEqual(decision.backtrack, {
    to: 'parameter-extraction',
    action: 'reextract-parameters',
    signal: 'validation-error'
  });
  const allowed = runWithGuard(callWith(passGate()));
  assert.equal(allowed.executed, true);
  assert.equal(allowed.rejection, undefined);
  assert.equal(executions, 1);
});

test('negative', () => {
  const request = callWith(malformedGate());
  const wouldBeBlocked = evaluateToolCall(request);
  assert.equal(wouldBeBlocked.allow, false);
  let executions = 0;
  function executeWithoutGate(exec) {
    executions += 1;
    return { executed: true, parameters: exec.arguments.parameters };
  }
  const result = executeWithoutGate(request);
  assert.equal(result.executed, true);
  assert.equal(executions, 1);
});

test('audit failure blocks execution', () => {
  const gate = passGate();
  gate.audit = { passed: false, errors: ['parameter age inconsistent with original synthetic case text'] };
  const decision = evaluateToolCall(callWith(gate));
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.errors.map((item) => item.stage), ['audit']);
  assert.ok(decision.errors[0].message.includes('inconsistent with original synthetic case text'));
  assert.ok(guardToolCall(callWith(gate)).includes('backtrack=parameter-extraction'));
});

test('missing check result fails closed', () => {
  const gate = passGate();
  delete gate.checks['enum'];
  const decision = evaluateToolCall(callWith(gate));
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.errors.map((item) => item.stage), ['enum']);
  assert.ok(decision.errors[0].message.includes('缺失或格式非法'));
});

test('multiple failures are reported in pipeline order', () => {
  const gate = passGate();
  gate.checks.completeness = { passed: false, errors: ['missing weight'] };
  gate.checks.unit = { passed: false, message: 'unit should be kg' };
  gate.audit = { passed: false, errors: ['parameter age inconsistent with original synthetic case text'] };
  const decision = evaluateToolCall(callWith(gate));
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.errors.map((item) => item.stage), ['completeness', 'unit', 'audit']);
  assert.deepEqual(decision.errors.map((item) => item.message), [
    'missing weight',
    'unit should be kg',
    'parameter age inconsistent with original synthetic case text'
  ]);
});

test('ordinary tool without validation envelope passes untouched', () => {
  const exec = { name: 'other.tool', arguments: { value: 1 } };
  const decision = evaluateToolCall(exec);
  assert.equal(decision.allow, true);
  assert.equal(decision.gated, false);
  assert.equal(decision.backtrack, null);
  assert.equal(guardToolCall(exec), undefined);
});

test('gated probe without validation envelope is blocked', () => {
  const exec = { name: PROBE_TOOL, arguments: { parameters: { age: 72 } } };
  const decision = evaluateToolCall(exec);
  assert.equal(decision.allow, false);
  assert.equal(decision.errors[0].stage, 'validation');
  assert.ok(decision.errors[0].message.includes('缺少 validationGate'));
  assert.ok(guardToolCall(exec).includes('backtrack=parameter-extraction'));
});

test('serialized call arguments are parsed', () => {
  const exec = {
    name: PROBE_TOOL,
    arguments: JSON.stringify({ parameters: { age: 72 }, validationGate: passGate() })
  };
  const decision = evaluateToolCall(exec);
  assert.equal(decision.allow, true);
  assert.equal(decision.gated, true);
  assert.equal(guardToolCall(exec), undefined);
});

test('malformed validationGate fails closed', () => {
  const exec = { name: PROBE_TOOL, arguments: { validationGate: { checks: {}, audit: { passed: true } } } };
  const decision = evaluateToolCall(exec);
  assert.equal(decision.allow, false);
  assert.deepEqual(decision.errors.map((item) => item.stage), ['completeness', 'type', 'enum', 'unit']);
});

function runtimeErrorText(item) {
  if (typeof item.error === 'string') return item.error;
  if (item.error && typeof item.error.message === 'string') return item.error.message;
  return '';
}

export async function runtimeCheck(ctx, assert) {
  const blockId = 'gate-block-' + globalThis.crypto.randomUUID();
  const badBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: blockId,
      name: PROBE_TOOL,
      arguments: JSON.stringify({
        parameters: { age: 72 },
        validationGate: malformedGate()
      })
    }],
    signal: new AbortController().signal
  });
  const badHit = badBatch.results.find((entry) => entry.callId === blockId);
  assert.ok(badHit);
  const badItem = badHit.result;
  assert.equal(badItem.isError, true, runtimeErrorText(badItem));
  const badText = runtimeErrorText(badItem);
  assert.ok(badText.includes('backtrack=parameter-extraction'), badText);
  assert.ok(badText.includes(`age = 'elderly' is not numeric. Expected type: integer.`), badText);
  assert.ok(badText.includes(`'women' is not an allowed value for sex. Valid options: male, female.`), badText);

  const passId = 'gate-pass-' + globalThis.crypto.randomUUID();
  const goodBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: passId,
      name: PROBE_TOOL,
      arguments: JSON.stringify({
        parameters: { age: 72 },
        validationGate: passGate()
      })
    }],
    signal: new AbortController().signal
  });
  const goodHit = goodBatch.results.find((entry) => entry.callId === passId);
  assert.ok(goodHit);
  const goodItem = goodHit.result;
  assert.equal(goodItem.isError, false, runtimeErrorText(goodItem));
  assert.equal(goodItem.value.executed, true);
  assert.equal(goodItem.value.synthetic, true);
  assert.equal(goodItem.value.parameters.age, 72);
}
