// LOCKED: false
/**
 * Independent acceptance check — MedZERO deterministic evaluation-feedback
 * service (evaluationFeedback), corrected only where the old frozen check used
 * an interface that is demonstrably wrong against the real DSH SDK.
 *
 * Paper basis: Eq.(4)-(6) option agreement s_agr (abstain excluded, s_agr=0
 * when n_valid=0); Eq.(7) r_front=-|s_agr-gamma|; Eq.(2) r_exam combination;
 * Eq.(11) closed frontier band s_min<=s_agr<=s_max with n_valid>0; Eq.(15)-(17)
 * r_maj+beta*r_ground; Eq.(18)-(20) two-stage open-ended accuracy; Appendix F
 * mapper-robustness comparison.
 *
 * Interface correction (the old check's actual failure): a custom event type
 * such as "medzero/eval-sample" is unknown to the harness and is rejected by
 * replay validation ("not marked ignorable"). The real DSH contract for a
 * plugin-owned, log-only audit record is
 *   plugin:medzero-eval-feedback/audit
 * appended with appendPluginRecord(session, type, data) from
 * @deepseek-ai/dsh-session, which marks the record ignorable and therefore
 * replay-safe. The payload keeps the service's own discriminator
 * {type:'sample'|'evaluation'|'mapperComparison', ...}. No synthetic lifecycle
 * events are fabricated: all lifecycle assertions in integrationCheck come
 * from a real runTask Agent turn.
 */

const EPS = 1e-9;

/** The only custom record type this check appends to a real session. */
const RECORD_TYPE = 'plugin:medzero-eval-feedback/audit';

function approx(actual, expected) {
  return typeof actual === 'number' && Math.abs(actual - expected) < EPS;
}

