// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_NAME,
  VALID_PROVENANCE_TAGS,
  parseProvenanceParameters,
  filterProvenanceParameters,
  buildFilteredPrompt,
  createContextStore,
  setContextParameters,
  readContextPrompt
} from './index.mjs';

test('positive', () => {
  const raw = [
    { name: 'pos_spo2', value: 91, provenanceTag: 'device-verified' },
    { name: 'pos_activity', value: 'walking', provenanceTag: 'patient-reported' },
    { name: 'pos_baseline', value: 'COPD-baseline', provenanceTag: 'EHR-derived' },
    { name: 'pos_inferred', value: 'LLM-guess-pos', provenanceTag: 'inferred' }
  ];
  const filtered = filterProvenanceParameters(raw);
  assert.equal(filtered.length, 3);
  assert.equal(filtered[0].name, 'pos_spo2');
  assert.equal(filtered[1].name, 'pos_activity');
  assert.equal(filtered[2].name, 'pos_baseline');
  for (let index = 0; index < filtered.length; index += 1) {
    assert.ok(filtered[index].provenanceTag !== 'inferred');
  }
  const promptText = buildFilteredPrompt(raw);
  assert.ok(promptText.includes('pos_spo2'));
  assert.ok(promptText.includes('pos_activity'));
  assert.ok(promptText.includes('pos_baseline'));
  assert.ok(!promptText.includes('pos_inferred'));
  assert.ok(!promptText.includes('LLM-guess-pos'));

  const store = createContextStore();
  const update = setContextParameters(store, 'session:positive', raw);
  assert.equal(update.filtered.length, 3);
  const assembled = readContextPrompt(store, 'session:positive');
  assert.ok(assembled.includes('pos_spo2'));
  assert.ok(!assembled.includes('pos_inferred'));
  assert.equal(readContextPrompt(store, 'session:other'), '');
});

test('negative', () => {
  const rawFixture = [
    { name: 'neg_kept', value: 'kept-neg-value', provenanceTag: 'patient-reported' },
    { name: 'neg_inferred', value: 'inferred-neg-value', provenanceTag: 'inferred' }
  ];
  assert.ok(JSON.stringify(rawFixture).includes('inferred-neg-value'));
  const store = createContextStore();
  assert.equal(readContextPrompt(store, 'default'), '');
  assert.equal(readContextPrompt(store, 'session:negative'), '');

  const onlyInferredStore = createContextStore();
  setContextParameters(onlyInferredStore, 'default', [
    { name: 'neg_only_inferred', value: 'inferred-only-value', provenanceTag: 'inferred' }
  ]);
  assert.equal(readContextPrompt(onlyInferredStore, 'default'), '');
});

test('supports exactly the four original provenance tags', () => {
  assert.equal(VALID_PROVENANCE_TAGS.length, 4);
  assert.equal(VALID_PROVENANCE_TAGS.join('|'), 'device-verified|patient-reported|EHR-derived|inferred');
  const raw = [
    { name: 'cat_d', value: 'd', provenanceTag: 'device-verified' },
    { name: 'cat_p', value: 'p', provenanceTag: 'patient-reported' },
    { name: 'cat_e', value: 'e', provenanceTag: 'EHR-derived' },
    { name: 'cat_i', value: 'i', provenanceTag: 'inferred' }
  ];
  const names = filterProvenanceParameters(raw).map((item) => item.name).join('|');
  assert.equal(names, 'cat_d|cat_p|cat_e');
});

