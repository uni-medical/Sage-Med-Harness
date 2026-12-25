// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  resolveLevelRules,
  parseFragmentInput,
  filterFragment,
  prepareContextFragment,
  resolveSessionKey,
  createResearchContextStore,
  assembleSessionContext
} from './index.mjs';
const RAW_ID = 'PT-EXAMPLE-0001';
const RAW_NAME = 'Jane Example';
const RAW_DATE = '2026-01-02';
const FREE_TEXT = 'Unstructured clinical narrative should not pass';
function expectedHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}
function gatherText(value, seen = new Set(), depth = 0) {
  if (typeof value === 'string') return value + ' ';
  if (depth > 8 || value === null || typeof value !== 'object') return '';
  if (seen.has(value)) return '';
  seen.add(value);
  if (Array.isArray(value)) {
    let out = '';
    for (const item of value) out += gatherText(item, seen, depth + 1);
    return out;
  }
  let out = '';
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (typeof child !== 'function') out += gatherText(child, seen, depth + 1);
  }
  return out;
}
test('positive', () => {
  const resolved = resolveLevelRules({});
  assert.ok(resolved);
  const input = JSON.stringify({
    PatientID: RAW_ID,
    PatientName: RAW_NAME,
    StudyDate: RAW_DATE,
    ClinicalNote: FREE_TEXT
  });
  const result = prepareContextFragment(input, resolved.rules);
  assert.equal(result.ok, true);
  assert.equal(result.records.length, 1);
  assert.equal(result.dropped, 1);
  const record = result.records[0];
  const expectedId = expectedHash(RAW_ID);
  assert.equal(record.PatientID.length, 16);
  assert.equal(record.PatientID, expectedId);
  assert.equal(record.PatientName, 'ANONYMIZED');
  assert.equal(record.StudyDate, 'REDACTED');
  assert.equal('ClinicalNote' in record, false);
  const store = createResearchContextStore();
  store.put('default', result.records);
  const section = assembleSessionContext(store, undefined);
  assert.ok(section.includes('medctx-phisafe L2 sanitized research context'));
  assert.ok(section.includes(expectedId));
  assert.ok(!section.includes(RAW_ID));
  assert.ok(!section.includes(RAW_NAME));
  assert.ok(!section.includes(RAW_DATE));
  assert.ok(!section.includes(FREE_TEXT));
});
test('negative', () => {
  const rawInput = {
    PatientID: RAW_ID,
    PatientName: RAW_NAME,
    StudyDate: RAW_DATE,
    ClinicalNote: FREE_TEXT
  };
  const store = createResearchContextStore();
  const section = assembleSessionContext(store, undefined);
  assert.equal(section, '');
  assert.equal(rawInput.PatientID, RAW_ID);
  assert.equal(rawInput.PatientName, RAW_NAME);
  assert.equal(rawInput.StudyDate, RAW_DATE);
  assert.equal(rawInput.ClinicalNote, FREE_TEXT);
  assert.equal(resolveSessionKey(undefined), 'default');
});
test('unstructured and invalid JSON are rejected', () => {
  const resolved = resolveLevelRules({});
  const unstructured = prepareContextFragment('PatientID: ' + RAW_ID + ' ; note: ' + FREE_TEXT, resolved.rules);
  assert.equal(unstructured.ok, false);
  assert.equal(unstructured.reason, 'unstructured_text_rejected');
  assert.deepEqual(unstructured.records, []);
  const invalid = parseFragmentInput('{ PatientID: ');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, 'invalid_json');
  const empty = parseFragmentInput('   ');
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'empty_fragment');
});
test('level rules support delete and mask and fail closed when absent', () => {
  assert.equal(resolveLevelRules({ level: 'department' }), null);
  const resolved = resolveLevelRules({
    level: 'department',
    levels: {
      department: {
        PatientID: { action: 'delete' },
        PatientName: { action: 'replace', value: 'MASKED-NAME' },
        StudyDate: { action: 'mask', maskChar: '#', keepPrefix: 2, keepSuffix: 1 }
      }
    }
  });
  assert.ok(resolved);
  assert.equal(resolved.level, 'department');
  const result = prepareContextFragment(JSON.stringify({
    PatientID: RAW_ID,
    PatientName: RAW_NAME,
    StudyDate: RAW_DATE
  }), resolved.rules);
  assert.equal(result.ok, true);
  assert.equal(result.records.length, 1);
  const record = result.records[0];
  assert.equal('PatientID' in record, false);
  assert.equal(record.PatientName, 'MASKED-NAME');
  assert.equal(record.StudyDate, '20#######2');
  assert.equal(result.dropped, 1);
  assert.equal(filterFragment({ PatientID: RAW_ID }, { PatientID: { action: 'unknown' } }).ok, false);
  assert.equal(filterFragment({ PatientID: RAW_ID }, { PatientID: { action: 'replace' } }).ok, false);
});
test('session context is isolated and clearable', () => {
  const resolved = resolveLevelRules({});
  const a = prepareContextFragment(JSON.stringify({ PatientID: 'PT-A-1' }), resolved.rules);
  const b = prepareContextFragment(JSON.stringify({ PatientID: 'PT-B-1' }), resolved.rules);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const store = createResearchContextStore();
  store.put('session:a', a.records);
  store.put('session:b', b.records);
  const textA = assembleSessionContext(store, { session: { id: 'a' } });
  const textB = assembleSessionContext(store, { session: { id: 'b' } });
  const textOther = assembleSessionContext(store, { agent: { session: { id: 'c' } } });
  assert.ok(textA.includes(expectedHash('PT-A-1')));
  assert.ok(!textA.includes(expectedHash('PT-B-1')));
  assert.ok(textB.includes(expectedHash('PT-B-1')));
  assert.equal(textOther, '');
  assert.equal(resolveSessionKey({ agent: { session: { id: 'x' } } }), 'session:x');
  assert.equal(resolveSessionKey({ session: { id: 'y' } }), 'session:y');
  store.delete('session:a');
  assert.equal(assembleSessionContext(store, { session: { id: 'a' } }), '');
  store.clear();
  assert.equal(assembleSessionContext(store, { session: { id: 'b' } }), '');
});
export async function runtimeCheck(ctx, assert) {
  const token = globalThis.crypto.randomUUID();
  const toolName = 'medctx_phisafe_load_fragment';
  const rawId = 'PT-' + token;
  const rawName = 'NAME-' + token;
  const rawDate = '2026-02-14';
  const freeText = 'FREE-' + token;
  const fragment = JSON.stringify({
    PatientID: rawId,
    PatientName: rawName,
    StudyDate: rawDate,
    ClinicalNote: freeText
  });
  const runTool = async (id, fragmentText) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify({ fragment: fragmentText }) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(result => result.callId === id);
    assert.ok(hit);
    return hit.result;
  };
  try {
    const callId = 'load-' + token;
    const item = await runTool(callId, fragment);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true);
    assert.equal(item.value.stored, true);
    assert.equal(item.value.level, 'patient');
    const expectedId = createHash('sha256').update(rawId, 'utf8').digest('hex').slice(0, 16);
    const assembled = await ctx.systemPrompt.assemble({});
    const assembledText = gatherText(assembled);
    assert.ok(assembledText.includes('medctx-phisafe L2 sanitized research context'));
    assert.ok(assembledText.includes(expectedId));
    assert.ok(assembledText.includes('ANONYMIZED'));
    assert.ok(assembledText.includes('REDACTED'));
    assert.ok(!assembledText.includes(rawId));
    assert.ok(!assembledText.includes(rawName));
    assert.ok(!assembledText.includes(rawDate));
    assert.ok(!assembledText.includes(freeText));
    const badId = 'free-' + token;
    const badItem = await runTool(badId, freeText);
    assert.equal(badItem.isError, false, badItem.error?.message);
    assert.equal(badItem.value.ok, false);
    assert.equal(badItem.value.reason, 'unstructured_text_rejected');
    assert.equal(badItem.value.stored, false);
    const afterBad = gatherText(await ctx.systemPrompt.assemble({}));
    assert.ok(!afterBad.includes(freeText));
    assert.ok(!afterBad.includes('medctx-phisafe L2 sanitized research context'));
  } finally {
    try {
      await runTool('cleanup-' + token, JSON.stringify({ medctx_cleanup: token }));
    } catch (error) {
      void error;
    }
  }
}