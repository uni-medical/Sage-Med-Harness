// LOCKED: false
// Independent host-behavior acceptance for the MedLog-style post-deployment evaluation layer.
// The entry is an observational extension of the native Agent: it subscribes to real session
// events and exposes one prefixed evaluation service. Nothing here replaces the Agent loop, so
// the runtime phase drives the real provided service and real host session log, and the
// integration phase proves that a real Agent turn materializes evaluation records.

const SERVICE = 'medlogEvalFeedbackService';
const METHODS = ['recordFeedback', 'recordOutcome', 'getRecord', 'listEventIds', 'size',
  'pairwiseAgreement', 'meanAgreement', 'calibrationGap', 'stratifiedCalibration', 'cusum', 'detectDrift'];

function approx(assert, actual, expected, label, epsilon = 1e-9) {
  assert.equal(typeof actual, 'number', label + ' must be a number');
  assert.ok(Math.abs(actual - expected) <= epsilon, label + ': expected ' + expected + ', got ' + actual);
}

// The service only counts as installed when the real context resolves the prefixed handle.
function serviceOf(ctx, assert) {
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', 'the installed entry must provide ' + SERVICE);
  for (const name of METHODS) {
    assert.equal(typeof service[name], 'function', SERVICE + '.' + name + ' must be callable');
  }
  return service;
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'runtimeCheck needs the entry identity');
  assert.equal(role, 'evaluationFeedback', 'this entry is declared as the post-deployment evaluation/feedback layer');
  assert.equal(typeof ctx.sessions.create, 'function', 'the check runs against a real DSH host context');

  const service = serviceOf(ctx, assert);
  assert.equal(ctx.reflect.get(SERVICE), service, 'the provided service must be one stable instance');

  // ---- Mechanism 0: real session events are projected, non-orchestration events are not ----
  const session = ctx.sessions.create(undefined, {meta: {cwd: process.cwd()}});
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'the host must create a real session');
  const sizeBeforeProjection = service.size();
  const userEvent = session.append('user/message',
    {id: 'medlog-probe-user', role: 'user', content: [{type: 'text', text: 'MedLog projection probe'}], source: {kind: 'user'}},
    {surfaceOp: 'append'});
  assert.equal(service.size(), sizeBeforeProjection, 'non-orchestration session events must not create evaluation records');

  const projected = [
    session.append('turn/start', {turn: 1}),
    session.append('step/start', {turn: 1, step: 1}),
    session.append('step/end', {turn: 1, step: 1}),
    session.append('turn/end', {turn: 1, reason: {kind: 'completed'}}),
  ];
  const ids = service.listEventIds();
  assert.equal(service.size(), sizeBeforeProjection + 4, 'each of the four orchestration events must project to exactly one record');
  for (const event of projected) {
    const expectedId = session.id + ':' + event.type + ':' + String(event.seq);
    assert.ok(ids.includes(expectedId), 'the real session event was not projected to an evaluation record: ' + expectedId);
  }
  assert.ok(!ids.some((id) => id.indexOf(':user/message:') !== -1), 'user messages must not become evaluation records');
  assert.ok(!ids.includes(session.id + ':user/message:' + String(userEvent.seq)), 'the user message has no projection');

  // A projected real event id is the key that later feedback and outcome linkage bind to.
  const targetId = session.id + ':step/start:' + String(projected[1].seq);
  const storedFeedback = service.recordFeedback({eventId: targetId, rating: 4, comment: 'reviewed after deployment'});
  assert.equal(storedFeedback.eventId, targetId);
  const targetRecord = service.getRecord(targetId);
  assert.ok(targetRecord, 'a projected record must be readable by its real event id');
  assert.equal(targetRecord.feedback.length, 1);
  assert.equal(targetRecord.feedback[0].rating, 4);

  // ---- Mechanism 1: feedback recording (1-5 rating and free text bound to event_id) ----
  const sizeBeforeFeedback = service.size();
  assert.throws(() => service.recordFeedback({eventId: 'probe-rating-0', rating: 0}), RangeError, 'rating 0 is outside 1-5');
  assert.throws(() => service.recordFeedback({eventId: 'probe-rating-6', rating: 6}), RangeError, 'rating 6 is outside 1-5');
  assert.throws(() => service.recordFeedback({eventId: 'probe-rating-fraction', rating: 3.5}), RangeError, 'ratings are whole numbers');
  assert.throws(() => service.recordFeedback({eventId: '', rating: 4}), TypeError, 'feedback needs a bound event id');
  assert.throws(() => service.recordFeedback({eventId: 'probe-empty'}), TypeError, 'feedback needs a rating or a comment');
  assert.throws(() => service.recordFeedback(null), TypeError, 'feedback must be an object');
  assert.equal(service.size(), sizeBeforeFeedback, 'rejected feedback must not create records');

  const commentOnly = service.recordFeedback({eventId: 'probe-comment-only', comment: 'slow but correct'});
  assert.equal(commentOnly.rating, null);
  assert.equal(commentOnly.comment, 'slow but correct');
  const ratingOnly = service.recordFeedback({eventId: 'probe-rating-only', rating: 5});
  assert.equal(ratingOnly.rating, 5);
  assert.equal(ratingOnly.comment, null);
  assert.equal(service.getRecord('probe-unknown-event'), null, 'unknown event ids must not be fabricated');

  const copyProbe = service.getRecord('probe-rating-only');
  copyProbe.feedback.push({eventId: 'injected'});
  assert.equal(service.getRecord('probe-rating-only').feedback.length, 1, 'getRecord must not expose the internal store');

  // ---- Mechanism 2: outcome linkage with four methods and tiered strength ----
  const linkId = 'probe-linkage';
  const links = [['attestation', 'strong'], ['temporal-proximity', 'moderate'], ['trial-emulation', 'weak'], ['automated-query', 'strong']];
  for (const [method, strength] of links) {
    const link = service.recordOutcome({eventId: linkId, method, strength, outcome: {kind: 'followup', resolved: true}});
    assert.equal(link.method, method);
    assert.equal(link.strength, strength);
  }
  const linkedRecord = service.getRecord(linkId);
  assert.equal(linkedRecord.outcomes.length, 4, 'every accepted link must be stored');
  assert.deepEqual(linkedRecord.outcomes.map((entry) => entry.method + '/' + entry.strength),
    ['attestation/strong', 'temporal-proximity/moderate', 'trial-emulation/weak', 'automated-query/strong'],
    'linkage method and strength tier must be preserved verbatim');
  assert.throws(() => service.recordOutcome({eventId: linkId, method: 'correlation', strength: 'strong', outcome: {}}), RangeError, 'unknown linkage methods are rejected');
  assert.throws(() => service.recordOutcome({eventId: linkId, method: 'attestation', strength: 'certain', outcome: {}}), RangeError, 'unknown strength tiers are rejected');
  assert.throws(() => service.recordOutcome({eventId: linkId, method: 'attestation', strength: 'strong'}), TypeError, 'a link needs the outcome payload');
  assert.throws(() => service.recordOutcome({method: 'attestation', strength: 'strong', outcome: {}}), TypeError, 'a link needs the bound event id');
  assert.equal(service.getRecord(linkId).outcomes.length, 4, 'rejected links must not be stored');

  // ---- Mechanism 3: consistency as mean unordered-pair agreement of best-of-N repeats ----
  approx(assert, service.pairwiseAgreement(['A', 'A', 'B']), 1 / 3, 'best-of-3: one agreeing pair out of three');
  approx(assert, service.pairwiseAgreement(['A', 'B', 'B', 'B']), 0.5, 'best-of-4: three agreeing pairs out of six');
  approx(assert, service.pairwiseAgreement(['X', 'X']), 1, 'two identical answers agree completely');
  approx(assert, service.meanAgreement([['A', 'A', 'B'], ['X', 'X']]), (1 / 3 + 1) / 2, 'mean agreement across repeats');
  assert.throws(() => service.pairwiseAgreement(['A']), RangeError, 'a single sample has no pair to compare');
  assert.throws(() => service.meanAgreement([]), RangeError, 'mean agreement needs at least one repeat');

  // ---- Mechanism 4: calibration stratified by context, reported as absolute gap in pp ----
  const visits = [
    {predicted: 0.9, observed: 1, context: 'evening'},
    {predicted: 0.7, observed: 0, context: 'evening'},
    {predicted: 0.5, observed: 1, context: 'outreach-call'},
    {predicted: 0.5, observed: 1, context: 'outreach-call'},
  ];
  const overall = service.calibrationGap(visits);
  assert.equal(overall.n, 4);
  approx(assert, overall.meanPredicted, 0.65, 'mean predicted probability');
  approx(assert, overall.observedRate, 0.75, 'observed outcome rate');
  approx(assert, overall.gapPp, -10, 'calibration gap in percentage points (predicted minus observed)');
  const strata = service.stratifiedCalibration(visits, (record) => record.context);
  assert.deepEqual(Object.keys(strata).sort(), ['evening', 'outreach-call'], 'stratification must key on the real context');
  approx(assert, strata.evening.gapPp, 30, 'evening stratum over-predicts by 30 pp');
  approx(assert, strata['outreach-call'].gapPp, -50, 'outreach stratum under-predicts by 50 pp');
  assert.throws(() => service.calibrationGap([{predicted: 1.2, observed: 1}]), RangeError, 'predicted probabilities stay in [0,1]');
  assert.throws(() => service.calibrationGap([{predicted: 0.5, observed: 0.5}]), RangeError, 'the observed outcome is binary');
  assert.throws(() => service.calibrationGap([]), RangeError, 'calibration needs records');
  assert.throws(() => service.stratifiedCalibration(visits, () => ''), TypeError, 'a stratum key must be a non-empty string');

  // ---- Mechanism 5: subgroup drift as one-sided CUSUM with baseline mean/SD, allowance, threshold ----
  const sd = Math.sqrt(0.005);
  const shifted = service.cusum([0.1, 0.2, 0.3, 0.2, 0.9, 0.9], {baselineCount: 4});
  approx(assert, shifted.baselineMean, 0.2, 'baseline mean of the stable subgroup');
  approx(assert, shifted.baselineSd, sd, 'baseline standard deviation');
  approx(assert, shifted.allowance, 0.5 * sd, 'allowance derived from the baseline spread');
  approx(assert, shifted.warningThreshold, 4 * sd, 'warning threshold derived from the baseline spread');
  assert.equal(shifted.warned, true, 'a sustained upward shift must raise a warning');
  assert.equal(shifted.firstWarningIndex, 4, 'the warning must be raised at the first shifted sample');
  const stable = service.cusum([0.1, 0.2, 0.3, 0.2, 0.25, 0.15], {baselineCount: 4});
  assert.equal(stable.warned, false, 'stable operation must not warn');
  assert.equal(stable.firstWarningIndex, -1, 'a stable subgroup has no change point');
  const relaxed = service.cusum([0.1, 0.2, 0.3, 0.2, 0.9, 0.9], {baselineCount: 4, warningFactor: 100});
  assert.equal(relaxed.warned, false, 'the warning threshold must govern detection');
  const tighter = [0.18, 0.2, 0.22, 0.2, 0.25, 0.25];
  const tightened = service.cusum(tighter, {baselineCount: 4, allowanceFactor: 0, warningFactor: 2});
  assert.equal(tightened.warned, true, 'a smaller allowance and threshold must detect a smaller shift');
  assert.equal(tightened.firstWarningIndex, 4, 'the tightened detector alarms on the first shifted sample');
  const defaulted = service.cusum(tighter, {baselineCount: 4});
  assert.equal(defaulted.warned, true, 'the default detector still finds the same drift');
  assert.equal(defaulted.firstWarningIndex, 5, 'the default allowance delays the alarm to one sample later than the tightened detector');
  // A perfectly stable baseline has no spread, so the allowance and the threshold collapse to zero.
  // The detector must still raise a warning on a real shift and stay quiet on a flat series at the
  // same parameters: a "no spread" baseline is the strongest possible evidence that a new value is anomalous.
  const zeroSpread = service.cusum([0.1, 0.1, 0.1, 0.1, 0.9, 0.9], {baselineCount: 4});
  approx(assert, zeroSpread.baselineMean, 0.1, 'the degenerate baseline mean');
  approx(assert, zeroSpread.baselineSd, 0, 'a constant baseline has no spread');
  assert.equal(zeroSpread.allowance, 0, 'the allowance collapses to zero when the baseline does not vary');
  assert.equal(zeroSpread.warningThreshold, 0, 'the warning threshold collapses to zero when the baseline does not vary');
  assert.equal(zeroSpread.warned, true, 'a zero-spread baseline must still detect a sustained shift');
  assert.equal(zeroSpread.firstWarningIndex, 4, 'the zero-spread detector alarms on the first shifted sample');
  const zeroSpreadFlat = service.cusum([0.1, 0.1, 0.1, 0.1, 0.1, 0.1], {baselineCount: 4});
  assert.equal(zeroSpreadFlat.warned, false, 'a flat series must not warn even when the baseline has no spread');
  assert.equal(zeroSpreadFlat.firstWarningIndex, -1, 'the flat series has no change point');
  assert.throws(() => service.cusum([0.1, 0.2], {baselineCount: 2}), RangeError, 'the baseline cannot consume every sample');
  assert.throws(() => service.cusum([0.1, 0.2], {baselineCount: 0}), RangeError, 'the baseline needs at least one sample');
  assert.throws(() => service.cusum([], {baselineCount: 1}), RangeError, 'CUSUM needs samples');
  assert.throws(() => service.cusum([0.1, 0.2, 0.3], {baselineCount: 2, allowanceFactor: -1}), RangeError, 'the allowance cannot be negative');

  // ---- Mechanism 6: feature drift as total variation distance of binned distributions ----
  const distance = service.detectDrift([1, 2, 3, 4, 5], [6, 7, 8, 9, 10], {binCount: 5, threshold: 0.1});
  approx(assert, distance.tvd, 0.7, 'total variation distance between the binned distributions');
  assert.equal(distance.drifted, true, 'disjoint distributions must be reported as drift');
  assert.equal(service.detectDrift([1, 2, 3, 4, 5], [1, 2, 3, 4, 5], {binCount: 5, threshold: 0.1}).drifted, false, 'identical distributions must not be reported as drift');
  approx(assert, service.detectDrift([1, 2, 3, 4, 5], [1, 2, 3, 4, 5], {binCount: 5}).tvd, 0, 'identical distributions have zero distance');
  approx(assert, service.detectDrift([1, 1, 9, 9], [1, 1, 1, 1], {binCount: 4}).tvd, 0.25, 'a quarter of the binned mass moved to another bin');
  assert.equal(service.detectDrift([1, 1, 9, 9], [1, 1, 1, 1], {binCount: 4, threshold: 0.25}).drifted, false, 'a distance equal to the threshold is not drift');
  assert.equal(service.detectDrift([1, 1, 9, 9], [1, 1, 1, 1], {binCount: 4, threshold: 0.24}).drifted, true, 'a distance above the threshold is drift');
  const degenerate = service.detectDrift([5, 5, 5], [5, 5], {binCount: 4});
  assert.equal(degenerate.tvd, 0, 'a constant feature has no distribution distance');
  assert.equal(degenerate.drifted, false);
  assert.throws(() => service.detectDrift([1, 2], [3, 4], {binCount: 0}), RangeError, 'the bin count is a positive integer');
  assert.throws(() => service.detectDrift([1, 2], [3, 4], {threshold: 1.5}), RangeError, 'the drift threshold lives in [0,1]');

  return service;
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'integrationCheck needs the entry identity');
  assert.equal(role, 'evaluationFeedback', 'this entry is an observational evaluation layer over the native Agent');
  assert.equal(typeof runTask, 'function', 'the integration phase needs the real host task driver');

  const service = serviceOf(ctx, assert);
  const before = {ids: new Set(service.listEventIds()), size: service.size()};

  const result = await runTask({
    prompt: 'Report the current step count for this MedLog evaluation probe.',
    responses: ['The MedLog evaluation probe is running in a real DSH turn.'],
    before(agent) {
      assert.equal(serviceOf(ctx, assert), service, 'the evaluation service must stay one instance across a real turn');
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'the host must publish a session-backed Agent');
      assert.ok(agent.session && agent.session.id === agent.id, 'the Agent must own a real session with the same identity');
    },
    after(agent, {events}) {
      const live = serviceOf(ctx, assert);
      const sessionId = agent.session.id;
      const lifecycle = ['turn/start', 'step/start', 'step/end', 'turn/end'];
      const real = events.filter((event) => lifecycle.indexOf(event.type) !== -1);
      assert.ok(real.length >= 4, 'a real Agent turn must emit turn and step lifecycle events, saw: ' + events.map((event) => event.type).join(','));

      const ids = live.listEventIds();
      const expected = real.map((event) => sessionId + ':' + event.type + ':' + String(event.seq));
      for (const id of expected) {
        assert.ok(ids.includes(id), 'a real session event was not projected to an evaluation record: ' + id);
      }
      const added = ids.filter((id) => !before.ids.has(id)).sort();
      assert.deepEqual(added, expected.slice().sort(), 'the evaluation store must hold exactly the records created by this real turn');
      assert.equal(live.size(), before.size + added.length, 'the record count must equal the projected real events');

      const userEvents = events.filter((event) => event.type === 'user/message');
      assert.ok(userEvents.length >= 1, 'the real turn must carry the user message');
      for (const event of userEvents) {
        assert.ok(!ids.includes(sessionId + ':user/message:' + String(event.seq)), 'user messages must not become evaluation records');
      }

      const target = expected.find((id) => id.indexOf(':step/start:') !== -1);
      assert.ok(target, 'the real turn must project a step/start record for feedback binding');
      live.recordFeedback({eventId: target, rating: 5, comment: 'reviewed after a real DSH turn'});
      live.recordOutcome({eventId: target, method: 'temporal-proximity', strength: 'strong', outcome: {kind: 'session-followup', resolved: true}});
      const record = live.getRecord(target);
      assert.ok(record, 'the projected record must be readable by its real event id');
      assert.equal(record.feedback.length, 1);
      assert.equal(record.feedback[0].rating, 5);
      assert.equal(record.feedback[0].eventId, target);
      assert.equal(record.outcomes.length, 1);
      assert.equal(record.outcomes[0].strength, 'strong');
    },
  });

  assert.equal(result.requests.length, 1, 'one deterministic response must produce exactly one model request');
  const requestText = JSON.stringify(result.requests[0].messages);
  assert.ok(requestText.includes('MedLog evaluation probe'), 'the real model request must carry the task prompt');
  assert.ok(result.events.some((event) => event.type === 'turn/end'), 'the real turn must complete');
  assert.ok(service.size() >= before.size + 4, 'the evaluation store must still hold the records after the turn settles');
  return result;
}