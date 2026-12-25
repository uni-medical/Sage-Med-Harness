// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  SERVICE_NAME,
  normalizeSchema,
  validateTrialOutput,
  schemaHash,
  reduceGateState,
  gateOutput,
} from './index.mjs';

const FIELD_NAMES = [
  'field01', 'field02', 'field03', 'field04', 'field05', 'field06', 'field07',
  'field08', 'field09', 'field10', 'field11', 'field12', 'field13', 'field14',
];

function makeSchema() {
  const properties = {};
  for (const field of FIELD_NAMES) properties[field] = { type: 'string' };
  properties.field02 = { type: 'string', enum: ['alpha', 'beta'] };
  properties.field14 = { type: 'integer', enum: [1, 2, 3] };
  return {
    type: 'object',
    required: Array.from(FIELD_NAMES),
    properties,
    additionalProperties: false,
  };
}

function makeTrial() {
  const trial = {};
  for (const field of FIELD_NAMES) trial[field] = 'ok';
  trial.field02 = 'alpha';
  trial.field14 = 2;
  return trial;
}

test('positive', () => {
  const schema = makeSchema();
  const bad = makeTrial();
  bad.field02 = 'gamma';
  const first = gateOutput(null, { requestId: 'r-positive', candidate: bad, schemaInput: schema, evaluationId: 'eval-positive-1' });
  assert.equal(first.result.accepted, false, 'non-enum candidate must be blocked');
  assert.equal(first.result.event, 'constraint-rejection');
  assert.equal(first.result.code, 'candidate-violation');
  assert.equal(first.result.retry, true);
  assert.equal(first.result.value, undefined);
  assert.equal(first.result.issues.some((item) => item.code === 'enum-violation' && item.path === 'field02'), true);
  assert.equal(first.entry.retryRequired, true);
  assert.equal(first.entry.state, 'retry-required');
  const second = gateOutput(first.entry, { requestId: 'r-positive', candidate: makeTrial(), schemaInput: makeSchema(), evaluationId: 'eval-positive-2' });
  assert.equal(second.result.accepted, true, 'qualified retry must be delivered');
  assert.equal(second.result.code, null);
  assert.equal(second.result.retry, false);
  assert.deepEqual(second.result.value, makeTrial());
  assert.equal(second.entry.retryRequired, false);
  assert.equal(second.entry.attempts, 2);
  assert.equal(second.entry.state, 'accepted');
});

test('negative', () => {
  const rawTrial = makeTrial();
  rawTrial.field02 = 'gamma';
  const rawText = JSON.stringify(rawTrial);
  const rawObject = JSON.parse(rawText);
  assert.equal(rawObject.field02, 'gamma', 'ungated raw output carries the out-of-enum value');
  assert.equal(Object.keys(rawObject).length, 14, 'ungated raw output has 14 fields but no enum enforcement');
  const gated = gateOutput(null, { requestId: 'r-negative', candidate: rawText, schemaInput: makeSchema(), evaluationId: 'eval-negative-1' });
  assert.equal(gated.result.accepted, false);
  assert.equal(gated.result.retry, true);
  assert.equal(gated.result.code, 'candidate-violation');
});

test('schema requires exactly 14 unique required fields, definitions and enums', () => {
  const ok = normalizeSchema(makeSchema());
  assert.equal(ok.ok, true);
  assert.equal(ok.schema.required.length, 14);
  const s13 = makeSchema();
  s13.required = s13.required.slice(1);
  const r13 = validateTrialOutput(makeTrial(), s13);
  assert.equal(r13.accepted, false);
  assert.equal(r13.code, 'invalid-schema');
  assert.equal(r13.configError, true);
  assert.equal(r13.retry, false);
  const s15 = makeSchema();
  s15.required = [...s15.required, 'field15'];
  assert.equal(validateTrialOutput(makeTrial(), s15).code, 'invalid-schema');
  const sdup = makeSchema();
  sdup.required[1] = sdup.required[0];
  assert.equal(validateTrialOutput(makeTrial(), sdup).code, 'invalid-schema');
  const snoEnum = makeSchema();
  snoEnum.properties.field02 = { type: 'string' };
  snoEnum.properties.field14 = { type: 'integer' };
  assert.equal(validateTrialOutput(makeTrial(), snoEnum).code, 'invalid-schema');
  const sNoProp = makeSchema();
  delete sNoProp.properties.field07;
  assert.equal(validateTrialOutput(makeTrial(), sNoProp).code, 'invalid-schema');
  const noSchema = validateTrialOutput(makeTrial(), undefined);
  assert.equal(noSchema.code, 'missing-schema');
  assert.equal(noSchema.missingConfig, 'schema');
  assert.equal(noSchema.retry, false);
});

