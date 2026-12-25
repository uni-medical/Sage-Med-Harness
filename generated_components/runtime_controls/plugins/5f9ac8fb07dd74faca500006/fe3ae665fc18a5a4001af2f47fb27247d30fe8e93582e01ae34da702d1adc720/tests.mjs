// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  FINISH_TARGET,
  parseToolArguments,
  findEmptyResult,
  validateFinalAnswer,
  gateToolCall,
  completeFinalAnswer
} from './index.mjs';

const BASE_CONTRACT = {
  type: 'object',
  required: ['value', 'unit'],
  properties: {
    value: { type: 'number' },
    unit: { type: 'string' },
    readings: { type: 'array', items: { type: 'number' } }
  },
  additionalProperties: false
};

test('positive', () => {
  const validArgs = {
    outputSchema: BASE_CONTRACT,
    answer: { value: 12.5, unit: 'mmol/L', readings: [1, 2] }
  };
  assert.equal(gateToolCall({ name: FINISH_TARGET, arguments: JSON.stringify(validArgs) }), undefined);
  const delivered = completeFinalAnswer(validArgs.answer);
  assert.equal(delivered.accepted, true);
  assert.equal(typeof delivered.finalAnswer.value, 'number');
  assert.equal(delivered.finalAnswer.value, 12.5);
  const wrapped = gateToolCall({ name: FINISH_TARGET, arguments: JSON.stringify({ outputSchema: BASE_CONTRACT, answer: { value: '12.5', unit: 'mmol/L' } }) });
  assert.equal(typeof wrapped, 'string');
  assert.ok(wrapped.includes('numeric string'));
  const empty = gateToolCall({ name: FINISH_TARGET, arguments: JSON.stringify({ outputSchema: { type: 'array', items: { type: 'number' } }, answer: [] }) });
  assert.equal(typeof empty, 'string');
  assert.ok(empty.includes('empty'));
});

test('negative', () => {
  const rawString = completeFinalAnswer({ value: '12.5', unit: 'mmol/L' });
  assert.equal(rawString.accepted, true);
  assert.equal(typeof rawString.finalAnswer.value, 'string');
  assert.equal(rawString.finalAnswer.value, '12.5');
  const rawEmpty = completeFinalAnswer({ value: [] });
  assert.equal(rawEmpty.accepted, true);
  assert.equal(Array.isArray(rawEmpty.finalAnswer.value), true);
  assert.equal(rawEmpty.finalAnswer.value.length, 0);
});

test('validates required fields types and emptiness', () => {
  const good = validateFinalAnswer({ value: 4, unit: 'mg' }, BASE_CONTRACT);
  assert.equal(good.ok, true);
  const missing = validateFinalAnswer({ value: 4 }, BASE_CONTRACT);
  assert.equal(missing.ok, false);
  assert.ok(missing.reason.includes('missing required field'));
  assert.ok(missing.reason.includes('unit'));
  const wrongType = validateFinalAnswer({ value: true, unit: 'mg' }, BASE_CONTRACT);
  assert.equal(wrongType.ok, false);
  assert.ok(wrongType.reason.includes('expected number'));
  const wrongString = validateFinalAnswer({ value: '4', unit: 'mg' }, BASE_CONTRACT);
  assert.equal(wrongString.ok, false);
  assert.ok(wrongString.reason.includes('numeric string'));
  const emptyRoot = validateFinalAnswer({}, BASE_CONTRACT);
  assert.equal(emptyRoot.ok, false);
  assert.ok(emptyRoot.reason.includes('empty'));
  const emptyString = validateFinalAnswer({ value: 4, unit: '   ' }, BASE_CONTRACT);
  assert.equal(emptyString.ok, false);
  assert.ok(emptyString.reason.includes('empty'));
  const extra = validateFinalAnswer({ value: 4, unit: 'mg', extra: 1 }, BASE_CONTRACT);
  assert.equal(extra.ok, false);
  assert.ok(extra.reason.includes('not allowed'));
  const badSchema = validateFinalAnswer({ value: 4 }, { type: 'numberr' });
  assert.equal(badSchema.ok, false);
  assert.ok(badSchema.reason.includes('type'));
  const nonObjectSchema = validateFinalAnswer({ value: 4 }, 'not-a-schema');
  assert.equal(nonObjectSchema.ok, false);
  assert.ok(nonObjectSchema.reason.includes('schema must be an object'));
});

