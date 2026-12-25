// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionState,
  isGeoSearchToolName,
  isEmptyResultValue,
  extractQueryFromArgs,
  extractSearchObservations,
  searchObservationKey,
  buildRecoveryInstruction,
  orchestrateSearchObservations,
} from './index.mjs';

const searchCall = (id, query, name = 'esearch') => ({
  type: 'tool/call',
  data: { callId: id, name, arguments: { query } },
});

const searchResult = (id, results, name = 'esearch') => ({
  type: 'tool/result',
  data: { callId: id, name, result: { isError: false, value: { results } } },
});

test('positive', () => {
  const records = [
    searchCall('pos-call', 'p53'),
    searchResult('pos-call', []),
  ];
  const observations = extractSearchObservations(records);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].name, 'esearch');
  assert.equal(observations[0].query, 'p53');
  assert.equal(observations[0].empty, true);
  const decision = orchestrateSearchObservations(observations, createSessionState(), { maxAutoRecoveries: 1 });
  assert.equal(decision.action, 'continue');
  assert.equal(decision.reason, 'empty-results');
  assert.equal(decision.query, 'p53');
  assert.ok(decision.instruction.includes('p53'));
  assert.equal(decision.state.lastQuery, 'p53');
  assert.equal(decision.state.lastEmpty, true);
  assert.equal(decision.state.autoRecoveries, 1);
});

test('negative', () => {
  const records = [
    searchCall('neg-call', 'p53'),
    searchResult('neg-call', []),
  ];
  const observations = extractSearchObservations(records);
  const off = orchestrateSearchObservations(observations, createSessionState(), { maxAutoRecoveries: 1, active: false });
  assert.equal(off.action, 'none');
  assert.equal(off.reason, 'disabled');
  assert.equal(off.state.lastEmpty, false);
  assert.equal(off.state.autoRecoveries, 0);
  const nonEmptyRecords = [
    searchCall('neg-ok', 'p53'),
    searchResult('neg-ok', [{ accession: 'GSE1' }]),
  ];
  const nonEmptyObservations = extractSearchObservations(nonEmptyRecords);
  assert.equal(nonEmptyObservations.length, 1);
  assert.equal(nonEmptyObservations[0].empty, false);
  const none = orchestrateSearchObservations(nonEmptyObservations, createSessionState(), { maxAutoRecoveries: 1 });
  assert.equal(none.action, 'none');
  assert.equal(none.reason, 'non-empty-results');
  assert.equal(none.state.lastEmpty, false);
  assert.equal(none.state.autoRecoveries, 0);
});

test('empty-result-shapes', () => {
  assert.equal(isEmptyResultValue([]), true);
  assert.equal(isEmptyResultValue({ results: [] }), true);
  assert.equal(isEmptyResultValue({ results: [{ id: 'GSE1' }] }), false);
  assert.equal(isEmptyResultValue({ total: 0 }), true);
  assert.equal(isEmptyResultValue({ count: 2 }), false);
  assert.equal(isEmptyResultValue('[]'), true);
  assert.equal(isEmptyResultValue('{"records":[]}'), true);
  assert.equal(isEmptyResultValue('no results found'), true);
  assert.equal(isEmptyResultValue({ GSE: [], GSM: [{ id: 1 }] }), false);
  assert.equal(isEmptyResultValue({ GSE: [], GSM: [] }), true);
  assert.equal(isEmptyResultValue(null), false);
});

test('tool-name-and-query', () => {
  assert.equal(isGeoSearchToolName('esearch'), true);
  assert.equal(isGeoSearchToolName('search_geo'), true);
  assert.equal(isGeoSearchToolName('geo.esearch'), true);
  assert.equal(isGeoSearchToolName('download_geo_data'), false);
  assert.equal(isGeoSearchToolName('search'), false);
  assert.equal(extractQueryFromArgs({ query: ' p53 ' }), 'p53');
  assert.equal(extractQueryFromArgs('{"searchTerm":"gds methylation"}'), 'gds methylation');
  assert.equal(extractQueryFromArgs({ q: 123 }), '123');
  assert.equal(extractQueryFromArgs(null), '');
});

test('extraction-errors-and-other-tools', () => {
  const records = [
    searchCall('a', 'p53'),
    {
      type: 'tool/result',
      data: { callId: 'a', name: 'esearch', result: { isError: true, value: { results: [] } } },
    },
    searchCall('b', 'p53', 'download_geo_data'),
    {
      type: 'tool/result',
      data: { callId: 'b', name: 'download_geo_data', result: { isError: false, value: { results: [] } } },
    },
    searchCall('c', 'p53'),
    searchResult('c', [{ accession: 'GSE1' }]),
  ];
  const observations = extractSearchObservations(records);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].callId, 'c');
  assert.equal(observations[0].empty, false);
});