test('missing required field, enum, type and extra fields are blocked', () => {
  const missing = makeTrial();
  delete missing.field09;
  const rMissing = validateTrialOutput(missing, makeSchema());
  assert.equal(rMissing.accepted, false);
  assert.equal(rMissing.issues.some((item) => item.code === 'missing-required-field' && item.path === 'field09'), true);
  const badEnum = makeTrial();
  badEnum.field02 = 'gamma';
  const rEnum = validateTrialOutput(badEnum, makeSchema());
  assert.equal(rEnum.accepted, false);
  assert.equal(rEnum.issues.some((item) => item.code === 'enum-violation' && item.path === 'field02'), true);
  const badType = makeTrial();
  badType.field14 = 'two';
  const rType = validateTrialOutput(badType, makeSchema());
  assert.equal(rType.accepted, false);
  assert.equal(rType.issues.some((item) => item.code === 'type-violation' && item.path === 'field14'), true);
  assert.equal(rType.issues.some((item) => item.code === 'enum-violation' && item.path === 'field14'), true);
  const extra = makeTrial();
  extra.extraField = 'x';
  const rExtra = validateTrialOutput(extra, makeSchema());
  assert.equal(rExtra.accepted, false);
  assert.equal(rExtra.issues.some((item) => item.code === 'extra-field' && item.path === 'extraField'), true);
  const permissive = makeSchema();
  delete permissive.additionalProperties;
  const extraAllowed = makeTrial();
  extraAllowed.extraField = 'x';
  assert.equal(validateTrialOutput(extraAllowed, permissive).accepted, true);
});

test('JSON text candidates are parsed and invalid text is blocked', () => {
  const ok = validateTrialOutput(JSON.stringify(makeTrial()), makeSchema());
  assert.equal(ok.accepted, true);
  assert.deepEqual(ok.value, makeTrial());
  const notJson = validateTrialOutput('{not json', makeSchema());
  assert.equal(notJson.accepted, false);
  assert.equal(notJson.retry, true);
  assert.equal(notJson.issues[0].code, 'non-json');
  const notObj = validateTrialOutput('[1,2]', makeSchema());
  assert.equal(notObj.accepted, false);
  assert.equal(notObj.issues[0].code, 'not-object');
});

