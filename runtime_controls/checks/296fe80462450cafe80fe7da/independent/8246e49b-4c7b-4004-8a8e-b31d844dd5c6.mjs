// Independent acceptance for the GLEAN-style `evaluationFeedback` entry.
//
// Evidence sources, in order of authority:
//   * the paper's mechanism (guideline-grounded step ratings -> [min, avg]
//     aggregation -> beta-discounted log-odds accumulation -> Laplace-approximate
//     Bayesian logistic calibration -> entropy uncertainty -> uncertainty-
//     triggered active verification with guideline expansion and competitive-
//     guideline differential rectification -> Best-of-N / abstention),
//   * the real DSH runtime contracts (services via ctx.reflect.get, model-visible
//     tools via ctx.tools.definitions, raw events via runTask, replay via
//     ctx.sessionQuery.readSession),
//   * the recorded failure of the previous frozen check, whose only defect was
//     the tool/result correlation id (it looked for data.callId on tool/result;
//     the real contract puts it in data.message.toolCallId and pairs it with
//     tool/call.data.callId) plus an illegal hand-assembled step/end fixture.
//
// This file deliberately does NOT import the plugin source, its self-tests, or
// any historical check, and never hardcodes the entry id or a candidate hash.

const TOOL_NAME = 'glean_verify';
const SERVICE_NAME = 'gleanVerifier';
const EPSILON_DEFAULT = 0.5; // plugin default entropy threshold (nats)

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === 'string' ? b : b && typeof b.text === 'string' ? b.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

// Only the selected request's model-visible message text is inspected. Source
// metadata, envelopes and other requests may repeat the same text and are not
// counted.
function requestText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : [];
  return messages.map((m) => textOfContent(m && m.content)).filter(Boolean).join('\n');
}

function numberOf(text, field) {
  const re = new RegExp('"' + field + '"\\s*:\\s*(-?(?:[0-9]+(?:\\.[0-9]+)?)(?:[eE][+-]?[0-9]+)?)');
  const m = re.exec(text);
  return m ? Number(m[1]) : undefined;
}

function parseToolPayload(assert, text, label) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, label + ': tool result must be a JSON object, got ' + JSON.stringify(text.slice(0, 120)));
  let payload;
  try {
    payload = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    assert.fail(label + ': tool result is not parseable JSON (' + err.message + ')');
  }
  assert.ok(payload && typeof payload === 'object', label + ': tool result must be an object');
  return payload;
}

function num(assert, value, label) {
  assert.equal(typeof value, 'number', label + ' must be a number, got ' + JSON.stringify(value));
  assert.ok(Number.isFinite(value), label + ' must be finite');
  return value;
}

function matchesMessage(events, type, sessionId) {
  return (events || []).filter((e) => e && e.type === type && (!sessionId || (e.sessionId && e.sessionId === sessionId)));
}

