// Independent acceptance check for the AutoZyme evaluation-feedback plugin.
//
// Two layers, both driven through the real host:
//   * runtimeCheck     - pure evaluation semantics + host-readable recording of
//                        every judgement on a real DSH session.
//   * integrationCheck - one real Agent turn (native loop, native bash tool)
//                        whose measured benchmark output feeds the plugin's
//                        evaluation decisions; the turn's real requests/events
//                        and the persisted session log are then inspected.
//
// The check is written against host contracts, not against the plugin's private
// helpers: it never imports the plugin directory and never hand-crafts turn or
// step events. Unknown plugin event names are tolerated only when the SDK marks
// them ignorable plugin records.

const PLUGIN_EVENT = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

function textBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Model-visible text of one raw DSH request. */
function requestText(request) {
  const parts = [];
  for (const message of request?.messages ?? []) {
    const text = textBlocks(message?.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function pluginEvents(snapshot) {
  return (snapshot?.events ?? []).filter((event) => String(event?.type ?? '').startsWith('plugin:'));
}

function assertHostReadableRecords(assert, snapshot, sessionId, requiredMarkers) {
  assert.ok(snapshot && Array.isArray(snapshot.events), `session ${sessionId} must be readable through ctx.sessionQuery.readSession`);
  const records = pluginEvents(snapshot);
  assert.ok(records.length >= requiredMarkers.length, `decisions must be recorded as session events; found ${records.length} plugin record(s)`);
  for (const event of records) {
    assert.match(event.type, PLUGIN_EVENT, `plugin record type ${event.type} must follow the host plugin-record grammar`);
    assert.equal(
      event.ignorable,
      true,
      `event ${event.type} must be recorded with the SDK appendPluginRecord helper (ignorable plugin record), not a raw session.append event`,
    );
  }
  const blob = JSON.stringify(records.map((event) => ({ type: event.type, data: event.data })));
  for (const marker of requiredMarkers) {
    assert.ok(blob.includes(marker), `recorded decisions must expose the ${marker} judgement to the host`);
  }
  return records;
}

/**
 * Runtime layer: real service semantics and host-readable feedback records.
 */
export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'evaluationFeedback', `unexpected role ${role} for ${entryId}`);
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host context with reflect is required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'host session service is required');
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'host sessionQuery.readSession is required');

  const svc = ctx.reflect.get('autozymeEval');
  assert.ok(svc && typeof svc === 'object', 'the installed plugin must provide the autozymeEval service');
  for (const method of [
    'estimateNoise',
    'deriveGates',
    'checkGates',
    'decideAcceptance',
    'judgeHeldOut',
    'judgeThreadScaling',
    'checkStability',
    'createRepairLoop',
  ]) {
    assert.equal(typeof svc[method], 'function', `autozymeEval.${method} must be callable`);
  }

  // ---- baseline noise and frozen gates -----------------------------------
  const noise = await svc.estimateNoise([98, 99, 100, 101, 102]);
  assert.equal(noise.median, 100, 'median of the baseline sample');
  assert.equal(noise.mad, 1, 'MAD of the baseline sample');
  assert.ok(Math.abs(noise.relative - 0.01) < 1e-12, 'relative MAD is MAD/median');
  assert.equal(noise.count, 5, 'noise must report the sample count');

  const gates = await svc.deriveGates(noise);
  assert.ok(gates.continuous, 'gate record must expose the continuous concordance thresholds');
  assert.ok(gates.decision, 'gate record must expose the decision concordance thresholds');
  assert.ok(Math.abs(gates.continuous.maxDriftP99 - 3) < 1e-12, 'drift ceiling is max(2%, 3*MAD)');
  assert.ok(Math.abs(gates.continuous.minCorrelation - 0.97) < 1e-12, 'correlation floor is 1 - 3*relative MAD');
  assert.equal(gates.decision.minJaccard, 0.95, 'decision Jaccard floor');
  assert.equal(gates.decision.minRecall, 0.97, 'decision recall floor');
  assert.ok(Object.isFrozen(gates), 'concordance gates must be frozen before candidates are evaluated');
  assert.ok(Object.isFrozen(gates.continuous) && Object.isFrozen(gates.decision), 'nested gate records must be frozen');
  assert.equal(Reflect.set(gates.continuous, 'minCorrelation', 0), false, 'frozen thresholds must reject mutation');
  assert.ok(Math.abs(gates.continuous.minCorrelation - 0.97) < 1e-12, 'a mutation attempt must not move the frozen threshold');

  const tightGates = await svc.deriveGates({ median: 100, mad: 0.001, relative: 0.00001, count: 5 });
  assert.ok(Math.abs(tightGates.continuous.maxDriftP99 - 0.02) < 1e-12, 'quiet baselines keep the 2% drift floor');
  assert.ok(Math.abs(tightGates.continuous.minCorrelation - 0.99) < 1e-12, 'quiet baselines keep the 0.99 correlation floor');
  assert.ok(tightGates.continuous.maxDriftP99 < gates.continuous.maxDriftP99, 'a noisier baseline must widen the drift gate');
  assert.ok(tightGates.continuous.minCorrelation > gates.continuous.minCorrelation, 'a noisier baseline must lower the correlation gate');

  const boundary = await svc.checkGates(gates, {
    correlation: gates.continuous.minCorrelation,
    driftP99: gates.continuous.maxDriftP99,
    jaccard: gates.decision.minJaccard,
    recall: gates.decision.minRecall,
  });
  assert.equal(boundary.passed, true, 'metric values equal to the frozen gates pass');
  const below = await svc.checkGates(gates, { correlation: 0.5, driftP99: 3.1, jaccard: 0.9, recall: 0.9 });
  assert.equal(below.passed, false, 'metric values outside the frozen gates fail');
  assert.equal(below.failures.length, 4, 'each violated concordance gate must be reported');

  // ---- real session that must receive every judgement --------------------
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real host session is required');
  assert.equal(session.header.cwd, process.cwd(), 'the session must belong to the real workspace');

  const passMetrics = { correlation: 0.999, driftP99: 0.001, jaccard: 0.99, recall: 0.99 };
  const best = { runtime: 100, peakMemory: 100 };

  const gateFailure = await svc.decideAcceptance({
    candidate: { runtime: 40, peakMemory: 100, metrics: { correlation: 0.5 } },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(gateFailure.accepted, false, 'a candidate that breaks concordance must be rejected');
  assert.equal(gateFailure.reason, 'gate-failure', 'gate rejection must be reported as gate-failure');
  assert.ok(
    Array.isArray(gateFailure.failures) && gateFailure.failures.some((failure) => String(failure).includes('correlation')),
    'gate rejection must name the violated correlation gate',
  );

  const noImprovement = await svc.decideAcceptance({
    candidate: { runtime: 100, peakMemory: 100, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(noImprovement.accepted, false, 'a candidate with no runtime improvement must be rejected');
  assert.equal(noImprovement.reason, 'no-improvement');

  const withinNoise = await svc.decideAcceptance({
    candidate: { runtime: 98, peakMemory: 101, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(withinNoise.accepted, false, 'a 2ms gain is inside the 3ms noise band and must not be accepted');
  assert.equal(withinNoise.reason, 'within-noise');
  assert.equal(withinNoise.needsRemeasure, true, 'a 2ms gain is borderline and must be remeasured before acceptance');

  const clearlyWithinNoise = await svc.decideAcceptance({
    candidate: { runtime: 99, peakMemory: 101, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(clearlyWithinNoise.needsRemeasure, false, 'a 1ms gain is clearly inside noise and needs no remeasurement');

  const accepted = await svc.decideAcceptance({
    candidate: { runtime: 50, peakMemory: 110, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(accepted.accepted, true, 'a 50ms gain within the memory ceiling must be accepted');
  assert.equal(accepted.reason, 'accepted');

  const atCeiling = await svc.decideAcceptance({
    candidate: { runtime: 50, peakMemory: 115, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(atCeiling.accepted, true, '15% peak-memory growth is the inclusive ceiling');

  const memoryBlowup = await svc.decideAcceptance({
    candidate: { runtime: 50, peakMemory: 116, metrics: passMetrics },
    currentBest: best,
    gates,
    noise,
    session,
  });
  assert.equal(memoryBlowup.accepted, false, 'memory growth above 15% must be rejected');
  assert.equal(memoryBlowup.reason, 'memory-increase');

  // ---- held-out validation ----------------------------------------------
  const lossOver5 = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 1, session });
  assert.equal(lossOver5.status, 'fail', 'a 10x held-out loss must fail');
  assert.equal(lossOver5.reason, 'speedup-loss-exceeds-5x');

  const lossWithoutCause = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 2, session });
  assert.equal(lossWithoutCause.status, 'fail', 'a 5x held-out loss without a documented cause must fail');
  assert.equal(lossWithoutCause.reason, 'speedup-loss-without-documented-cause');

  const lossWithCause = await svc.judgeHeldOut({
    devSpeedup: 10,
    oodSpeedup: 2,
    documentedCause: 'input scale exceeds the 128 GB host memory ceiling',
    session,
  });
  assert.equal(lossWithCause.status, 'warn-documented', 'a 1.5x-5x loss with a documented cause is a warning');

  const smallLoss = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 7, session });
  assert.equal(smallLoss.status, 'pass', 'a 1.43x loss is below the warning band');

  const xlargeWithoutCause = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 5, tier: 'ood-xlarge', session });
  assert.equal(xlargeWithoutCause.status, 'fail', 'an ood-xlarge 2x loss without a cause must fail');
  const xlargeWithCause = await svc.judgeHeldOut({
    devSpeedup: 10,
    oodSpeedup: 5,
    tier: 'ood-xlarge',
    documentedCause: 'OOD-xlarge dataset exceeds host memory',
    session,
  });
  assert.equal(xlargeWithCause.status, 'warn-documented');
  const xlargePass = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 6, tier: 'ood-xlarge', session });
  assert.equal(xlargePass.status, 'pass', 'an ood-xlarge 1.67x loss is below its 2x warning band');

  const justOver = await svc.judgeHeldOut({ devSpeedup: 10.1, oodSpeedup: 2, documentedCause: 'memory ceiling', session });
  assert.equal(justOver.status, 'fail', 'a documented cause cannot excuse a loss above 5x');
  assert.equal(justOver.reason, 'speedup-loss-exceeds-5x');
  const unmeasurable = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 0, session });
  assert.equal(unmeasurable.status, 'fail', 'an unmeasurable held-out speedup must fail');

  // ---- threaded plausibility --------------------------------------------
  const belowSingle = await svc.judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 4, threads: 4, session });
  assert.equal(belowSingle.status, 'fail', 'threaded speedup below the one-thread speedup is implausible');
  assert.equal(belowSingle.reason, 'threaded-speedup-below-single-thread');

  const plausible = await svc.judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 15, threads: 4, session });
  assert.equal(plausible.status, 'pass');
  const atUpper = await svc.judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 30, threads: 4, session });
  assert.equal(atUpper.status, 'pass', '1.5 * 4 * 5 = 30 is the inclusive upper bound');
  const aboveUpper = await svc.judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 30.001, threads: 4, session });
  assert.equal(aboveUpper.status, 'fail');
  assert.equal(aboveUpper.reason, 'threaded-speedup-implausibly-high');
  const oneThread = await svc.judgeThreadScaling({ oneThreadSpeedup: 5, nThreadSpeedup: 5, threads: 1, session });
  assert.equal(oneThread.status, 'pass', 'with N=1 the upper bound is 7.5x');

  // ---- stability and repair budget --------------------------------------
  const stable = await svc.checkStability([10, 10.01, 9.99]);
  assert.equal(stable.stable, true, 'three tight reruns on the same metric are stable');
  const underReplicated = await svc.checkStability([10, 10.01]);
  assert.equal(underReplicated.stable, false);
  assert.equal(underReplicated.reason, 'insufficient-repeats');
  assert.equal(underReplicated.required, 3, 'stability requires three reruns');
  const unstable = await svc.checkStability([10, 10.01, 12]);
  assert.equal(unstable.stable, false, 'a spread of 2 exceeds the noise-derived stability band');

  const loop = await svc.createRepairLoop();
  let allowed = 0;
  for (let i = 0; i < 31; i += 1) if (loop.attempt().allowed) allowed += 1;
  assert.equal(allowed, 30, 'the default repair budget is 30 rounds');
  assert.equal(loop.exhausted, true);
  assert.equal(loop.remaining, 0);

  // ---- every judgement must be a host-readable session record -----------
  const snapshot = await ctx.sessionQuery.readSession(session.id);
  assertHostReadableRecords(assert, snapshot, session.id, [
    'accepted',
    'within-noise',
    'gate-failure',
    'memory-increase',
    'speedup-loss-exceeds-5x',
    'speedup-loss-without-documented-cause',
    'warn-documented',
    'threaded-speedup-below-single-thread',
  ]);
}