test('schema is pinned per request and duplicate evaluation is idempotent', () => {
  const schemaA = makeSchema();
  const first = gateOutput(null, { requestId: 'r-pin', candidate: makeTrial(), schemaInput: schemaA, evaluationId: 'eval-pin-1' });
  assert.equal(first.result.accepted, true);
  assert.equal(first.entry.attempts, 1);
  assert.equal(first.entry.state, 'accepted');
  const sameAgain = reduceGateState(first.entry, first.result);
  assert.equal(sameAgain, first.entry);
  const changed = makeSchema();
  changed.properties.field02.enum = ['alpha', 'gamma'];
  assert.equal(schemaHash(schemaA) === schemaHash(changed), false);
  assert.equal(schemaHash(schemaA), schemaHash(makeSchema()));
  const second = gateOutput(first.entry, { requestId: 'r-pin', candidate: makeTrial(), schemaInput: changed, evaluationId: 'eval-pin-2' });
  assert.equal(second.result.accepted, false);
  assert.equal(second.result.code, 'schema-pinned-conflict');
  assert.equal(second.result.configError, true);
  assert.equal(second.result.retry, false);
  assert.equal(second.entry.schemaHash, first.entry.schemaHash);
  assert.equal(second.entry.attempts, 2);
  assert.equal(second.entry.state, 'blocked');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx is required');
  const definitions = await ctx.tools.definitions();
  assert.equal(Array.isArray(definitions), true, 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some((item) => item?.name === TOOL_NAME), 'decode schema enforcer tool must be registered');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service.inspect === 'function', 'evaluation service must be readable');
  const requestId = 'rc-' + globalThis.crypto.randomUUID();
  const invalidCallId = 'rc-invalid-' + globalThis.crypto.randomUUID();
  const changedCallId = 'rc-schema-' + globalThis.crypto.randomUUID();
  const validCallId = 'rc-valid-' + globalThis.crypto.randomUUID();
  try {
    const schema = makeSchema();
    const bad = makeTrial();
    bad.field02 = 'gamma';
    const firstBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: invalidCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ requestId, candidate: bad, schema }),
      }],
      signal: new AbortController().signal,
    });
    const firstHit = firstBatch.results.find((item) => item.callId === invalidCallId);
    assert.ok(firstHit, 'invalid call result must be present');
    const firstItem = firstHit.result;
    assert.equal(firstItem.isError, false, firstItem.error?.message);
    assert.equal(firstItem.value.accepted, false, 'out-of-enum candidate must be blocked');
    assert.equal(firstItem.value.code, 'candidate-violation');
    assert.equal(firstItem.value.retry, true);
    assert.equal(firstItem.value.event, 'constraint-rejection');
    assert.equal(firstItem.value.issues.some((item) => item.code === 'enum-violation' && item.path === 'field02'), true);
    const gateAfterReject = service.inspect(undefined, requestId);
    assert.equal(gateAfterReject.found, true);
    assert.equal(gateAfterReject.retryRequired, true);
    assert.equal(gateAfterReject.status, 'retry-required');
    assert.equal(gateAfterReject.attempts, 1);
    const changedSchema = makeSchema();
    changedSchema.properties.field02.enum = ['alpha', 'gamma'];
    const changedBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: changedCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ requestId, candidate: makeTrial(), schema: changedSchema }),
      }],
      signal: new AbortController().signal,
    });
    const secondHit = changedBatch.results.find((item) => item.callId === changedCallId);
    assert.ok(secondHit, 'changed-schema call result must be present');
    const secondItem = secondHit.result;
    assert.equal(secondItem.isError, false, secondItem.error?.message);
    assert.equal(secondItem.value.accepted, false);
    assert.equal(secondItem.value.code, 'schema-pinned-conflict');
    assert.equal(secondItem.value.retry, false);
    const gateAfterConflict = service.inspect(undefined, requestId);
    assert.equal(gateAfterConflict.attempts, 2);
    assert.equal(gateAfterConflict.status, 'blocked');
    assert.equal(gateAfterConflict.retryRequired, false);
    const validBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: validCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ requestId, candidate: makeTrial(), schema: makeSchema() }),
      }],
      signal: new AbortController().signal,
    });
    const thirdHit = validBatch.results.find((item) => item.callId === validCallId);
    assert.ok(thirdHit, 'valid call result must be present');
    const thirdItem = thirdHit.result;
    assert.equal(thirdItem.isError, false, thirdItem.error?.message);
    assert.equal(thirdItem.value.accepted, true);
    assert.equal(thirdItem.value.retry, false);
    assert.equal(Object.keys(thirdItem.value.value).length, 14);
    assert.equal(thirdItem.value.value.field02, 'alpha');
    assert.equal(thirdItem.value.value.field14, 2);
    const gateAfterAccept = service.inspect(undefined, requestId);
    assert.equal(gateAfterAccept.attempts, 3);
    assert.equal(gateAfterAccept.status, 'accepted');
    assert.equal(gateAfterAccept.retryRequired, false);
  } finally {
    if (service && typeof service.release === 'function') service.release(undefined, requestId);
  }
}