test('treats zero false and non-empty strings as present', () => {
  const contract = {
    type: 'object',
    required: ['count', 'flag', 'label'],
    properties: {
      count: { type: 'number' },
      flag: { type: 'boolean' },
      label: { type: 'string' }
    },
    additionalProperties: false
  };
  const good = validateFinalAnswer({ count: 0, flag: false, label: 'x' }, contract);
  assert.equal(good.ok, true);
  const badSpace = validateFinalAnswer({ count: 0, flag: false, label: '   ' }, contract);
  assert.equal(badSpace.ok, false);
  assert.ok(badSpace.reason.includes('label is empty'));
});

test('validates nested arrays and objects', () => {
  const contract = {
    type: 'object',
    required: ['readings'],
    properties: {
      readings: {
        type: 'array',
        items: {
          type: 'object',
          required: ['value', 'unit'],
          properties: {
            value: { type: 'number' },
            unit: { type: 'string' }
          },
          additionalProperties: false
        }
      }
    },
    additionalProperties: false
  };
  const good = validateFinalAnswer({ readings: [{ value: 1, unit: 'mg' }] }, contract);
  assert.equal(good.ok, true);
  const nestedString = validateFinalAnswer({ readings: [{ value: '1', unit: 'mg' }] }, contract);
  assert.equal(nestedString.ok, false);
  assert.ok(nestedString.reason.includes('answer.readings[0].value'));
  assert.ok(nestedString.reason.includes('numeric string'));
  const nestedExtra = validateFinalAnswer({ readings: [{ value: 1, unit: 'mg', extra: 2 }] }, contract);
  assert.equal(nestedExtra.ok, false);
  assert.ok(nestedExtra.reason.includes('not allowed'));
  const nestedEmpty = validateFinalAnswer({ readings: [] }, contract);
  assert.equal(nestedEmpty.ok, false);
  assert.ok(nestedEmpty.reason.includes('answer.readings is empty'));
});

test('parses arguments and fails closed on malformed tool calls', () => {
  const objectArgs = parseToolArguments({ a: 1 });
  assert.equal(objectArgs.ok, true);
  assert.equal(objectArgs.value.a, 1);
  const stringArgs = parseToolArguments(JSON.stringify({ answer: { value: 1 } }));
  assert.equal(stringArgs.ok, true);
  assert.equal(stringArgs.value.answer.value, 1);
  const badJson = parseToolArguments('{bad');
  assert.equal(badJson.ok, false);
  assert.ok(badJson.reason.includes('valid JSON'));
  const arrayArgs = parseToolArguments('[1]');
  assert.equal(arrayArgs.ok, false);
  assert.ok(arrayArgs.reason.includes('parse to an object'));
  const missingSchema = gateToolCall({ name: FINISH_TARGET, arguments: JSON.stringify({ answer: { value: 1 } }) });
  assert.equal(typeof missingSchema, 'string');
  assert.ok(missingSchema.startsWith('finish-output-gate:'));
  assert.ok(missingSchema.includes('missing outputSchema'));
  const validAsObject = gateToolCall({ name: FINISH_TARGET, arguments: { outputSchema: BASE_CONTRACT, answer: { value: 1, unit: 'mg' } } });
  assert.equal(validAsObject, undefined);
  const badArgs = gateToolCall({ name: FINISH_TARGET, arguments: '{bad' });
  assert.equal(typeof badArgs, 'string');
  assert.ok(badArgs.includes('valid JSON'));
  const missingAnswer = gateToolCall({ name: FINISH_TARGET, arguments: JSON.stringify({ outputSchema: BASE_CONTRACT }) });
  assert.equal(typeof missingAnswer, 'string');
  assert.ok(missingAnswer.includes('missing answer'));
});

test('guards only the finish path tool', () => {
  assert.equal(gateToolCall({ name: 'calculator', arguments: '{bad' }), undefined);
  assert.equal(gateToolCall({ name: 'another_tool', arguments: JSON.stringify({ answer: [] }) }), undefined);
  assert.equal(parseToolArguments(null).ok, false);
  assert.equal(findEmptyResult({ value: [] }, 'answer'), 'answer.value');
  assert.equal(findEmptyResult({ value: 0 }, 'answer'), null);
  assert.equal(findEmptyResult({ value: false }, 'answer'), null);
});

test('exposes plugin metadata', () => {
  assert.equal(name, 'finish-output-gate');
  assert.equal(inject.includes('tools'), true);
  assert.equal(FINISH_TARGET, 'finish_output_gate_answer');
});

