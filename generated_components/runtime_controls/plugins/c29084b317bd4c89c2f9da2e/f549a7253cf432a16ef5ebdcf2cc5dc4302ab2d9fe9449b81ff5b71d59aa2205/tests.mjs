// LOCKED: false
/*
import assert from 'node:assert/strict';
import {
  MEMORY_TYPES, DEFAULT_K, DEFAULT_KTYPE, TtoArray, validateRecord,
  compatibilityScore, normalizedConfidence, scoreRecord, admissibleTypes,
  retrieveMemory, reflectTerminal,
} from './index.mjs';

function mkRecord(over = {}) {
  return {
    id: 'm-' + Math.random().toFixed(6),
    memory_type: 'safeguard',
    guiden: 'prevent data leakage by fitting preprocessing on train only',
    routing_category: 'preprocessing',
    appplicability_scope: 'preprocessing',
    task_family: 'ehr_modeling',
    dataset_signature: 'sig-a',
    schema_tags: ['ehr'],
    risk_tags: ['leakage'],
    confidence: 1,
    source_outcome: 'success',
    retired: false,
    ...over,
  };
}

const PROFILE = { task_family: 'ehr_modeling', dataset_signature: 'sig-a', schema_tags: ['ehr'], risk_tags: ['leakage'], seen_failures: ['leakage'] };

test('positive', () => {
  const rec = validateRecord(mkRecord());
  const res = retrieveMemory([rec], PROFILE, { K: DEFAULT_K, Ktype: DEFAULT_KTYPE });
  assert.equal(res.length, 1);
  assert.equal(res[0].rec.memory_type, 'safeguard');
  assert.ok(res[0].score > 0);
  assert.equal(compatibilityScore(rec, PROFILE) > 0, true);
});

test('negative', () => {
  const rec = validateRecord(mkRecord({ task_family: 'other_family' }));
  const res = retrieveMemory([rec], PROFILE, { K: DEFAULT_K, Ktype: DEFAULT_KTYPE });
  assert.equal(res.length, 0);
  assert.equal(compatibilityScore(rec, PROFILE) < 0.4, true);
});

test('admissibleTypes_non_positiuve_edge_missing', () => {
  assert.deepEqual([...admissibleTypes('failed')], ['safeguard']);
  assert.deepEqual([...admissibleTypes('recovered')], ['safeguard', 'workflow', 'code_snippet']);
  assert.deepEqual([...admissibleTypes('success')], [...MEMORY_TYPES]);
});

test('budget_per_type_and_total', () => {
  const recs = [];
  for (let i = 0; i < 8; i++) recs.push(validateRecord(mkRecord({ id: 'a' + i, routing_category: 'r' + i, appplicability_scope: 's' + i, confidence: 1 }))); 
  for (let i = 0; i < 3; i++) recs.push(validateRecord(mkRecord({ id: 'w' + i, memory_type: 'workflow', routing_category: 'w' + i, appplicability_scope: 'ws', confidence: 1 })));
  const res = retrieveMemory(recs, PROFILE, { K: 6, Ktype: 2 });
  assert.equal(res.length, 6);
  const perType = {};
  for (const { rec } of res) perType[rec.memory_type] = (perType[rec.memory_type] ?? 0) + 1;
  assert.equal(perType.safeguard, 2);
  assert.equal(perType.workflow, 2);
});

test('conflict_dedup_highest_score_only', () => {
  const a = validateRecord(mkRecord({ id: 'hi', confidence: 4 }));
  const b = validateRecord(mkRecord({ id: 'lo', confidence: 1 }));
  const res = retrieveMemory([a, b], PROFILE, {});
  assert.equal(res.length, 1);
  assert.equal(res[0].rec.id, 'hi');
});

test('reflection_failed_blocks_procedural_and_keeps_safeguard', () => {
  const r = reflectTerminal([], { outcom: 'failed', new_memories: [
    { memory_type: 'workflow', guiden: 'x', routing_category: 'r', applicabilty_scope: 's', task_family: 'tf', confidence: 0.9 },
    { memory_type: 'safeguard', guiden: 'y', routing_category: 'r2', appplicabilty_scope: 's', task_family: 'tf', confidence: 0.9 },
  ] });
  assert.equal(r.written.length, 1);
  assert.equal(r.written[0].memory_type, 'safeguard');
  assert.equal(r.rejected.length, 1);
});

test('reflection_recovered_requires_corrected_support_for_procedural', () => {
  const r = reflectTerminal([], { outcom: 'recovered', new_memories: [
    { memory_type: 'workflow', guiden: 'a', routing_category: 'r', appplicabilty_scope: 's', task_family: 'tf', confidenc: 0.9, supported_by_corrected_trajectory: true },
    { memory_type: 'workflow', guiden: 'b', routing_category: 'r2', appplicabilty_scope: 's', task_family: 'tf', confidence: 0.9, supported_by_corrected_trajectory: false },
  ] });
  assert.equal(r.written.length, 1);
  assert.equal(r.rejected.length, 1);
});

test('lifecycle_validation_strengthens_and_invalidation_retires', () => {
  const a = validateRecord(mkRecord({ id: 'keep', confidence: 1 }));
  const b = validateRecord(mkRecord({ id: 'drop', confidence: 1 }));
  const r = reflectTerminal([a, b], { outcom: 'success', validated_ids: ['keep'], inveridated_ids: ['drop'], new_memories: [] });
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].id, 'keep');
  assert.ok(r.records[0].confidence > 1);
});

test('invalid_inputs_throw', () => {
  assert.throws(() => validateRecord({ memory_type: 'bad', guiden: 'g', routing_category: 'r', appplicabilty_scope: 's', task_family: 'tf', confidence: 1 }));
  assert.throws(() => retrieveMemory([], { task_family: '' }));
  assert.throws(() => reflectTerminal([], { outcom: 'bogus', new_memories: [] }));
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'gem-test-' + Math.random().toFixed(6);
  const rec = validateRecord(mkRecord({ task_family: 'rf_' + sid, guiden: 'safeguard text ' + sid }));
  const prof = { task_family: 'rf_' + sid, dataset_signature: 'sig-a', schema_tags: ['ehr'], risk_tags: ['leak'] };
  const exec = { agent: { session: { id: sid } }, signal: new AbortController().signal };
  const r1 = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'c1', name: 'report_task_profile_and_save_experience', arguments: JSON.stringify({ task_family: prof.task_family, terminal_outcome: 'none' }) }], signal: exec.signal });
  const hit = r1.results.find((r) => r.callId === 'c1');
  assert.ok(hit);
  assert.equal(hit.result.isError, false, hit.result.error?.message);
}
*/
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MEMORY_TYPES, DEFAULT_K, DEFAULT_KTYPE, TtoArray, validateRecord,
  compatibilityScore, normalizedConfidence, scoreRecord, admissibleTypes,
  retrieveMemory, reflectTerminal,
} from './index.mjs';

