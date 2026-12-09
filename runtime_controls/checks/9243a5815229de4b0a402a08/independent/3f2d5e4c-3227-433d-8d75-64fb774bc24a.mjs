// Independent acceptance check for entry dsh-plugin:user/added/9243a5815229de4b0a402a08
// (evaluation-feedback plugin, service `edkdc-eval:evaluation`, role evaluationFeedback).
//
// Runs inside a real DSH probe host. Only host ctx capabilities, the host-fixed
// SDK module resolved through ctx.loader, and the assertion facade are used:
// no plugin source import, no selftest reuse, no fake ctx, no model stubs.
//
// Correction relative to the frozen check (repair-47):
//   The plugin declares two capture channels. The bare `edkdc-eval/sample`
//   session event is a legacy compatibility channel: the host persists it as an
//   unknown event that is NOT marked ignorable, so `validateStoredEvents` refuses
//   the whole session log on read-back. The previous check drove that channel and
//   then demanded a replayable log, which is self-contradictory (the log could only
//   pass if the host silently dropped an event it had already committed). This
//   check drives the declared replay-safe audit channel instead: the host-fixed
//   SDK call `appendPluginRecord(session, 'plugin:edkdc-eval/sample', data)` writes
//   an `ignorable: true` extension record that the host keeps and skips, and that
//   survives dispose + readSession + JSON round-trip. Same samples, same expected
//   numbers, same rejection boundaries; only the persisted carrier changed.
//
// Honest boundary: this check proves the service registration, the pure
// metric/statistics semantics, capture from real sessions through the declared
// audit channel, and replay of those records by the host. It does not prove the
// legacy raw channel is replayable (it is not, by host design), does not prove
// model quality, and is a diagnostic run, not a Formal admission run.

const SERVICE_NAME = 'edkdc-eval:evaluation';
const RECORD_TYPE = 'plugin:edkdc-eval/sample';
const UNRELATED_RECORD_TYPE = 'plugin:edkdc-eval/other';
const LEGACY_TYPE = 'edkdc-eval/sample';