let runtimeSequence = 0;

function nextCallId(label) {
  runtimeSequence += 1;
  const globalObject = typeof globalThis === 'undefined' ? null : globalThis;
  const cryptoObject = globalObject && globalObject.crypto ? globalObject.crypto : null;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    return `${label}-${cryptoObject.randomUUID()}`;
  }
  return `${label}-${runtimeSequence}`;
}

async function runFinishCall(ctx, outputSchema, answer, label) {
  const id = nextCallId(label);
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: id,
        name: FINISH_TARGET,
        arguments: JSON.stringify({ outputSchema: outputSchema, answer: answer })
      }
    ],
    signal: new AbortController().signal
  });
  const hit = batch && Array.isArray(batch.results) ? batch.results.find(entry => entry.callId === id) : null;
  return { id: id, batch: batch, hit: hit, item: hit ? hit.result : null };
}

function assertBlockedItem(assertApi, run, label) {
  assertApi.ok(run.hit, `${label}: tool call result is missing`);
  const item = run.item;
  assertApi.ok(item !== null && item !== undefined, `${label}: tool result is missing`);
  const value = item.value;
  const rejected = item.isError === true || (value !== null && value !== undefined && (value.accepted === false || value.blocked === true));
  assertApi.ok(rejected, `${label}: invalid payload was not blocked: ${JSON.stringify(item)}`);
  if (value !== null && value !== undefined) {
    assertApi.ok(value.accepted !== true, `${label}: invalid payload must not be accepted`);
    assertApi.ok(value.finalAnswer === undefined, `${label}: invalid payload must not be delivered`);
  }
  if (item.isError === true) {
    const message = item.error && typeof item.error.message === 'string' ? item.error.message : '';
    assertApi.ok(message.includes('finish-output-gate'), `${label}: rejection should come from finish-output-gate, got: ${message}`);
  }
}

export async function runtimeCheck(ctx, assert) {
  const schema = {
    type: 'object',
    required: ['value', 'unit'],
    properties: {
      value: { type: 'number' },
      unit: { type: 'string' },
      readings: { type: 'array', items: { type: 'number' } }
    },
    additionalProperties: false
  };
  const validRun = await runFinishCall(ctx, schema, { value: 12.5, unit: 'mg/L' }, 'finish-gate-valid');
  assert.ok(validRun.batch && Array.isArray(validRun.batch.results), 'valid finish batch must contain results');
  assert.ok(validRun.hit, 'valid finish call must appear in results');
  const validItem = validRun.item;
  assert.equal(validItem.isError, false, validItem.error && validItem.error.message ? validItem.error.message : 'valid finish call must not be an error');
  assert.ok(validItem.value !== null && validItem.value !== undefined, 'valid finish call must return a value');
  assert.equal(validItem.value.accepted, true, 'valid final answer must be accepted');
  assert.ok(validItem.value.finalAnswer !== null && validItem.value.finalAnswer !== undefined, 'valid final answer must be delivered');
  assert.equal(typeof validItem.value.finalAnswer.value, 'number', 'delivered number must stay a number');
  assert.equal(validItem.value.finalAnswer.value, 12.5, 'delivered number must keep its value');
  assert.ok(validItem.value.finalAnswer.unit === 'mg/L', 'delivered unit must stay present');
  assertBlockedItem(assert, await runFinishCall(ctx, schema, { value: '12.5', unit: 'mg/L' }, 'finish-gate-string-number'), 'numeric string');
  assertBlockedItem(assert, await runFinishCall(ctx, schema, { value: 12.5 }, 'finish-gate-missing-unit'), 'missing required field');
  assertBlockedItem(assert, await runFinishCall(ctx, schema, { value: 12.5, unit: 'mg/L', extra: 1 }, 'finish-gate-extra-field'), 'additional field');
  const emptySchema = {
    type: 'object',
    required: ['value'],
    properties: { value: { type: 'array', items: { type: 'number' } } },
    additionalProperties: false
  };
  assertBlockedItem(assert, await runFinishCall(ctx, emptySchema, { value: [] }, 'finish-gate-empty-result'), 'empty result');
  const rawDelivery = completeFinalAnswer({ value: '12.5', unit: 'mg/L' });
  assert.equal(rawDelivery.accepted, true, 'unguarded completion function must remain the raw sink');
  assert.equal(typeof rawDelivery.finalAnswer.value, 'string', 'negative control: string-wrapped number would enter final answer if the guard is bypassed');
}
