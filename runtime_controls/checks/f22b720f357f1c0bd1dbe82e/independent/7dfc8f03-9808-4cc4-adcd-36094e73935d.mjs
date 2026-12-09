// LOCKED: false
/**
 * Independent acceptance for the Planner–Auditor Twin evaluationFeedback entry.
 *
 * Paper contract targeted here:
 *  - the auditor is deterministic and read-only; it never regenerates or blocks;
 *  - every plan is checked for all four action tags (follow-up, medication,
 *    education, monitoring), with an explicit violation for each missing tag;
 *  - calibration uses coverage_all as the correctness proxy: Brier, 10-bin ECE
 *    with bin-centre midpoints, and the high-confidence (>= 0.8) error rate;
 *  - action-type distribution drift is L1 distance, warned above 0.4;
 *  - the audit result is readable through the provided service so an upper
 *    orchestration can consume it.
 *
 * The real driving entry asserted here is a real session `assistant/message`
 * event (the Planner's structured JSON output), observed via `session/event`.
 * The custom `planner/plan` names used by the original implementation are not
 * DSH session-event vocabulary and therefore cannot be produced by the host.
 *
 * This file intentionally does not import the plugin's self-tests or any pure
 * helper from the old source tree. It only uses services present in the live
 * check context and, in the integration check, the real Agent turn.
 */

const SERVICE_NAME = 'plannerAuditorTwin.audit';
const REQUIRED_TAGS = ['follow-up', 'medication', 'education', 'monitoring'];
const TOL = 1e-9;

function serviceFrom(ctx) {
  if (typeof ctx?.reflect?.get === 'function') return ctx.reflect.get(SERVICE_NAME);
  if (typeof ctx?.get === 'function') return ctx.get(SERVICE_NAME);
  return undefined;
}

function recordsOf(service) {
  const raw = typeof service.records === 'function' ? service.records() : service.records;
  if (Array.isArray(raw)) return raw;
  throw new Error('audit service must expose an ordered records array');
}

function calibrationOf(service) {
  let value;
  if (typeof service.calibration === 'function') value = service.calibration();
  else if (typeof service.summary === 'function') value = service.summary()?.calibration;
  if (value === null || typeof value !== 'object') {
    throw new Error('audit service must expose calibration (Brier/ECE/high-confidence error rate)');
  }
  return value;
}

function driftStateOf(service) {
  let summary = null;
  if (typeof service.summary === 'function') summary = service.summary();

  let raw = null;
  if (typeof service.drift === 'function') raw = service.drift();

  let value = summary?.drift;
  let warning = summary?.driftWarning;

  if (typeof raw === 'number') {
    value = raw;
  } else if (raw !== null && typeof raw === 'object') {
    if (raw.value !== undefined) value = raw.value;
    else if (raw.drift !== undefined) value = raw.drift;
    if (raw.warning !== undefined) warning = raw.warning;
    else if (raw.driftWarning !== undefined) warning = raw.driftWarning;
  }

  if (service.lastDrift !== undefined) value = service.lastDrift;
  if (service.driftWarning !== undefined) warning = service.driftWarning;
  return { value, warning };
}

function coverageOf(record) {
  const coverage = record?.coverage ?? {};
  return {
    coverageAll: record?.coverageAll ?? coverage.coverageAll,
    missing: record?.missing ?? coverage.missing ?? [],
    violations: record?.violations ?? coverage.violations ?? [],
  };
}

function verdictOf(record) {
  return record?.verdict ?? record?.coverage?.verdict;
}

function highConfidenceMissOf(record) {
  return record?.highConfidenceMiss ?? record?.highConfidenceError ?? false;
}

function assistantMessage(text, turn, step) {
  return {
    turn,
    step,
    message: {
      id: `acceptance-assistant-${turn}-${step}`,
      role: 'assistant',
      content: [{ type: 'text', text }],
      source: {
        kind: 'model',
        provider: 'deterministic-acceptance',
        model: 'deterministic-acceptance',
      },
    },
    stream: [],
  };
}

/** Append one realistic, host-valid turn whose Planner output is `text`. */
function appendPlannerTurn(session, text, turn) {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('assistant/message', assistantMessage(text, turn, 1), { surfaceOp: 'append' });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
}

function planText(actions, confidence) {
  return JSON.stringify({ actions, confidence });
}

function assistantTexts(events) {
  const texts = [];
  for (const event of events ?? []) {
    if (event?.type !== 'assistant/message') continue;
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}

/** Read only text blocks of messages[].content; never collect the whole request. */
function requestTexts(request) {
  const texts = [];
  for (const message of request?.messages ?? []) {
    if (typeof message?.content === 'string') {
      texts.push(message.content);
      continue;
    }
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    }
  }
  return texts;
}