// ---------------------------------------------------------------------------
// Layer 2: installed-entry runtime check (real host services, no fake ctx).
// ---------------------------------------------------------------------------
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the real checker must supply the current entry id');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', 'the host must publish the real ' + SERVICE_NAME + ' service');
  for (const method of [
    'scoreTrajectory',
    'calibrate',
    'selectBestOfN',
    'evaluate',
    'recordStep',
    'getTrajectory',
    'rectifyScore',
    'aggregateRatings',
    'accumulateEvidence',
    'entropy',
    'getCalibrator',
  ]) {
    assert.equal(typeof svc[method], 'function', SERVICE_NAME + '.' + method + ' must be callable');
  }

  // --- multi-guideline aggregation Phi = [min, avg] (paper Eq. 2) ---
  const agg = svc.aggregateRatings([0.2, 0.6, 1.0]);
  assert.ok(Array.isArray(agg) && agg.length === 2, 'default aggregation must yield the [min, avg] surrogate pair');
  assert.ok(Math.abs(agg[0] - 0.2) < 1e-9, 'min feature must be the weakest guideline rating, got ' + agg[0]);
  assert.ok(Math.abs(agg[1] - 0.6) < 1e-9, 'avg feature must be the mean guideline rating, got ' + agg[1]);

  // --- beta-discounted log-odds accumulation (paper Eq. 3) ---
  const accLowBeta = svc.accumulateEvidence([[0.1], [0.9]], 0.5);
  const accHighBeta = svc.accumulateEvidence([[0.1], [0.9]], 0.9);
  assert.ok(accLowBeta.length === 2 && accLowBeta[1].length === 1, 'accumulation must keep one sum per step and per feature');
  assert.ok(
    accLowBeta[1][0] > accHighBeta[1][0],
    'smaller beta must discount the earlier weak step more: ' + accLowBeta[1][0] + ' vs ' + accHighBeta[1][0]
  );

  // --- uncalibrated scoring path, still pre-calibration here ---
  assert.equal(svc.getCalibrator(), null, 'a fresh entry must not pretend to be calibrated before any calibration');
  const high = svc.scoreTrajectory([[0.9], [0.9]]);
  const low = svc.scoreTrajectory([[0.1], [0.1]]);
  const ambiguous = svc.scoreTrajectory([[0.5], [0.5]]);
  assert.ok(high.p > 0.8, 'confident guideline evidence must score high, got ' + high.p);
  assert.ok(low.p < 0.2, 'weak guideline evidence must score low, got ' + low.p);
  assert.ok(Math.abs(ambiguous.p - 0.5) < 1e-9, 'ambiguous evidence must score 0.5, got ' + ambiguous.p);
  assert.ok(high.uncertainty < ambiguous.uncertainty, 'entropy must shrink as confidence grows');
  assert.ok(
    Math.abs(svc.entropy(0.5) - Math.log(2)) < 1e-9,
    'entropy(0.5) must be ln 2 (maximum binary entropy)'
  );
  assert.ok(svc.entropy(0) === 0 && svc.entropy(1) === 0, 'entropy must vanish at the deterministic boundaries');

  // a single weak guideline must drag the step below the avg-only score
  const mixed = svc.scoreTrajectory([[0.2, 0.6, 1.0]]);
  const avgOnly = svc.scoreTrajectory([[0.6], [0.6]]);
  const allHigh = svc.scoreTrajectory([[0.2, 0.6, 1.0]].map(() => [0.9, 0.9, 0.9]));
  assert.ok(
    mixed.p < avgOnly.p,
    'the min feature must lower the score versus the same-avg all-mid trajectory: ' + mixed.p + ' vs ' + avgOnly.p
  );
  assert.ok(mixed.p < allHigh.p, 'mixed guideline evidence must score below fully aligned evidence');

  // beta actually changes the trajectory score, not just the raw accumulator
  const discounted = svc.scoreTrajectory([[0.1], [0.9]], { beta: 0.5 });
  const weaklyDiscounted = svc.scoreTrajectory([[0.1], [0.9]], { beta: 0.9 });
  assert.ok(
    discounted.p > weaklyDiscounted.p + 0.1,
    'beta=0.5 must recover more than beta=0.9 on a weak->strong trajectory: ' +
      discounted.p + ' vs ' + weaklyDiscounted.p
  );

  // --- differential rectification (paper Eq. 7) ---
  const rectified = svc.rectifyScore(0.8, 0.9, 0.2);
  assert.ok(rectified < 0.8, 'competitive evidence must lower the rectified step score, got ' + rectified);
  assert.ok(Math.abs(svc.rectifyScore(0.8, 0.9, 0) - 0.8) < 1e-12, 'alpha=0 must be the identity');
  assert.ok(
    svc.rectifyScore(0.8, 0.9, 0.5) < rectified,
    'a stronger differential weight must rectify further'
  );
  assert.ok(svc.rectifyScore(0.8, 0.8, 0.2) < 0.8, 'equally strong competing evidence must still lower the score');

  // --- Best-of-N ranking uses the same scoring path ---
  const best = svc.selectBestOfN([
    { stepRatings: [[0.1], [0.1]] },
    { stepRatings: [[0.95], [0.96]] },
  ]);
  assert.ok(best && best.candidate, 'selectBestOfN must return a candidate for a non-empty pool');
  assert.equal(best.candidate.stepRatings[0][0], 0.95, 'Best-of-N must pick the high-evidence candidate');
  assert.ok(best.score > 0.5 && Number.isFinite(best.uncertainty), 'Best-of-N must report the calibrated score and its uncertainty');
  assert.equal(svc.selectBestOfN([]), null, 'an empty candidate pool must not invent a winner');

  // --- real session trajectories + evaluate()/abstain surface ---
  assert.equal(typeof ctx.sessions.create, 'function', 'the host must expose ctx.sessions.create for real sessions');
  const strongSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(strongSession && typeof strongSession.id === 'string', 'real session creation must return a session id');
  assert.equal(svc.recordStep(strongSession.id, [0.99]), 1, 'recordStep must return the new step count');
  assert.equal(svc.recordStep(strongSession.id, [0.99]), 2, 'recordStep must append, not replace');
  assert.equal(svc.getTrajectory(strongSession.id).steps.length, 2, 'the trajectory must hold both recorded steps');
  const strongEval = svc.evaluate(strongSession.id);
  assert.equal(strongEval.ok, true, 'evaluate must succeed for a recorded session');
  assert.equal(strongEval.steps, 2, 'evaluate must count the trajectory steps it scored');
  assert.ok(strongEval.score > 0.5, 'confident recorded evidence must evaluate above 0.5');
  assert.equal(strongEval.activeVerificationTriggered, false, 'a confident trajectory must not trigger active verification');
  assert.equal(strongEval.expandedGuidelinesUsed, false, 'expansion must stay off when active verification is not triggered');
  assert.equal(strongEval.competitiveEvidenceApplied, false, 'differential checks must stay off when not triggered');
  const unknown = svc.evaluate('independent-check-unknown-session');
  assert.equal(unknown.ok, false, 'evaluate must refuse an unknown session instead of guessing');
  assert.equal(unknown.reason, 'unknown-session', 'the refusal must state the real reason');

  // gating: extra evidence supplied to a confident trajectory must be ignored
  const gated = svc.evaluate(strongSession.id, {
    expandedRatings: [[0.9], [0.9]],
    competitiveRatings: [[0.95], [0.95]],
  });
  assert.equal(gated.activeVerificationTriggered, false, 'confident evidence must stay below the entropy threshold');
  assert.equal(gated.expandedGuidelinesUsed, false, 'expansion must only run for uncertain trajectories');
  assert.equal(gated.competitiveEvidenceApplied, false, 'differential checks must only run for uncertain trajectories');
  assert.ok(Math.abs(gated.score - strongEval.score) < 1e-12, 'unused extra evidence must not change the confident score');

  const uncertainSession = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  svc.recordStep(uncertainSession.id, [0.5]);
  svc.recordStep(uncertainSession.id, [0.5]);
  const passive = svc.evaluate(uncertainSession.id, { epsilonU: EPSILON_DEFAULT });
  assert.equal(passive.ok, true, 'evaluate must succeed for the uncertain trajectory');
  assert.ok(Math.abs(passive.score - 0.5) < 1e-9, 'ambiguous recorded evidence must score 0.5, got ' + passive.score);
  assert.ok(passive.uncertainty > EPSILON_DEFAULT, 'ambiguous evidence must exceed the entropy threshold');
  assert.equal(passive.activeVerificationTriggered, true, 'uncertainty above the threshold must trigger active verification');
  assert.ok(Math.abs(passive.passiveScore - passive.score) < 1e-12, 'without extra evidence the passive score is final');

  // guideline expansion raises the uncertain score (paper: expand guideline coverage)
  const expanded = svc.evaluate(uncertainSession.id, { epsilonU: EPSILON_DEFAULT, expandedRatings: [[0.9], [0.9]] });
  assert.equal(expanded.expandedGuidelinesUsed, true, 'expansion must be reported when its evidence is applied');
  assert.ok(expanded.score > passive.score + 0.1, 'expansion must raise the uncertain score, got ' + expanded.score);
  assert.ok(Math.abs(expanded.passiveScore - passive.score) < 1e-12, 'expansion must not rewrite the passive baseline');

  // competitive-guideline differential checks lower the uncertain score
  const competitive = svc.evaluate(uncertainSession.id, {
    epsilonU: EPSILON_DEFAULT,
    competitiveRatings: [[0.95], [0.95]],
  });
  assert.equal(competitive.competitiveEvidenceApplied, true, 'differential checks must be reported when applied');
  assert.ok(competitive.score < passive.score - 0.1, 'competing evidence must lower the uncertain score, got ' + competitive.score);

  // invalid trajectories are rejected instead of silently scored
  let rejected = null;
  try {
    svc.recordStep(strongSession.id, []);
  } catch (err) {
    rejected = err;
  }
  assert.ok(rejected instanceof Error, 'empty ratings must be rejected by the real service');
  assert.equal(svc.getTrajectory(strongSession.id).steps.length, 2, 'a rejected recordStep must not append a step');

  // --- Bayesian logistic calibration with Laplace posterior (paper Sec. 3.3) ---
  const samples = [];
  for (let i = 0; i < 41; i++) {
    const s = i / 10 - 2; // -2.0 .. 2.0 log-odds evidence
    samples.push({ S: [s], Z: s > 0 ? 1 : 0 });
  }
  const model = svc.calibrate(samples, { lambda: 0.5, iters: 100 });
  assert.ok(model && Array.isArray(model.mean) && model.mean.length === 2, 'calibrate must return a slope and a bias');
  assert.ok(model.mean[0] > 0, 'the learned slope must be positive (more evidence -> higher correctness), got ' + model.mean[0]);
  assert.ok(Array.isArray(model.cov) && model.cov.length === 2 && model.cov[0].length === 2, 'calibrate must return a 2x2 Laplace covariance');
  assert.ok(model.cov[0][0] > 0, 'the posterior variance must be positive');
  const covDet = model.cov[0][0] * model.cov[1][1] - model.cov[0][1] * model.cov[1][0];
  assert.ok(covDet > 0, 'the Laplace posterior covariance must be positive definite, det=' + covDet);
  assert.ok(typeof model.predict === 'function', 'the calibrator must expose predict');
  assert.ok(model.predict([2]) > model.predict([-2]), 'the calibrated probability must be monotone in the evidence');
  assert.ok(svc.getCalibrator(), 'the calibrated model must become the active calibrator');

  const calibratedHigh = svc.scoreTrajectory([[0.9], [0.9]]);
  const calibratedLow = svc.scoreTrajectory([[0.1], [0.1]]);
  assert.ok(calibratedHigh.p > calibratedLow.p, 'the calibrated score must preserve the evidence ordering');
  assert.ok(calibratedHigh.p > 0.5, 'calibrated confident evidence must stay above 0.5, got ' + calibratedHigh.p);
  assert.ok(calibratedLow.p < 0.5, 'calibrated weak evidence must stay below 0.5, got ' + calibratedLow.p);
  const calibratedBest = svc.selectBestOfN([
    { stepRatings: [[0.2], [0.2]] },
    { stepRatings: [[0.95], [0.95]] },
  ]);
  assert.ok(calibratedBest.score > calibratedLow.p, 'Best-of-N must use the calibrated score path');
}