test('cap-missing-query-and-reset', () => {
  const initial = createSessionState();
  const first = orchestrateSearchObservations([
    { callId: 'one', name: 'esearch', query: 'p53', empty: true },
  ], initial, { maxAutoRecoveries: 1 });
  assert.equal(first.action, 'continue');
  assert.equal(first.state.autoRecoveries, 1);
  const second = orchestrateSearchObservations([
    { callId: 'two', name: 'esearch', query: 'p53', empty: true },
  ], first.state, { maxAutoRecoveries: 1 });
  assert.equal(second.action, 'none');
  assert.equal(second.reason, 'auto-recovery-cap');
  assert.equal(second.state.autoRecoveries, 1);
  const missing = orchestrateSearchObservations([
    { callId: 'three', name: 'esearch', query: '', empty: true },
  ], initial, { maxAutoRecoveries: 1 });
  assert.equal(missing.action, 'none');
  assert.equal(missing.reason, 'missing-query');
  assert.equal(missing.state.lastEmpty, true);
  assert.equal(missing.state.autoRecoveries, 0);
  const recovered = orchestrateSearchObservations([
    { callId: 'four', name: 'esearch', query: 'p53', empty: true },
    { callId: 'five', name: 'esearch', query: 'p53', empty: false },
  ], initial, { maxAutoRecoveries: 1 });
  assert.equal(recovered.action, 'none');
  assert.equal(recovered.reason, 'non-empty-results');
  assert.equal(recovered.state.autoRecoveries, 0);
  const afterFailure = orchestrateSearchObservations([
    { callId: 'six', name: 'esearch', query: 'p53', empty: false },
    { callId: 'seven', name: 'esearch', query: 'p53', empty: true },
  ], first.state, { maxAutoRecoveries: 1 });
  assert.equal(afterFailure.action, 'continue');
  assert.equal(afterFailure.state.autoRecoveries, 1);
});

test('keys-and-instruction', () => {
  assert.equal(searchObservationKey({ callId: 'abc', name: 'esearch', query: 'x', empty: true }), 'id:abc');
  assert.equal(searchObservationKey({ callId: '', name: 'esearch', query: 'x', empty: true }), 'sig:esearch:x:empty');
  const instruction = buildRecoveryInstruction('gds methylation');
  assert.ok(instruction.includes('gds methylation'));
  assert.ok(instruction.includes('continue'));
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('medGeoRecoveryOrchestration');
  assert.ok(service && typeof service.handleStep === 'function', 'orchestration service must be registered');
  const positiveId = `geo-recovery-runtime-pos-${globalThis.crypto.randomUUID()}`;
  const otherId = `geo-recovery-runtime-other-${globalThis.crypto.randomUUID()}`;
  try {
    assert.ok(service.getState(positiveId) === null, 'fresh session must have no orchestration state');
    const nonEmpty = service.handleStep(positiveId, [
      { callId: 'runtime-nonempty', name: 'esearch', query: 'p53', empty: false },
    ]);
    assert.equal(nonEmpty.action, 'none');
    assert.equal(nonEmpty.reason, 'non-empty-results');
    assert.equal(nonEmpty.state.lastEmpty, false);
    const triggered = service.handleStep(positiveId, [
      { callId: 'runtime-empty', name: 'esearch', query: 'p53', empty: true },
    ]);
    assert.equal(triggered.action, 'continue');
    assert.equal(triggered.reason, 'empty-results');
    assert.equal(triggered.query, 'p53');
    assert.ok(typeof triggered.instruction === 'string' && triggered.instruction.includes('p53'), 'continuation instruction must retain original query');
    assert.equal(triggered.state.lastEmpty, true);
    assert.equal(triggered.state.autoRecoveries, 1);
    const capped = service.handleStep(positiveId, [
      { callId: 'runtime-empty-2', name: 'esearch', query: 'p53', empty: true },
    ]);
    assert.equal(capped.action, 'none');
    assert.equal(capped.reason, 'auto-recovery-cap');
    const isolated = service.handleStep(otherId, [
      { callId: 'runtime-other-empty', name: 'esearch', query: 'other query', empty: true },
    ]);
    assert.equal(isolated.action, 'continue');
    assert.equal(isolated.query, 'other query');
    const reset = service.handleStep(otherId, [
      { callId: 'runtime-other-ok', name: 'esearch', query: 'other query', empty: false },
    ]);
    assert.equal(reset.action, 'none');
    assert.equal(reset.reason, 'non-empty-results');
    assert.equal(reset.state.lastEmpty, false);
    assert.equal(reset.state.autoRecoveries, 0);
  } finally {
    service.reset(positiveId);
    service.reset(otherId);
  }
}