/** Runtime: real service semantics, real session events, no fake ctx. */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must be available');

  const service = serviceFrom(ctx);
  assert.ok(service, `service ${SERVICE_NAME} must be registered in the live profile`);
  assert.equal(typeof service.audit, 'function', 'service.audit(plan) must be callable');

  const initialRecords = recordsOf(service);
  assert.equal(initialRecords.length, 0, 'a read-only auditor must not record phantom plans on load');
  assert.equal(calibrationOf(service).n, 0, 'calibration must start empty');
  assert.notEqual(driftStateOf(service).warning, true, 'no drift warning before any observation');

  // ---- Drift: two real turns with sharply different action-type distributions.
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'real session must be creatable');

  appendPlannerTurn(
    session,
    planText([{ type: 'follow-up', details: '7-day clinic follow-up', deadline_hours: 168 }], 0.4),
    1,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(recordsOf(service).length, 1, 'real assistant/message plan must be audited');
  const firstEventRecord = recordsOf(service).at(-1);
  assert.equal(verdictOf(firstEventRecord), 'FAIL', 'one-action plan must fail coverage');
  assert.equal(coverageOf(firstEventRecord).coverageAll, false);
  assert.ok(coverageOf(firstEventRecord).missing.includes('medication'));
  assert.ok(coverageOf(firstEventRecord).missing.includes('education'));
  assert.ok(coverageOf(firstEventRecord).missing.includes('monitoring'));
  assert.ok(
    coverageOf(firstEventRecord).violations.some((message) => /Patient Education/.test(String(message))),
    'coverage violation must name the missing category',
  );

  appendPlannerTurn(
    session,
    planText([{ type: 'medication', details: 'Reconcile discharge medications', deadline_hours: 24 }], 0.4),
    2,
  );
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(recordsOf(service).length, 2, 'second real plan must be audited');
  const drift = driftStateOf(service);
  assert.equal(drift.warning, true, 'L1 drift above 0.4 must raise a drift warning');
  assert.ok(typeof drift.value === 'number', 'drift must expose its numeric L1 distance');
  assert.ok(drift.value > 0.4, `L1 drift ${drift.value} must exceed the 0.4 threshold`);
  assert.ok(
    drift.value > 1.0,
    `two disjoint one-action distributions must exceed half-L1/TV; paper L1 is > 1.0, got ${drift.value}`,
  );

  // ---- Coverage and calibration through the real audit service.
  const incomplete = service.audit({
    actions: [{ type: 'follow-up' }, { type: 'medication' }],
    confidence: 0.92,
  });
  assert.equal(verdictOf(incomplete), 'FAIL');
  assert.equal(coverageOf(incomplete).coverageAll, false);
  assert.deepEqual(
    [...coverageOf(incomplete).missing].sort(),
    ['education', 'monitoring'],
    'only education and monitoring are missing',
  );
  assert.equal(highConfidenceMissOf(incomplete), true, 'confidence >= 0.8 with coverage failure is a high-confidence miss');

  const complete = service.audit({
    actions: REQUIRED_TAGS.map((type) => ({ type })),
    confidence: 0.3,
  });
  assert.equal(verdictOf(complete), 'PASS');
  assert.equal(coverageOf(complete).coverageAll, true);
  assert.deepEqual(coverageOf(complete).missing, []);
  assert.equal(highConfidenceMissOf(complete), false);

  assert.equal(recordsOf(service).length, 4, 'every audited plan must be retained');

  // Exact deterministic math for the four known episodes:
  // (0.4,false), (0.4,false), (0.92,false), (0.3,true), 10 bins, centres (b+0.5)/10.
  const calibration = calibrationOf(service);
  assert.equal(calibration.n, 4, 'calibration must use all four audited episodes');
  assert.ok(
    Math.abs(calibration.brier - 0.4141) < TOL,
    `Brier must be 0.4141, got ${calibration.brier}`,
  );
  assert.ok(
    Math.abs(calibration.ece - 0.625) < TOL,
    `10-bin ECE with midpoint centres must be 0.625, got ${calibration.ece}`,
  );
  assert.ok(
    Math.abs(calibration.highConfidenceErrorRate - 0.25) < TOL,
    `high-confidence error rate must be 0.25, got ${calibration.highConfidenceErrorRate}`,
  );

  // ---- Boundary: invalid plan is rejected, empty plan is a coverage failure.
  assert.throws(() => service.audit(null), 'invalid plan must be rejected');
  const empty = service.audit({ actions: [], confidence: 0.5 });
  assert.equal(verdictOf(empty), 'FAIL');
  assert.deepEqual([...coverageOf(empty).missing].sort(), [...REQUIRED_TAGS].sort());

  // The plan text itself must remain the Planner's output; the auditor is read-only.
  const auditedTexts = assistantTexts(session.snapshotEvents());
  assert.ok(
    auditedTexts.some((text) => text.includes('"type":"follow-up"')),
    'the audited plan text must remain in the real session log unchanged',
  );
}