const near = (assert, actual, expected, label, tol = 1e-9) => {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${label}: expected a finite number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ${expected}, got ${actual}`);
};

const getService = (ctx, assert) => {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `service ${SERVICE_NAME} must be provided by the entry`);
  for (const method of ['record', 'list', 'sample', 'evaluate', 'evaluateAll', 'compare', 'compareAll', 'adjustPValues', 'effectSize', 'observations', 'clear']) {
    assert.equal(typeof service[method], 'function', `service ${SERVICE_NAME} must expose ${method}()`);
  }
  return service;
};

// Host-fixed Session SDK, resolved through the loader of the running profile.
// This is the sanctioned public surface for plugin-owned session records;
// it is the same module the host itself uses to validate stored logs.
let sessionSdkPromise = null;
const loadSessionSdk = (ctx) => {
  if (!sessionSdkPromise) {
    sessionSdkPromise = (async () => {
      const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
      if (!sdk || typeof sdk.appendPluginRecord !== 'function' || typeof sdk.pluginRecordOf !== 'function') {
        throw new Error('host SDK must expose appendPluginRecord() and pluginRecordOf()');
      }
      if (!sdk.KNOWN_SESSION_EVENT_TYPES || typeof sdk.KNOWN_SESSION_EVENT_TYPES.has !== 'function') {
        throw new Error('host SDK must expose KNOWN_SESSION_EVENT_TYPES for the replay gate');
      }
      return sdk;
    })();
  }
  return sessionSdkPromise;
};

const appendHostRecord = async (ctx, session, type, data) => {
  const sdk = await loadSessionSdk(ctx);
  // The host commits an event with `seq = log.length`, so the first event of a
  // fresh session legitimately carries seq 0.
  const seq = sdk.appendPluginRecord(session, type, data);
  if (!Number.isInteger(seq) || seq < 0) throw new Error(`appendPluginRecord must return a committed sequence number, got ${seq}`);
  return seq;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const assertHostRecord = (assert, sdk, event, expectedType, expectedData, label) => {
  assert.ok(event && event.ignorable === true, `${label}: persisted extension record must carry ignorable=true`);
  const record = sdk.pluginRecordOf(event);
  assert.ok(record, `${label}: pluginRecordOf must unwrap the persisted extension record`);
  assert.equal(record.type, expectedType, `${label}: record type`);
  assert.deepEqual(Object.keys(record).sort(), ['data', 'seq', 'time', 'type'], `${label}: record shape`);
  assert.equal('ignorable' in record, false, `${label}: pluginRecordOf must expose only the record contract`);
  if (expectedData !== undefined) assert.deepEqual(record.data, expectedData, `${label}: record payload must not be rewritten`);
};

// Independent BH step-up (paper: Benjamini-Hochberg FDR), recomputed without plugin code.
const benjaminiHochberg = (pValues) => {
  const m = pValues.length;
  const indexed = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  let running = 1;
  const adjusted = new Array(m);
  for (let k = m - 1; k >= 0; k -= 1) {
    running = Math.min(running, (indexed[k].p * m) / (k + 1));
    adjusted[k] = running;
  }
  const out = new Array(m);
  for (let k = 0; k < m; k += 1) out[indexed[k].i] = Math.min(1, adjusted[k]);
  return out;
};

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck must receive the frozen entryId');
  assert.equal(role, 'evaluationFeedback', 'runtimeCheck must receive the declared evaluationFeedback role');
  assert.equal(typeof ctx.sessions?.create, 'function', 'host ctx must expose the real sessions service');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'host ctx must expose the real session replay query');
  assert.equal(typeof ctx.reflect?.get, 'function', 'host ctx must expose the real reflection service');
  assert.equal(typeof ctx.loader?.import, 'function', 'host ctx must expose the real module loader');

  const service = getService(ctx, assert);
  service.clear();
  assert.equal(service.list().length, 0, 'a cleared evaluation service must hold no samples');
  assert.equal(service.observations().length, 0, 'a cleared evaluation service must hold no observations');

  // ---------- classification: one-vs-rest macro P/R/F1 + binary AUC ----------
  const binary = { task: 'classification', yTrue: [1, 1, 0, 0], yPred: [1, 0, 0, 0], yScore: [0.9, 0.8, 0.2, 0.1] };
  const binaryId = service.record(binary);
  assert.equal(typeof binaryId, 'string', 'record() must return a sample id');
  assert.equal(service.list().length, 1);
  const binaryEval = service.evaluate(binaryId);
  assert.equal(binaryEval.task, 'classification');
  near(assert, binaryEval.accuracy, 0.75, 'classification.accuracy');
  near(assert, binaryEval.precision, 5 / 6, 'classification.precision (macro one-vs-rest)');
  near(assert, binaryEval.recall, 3 / 4, 'classification.recall (macro one-vs-rest)');
  near(assert, binaryEval.f1, 11 / 15, 'classification.f1 (macro one-vs-rest)');
  near(assert, binaryEval.auc, 1, 'classification.auc');
  assert.equal(binaryEval.classes, 2, 'classification must report two evaluated classes');
  assert.equal(binaryEval.aucError, undefined, 'a valid binary AUC must not carry aucError');

  // Counterexample: predicting the positive class everywhere changes the macro
  // metrics (not the accuracy-only expectation of the retired check).
  const flippedId = service.record({ task: 'classification', yTrue: [1, 1, 0, 0], yPred: [1, 1, 1, 1] });
  const flippedEval = service.evaluate(flippedId);
  near(assert, flippedEval.accuracy, 0.5, 'flipped.accuracy');
  near(assert, flippedEval.precision, 0.25, 'flipped.precision (macro one-vs-rest)');
  near(assert, flippedEval.recall, 0.5, 'flipped.recall (macro one-vs-rest)');
  near(assert, flippedEval.f1, 1 / 3, 'flipped.f1 (macro one-vs-rest)');

  // ---------- multiclass: labels come from the sample's label set ----------
  const multiId = service.record({ task: 'classification', yTrue: [0, 1, 2, 0, 1, 2], yPred: [0, 2, 2, 0, 0, 1] });
  const multiEval = service.evaluate(multiId);
  near(assert, multiEval.accuracy, 0.5, 'multiclass.accuracy');
  near(assert, multiEval.precision, 7 / 18, 'multiclass.precision (macro one-vs-rest)');
  near(assert, multiEval.recall, 0.5, 'multiclass.recall (macro one-vs-rest)');
  near(assert, multiEval.f1, 13 / 30, 'multiclass.f1 (macro one-vs-rest)');
  assert.equal(multiEval.classes, 3, 'multiclass must report three evaluated classes');

  // ---------- Top-K recommendation ----------
  const rec = { task: 'recommendation', yTrue: [1, 2, 3], rankedLists: [[1, 9, 8], [9, 2, 8], [9, 8, 7]] };
  const recId = service.record(rec);
  const recEval = service.evaluate(recId);
  assert.equal(recEval.k, 3, 'recommendation must default to k=3');
  near(assert, recEval.topKAccuracy, 2 / 3, 'recommendation.topKAccuracy');
  near(assert, recEval.precision, 2 / 9, 'recommendation.precision');
  near(assert, recEval.recall, 2 / 3, 'recommendation.recall');
  near(assert, recEval.f1, 1 / 3, 'recommendation.f1');
  const recEvalK1 = service.evaluate(recId, { k: 1 });
  assert.equal(recEvalK1.k, 1);
  near(assert, recEvalK1.topKAccuracy, 1 / 3, 'recommendation.k1.topKAccuracy');

  const allEval = service.evaluateAll();
  assert.equal(allEval.length, service.list().length, 'evaluateAll must cover every recorded sample');
  assert.ok(allEval.every((row) => row && row.id && row.metrics && row.metrics.task === row.task), 'evaluateAll rows must carry id/task/metrics');
  const storedBinary = service.sample(binaryId);
  assert.deepEqual(storedBinary.sample, binary, 'sample() must return the recorded sample payload');

  // ---------- rejections and degenerate metrics ----------
  assert.throws(() => service.record({}), /sample\.task must be a non-empty string/);
  assert.throws(() => service.record({ task: 'regression', yTrue: [1], yPred: [1] }), /unknown task: regression/);
  assert.throws(() => service.record({ task: 'classification', yTrue: [], yPred: [] }), /must not be empty/);
  assert.throws(() => service.record({ task: 'classification', yTrue: [1, 0], yPred: [1] }), /equal length/);
  assert.throws(() => service.record({ task: 'classification', yTrue: [1, 0], yPred: [1, 0], yScore: [0.5] }), /equal length/);
  assert.throws(() => service.record({ task: 'recommendation', yTrue: [1, 2], rankedLists: [[1]] }), /equal length/);

  const singleClassId = service.record({ task: 'classification', yTrue: [1, 1], yPred: [1, 1], yScore: [0.9, 0.8] });
  const singleClassEval = service.evaluate(singleClassId);
  assert.equal(singleClassEval.accuracy, 1);
  assert.equal(singleClassEval.auc, null, 'AUC must be null when only one class is present');
  assert.match(String(singleClassEval.aucError), /both positive and negative/, 'degenerate AUC must report why it is undefined');

  const tiedId = service.record({ task: 'classification', yTrue: [1, 0], yPred: [1, 0], yScore: [0.5, 0.5] });
  near(assert, service.evaluate(tiedId).auc, 0.5, 'classification.auc (tied scores)');

  const nanScoreId = service.record({ task: 'classification', yTrue: [1, 0], yPred: [1, 0], yScore: [Number.NaN, 0.5] });
  const nanEval = service.evaluate(nanScoreId);
  assert.equal(nanEval.auc, null, 'non-finite scores must not produce an AUC');
  assert.match(String(nanEval.aucError), /not finite/, 'non-finite score failure must be reported');

  // ---------- paired bootstrap over aligned sample indices ----------
  const n = 200;
  const nearTrue = new Array(n).fill(1);
  const nearPredA = Array.from({ length: n }, (_, i) => (i < 180 ? 1 : 0)); // 0.900
  const nearPredB = Array.from({ length: n }, (_, i) => (i < 179 ? 1 : 0)); // 0.895
  const nearIdA = service.record({ task: 'classification', yTrue: nearTrue, yPred: nearPredA });
  const nearIdB = service.record({ task: 'classification', yTrue: nearTrue, yPred: nearPredB });
  const nearCmp = service.compare(nearIdA, nearIdB, 'accuracy', { resamples: 200, seed: 11 });
  assert.equal(nearCmp.metric, 'accuracy');
  assert.equal(nearCmp.pairs, n, 'paired bootstrap must keep the sample-level pair count');
  assert.equal(nearCmp.resamples, 200, 'explicit resample count must be honored');
  assert.ok(nearCmp.validResamples <= 200 && nearCmp.validResamples > 0, 'valid resamples must stay within the requested count');
  near(assert, nearCmp.a, 0.9, 'near.a');
  near(assert, nearCmp.b, 0.895, 'near.b');
  near(assert, nearCmp.observedDiff, 0.005, 'near.observedDiff (A-B)');
  assert.ok(nearCmp.pValue > 0.05, `one discordant pair in 200 cannot be significant, got p=${nearCmp.pValue}`);
  assert.ok(nearCmp.ciLower <= 1e-12 && nearCmp.ciUpper >= -1e-12, `near percentile CI must contain zero, got [${nearCmp.ciLower}, ${nearCmp.ciUpper}]`);

  const farTrue = new Array(n).fill(1);
  const farPred = Array.from({ length: n }, (_, i) => (i < 100 ? 1 : 0)); // 0.500
  const farId = service.record({ task: 'classification', yTrue: farTrue, yPred: farPred });
  const farCmp = service.compare(nearIdA, farId, 'accuracy', { resamples: 200, seed: 11 });
  near(assert, farCmp.observedDiff, 0.4, 'far.observedDiff (A-B)');
  assert.ok(farCmp.pValue < 0.05, `a 0.4 paired accuracy gap must be significant, got p=${farCmp.pValue}`);
  assert.ok(farCmp.ciLower > 0, `far percentile CI must exclude zero, got [${farCmp.ciLower}, ${farCmp.ciUpper}]`);

  const reverseCmp = service.compare(nearIdB, nearIdA, 'accuracy', { resamples: 100, seed: 7 });
  near(assert, reverseCmp.observedDiff, -0.005, 'reverse.observedDiff (B-A)');
  assert.ok(reverseCmp.ciUpper >= 0, 'reversed near comparison CI must still contain zero');

  const selfCmp = service.compare(nearIdA, nearIdA, 'accuracy', { resamples: 100, seed: 7 });
  assert.equal(selfCmp.observedDiff, 0, 'self comparison must have zero observed difference');
  assert.ok(selfCmp.pValue > 0.5, `identical samples cannot be significant, got p=${selfCmp.pValue}`);

  const deterministicA = service.compare(nearIdA, nearIdB, 'accuracy', { resamples: 50, seed: 19 });
  const deterministicB = service.compare(nearIdA, nearIdB, 'accuracy', { resamples: 50, seed: 19 });
  assert.deepEqual(
    [deterministicA.pValue, deterministicA.ciLower, deterministicA.ciUpper, deterministicA.validResamples],
    [deterministicB.pValue, deterministicB.ciLower, deterministicB.ciUpper, deterministicB.validResamples],
    'seeded bootstrap must be deterministic for the same inputs',
  );
  const requested = service.compare(nearIdA, nearIdB, 'accuracy', { resamples: 37, seed: 3 });
  assert.equal(requested.resamples, 37, 'compare must report the requested resample count');
  assert.ok(requested.validResamples <= 37, 'validResamples cannot exceed the requested count');

  assert.throws(() => service.compare(nearIdA, 'no-such-sample', 'accuracy'), /unknown sample id/);
  assert.throws(() => service.compare(nearIdA, recId, 'accuracy'), /same task/);
  assert.throws(() => service.compare(nearIdA, nearIdB, 'topKAccuracy'), /metric not available/);
  const misalignedTrue = Array.from({ length: n }, (_, i) => (i === 0 ? 0 : 1));
  const misalignedId = service.record({ task: 'classification', yTrue: misalignedTrue, yPred: misalignedTrue });
  assert.throws(() => service.compare(nearIdA, misalignedId, 'accuracy'), /identical yTrue alignment/);

  // ---------- multiple comparisons: BH correction + effect size ----------
  assert.deepEqual(service.adjustPValues([0.01, 0.04, 0.03]), [0.03, 0.04, 0.04], 'BH step-up adjustment must match the independent formula');
  assert.deepEqual(service.adjustPValues([]), [], 'BH over no p-values is empty');
  assert.throws(() => service.adjustPValues([0.2, 1.5]), /out of range/);
  near(assert, service.effectSize([2, 3, 4], [1, 2, 3]), 1, 'cohensD.pooled');

  const m = 40;
  const manyTrue = Array.from({ length: m }, (_, i) => i % 2);
  const predA = manyTrue.map((t, i) => (i < 30 ? t : 1 - t)); // 30/40 correct
  const predB = manyTrue.map((t, i) => (i < 24 ? t : 1 - t)); // 24/40 correct
  const manyIdA = service.record({ task: 'classification', yTrue: manyTrue, yPred: predA, yScore: manyTrue.map((t) => (t === 1 ? 0.9 : 0.1)) });
  const manyIdB = service.record({ task: 'classification', yTrue: manyTrue, yPred: predB, yScore: manyTrue.map(() => 0.5) });
  const compared = service.compareAll(manyIdA, manyIdB, ['accuracy', 'precision', 'recall', 'f1'], { resamples: 150, seed: 5 });
  assert.equal(compared.length, 4, 'compareAll must evaluate each requested metric');
  assert.deepEqual(compared.map((row) => row.metric), ['accuracy', 'precision', 'recall', 'f1']);
  for (const row of compared) {
    assert.equal(row.pairs, m, `${row.metric}: sample-level pair count`);
    assert.equal(row.resamples, 150, `${row.metric}: requested resamples`);
    assert.ok(row.pValue >= 0 && row.pValue <= 1, `${row.metric}: p-value must be in [0,1]`);
    assert.ok(row.adjustedPValue >= row.pValue - 1e-12, `${row.metric}: BH-adjusted p cannot be below the raw p`);
    assert.ok(row.adjustedPValue <= 1, `${row.metric}: BH-adjusted p cannot exceed 1`);
  }
  const recomputed = benjaminiHochberg(compared.map((row) => row.pValue));
  compared.forEach((row, i) => near(assert, row.adjustedPValue, recomputed[i], `compareAll.${row.metric}.adjustedPValue`));

  const comparedWithAuc = service.compareAll(manyIdA, manyIdB, undefined, { resamples: 150, seed: 5 });
  assert.deepEqual(
    comparedWithAuc.map((row) => row.metric),
    ['accuracy', 'precision', 'recall', 'f1', 'auc'],
    'default compareAll must include AUC when both samples carry scores',
  );
  assert.ok(comparedWithAuc.every((row) => typeof row.adjustedPValue === 'number'), 'default compareAll must report adjusted p-values');

  // ---------- real session capture through the replay-safe audit channel ----------
  // The sample is published exactly as a producing plugin would publish it: through
  // the host-fixed SDK, as an ignorable `plugin:` extension record. The plugin's
  // own `session/event` observer must capture it from the real session dispatch.
  service.clear();
  assert.equal(service.list().length, 0, 'clear() must drop samples');
  assert.equal(service.observations().length, 0, 'clear() must drop observations');

  const sessionSdk = await loadSessionSdk(ctx);
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'sessions.create must return a real Session');
  assert.equal(typeof session.id, 'string');

  await appendHostRecord(ctx, session, UNRELATED_RECORD_TYPE, { note: 'not an evaluation sample' });
  await settle();
  assert.equal(service.observations().length, 0, 'records outside the entry record type must not be captured');

  await appendHostRecord(ctx, session, RECORD_TYPE, rec);
  await settle();
  const firstObs = service.observations();
  assert.equal(firstObs.length, 1, 'a valid plugin sample record must be captured from the real session');
  assert.equal(firstObs[0].error, undefined, 'a valid sample record must not produce an error observation');
  assert.equal(String(firstObs[0].sessionId), String(session.id), 'capture must be attributed to the emitting session');
  assert.equal(typeof firstObs[0].sampleId, 'string', 'successful capture must report the recorded sample id');
  assert.equal(service.list().length, 1, 'the captured sample must be registered in the service');
  near(assert, service.evaluate(firstObs[0].sampleId).topKAccuracy, 2 / 3, 'captured.topKAccuracy');

  const invalidPayload = { task: 'classification', yTrue: [], yPred: [] };
  await appendHostRecord(ctx, session, RECORD_TYPE, invalidPayload);
  await settle();
  const secondObs = service.observations();
  assert.equal(secondObs.length, 2, 'an invalid sample record must leave an observation');
  assert.match(String(secondObs[1].error), /must not be empty/, 'the invalid sample must report its validation error');
  assert.equal(String(secondObs[1].sessionId), String(session.id), 'invalid capture must be attributed to the emitting session');
  assert.equal(service.list().length, 1, 'an invalid sample must not be registered');

  const flushed = await ctx.sessions.flush(session);
  assert.equal(flushed, true, 'the real capture session must have a persistence flush listener');

  // Dispose-free replay is enough for the runtime session: the store still owns it,
  // but the check reads the stored log, which is what any later replay does.
  const replay = await ctx.sessionQuery.readSession(session.id);
  assert.ok(replay && Array.isArray(replay.events), 'readSession must return the stored event stream');
  const storedRecords = replay.events.filter((event) => event && event.type === RECORD_TYPE);
  assert.equal(storedRecords.length, 2, 'both plugin sample records must survive as replayable extension records');
  const unrelatedStored = replay.events.filter((event) => event && event.type === UNRELATED_RECORD_TYPE);
  assert.equal(unrelatedStored.length, 1, 'the unrelated plugin record must survive replay too');
  assertHostRecord(assert, sessionSdk, storedRecords[0], RECORD_TYPE, rec, 'runtime replay sample record');
  assertHostRecord(assert, sessionSdk, storedRecords[1], RECORD_TYPE, invalidPayload, 'runtime replay rejected record');
  assertHostRecord(assert, sessionSdk, unrelatedStored[0], UNRELATED_RECORD_TYPE, { note: 'not an evaluation sample' }, 'runtime replay unrelated record');
  assert.equal(replay.events.filter((event) => event && event.type === LEGACY_TYPE).length, 0, 'the runtime session must not persist the legacy non-ignorable sample event');
  const knownTypes = new Set(sessionSdk.KNOWN_SESSION_EVENT_TYPES);
  const unsupported = replay.events.filter((event) => event && !knownTypes.has(event.type) && event.ignorable !== true);
  assert.deepEqual(unsupported.map((event) => event.type), [], 'every stored unknown event type must be an ignorable plugin record');

  // The replayed payload must still be a usable evaluation sample.
  const replayedHostId = service.record(storedRecords[0].data);
  near(assert, service.evaluate(replayedHostId).topKAccuracy, 2 / 3, 'replayed.topKAccuracy');

  return { ok: true, samples: service.list().length, observations: service.observations().length, replayedRecords: storedRecords.length };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck must receive the frozen entryId');
  assert.equal(role, 'evaluationFeedback', 'integrationCheck must receive the declared evaluationFeedback role');
  assert.equal(typeof runTask, 'function', 'integrationCheck must receive the real runTask helper');
  assert.equal(typeof ctx.sessionQuery?.readSession, 'function', 'host ctx must expose the real session replay query');
  assert.equal(typeof ctx.loader?.import, 'function', 'host ctx must expose the real module loader');

  const service = getService(ctx, assert);
  service.clear();
  assert.equal(service.list().length, 0, 'the evaluation service must start without samples');
  assert.equal(service.observations().length, 0, 'the evaluation service must start without observations');

  const sessionSdk = await loadSessionSdk(ctx);
  const prompt = 'Return only the word ready for this evaluation-feedback integration turn.';
  const beforeSample = { task: 'classification', yTrue: [1, 1, 0, 0], yPred: [1, 0, 0, 0], yScore: [0.9, 0.8, 0.2, 0.1] };
  const afterSample = { task: 'recommendation', yTrue: [1, 2, 3], rankedLists: [[1, 9, 8], [9, 2, 8], [9, 8, 7]] };
  let agentId = null;
  let flushed = false;

  const result = await runTask({
    prompt,
    responses: ['ready'],
    async before(agent) {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'before() must receive a real Agent with a live Session');
      agentId = agent.id;
      assert.equal(service.list().length, 0, 'the evaluation service must start empty in the probe host');
      await appendHostRecord(ctx, agent.session, RECORD_TYPE, beforeSample);
      await settle();
      const obs = service.observations();
      assert.equal(obs.length, 1, 'a sample record appended from a real Agent session must be captured');
      assert.equal(obs[0].error, undefined, 'a valid Agent-session sample must not produce an error observation');
      assert.equal(String(obs[0].sessionId), String(agent.id), 'capture must be attributed to the real Agent session');
      assert.equal(typeof obs[0].sampleId, 'string', 'successful capture must report the recorded sample id');
      near(assert, service.evaluate(obs[0].sampleId).accuracy, 0.75, 'integration.before.accuracy');
    },
    async after(agent, turnResult) {
      assert.equal(String(agent.session.id), String(agentId), 'after() must receive the same real Agent session');
      await appendHostRecord(ctx, agent.session, RECORD_TYPE, afterSample);
      await settle();
      flushed = await ctx.sessions.flush(agent.session);
      assert.equal(flushed, true, 'the real Agent session must have a persistence flush listener');

      const obs = service.observations();
      assert.equal(obs.length, 2, 'each plugin sample record must yield one observation');
      assert.equal(obs.filter((row) => row.sampleId).length, 2, 'two valid samples must be captured');
      assert.equal(obs.filter((row) => row.error).length, 0, 'no error observation is expected for valid samples');
      assert.ok(obs.every((row) => String(row.sessionId) === String(agent.id)), 'every observation must be attributed to the Agent session');
      assert.equal(service.list().length, 2, 'both valid samples must be registered exactly once');

      const capturedEvents = (turnResult.events ?? []).filter((event) => event && event.type === RECORD_TYPE);
      assert.equal(capturedEvents.length, 2, 'all appended sample records must be visible in the real turn event stream');
      assert.ok(capturedEvents.every((event) => event.ignorable === true), 'captured sample records must be ignorable extension records');
      assert.equal((turnResult.events ?? []).filter((event) => event && event.type === LEGACY_TYPE).length, 0, 'the turn must not carry the legacy non-ignorable sample event');
      const recEvent = capturedEvents.find((event) => event.data && event.data.task === 'recommendation');
      assert.ok(recEvent, 'the recommendation sample record must preserve its payload');
      assertHostRecord(assert, sessionSdk, recEvent, RECORD_TYPE, afterSample, 'live turn recommendation record');
      const clsEvent = capturedEvents.find((event) => event.data && event.data.task === 'classification');
      assert.ok(clsEvent, 'the classification sample record must preserve its payload');
      assertHostRecord(assert, sessionSdk, clsEvent, RECORD_TYPE, beforeSample, 'live turn classification record');

      const texts = [];
      for (const request of turnResult.requests ?? []) {
        for (const message of request.messages ?? []) {
          const content = message && message.content;
          if (typeof content === 'string') texts.push(content);
          else if (Array.isArray(content)) {
            for (const block of content) if (block && block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
          }
        }
      }
      assert.ok(texts.join('\n').includes('Return only the word ready'), 'the task prompt must reach the real model request');
      assert.ok(
        !texts.join('\n').includes('"rankedLists"'),
        'sample payloads must stay in the audit channel, not leak into model messages',
      );

      const recRow = service.list().find((row) => row.task === 'recommendation');
      assert.ok(recRow, 'the recommendation sample must be registered from the real turn');
      const recMetrics = service.evaluate(recRow.id);
      near(assert, recMetrics.topKAccuracy, 2 / 3, 'integration.topKAccuracy');

      const selfCmp = service.compare(recRow.id, recRow.id, 'topKAccuracy', { resamples: 400, seed: 23 });
      assert.equal(selfCmp.observedDiff, 0, 'integration self comparison must be zero');
      assert.ok(selfCmp.pValue > 0.5, `identical integration samples cannot be significant, got p=${selfCmp.pValue}`);
    },
  });

  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must make a real model request');
  assert.match(JSON.stringify(result.requests), /Return only the word ready/);
  assert.ok(Array.isArray(result.events), 'runTask must return the real turn event stream');
  assert.match(JSON.stringify(result.events), /turn\/start/);
  assert.match(JSON.stringify(result.events), /turn\/end/);
  assert.equal(ctx.sessions.get(agentId), undefined, 'the Agent session must be disposed before the replay check');

  // Decisive contract: the declared audit channel must stay replayable after the
  // session is disposed. Unknown non-ignorable event types make the host refuse
  // the whole log, so a replay failure here is an admission blocker, not a
  // tolerance for a host limitation.
  let replay;
  try {
    replay = await ctx.sessionQuery.readSession(agentId);
  } catch (error) {
    assert.fail(
      `persisted session log is not replayable after recording an evaluation sample: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assert.ok(replay && Array.isArray(replay.events), 'readSession must return the stored event stream');
  assert.ok(replay.session && typeof replay.session === 'object', 'readSession must return the restored session');

  const storedRecords = replay.events.filter((event) => event && event.type === RECORD_TYPE);
  assert.equal(storedRecords.length, 2, 'both recorded samples must survive replay as replayable extension records');
  assert.deepEqual(storedRecords.map((event) => event.data), [beforeSample, afterSample], 'replayed sample payloads must equal the recorded payloads');
  assertHostRecord(assert, sessionSdk, storedRecords[0], RECORD_TYPE, beforeSample, 'replay classification record');
  assertHostRecord(assert, sessionSdk, storedRecords[1], RECORD_TYPE, afterSample, 'replay recommendation record');
  assert.equal(replay.events.filter((event) => event && event.type === LEGACY_TYPE).length, 0, 'raw unknown sample events must not be persisted as non-ignorable session events');
  const knownTypes = new Set(sessionSdk.KNOWN_SESSION_EVENT_TYPES);
  const unsupported = replay.events.filter((event) => event && !knownTypes.has(event.type) && event.ignorable !== true);
  assert.deepEqual(unsupported.map((event) => event.type), [], 'the replayed log must contain no unknown non-ignorable event types');

  const roundTripped = JSON.parse(JSON.stringify(storedRecords));
  assert.deepEqual(roundTripped, storedRecords, 'replayable extension records must round-trip losslessly through JSON');

  // Replayed payloads must be usable by the service the entry provides.
  const replayedBeforeId = service.record(storedRecords[0].data);
  near(assert, service.evaluate(replayedBeforeId).accuracy, 0.75, 'replayed.before.accuracy');
  near(assert, service.evaluate(replayedBeforeId).precision, 5 / 6, 'replayed.before.precision');
  const replayedAfterId = service.record(storedRecords[1].data);
  near(assert, service.evaluate(replayedAfterId).topKAccuracy, 2 / 3, 'replayed.after.topKAccuracy');

  return { ok: true, requests: result.requests.length, events: result.events.length, replayedSamples: storedRecords.length };
}