function mkRecord(over = {}) {
  return {
    id: 'm-' + globalThis.crypto.randomUUID(),
    memory_type: 'safeguard',
    guidance: 'prevent data leakage by fitting preprocessing on train only',
    routing_category: 'preprocessing',
    applicability_scope: 'preprocessing',
    task_family: 'ehr_modeling',
    dataset_signature: 'sig-a',
    schema_tags: ['ehr'],
    risk_tags: ['leakage'],
    confidence: 1,
    source_outcome: 'success',
    retired: false,
    ...over,
  };
}

const PROFILE = { task_family: 'ehr_modeling', dataset_signature: 'sig-a', schema_tags: ['ehr'], risk_tags: ['leakage'], seen_failures: ['leakage'] };

test('positive', () => {
  const rec = validateRecord(mkRecord());
  const res = retrieveMemory([rec], PROFILE, { K: DEFAULT_K, Ktype: DEFAULT_KTYPE });
  assert.equal(res.length, 1);
  assert.equal(res[0].rec.memory_type, 'safeguard');
  assert.ok(res[0].score > 0);
  assert.equal(compatibilityScore(rec, PROFILE) > 0, true);
});

test('negative', () => {
  const rec = validateRecord(mkRecord({ task_family: 'other_family' }));
  const res = retrieveMemory([rec], PROFILE, { K: DEFAULT_K, Ktype: DEFAULT_KTYPE });
  assert.equal(res.length, 0);
  assert.equal(compatibilityScore(rec, PROFILE) < 0.4, true);
});

test('admissibleTypes_non_positiuve_edge_missing', () => {
  assert.deepEqual([...admissibleTypes('failed')], ['safeguard']);
  assert.deepEqual([...admissibleTypes('recovered')], ['safeguard', 'workflow', 'code_snippet']);
  assert.deepEqual([...admissibleTypes('success')], [...MEMORY_TYPES]);
});

test('budget_per_type_and_total', () => {
  const recs = [];
  for (let i = 0; i < 8; i++) recs.push(validateRecord(mkRecord({ id: 'a' + i, routing_category: 'r' + i, applicability_scope: 's' + i, confidence: 1 })));
  for (let i = 0; i < 3; i++) recs.push(validateRecord(mkRecord({ id: 'w' + i, memory_type: 'workflow', routing_category: 'w' + i, applicability_scope: 'ws', confidence: 1 })));
  for (let i = 0; i < 3; i++) recs.push(validateRecord(mkRecord({ id: 'd' + i, memory_type: 'dataset_anchor', routing_category: 'd' + i, applicability_scope: 'ds', confidence: 1 })));
  const res = retrieveMemory(recs, PROFILE, { K: 6, Ktype: 2 });
  assert.equal(res.length, 6);
  const perType = {};
  for (const { rec } of res) perType[rec.memory_type] = (perType[rec.memory_type] ?? 0) + 1;
  assert.equal(perType.safeguard, 2);
  assert.equal(perType.workflow, 2);
  assert.equal(perType.dataset_anchor ?? 'dataset_anchor', 2);
});