// ---------------------------------------------------------------------------
// Layer 3: fresh-Profile integration (real Agent turns through runTask).
// ---------------------------------------------------------------------------
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', 'entry role must be evaluationFeedback');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the real checker must supply the current entry id');
  assert.equal(typeof runTask, 'function', 'the fresh-Profile checker must provide runTask');

  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc.evaluate === 'function', 'the fresh Profile must host the real ' + SERVICE_NAME + ' service');
  assert.ok(
    ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function',
    'the native ctx.sessionQuery.readSession must be available for the replay layer'
  );

  const snapshots = [];
  const state = { definitionChecked: false, prevSessionId: null };
  const feedback = {};

  const before = async (agent) => {
    assert.ok(agent && agent.session && typeof agent.session.id === 'string', 'before() must expose the real Agent and its real session');
    const sid = agent.session.id;
    if (state.prevSessionId !== null) {
      assert.notEqual(sid, state.prevSessionId, 'each real runTask turn must run in its own real Agent session');
    }
    state.prevSessionId = sid;
    state.sessionId = sid;
    if (!state.definitionChecked) {
      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions) && definitions.length > 0, 'ctx.tools.definitions(agent) must list the real tools');
      const definition = definitions.find((d) => d && d.name === TOOL_NAME);
      assert.ok(definition, 'the entry must expose the model-visible ' + TOOL_NAME + ' tool');
      const parameters = definition.parameters;
      assert.ok(parameters && parameters.type === 'object', 'the tool parameters must be a JSON-Schema object');
      assert.ok(parameters.properties && parameters.properties.stepRatings, 'the schema must declare stepRatings');
      assert.equal(parameters.properties.stepRatings.type, 'array', 'stepRatings must be an array of step rows');
      assert.ok(Array.isArray(parameters.required), 'required must be the top-level names array');
      assert.ok(parameters.required.includes('stepRatings'), 'stepRatings must be required');
      state.definitionChecked = true;
    }
  };

  const observe = (label, options) => (agent, result) => {
    const { expectActive, compareService, bestOfN, expectExpanded, expectCompetitive } = options;
    const requests = Array.isArray(result && result.requests) ? result.requests : [];
    const events = Array.isArray(result && result.events) ? result.events : [];
    const sid = agent.session.id;

    const call = (events || []).find((e) => e && e.type === 'tool/call' && e.data && e.data.name === TOOL_NAME);
    assert.ok(call, label + ': the deterministic model must have invoked the real ' + TOOL_NAME + ' tool');
    const callId = call.data.callId;
    assert.equal(typeof callId, 'string', label + ': tool/call must carry its own callId');
    assert.equal(typeof call.data.arguments, 'string', label + ': tool/call must carry its JSON arguments string');
    const callArgs = JSON.parse(call.data.arguments);
    assert.ok(Array.isArray(callArgs.stepRatings) && callArgs.stepRatings.length === 2, label + ': the tool must receive the submitted step rows');

    // Real contract: the correlation id lives on the tool message, and the
    // tool/call carries data.callId. This is the defect the previous frozen
    // check mis-read.
    const toolResult = (events || []).find(
      (e) => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === callId
    );
    assert.ok(
      toolResult,
      label + ': the real tool call must produce a tool/result whose data.message.toolCallId === tool/call.data.callId'
    );
    const message = toolResult.data.message;
    assert.equal(message.role, 'tool', label + ': the tool result must be a tool message');
    assert.equal(message.isError, false, label + ': the verification tool must not fail on valid input: ' + JSON.stringify(textOfContent(message.content)).slice(0, 200));
    const text = textOfContent(message.content);
    assert.ok(text.length > 0, label + ': the tool result must carry model-visible text');

    const payload = parseToolPayload(assert, text, label);
    const score = num(assert, payload.score, label + ': score');
    const uncertainty = num(assert, payload.uncertainty, label + ': uncertainty');
    assert.ok(score >= 0 && score <= 1, label + ': score must be a probability, got ' + score);
    assert.ok(uncertainty >= 0, label + ': entropy uncertainty must be non-negative');
    assert.equal(payload.activeVerificationTriggered, expectActive, label + ': unexpected active-verification marker');
    assert.equal(payload.steps, 2, label + ': the tool must report both submitted steps');
    assert.equal(payload.sessionId, sid, label + ': the tool must run on behalf of the real Agent session');
    if (expectExpanded !== undefined) {
      assert.equal(payload.expandedGuidelinesUsed, expectExpanded, label + ': unexpected guideline-expansion marker');
    }
    if (expectCompetitive !== undefined) {
      assert.equal(payload.competitiveEvidenceApplied, expectCompetitive, label + ': unexpected differential-check marker');
    }

    // The feedback must reach the next real model request verbatim.
    assert.ok(requests.length >= 2, label + ': the tool call must be followed by a second real model request');
    const followup = requestText(requests[1]);
    const seenScore = numberOf(followup, 'score');
    const seenUncertainty = numberOf(followup, 'uncertainty');
    assert.ok(
      typeof seenScore === 'number' && Math.abs(seenScore - score) < 1e-9,
      label + ': the next model request must carry the exact calibrated score (' + score + '), got ' + seenScore
    );
    assert.ok(
      typeof seenUncertainty === 'number' && Math.abs(seenUncertainty - uncertainty) < 1e-9,
      label + ': the next model request must carry the exact entropy uncertainty (' + uncertainty + '), got ' + seenUncertainty
    );
    const seenActive = /"activeVerificationTriggered"\s*:\s*(true|false)/.exec(followup);
    assert.ok(seenActive, label + ': the next model request must expose the active-verification trigger');
    assert.equal(seenActive[1] === 'true', expectActive, label + ': the model-visible trigger must match the service state');

    const trajectory = svc.getTrajectory(sid);
    assert.ok(trajectory, label + ': the tool must record ratings on the real Agent session trajectory');
    assert.equal(trajectory.steps.length, 2, label + ': both submitted steps must land on the real session trajectory');

    if (compareService) {
      const evaluated = svc.evaluate(sid);
      assert.equal(evaluated.ok, true, label + ': the service must evaluate the same real session');
      assert.equal(
        Math.abs(evaluated.score - score) < 1e-9,
        true,
        label + ': service evaluation must reproduce the model-visible score (' + evaluated.score + ' vs ' + score + ')'
      );
    } else {
      assert.ok(Math.abs(payload.passiveScore - 0.5) < 1e-9, label + ': the passive baseline must stay 0.5, got ' + payload.passiveScore);
    }

    if (bestOfN) {
      const ranking = svc.selectBestOfN([
        { stepRatings: [[0.1], [0.1]] },
        { stepRatings: callArgs.stepRatings },
      ]);
      assert.ok(ranking && ranking.candidate, label + ': Best-of-N must rank the real evidence pool');
      assert.ok(
        Math.abs(ranking.score - score) < 1e-9,
        label + ': Best-of-N must use the same calibrated score path (' + ranking.score + ' vs ' + score + ')'
      );
    }

    feedback[label] = { score, uncertainty, sid, requests, events };
  };

  const observeEvents = (label) => (agent, result) => {
    const sid = agent.session.id;
    const trajectory = svc.getTrajectory(sid);
    assert.ok(
      trajectory,
      label + ': the entry must observe the real session/event flow and build a trajectory for the real Agent session'
    );
    assert.equal(trajectory.steps.length, 0, label + ': a tool-free real turn must not fabricate step ratings');
    const evaluated = svc.evaluate(sid);
    assert.equal(evaluated.ok, true, label + ': the event-built trajectory must be evaluable');
    const events = Array.isArray(result && result.events) ? result.events : [];
    assert.ok((events || []).some((e) => e && e.type === 'step/start'), label + ': a real turn must emit step/start');
    assert.ok((events || []).some((e) => e && e.type === 'turn/end'), label + ': a real turn must emit turn/end');
    assert.ok(!(events || []).some((e) => e && e.type === 'tool/call'), label + ': the tool-free turn must not call the verification tool');
    feedback[label] = { sid, requests: result && result.requests, events };
  };

  // Turn 1: confident evidence -> high score, no active verification, feedback
  // visible in the next request, and Best-of-N on the same evidence.
  await runTask({
    prompt: 'GLEAN-TURN-1 请验证该患者的诊断轨迹并给出结论。',
    responses: [
      { tool: TOOL_NAME, arguments: { stepRatings: [[0.95], [0.96]] } },
      '验证分数较高，已按指南结论完成诊断报告。',
    ],
    before,
    after: observe('high', { expectActive: false, compareService: true, bestOfN: true }),
  });

  // Turn 2: weak evidence -> low score, still no active verification needed
  // (entropy is low for a confidently wrong trajectory).
  await runTask({
    prompt: 'GLEAN-TURN-2 另一患者证据较弱，请复核诊断轨迹。',
    responses: [
      { tool: TOOL_NAME, arguments: { stepRatings: [[0.1], [0.1]] } },
      '验证分数偏低，我应当保持谨慎。',
    ],
    before,
    after: observe('low', { expectActive: false, compareService: true }),
  });

  // Turn 3: ambiguous evidence -> entropy above the threshold -> the agent sees
  // that active verification must run.
  await runTask({
    prompt: 'GLEAN-TURN-3 该轨迹证据不确定，请验证是否需要主动核查。',
    responses: [
      { tool: TOOL_NAME, arguments: { stepRatings: [[0.5], [0.5]] } },
      '验证显示不确定性过高，需要主动核查。',
    ],
    before,
    after: observe('uncertain', { expectActive: true, compareService: true, expectExpanded: false, expectCompetitive: false }),
  });

  // Turn 4: the uncertain trajectory is re-verified with expanded guideline
  // coverage -> expansion must raise the score the agent sees.
  await runTask({
    prompt: 'GLEAN-TURN-4 请扩展指南覆盖后重新验证该不确定轨迹。',
    responses: [
      { tool: TOOL_NAME, arguments: { stepRatings: [[0.5], [0.5]], expandedRatings: [[0.9], [0.9]] } },
      '补充指南证据后分数上升，可以继续。',
    ],
    before,
    after: observe('expanded', { expectActive: true, compareService: false, expectExpanded: true, expectCompetitive: false }),
  });

  // Turn 5: the uncertain trajectory is re-verified against competing
  // diagnoses -> differential rectification must lower the score.
  await runTask({
    prompt: 'GLEAN-TURN-5 请做竞争诊断的差分核查后重新验证。',
    responses: [
      { tool: TOOL_NAME, arguments: { stepRatings: [[0.5], [0.5]], competitiveRatings: [[0.95], [0.95]] } },
      '竞争诊断证据削弱了原结论，需要升级处理。',
    ],
    before,
    after: observe('competitive', { expectActive: true, compareService: false, expectExpanded: false, expectCompetitive: true }),
  });

  // Turn 6: a tool-free real turn proves the session/event observation path is
  // what creates trajectories (no fabricated ratings).
  await runTask({
    prompt: 'GLEAN-TURN-6 请直接汇报当前诊断。',
    responses: ['当前诊断报告已完成。'],
    before,
    after: observeEvents('events'),
  });

  // Cross-turn behaviour: the real evidence state changed what the agent saw.
  assert.ok(feedback.high.score > feedback.low.score + 0.5, 'confident evidence must clearly outscore weak evidence');
  assert.ok(feedback.low.score < 0.2, 'weak evidence must stay below 0.2, got ' + feedback.low.score);
  assert.ok(Math.abs(feedback.uncertain.score - 0.5) < 1e-9, 'ambiguous evidence must surface 0.5');
  assert.ok(
    feedback.expanded.score > feedback.uncertain.score + 0.1,
    'expansion must raise the score the agent sees (' + feedback.expanded.score + ' vs ' + feedback.uncertain.score + ')'
  );
  assert.ok(
    feedback.competitive.score < feedback.uncertain.score - 0.1,
    'competitive rectification must lower the score the agent sees (' + feedback.competitive.score + ' vs ' + feedback.uncertain.score + ')'
  );

  // --- Third layer: native replay of every real model session ---
  const sessionIds = [feedback.high, feedback.low, feedback.uncertain, feedback.expanded, feedback.competitive, feedback.events].map(
    (f) => f.sid
  );
  const uniqueSessions = [...new Set(sessionIds)];
  assert.equal(uniqueSessions.length, 6, 'the six real turns must use six distinct real sessions');

  for (const sid of uniqueSessions) {
    const snapshot = await ctx.sessionQuery.readSession(sid);
    assert.ok(snapshot && snapshot.session, 'readSession must return a stored session header for ' + sid);
    assert.ok(
      (snapshot.session.id || snapshot.session.sessionId) === sid,
      'readSession must return the requested session header for ' + sid
    );
    const events = snapshot.events;
    assert.ok(Array.isArray(events) && events.length > 0, 'readSession must replay the complete raw log for ' + sid);
    const types = events.map((e) => e && e.type);
    for (const required of ['turn/start', 'step/start', 'request/header', 'assistant/message', 'turn/end']) {
      assert.ok(types.includes(required), 'replayed session ' + sid + ' must contain a legal ' + required + ' event');
    }
    // Real user input is persisted (host runtime-context messages are distinct)
    const userEvents = events.filter((e) => e.type === 'user/message');
    const mine = userEvents.find((e) => textOfContent(e.data && e.data.content).includes('GLEAN-TURN'));
    assert.ok(mine, 'replayed session ' + sid + ' must persist the real user input as user/message text');
    assert.ok(
      !(mine.data && mine.data.source && mine.data.source.kind === 'runtime-context'),
      'the real user input must not be misattributed to host runtime context'
    );
    // Tool pairing must survive replay with the real correlation id
    const calls = events.filter((e) => e.type === 'tool/call');
    for (const call of calls) {
      const paired = events.find(
        (e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId
      );
      assert.ok(paired, 'replayed tool/call ' + call.data.callId + ' must keep its matching tool/result');
      assert.equal(paired.data.message.isError, false, 'the replayed verification call must not be an infrastructure error');
    }
  }

  // Cross-layer: the replayed log must contain the same tool output the live
  // turn returned (score string identical).
  const highSnapshot = await ctx.sessionQuery.readSession(feedback.high.sid);
  const highToolResult = highSnapshot.events.find(
    (e) => e.type === 'tool/result' && e.data && e.data.message && textOfContent(e.data.message.content).includes(String(feedback.high.score))
  );
  assert.ok(highToolResult, 'the replayed tool output must carry the exact score seen live (' + feedback.high.score + ')');
}