/**
 * Integration: one real Agent turn in a fresh profile. The deterministic model
 * emits the Planner's JSON; the auditor must turn that real assistant output
 * into feedback state without issuing another model request.
 */
export async function integrationCheck(ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'evaluationFeedback');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');

  const service = serviceFrom(ctx);
  assert.ok(service, `service ${SERVICE_NAME} must be registered in the fresh profile`);
  assert.equal(typeof service.audit, 'function');

  const prompt = '请为一位出院患者制定结构化出院行动计划，仅输出 JSON 对象，包含 actions 数组和 confidence。';
  const responsePlan = planText(
    [
      { type: 'follow-up', details: '7-day clinic follow-up', deadline_hours: 168 },
      { type: 'medication', details: 'Reconcile discharge medications', deadline_hours: 24 },
    ],
    0.93,
  );

  const state = {
    beforeN: 0,
    recordsAfterSeed: 0,
    seedCalibration: null,
  };

  const result = await runTask({
    prompt,
    responses: [responsePlan],
    before(agent) {
      assert.ok(agent, 'before must receive the real Agent');
      const before = calibrationOf(service);
      state.beforeN = before.n;
      assert.equal(recordsOf(service).length, 0, 'fresh profile must start without audit records');

      // Real service input: a complete, low-risk plan seeds the calibration baseline.
      const seed = service.audit({
        actions: REQUIRED_TAGS.map((type) => ({ type })),
        confidence: 0.9,
      });
      assert.equal(verdictOf(seed), 'PASS', 'seed complete plan must pass coverage');
      state.recordsAfterSeed = recordsOf(service).length;
      assert.equal(state.recordsAfterSeed, 1, 'seed audit must be retained');
      const afterSeed = calibrationOf(service);
      assert.equal(afterSeed.n, state.beforeN + 1, 'seed audit must enter calibration');
      state.seedCalibration = afterSeed;
    },
    after(agent, { requests, events }) {
      assert.ok(agent, 'after must receive the real Agent');
      assert.ok(Array.isArray(requests), 'requests must be a real array');
      assert.ok(Array.isArray(events), 'events must be a real array');

      // The auditor is read-only: one user turn must remain one model request.
      assert.equal(requests.length, 1, 'read-only audit must not trigger a second model request');
      assert.equal(events.filter((event) => event?.type === 'assistant/message').length, 1);
      const visible = requestTexts(requests[0]).join('\n');
      assert.ok(visible.includes(prompt), 'the real request must contain the user prompt');

      const output = assistantTexts(events).join('\n');
      assert.ok(output.includes('"type":"follow-up"'), 'the deterministic Planner JSON must be the real assistant output');
      assert.ok(output.includes('"confidence":0.93'), 'the Planner confidence must be visible to the auditor');

      // The real assistant output changed the auditor's feedback state.
      const records = recordsOf(service);
      assert.equal(records.length, state.recordsAfterSeed + 1, 'the assistant plan must add exactly one audit record');
      const record = records.at(-1);
      assert.equal(verdictOf(record), 'FAIL', 'the two-category plan must fail coverage');
      assert.equal(coverageOf(record).coverageAll, false);
      assert.deepEqual(
        [...coverageOf(record).missing].sort(),
        ['education', 'monitoring'],
        'the missing categories must match the real Planner output',
      );
      assert.equal(highConfidenceMissOf(record), true, 'confidence 0.93 with a coverage failure is a high-confidence miss');

      const calibration = calibrationOf(service);
      assert.equal(calibration.n, state.beforeN + 2, 'seed plus the real turn must both enter calibration');
      assert.ok(typeof calibration.brier === 'number' && calibration.brier >= 0 && calibration.brier <= 1);
      assert.ok(typeof calibration.ece === 'number' && calibration.ece >= 0);
      assert.ok(
        calibration.brier > state.seedCalibration.brier,
        'a confident coverage miss must worsen Brier relative to the complete seed plan',
      );
      assert.ok(
        calibration.ece > state.seedCalibration.ece,
        'a confident coverage miss must worsen ECE relative to the complete seed plan',
      );
      assert.ok(
        calibration.highConfidenceErrorRate > state.seedCalibration.highConfidenceErrorRate,
        'the high-confidence error rate must rise after the confident omission',
      );
    },
  });

  assert.ok(result && Array.isArray(result.requests) && Array.isArray(result.events));
  assert.equal(result.requests.length, 1, 'the returned real turn must contain one model request');
  assert.ok(
    assistantTexts(result.events).some((text) => text.includes('"confidence":0.93')),
    'the returned events must carry the real Planner output',
  );
}