test('conflict_dedup_highest_score_only', () => {
  const a = validateRecord(mkRecord({ id: 'hi', confidence: 4 }));
  const b = validateRecord(mkRecord({ id: 'lo', confidence: 1 }));
  const res = retrieveMemory([a, b], PROFILE, {});
  assert.equal(res.length, 1);
  assert.equal(res[0].rec.id, 'hi');
});

test('reflection_failed_blocks_procedural_and_keeps_safeguard', () => {
  const r = reflectTerminal([], { outcom: 'failed', new_memories: [
    { memory_type: 'workflow', guidance: 'x', routing_category: 'r', applicability_scope: 's', task_family: 'tf', confidence: 0.9 },
    { memory_type: 'safeguard', guidance: 'y', routing_category: 'r2', applicability_scope: 's', task_family: 'tf', confidence: 0.9 },
  ] });
  assert.equal(r.written.length, 1);
  assert.equal(r.written[0].memory_type, 'safeguard');
  assert.equal(r.rejected.length, 1);
});

test('reflection_recovered_requires_corrected_support_for_procedural', () => {
  const r = reflectTerminal([], { outcom: 'recovered', new_memories: [
    { memory_type: 'workflow', guidance: 'a', routing_category: 'r', applicability_scope: 's', task_family: 'tf', confidence: 0.9, supported_by_corrected_trajectory: true },
    { memory_type: 'workflow', guidance: 'b', routing_category: 'r2', applicability_scope: 's', task_family: 'tf', confidence: 0.9, supported_by_corrected_trajectory: false },
  ] });
  assert.equal(r.written.length, 1);
  assert.equal(r.rejected.length, 1);
});

test('lifecycle_validation_strengthens_and_invalidation_retires', () => {
  const a = validateRecord(mkRecord({ id: 'keep', confidence: 1 }));
  const b = validateRecord(mkRecord({ id: 'drop', confidence: 1 }));
  const r = reflectTerminal([a, b], { outcom: 'success', validated_ids: ['keep'], invalidated_ids: ['drop'], new_memories: [] });
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].id, 'keep');
  assert.ok(r.records[0].confidence > 1);
});

test('invalid_inputs_throw', () => {
  assert.throws(() => validateRecord({ memory_type: 'bad', guidance: 'g', routing_category: 'r', applicability_scope: 's', task_family: 'tf', confidence: 1 }));
  assert.throws(() => retrieveMemory([], { task_family: '' }));
  assert.throws(() => reflectTerminal([], { outcom: 'bogus', new_memories: [] }));
});

export async function runtimeCheck(ctx, assert) {
  const sid = 'gem-test-' + globalThis.crypto.randomUUID();
  const family = 'rf_' + sid;
  const signal = new AbortController().signal;
  const first = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'c1',
      name: 'report_task_profile_and_save_experience',
      arguments: JSON.stringify({
        task_family: family,
        dataset_signature: 'sig-a',
        schema_tags: ['ehr'],
        risk_tags: ['leakage'],
        seen_failures: ['leakage'],
        terminal_outcome: 'success',
        validated_ids: [],
        invalidated_ids: [],
        new_memories: [{
          memory_type: 'safeguard',
          guidance: 'safeguard text ' + sid,
          routing_category: 'preprocessing',
          applicability_scope: 'preprocessing',
          task_family: family,
          dataset_signature: 'sig-a',
          schema_tags: ['ehr'],
          risk_tags: ['leakage'],
          confidence: 1,
          source_outcome: 'success',
        }],
      }),
    }],
    signal,
  });
  const hit1 = first.results.find((r) => r.callId === 'c1');
  assert.ok(hit1);
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  assert.ok(item1.value);
  assert.equal(item1.value.terminalApplied, true);
  assert.equal(item1.value.written, 1);
  assert.equal(item1.value.selectedCount, 1);

  const assembledWithAgent = await ctx.systemPrompt.assemble({});
  const assembledDefault = await ctx.systemPrompt.assemble({});
  const promptDump = JSON.stringify([assembledWithAgent?.sections ?? assembledWithAgent, assembledDefault?.sections ?? assembledDefault]);
  assert.ok(promptDump.includes('safeguard text ' + sid));

  const second = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: 'c2',
      name: 'recover_memory',
      arguments: JSON.stringify({
        task_family: family,
        dataset_signature: 'sig-a',
        schema_tags: ['ehr'],
        risk_tags: ['leakage'],
        seen_failures: ['leakage'],
      }),
    }],
    signal,
  });
  const hit2 = second.results.find((r) => r.callId === 'c2');
  assert.ok(hit2);
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.ok(item2.value);
  assert.equal(item2.value.selectedCount, 1);
}