/** Only text blocks from messages[].content; never recurse into provenance. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  if (!request || !Array.isArray(request.messages)) return '';
  return request.messages.map((message) => contentText(message && message.content)).join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the accepted Entry');

  // 1. Read the host service from the real registry, not from an arbitrary ctx field.
  const svc = ctx.reflect.get('medzeroEvalFeedback');
  assert.ok(svc && typeof svc === 'object', 'installed Entry must register medzeroEvalFeedback in the real host');
  for (const method of [
    'optionAgreement',
    'frontierReward',
    'diversityReward',
    'groundingReward',
    'examinerReward',
    'majorityConsistencyRewards',
    'reasonerJointReward',
    'openEndedAccuracy',
    'mapperRobustness',
    'frontierBandFilter',
    'recordSample',
    'recordEvaluation',
    'recordMapperComparison',
    'getLedger',
    'summary',
  ]) {
    assert.equal(typeof svc[method], 'function', `service must expose ${method}`);
  }

  // 2. Real DSH session: the ledger is isolated per session.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sid = session.id;
  assert.ok(typeof sid === 'string' && sid.length > 0, 'real session must have an id');
  const before = svc.getLedger(sid);
  assert.equal(before.samples.length, 0);
  assert.equal(before.evaluations.length, 0);
  assert.equal(before.mapperComparisons.length, 0);
  assert.equal(svc.getLedger('medzero-unrelated-session').samples.length, 0, 'ledgers must not leak across sessions');

  // 3. Examiner side: s_agr = 3/4, r_front = -|0.75 - 0.5| = -0.25.
  const s1 = svc.recordSample(sid, {
    options: ['alpha', 'beta', 'gamma'],
    mappings: ['beta', 'beta', 'beta', 'alpha', null],
    grounding: 0.5,
    candidateTokens: ['chest', 'pain'],
    retainedTokenSets: [['chest', 'pain', 'fever']],
  });
  assert.equal(s1.nValid, 4, 'abstain answers must not count toward n_valid');
  assert.equal(s1.sagr, 0.75);
  assert.equal(s1.majority, 'beta');
  assert.equal(s1.inFrontierBand, true, 's_agr=0.75 lies in the default band [0.3,0.8]');
  assert.ok(approx(s1.rFront, -0.25), `r_front must be -|0.75-gamma| (default gamma=0.5), got ${s1.rFront}`);
  assert.ok(approx(s1.rDiv, 1 - 2 / 3), `r_div must be 1-Jaccard=1/3, got ${s1.rDiv}`);
  assert.equal(s1.rGround, 0.5);
  assert.ok(
    approx(s1.examinerReward, -0.25 + (1 - 2 / 3) + 0.05 * 0.5),
    `r_exam must be lambda_f*r_front + lambda_d*r_div + lambda_g*r_ground, got ${s1.examinerReward}`,
  );
  assert.deepEqual(s1.reasonerRewards, [1.5, 1.5, 1.5, 0.5, 0.5], 'r_maj+beta*r_ground applies per trajectory; abstain gets only grounding');

  // 4. Input changes must change host-visible state: full agreement -> out of band;
  //    full abstain -> s_agr=0 / n_valid=0 / r_maj=0.
  const s2 = svc.recordSample(sid, {
    options: ['x', 'y'],
    mappings: ['x', 'x', 'x', 'x'],
    grounding: 0,
  });
  assert.equal(s2.sagr, 1);
  assert.equal(s2.inFrontierBand, false, 's_agr=1 is above s_max and must be excluded from the frontier band');

  const s3 = svc.recordSample(sid, {
    options: ['x', 'y'],
    mappings: [null, null],
    grounding: 0,
  });
  assert.equal(s3.sagr, 0, 's_agr=0 when n_valid=0');
  assert.equal(s3.nValid, 0);
  assert.equal(s3.majority, null);
  assert.equal(s3.inFrontierBand, false);
  assert.deepEqual(s3.reasonerRewards, [0, 0], 'r_maj must be 0 when no mapping is valid');
  assert.ok(approx(s3.rFront, -0.5));

  // 5. The ledger summary must be recomputed from real records, not a constant.
  const summary = svc.summary(sid);
  assert.equal(summary.sampleCount, 3);
  assert.equal(summary.inBandCount, 1, 'only the s_agr=0.75 sample is in band');
  assert.ok(approx(summary.meanSagr, (0.75 + 1 + 0) / 3), `meanSagr must average 0.75+1+0, got ${summary.meanSagr}`);
  assert.ok(
    approx(summary.meanExaminerReward, (s1.examinerReward + s2.examinerReward + s3.examinerReward) / 3),
    'meanExaminerReward must average the recorded rewards',
  );

  // 6. Two-stage open-ended evaluation: accuracy after free-answer mapping (Eq.18-20).
  const e1 = svc.recordEvaluation(sid, {
    mappedOptions: ['alpha', 'beta', null],
    goldOptions: ['alpha', 'gamma', 'beta'],
  });
  assert.equal(e1.correct, 1);
  assert.equal(e1.total, 3);
  assert.ok(approx(e1.accuracy, 1 / 3), `accuracy must be scored over N=3, got ${e1.accuracy}`);
  const e2 = svc.recordEvaluation(sid, {
    mappedOptions: ['alpha'],
    goldOptions: ['alpha'],
  });
  assert.equal(e2.accuracy, 1);

  // 7. Multi-mapper robustness comparison (Appendix F): same cached answer, per-mapper scoring.
  const cmp = svc.recordMapperComparison(sid, {
    mapperResults: {
      base: ['alpha', 'gamma'],
      instruct: ['alpha', 'beta'],
    },
    goldOptions: ['alpha', 'gamma'],
  });
  assert.equal(cmp.result.base.correct, 2);
  assert.equal(cmp.result.base.accuracy, 1);
  assert.equal(cmp.result.instruct.correct, 1);
  assert.equal(cmp.result.instruct.accuracy, 0.5);

  const ledger = svc.getLedger(sid);
  assert.equal(ledger.samples.length, 3);
  assert.equal(ledger.evaluations.length, 2);
  assert.equal(ledger.mapperComparisons.length, 1);

  // 8. Frontier-band edges: closed interval [s_min,s_max], independently recomputed.
  const edge = [{ options: ['a', 'b', 'c', 'd'], mappings: ['a', 'a', 'a', 'b'] }]; // s_agr = 3/4
  assert.equal(svc.frontierBandFilter(edge, { sMin: 0.75, sMax: 0.75 }).length, 1, 'closed-interval edge must be kept');
  assert.equal(svc.frontierBandFilter(edge, { sMin: 0.750000001, sMax: 1 }).length, 0, 'values below s_min must be excluded');
  assert.equal(svc.frontierBandFilter([{ options: ['a', 'b'], mappings: [null, null] }], { sMin: 0, sMax: 1 }).length, 0, 'n_valid=0 must be excluded');

  // 9. Counterexamples: invalid input must be rejected, not silently scored.
  assert.throws(() => svc.optionAgreement(['delta'], ['alpha', 'beta']), RangeError, 'mapping outside the option set must be rejected');
  assert.throws(() => svc.optionAgreement(['alpha'], []), TypeError, 'empty option set must be rejected');
  assert.throws(() => svc.openEndedAccuracy(['a'], ['a', 'b']), RangeError, 'length mismatch must be rejected');
  assert.throws(() => svc.frontierReward(0.5, 1), RangeError, 'gamma=1 must be rejected');

  // 10. Declared real-event observation path, now through the real SDK plugin-record
  //     interface instead of a custom event type that breaks replay.
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  const { appendPluginRecord, pluginRecordOf } = sdk;
  assert.equal(typeof appendPluginRecord, 'function', 'real SDK must expose appendPluginRecord');
  assert.equal(typeof pluginRecordOf, 'function', 'real SDK must expose pluginRecordOf');

  let appendError = null;
  let sampleSeq;
  try {
    sampleSeq = appendPluginRecord(session, RECORD_TYPE, {
      type: 'sample',
      options: ['alpha', 'beta'],
      mappings: ['alpha', 'alpha', 'beta'],
      grounding: 0.4,
    });
  } catch (err) {
    appendError = err instanceof Error ? err.message : String(err);
  }
  const afterSampleEvent = svc.getLedger(sid).samples.length;
  assert.equal(
    afterSampleEvent,
    4,
    `a real ${RECORD_TYPE} (sample) event must enter the session ledger; `
      + `append=${appendError === null ? 'accepted' : `rejected: ${appendError}`}, samples=${afterSampleEvent}`,
  );
  assert.equal(typeof sampleSeq, 'number', 'appendPluginRecord must return the real SessionSeq');

  const lastSample = svc.getLedger(sid).samples.at(-1);
  assert.equal(lastSample.sessionId, sid, 'the observed sample must belong to the real session');
  assert.ok(approx(lastSample.sagr, 2 / 3), `event sample s_agr must be 2/3, got ${lastSample.sagr}`);
  assert.equal(lastSample.majority, 'alpha');
  assert.equal(lastSample.inFrontierBand, true);
  assert.ok(approx(lastSample.rFront, -1 / 6));

  let appendError2 = null;
  try {
    appendPluginRecord(session, RECORD_TYPE, {
      type: 'evaluation',
      mappedOptions: ['alpha'],
      goldOptions: ['alpha'],
    });
  } catch (err) {
    appendError2 = err instanceof Error ? err.message : String(err);
  }
  assert.equal(
    svc.getLedger(sid).evaluations.length,
    3,
    `a real ${RECORD_TYPE} (evaluation) event must enter the evaluation ledger; `
      + `append=${appendError2 === null ? 'accepted' : `rejected: ${appendError2}`}`,
  );

  // Malformed / unknown payloads on the audit path must be contained by the
  // observer: they must not throw into appendPluginRecord or pollute the ledger.
  const samplesBeforeInvalid = svc.getLedger(sid).samples.length;
  let invalidError = null;
  try {
    appendPluginRecord(session, RECORD_TYPE, { type: 'sample', options: ['dup', 'dup'], mappings: [] });
    appendPluginRecord(session, RECORD_TYPE, { type: 'not-a-known-discriminator' });
  } catch (err) {
    invalidError = err instanceof Error ? err.message : String(err);
  }
  assert.equal(invalidError, null, 'malformed plugin records must be contained by the observer, not thrown into the host');
  assert.equal(svc.getLedger(sid).samples.length, samplesBeforeInvalid, 'malformed records must not create ledger entries');

  // 11. Native replay safety: the session containing plugin records must be readable
  //     by the real SessionQuery/replay validator and expose the records as ignorable.
  const snapshot = await ctx.sessionQuery.readSession(sid);
  assert.equal(snapshot.session.id, sid, 'readSession must return the same real session');
  assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'readSession must return the replayed event log');
  const pluginEvents = snapshot.events.filter((event) => event && event.type === RECORD_TYPE);
  assert.ok(pluginEvents.length >= 4, `replayed log must contain the four appended plugin records, got ${pluginEvents.length}`);
  const record = pluginRecordOf(pluginEvents[0]);
  assert.ok(record && typeof record === 'object', 'pluginRecordOf must decode a replayed plugin record');
  assert.equal(record.type, RECORD_TYPE);
  assert.equal(record.seq, pluginEvents[0].seq);
  assert.equal(typeof record.time, 'number');
  assert.ok(record.data && typeof record.data === 'object', 'plugin record payload must survive replay');
  assert.equal(record.data.type, 'sample');
  assert.ok(
    snapshot.events.some((event) => event.type === RECORD_TYPE && pluginRecordOf(event) !== undefined),
    'the replay-safe audit record must be decodable from the persisted session',
  );
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must identify the accepted Entry');

  const svc = ctx.reflect.get('medzeroEvalFeedback');
  assert.ok(svc && typeof svc.getLedger === 'function', 'integration profile must register medzeroEvalFeedback');

  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  const { appendPluginRecord, pluginRecordOf } = sdk;
  assert.equal(typeof appendPluginRecord, 'function');
  assert.equal(typeof pluginRecordOf, 'function');

  const PROMPT = 'MEDZERO-PROBE: please answer with one option in one line.';
  const FINAL = 'MEDZERO-FINAL: A';
  const SECRET = 'MEDZERO-AUDIT-SECRET-7f3c';
  const seen = { before: false, after: false, appendError: null, sessionId: null };

  const result = await runTask({
    prompt: PROMPT,
    responses: [FINAL],
    before: async (agent) => {
      seen.before = true;
      const session = agent && agent.session;
      assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'runTask before(agent) must expose the real Agent session');
      seen.sessionId = session.id;

      const idle = svc.getLedger(session.id);
      assert.equal(idle.samples.length, 0, 'ledger must be empty before any declared evaluation event');
      assert.equal(idle.evaluations.length, 0);

      try {
        appendPluginRecord(session, RECORD_TYPE, {
          type: 'sample',
          options: ['A', 'B'],
          mappings: ['A', 'A', 'B'],
          grounding: 1,
          marker: SECRET,
        });
      } catch (err) {
        seen.appendError = err instanceof Error ? err.message : String(err);
      }

      const afterAppend = svc.getLedger(session.id);
      assert.equal(
        afterAppend.samples.length,
        1,
        `the real Agent session's ${RECORD_TYPE} event must enter this session's ledger; `
          + `append=${seen.appendError === null ? 'accepted' : `rejected: ${seen.appendError}`}`,
      );
      const rec = afterAppend.samples[0];
      assert.equal(rec.sessionId, session.id, 'ledger entry must belong to the real Agent session');
      assert.ok(approx(rec.sagr, 2 / 3), `s_agr must be 2/3, got ${rec.sagr}`);
      assert.equal(rec.majority, 'A');
      assert.equal(rec.inFrontierBand, true);
      assert.ok(approx(rec.rFront, -1 / 6), `r_front must be -1/6, got ${rec.rFront}`);
      assert.deepEqual(rec.reasonerRewards, [2, 2, 1], 'r_maj+beta*r_ground for A,A,B with grounding=1');
    },
    after: async (agent, info) => {
      seen.after = true;
      assert.ok(info && Array.isArray(info.requests) && info.requests.length >= 1, 'real Agent turn must produce model requests');
      assert.ok(Array.isArray(info.events) && info.events.length >= 1, 'runTask must return real session events');

      // The audit record is log-only: the model request must contain the probe
      // prompt but never the audit payload marker.
      const firstRequestText = requestText(info.requests[0]);
      assert.ok(firstRequestText.includes('MEDZERO-PROBE'), 'the first model request must contain the task prompt');
      assert.ok(!firstRequestText.includes(SECRET), 'the plugin audit record must not be surfaced into the model request');

      const events = info.events;

      // Real native lifecycle, not hand-built fixtures.
      const turnStarts = events.filter((event) => event.type === 'turn/start');
      const turnEnds = events.filter((event) => event.type === 'turn/end');
      const stepStarts = events.filter((event) => event.type === 'step/start');
      const stepEnds = events.filter((event) => event.type === 'step/end');
      assert.ok(turnStarts.length >= 1, 'real turn must emit turn/start');
      assert.equal(turnStarts.length, turnEnds.length, 'every real turn/start must have a matching turn/end');
      assert.ok(stepStarts.length >= 1, 'real turn must emit step/start');
      assert.equal(stepStarts.length, stepEnds.length, 'every real step/start must have a matching step/end');
      for (const end of turnEnds) {
        assert.ok(turnStarts.some((start) => start.data.turn === end.data.turn), 'turn/end must match a real turn/start');
        assert.ok(end.data.reason && typeof end.data.reason.kind === 'string', 'turn/end must carry a native reason');
      }
      for (const end of stepEnds) {
        assert.ok(
          stepStarts.some((start) => start.data.turn === end.data.turn && start.data.step === end.data.step),
          'step/end must match a real step/start',
        );
        assert.ok(turnStarts.some((start) => start.data.turn === end.data.turn), 'step/end must belong to a real turn');
      }

      // Real assistant output, with the native event body shape.
      const assistant = events.filter((event) => event.type === 'assistant/message');
      assert.ok(assistant.length >= 1, 'real turn must persist assistant/message');
      const assistantText = assistant
        .map((event) => contentText(event.data && event.data.message && event.data.message.content))
        .join('\n');
      assert.ok(assistantText.includes('MEDZERO-FINAL'), 'the real assistant message must carry the deterministic answer');

      // Event sequence is monotonic across the real log.
      for (let i = 1; i < events.length; i += 1) {
        assert.ok(events[i].seq > events[i - 1].seq, `session event seq must increase (index ${i})`);
      }

      // The mechanism observed the real plugin record on this Agent session.
      const audits = events.filter((event) => event.type === RECORD_TYPE);
      assert.ok(audits.length >= 1, 'the real Agent session log must contain the appended plugin audit record');
      assert.ok(
        audits.some((event) => {
          const record = pluginRecordOf(event);
          return record && record.data && record.data.type === 'sample';
        }),
        'at least one replayed audit record must decode to the sample payload',
      );
      const ledger = svc.getLedger(agent.session.id);
      assert.equal(ledger.samples.length, 1, 'the turn must not pollute the ledger beyond the declared audit sample');
      assert.ok(approx(ledger.samples[0].sagr, 2 / 3));

      // Native replay validation: the session with the audit record must be
      // readable through the real SessionQuery path and preserve the record.
      const snapshot = await ctx.sessionQuery.readSession(agent.session.id);
      assert.equal(snapshot.session.id, agent.session.id);
      assert.ok(snapshot.events.some((event) => event.type === RECORD_TYPE), 'replayed session must retain the audit record');
      assert.ok(snapshot.events.some((event) => event.type === 'turn/start'), 'replayed session must retain the real turn');
      assert.ok(snapshot.events.some((event) => event.type === 'assistant/message'), 'replayed session must retain the real assistant message');
      assert.ok(pluginRecordOf(snapshot.events.find((event) => event.type === RECORD_TYPE)) !== undefined);

      const userText = snapshot.events
        .filter((event) => event.type === 'user/message')
        .map((event) => contentText(event.data && event.data.content))
        .join('\n');
      assert.ok(userText.includes('MEDZERO-PROBE'), 'user/message data.content must contain the task prompt');
    },
  });

  assert.equal(seen.before, true, 'integration check depends on before(agent) observing the real Agent');
  assert.equal(seen.after, true, 'integration check depends on after(agent,...) observing the real turn');
  assert.ok(Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return real model requests');
  assert.ok(requestText(result.requests[0]).includes('MEDZERO-PROBE'), 'the first request must contain the prompt');
  assert.ok(!requestText(result.requests[0]).includes(SECRET), 'the audit payload must stay out of the model request');
}