test('accepts serialized JSON arrays and empty input', () => {
  const parsed = parseProvenanceParameters(JSON.stringify([
    { name: 'json_kept', value: 7, provenanceTag: 'EHR-derived' }
  ]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'json_kept');
  assert.equal(parsed[0].value, 7);
  assert.equal(buildFilteredPrompt([]), '');
  assert.equal(buildFilteredPrompt(JSON.stringify([])), '');
});

test('rejects missing or unknown provenance tags without updating state', () => {
  const store = createContextStore();
  setContextParameters(store, 'default', [
    { name: 'valid_kept', value: 1, provenanceTag: 'device-verified' }
  ]);
  const before = readContextPrompt(store, 'default');
  assert.ok(before.includes('valid_kept'));

  let missing = null;
  try {
    setContextParameters(store, 'default', [{ name: 'missing_tag', value: 2 }]);
  } catch (error) {
    missing = error;
  }
  assert.ok(missing !== null);
  assert.ok(missing.message.includes('provenanceTag'));
  assert.equal(readContextPrompt(store, 'default'), before);

  let unknown = null;
  try {
    setContextParameters(store, 'default', [{ name: 'unknown_tag', value: 3, provenanceTag: 'LLM-generated' }]);
  } catch (error) {
    unknown = error;
  }
  assert.ok(unknown !== null);
  assert.ok(unknown.message.includes('provenanceTag'));
  assert.equal(readContextPrompt(store, 'default'), before);

  let malformed = null;
  try {
    setContextParameters(store, 'default', 'not-json');
  } catch (error) {
    malformed = error;
  }
  assert.ok(malformed !== null);
  assert.equal(readContextPrompt(store, 'default'), before);
});

test('does not mutate input records', () => {
  const raw = [{ name: 'mut_inferred', value: { nested: [1, 2] }, provenanceTag: 'inferred' }];
  const snapshot = JSON.stringify(raw);
  filterProvenanceParameters(raw);
  buildFilteredPrompt(raw);
  assert.equal(JSON.stringify(raw), snapshot);
});

export async function runtimeCheck(ctx, assert) {
  const uniq = (typeof globalThis === 'object' && globalThis !== null && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function')
    ? globalThis.crypto.randomUUID()
    : String(Date.now()) + '-' + String(Math.floor(Math.random() * 1000000000));
  const prefix = 'rc-' + uniq;
  let callSeq = 0;

  async function runRaw(parameters) {
    callSeq += 1;
    const callId = 'call-' + prefix + '-' + callSeq;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ parameters: parameters })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    return hit.result;
  }

  async function runTool(parameters) {
    const item = await runRaw(parameters);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  function collectText(value, out, depth) {
    if (depth > 6) {
      return;
    }
    if (typeof value === 'string') {
      out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        collectText(value[index], out, depth + 1);
      }
      return;
    }
    if (value !== null && typeof value === 'object') {
      if (value instanceof Map) {
        for (const entry of value) {
          collectText(entry[1], out, depth + 1);
        }
        return;
      }
      for (const key of Object.keys(value)) {
        collectText(value[key], out, depth + 1);
      }
    }
  }

  async function contextText() {
    const assembled = await ctx.systemPrompt.assemble({});
    const parts = [];
    collectText(assembled?.sections, parts, 0);
    collectText(assembled?.contexts, parts, 0);
    return parts.join('\n');
  }

  const keptDeviceName = prefix + '-device';
  const keptPatientName = prefix + '-patient';
  const keptEhrName = prefix + '-ehr';
  const inferredName = prefix + '-inferred';
  const inferredValue = 'value-' + prefix + '-inferred';
  const mixedRecord = [
    { name: keptDeviceName, value: 'value-' + prefix + '-device', provenanceTag: 'device-verified' },
    { name: keptPatientName, value: 'value-' + prefix + '-patient', provenanceTag: 'patient-reported' },
    { name: keptEhrName, value: 'value-' + prefix + '-ehr', provenanceTag: 'EHR-derived' },
    { name: inferredName, value: inferredValue, provenanceTag: 'inferred' }
  ];

  try {
    await runTool([]);
    const beforeText = await contextText();
    assert.ok(!beforeText.includes(keptDeviceName));
    assert.ok(!beforeText.includes(inferredName));

    const filteredValue = await runTool(mixedRecord);
    assert.equal(filteredValue.filteredParameters.length, 3);
    assert.equal(filteredValue.excludedInferredCount, 1);
    assert.equal(filteredValue.filteredParameters[0].name, keptDeviceName);
    assert.equal(filteredValue.filteredParameters[1].name, keptPatientName);
    assert.equal(filteredValue.filteredParameters[2].name, keptEhrName);
    assert.ok(!filteredValue.filteredPrompt.includes(inferredName));
    assert.ok(!filteredValue.filteredPrompt.includes(inferredValue));
    assert.ok(filteredValue.filteredPrompt.includes('value-' + prefix + '-device'));

    const afterText = await contextText();
    assert.ok(afterText.includes(keptDeviceName));
    assert.ok(afterText.includes('value-' + prefix + '-device'));
    assert.ok(afterText.includes(keptPatientName));
    assert.ok(afterText.includes(keptEhrName));
    assert.ok(!afterText.includes(inferredName));
    assert.ok(!afterText.includes(inferredValue));

    const onlyInferredName = prefix + '-only-inferred';
    const onlyInferredValue = 'value-' + prefix + '-only-inferred';
    const onlyInferred = await runTool([{
      name: onlyInferredName,
      value: onlyInferredValue,
      provenanceTag: 'inferred'
    }]);
    assert.equal(onlyInferred.filteredParameters.length, 0);
    assert.equal(onlyInferred.filteredPrompt, '');
    const afterOnly = await contextText();
    assert.ok(!afterOnly.includes(onlyInferredName));
    assert.ok(!afterOnly.includes(onlyInferredValue));

    const invalidName = prefix + '-missing-tag';
    const invalidItem = await runRaw([{ name: invalidName, value: 'x' }]);
    assert.equal(invalidItem.isError, true);
    assert.ok(String(invalidItem.error?.message).includes('provenanceTag'));
    const afterInvalid = await contextText();
    assert.ok(!afterInvalid.includes(invalidName));
  } finally {
    try {
      await runRaw([]);
    } catch (_ignored) {
    }
  }
}