/**
 * Integration layer: one real Agent turn performs a benchmark with the native
 * bash tool; the plugin evaluates the same measurements on the live session and
 * must leave host-readable records; the real request/event stream and the
 * persisted session log must both stay replayable.
 */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'evaluationFeedback', `unexpected role ${role} for ${entryId}`);
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'host context with reflect is required');
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'host sessionQuery.readSession is required');
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask driver');

  const svc = ctx.reflect.get('autozymeEval');
  assert.ok(svc && typeof svc.decideAcceptance === 'function', 'the installed plugin must provide the autozymeEval service');

  let sessionId = null;
  let captured = null;
  const result = await runTask({
    prompt: '运行一次候选补丁基准，并在会话中留下可审计的实测指标。',
    responses: [
      {
        tool: 'bash',
        arguments: {
          description: '运行候选基准并输出实测指标',
          command:
            "printf 'baseline_runtime_ms=100\\nbaseline_peak_mb=100\\ncandidate_runtime_ms=50\\ncandidate_peak_mb=110\\n'",
        },
      },
      '候选基准的实测指标已记录。',
    ],
    async before(agent) {
      assert.ok(agent && agent.session, 'before() must receive a real Agent with a live session');
      sessionId = agent.session.id;
      assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'the real Agent must own a session id');

      const definitions = await ctx.tools.definitions(agent);
      assert.ok(Array.isArray(definitions), 'the host must expose tool definitions for the real Agent');
      const bash = definitions.find((definition) => definition && definition.name === 'bash');
      assert.ok(bash, 'the native bash tool must be available for the real run');
      const schema = bash.parameters ?? bash.inputSchema;
      assert.ok(schema && schema.type === 'object', 'bash must declare an object parameter schema');
      assert.ok(Array.isArray(schema.required), 'bash must declare required parameters');
      assert.ok(schema.required.includes('command'), 'bash must require command');
      assert.ok(schema.required.includes('description'), 'bash must require description');

      // The same numbers this real bash command prints are the evaluation input.
      const noise = await svc.estimateNoise([98, 99, 100, 101, 102]);
      const gates = await svc.deriveGates(noise);
      const passMetrics = { correlation: 0.999, driftP99: 0.001, jaccard: 0.99, recall: 0.99 };

      const accepted = await svc.decideAcceptance({
        candidate: { runtime: 50, peakMemory: 110, metrics: passMetrics },
        currentBest: { runtime: 100, peakMemory: 100 },
        gates,
        noise,
        session: agent.session,
      });
      assert.equal(accepted.accepted, true, 'the measured 50ms candidate is a real improvement within the memory ceiling');

      const gateFailure = await svc.decideAcceptance({
        candidate: { runtime: 40, peakMemory: 100, metrics: { correlation: 0.5 } },
        currentBest: { runtime: 100, peakMemory: 100 },
        gates,
        noise,
        session: agent.session,
      });
      assert.equal(gateFailure.reason, 'gate-failure', 'a concordance-breaking candidate must be rejected');

      const heldOut = await svc.judgeHeldOut({ devSpeedup: 10, oodSpeedup: 2, session: agent.session });
      assert.equal(heldOut.reason, 'speedup-loss-without-documented-cause', 'a 5x held-out loss without a cause must fail');
    },
    after(agent, payload) {
      assert.ok(agent && agent.session && agent.session.id === sessionId, 'after() must receive the same real Agent');
      captured = payload;
    },
  });

  assert.ok(sessionId, 'the real turn must have run on a host session');
  assert.ok(captured && Array.isArray(captured.requests), 'the real turn must expose its requests');
  assert.ok(captured.requests.length >= 2, 'the real turn must issue a follow-up request after the tool result');
  const finalRequest = requestText(captured.requests[captured.requests.length - 1]);
  assert.ok(
    finalRequest.includes('candidate_runtime_ms=50'),
    'the model must see the real benchmark output in the follow-up request',
  );
  assert.ok(finalRequest.includes('baseline_runtime_ms=100'), 'the model must see the baseline measurement');

  const snapshot = await ctx.sessionQuery.readSession(sessionId);
  assert.ok(snapshot && Array.isArray(snapshot.events), 'the real turn session must be readable after the turn');

  const types = snapshot.events.map((event) => event.type);
  for (const required of [
    'turn/start',
    'step/start',
    'request/header',
    'assistant/message',
    'tool/call',
    'tool/result',
    'step/end',
    'turn/end',
  ]) {
    assert.ok(types.includes(required), `the real turn log must contain a genuine ${required} event`);
  }

  const toolResultEvent = snapshot.events.find((event) => event.type === 'tool/result');
  assert.ok(toolResultEvent, 'the real turn must contain a tool result');
  const toolText = textBlocks(toolResultEvent.data?.message?.content);
  assert.ok(toolText.includes('candidate_runtime_ms=50'), 'the real tool result must carry the measured candidate runtime');
  assert.ok(toolText.includes('baseline_peak_mb=100'), 'the real tool result must carry the measured baseline memory');

  const toolCallId =
    toolResultEvent.data?.message?.toolCallId ?? toolResultEvent.data?.toolCallId ?? null;
  if (toolCallId) {
    const assistantWithCall = snapshot.events.find(
      (event) =>
        event.type === 'assistant/message' &&
        Array.isArray(event.data?.message?.content) &&
        event.data.message.content.some((block) => block && block.type === 'tool-call' && block.id === toolCallId),
    );
    assert.ok(assistantWithCall, 'the tool result must be paired with the model-visible tool call');
  }

  assertHostReadableRecords(assert, snapshot, sessionId, [
    'accepted',
    'gate-failure',
    'speedup-loss-without-documented-cause',
  ]);

  return result;
}