// med-route-control acceptance checks
const SERVICE_NAME = 'medEscalationRoutingControl';
const TOOL_NAME = 'medRouteControl';
const EXPECTED_STAGES = [
  'extraction',
  'radiological_formulation',
  'internal_medicine_formulation',
  'synthesis'
];

function getRoutingService(ctx) {
  let service = null;
  try {
    service = ctx.reflect.get(SERVICE_NAME);
  } catch (err) {
    service = null;
  }
  if (!service) {
    try {
      service = ctx[SERVICE_NAME];
    } catch (err) {
      service = null;
    }
  }
  return service;
}

function rememberSessionId(list, value) {
  if (typeof value === 'string' && value.length > 0 && list.indexOf(value) === -1) {
    list.push(value);
  }
}

function unwrapToolPayload(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch (err) {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (err) {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch (err) {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch (err) {
      return raw;
    }
  }
  return raw;
}

function findToolResultMessage(result, callId) {
  if (!result || !Array.isArray(result.events)) return null;
  const event = result.events.find((item) => {
    return item &&
      item.type === 'tool/result' &&
      item.data &&
      item.data.message &&
      item.data.message.toolCallId === callId;
  });
  return event ? event.data.message : null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = getRoutingService(ctx);
  assert.ok(
    service &&
    typeof service.complete === 'function' &&
    typeof service.configure === 'function' &&
    typeof service.status === 'function' &&
    typeof service.clearSession === 'function',
    'med escalation routing service must be registered'
  );

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'tool definitions must be an array');
  const toolDef = definitions.find((item) => item && item.name === TOOL_NAME);
  assert.ok(toolDef, 'medRouteControl tool must be registered');

  const uid = globalThis.crypto.randomUUID();
  const touchedSessions = [];
  let pipelineCalls = 0;
  let lastPipelineRequest = null;
  const pipelineOutput = {
    labelSet: ['synthetic-pipeline-label'],
    from: 'runtime-synthetic-pipeline',
    marker: uid
  };
  const singleOutput = {
    labelSet: ['Normal'],
    marker: uid + '-single'
  };

  try {
    service.setLearnedPredictor(null);
    service.setCompletionExtractor(null);
    service.setFinalResultHandler(null);
    service.setPipelineRunner(async (request) => {
      pipelineCalls += 1;
      lastPipelineRequest = request;
      return pipelineOutput;
    });

    // Heuristic A: escalate only when normality=Normal and severityLevel=2.
    const cfgHa = service.configure({ enabled: true, strategy: 'heuristic_a', mode: 'online' });
    assert.equal(cfgHa.ok, true, cfgHa.error);
    assert.equal(cfgHa.strategy, 'heuristic_a');

    const sidHaPos = uid + '-runtime-ha-pos';
    rememberSessionId(touchedSessions, sidHaPos);
    const outHaPos = await service.complete({
      sessionId: sidHaPos,
      completionId: uid + '-ha-pos',
      routingState: { normality: 'Normal', severityLevel: 2 },
      singleOutput
    });
    assert.equal(outHaPos.ok, true, outHaPos.error);
    assert.equal(outHaPos.useMulti, true);
    assert.equal(outHaPos.returnedFrom, 'multi_agent_pipeline');
    assert.equal(outHaPos.pipelineInvoked, true);
    assert.equal(outHaPos.singleOutputSuppressed, true);
    assert.deepEqual(outHaPos.output, pipelineOutput);
    assert.equal(pipelineCalls, 1);
    assert.deepEqual(lastPipelineRequest.stages, EXPECTED_STAGES);
    assert.equal(lastPipelineRequest.sessionId, sidHaPos);
    assert.equal(lastPipelineRequest.strategy, 'heuristic_a');
    assert.equal(lastPipelineRequest.routingState.normality, 'Normal');
    assert.equal(lastPipelineRequest.routingState.severityLevel, 2);

    const sidHaNeg = uid + '-runtime-ha-neg';
    rememberSessionId(touchedSessions, sidHaNeg);
    const outHaNeg = await service.complete({
      sessionId: sidHaNeg,
      completionId: uid + '-ha-neg',
      routingState: { normality: 'Normal', severityLevel: 1 },
      singleOutput
    });
    assert.equal(outHaNeg.ok, true, outHaNeg.error);
    assert.equal(outHaNeg.useMulti, false);
    assert.equal(outHaNeg.returnedFrom, 'single');
    assert.equal(outHaNeg.pipelineInvoked, false);
    assert.equal(outHaNeg.singleOutputSuppressed, false);
    assert.deepEqual(outHaNeg.output, singleOutput);
    assert.equal(outHaNeg.reason, 'use_multi_false');
    assert.equal(pipelineCalls, 1);

    const statusBeforeClear = service.status();
    assert.ok(statusBeforeClear.sessions && statusBeforeClear.sessions[sidHaPos]);
    assert.ok(statusBeforeClear.sessions[sidHaNeg]);
    const clearOne = service.clearSession(sidHaPos);
    assert.equal(clearOne.ok, true);
    assert.equal(clearOne.removed, true);
    const statusAfterClear = service.status();
    assert.equal(statusAfterClear.sessions[sidHaPos], undefined);
    assert.ok(statusAfterClear.sessions[sidHaNeg]);

    // Heuristic B requires offline mode because it uses ground-truth overlap.
    const cfgHbOnline = service.configure({ enabled: true, strategy: 'heuristic_b', mode: 'online' });
    assert.equal(cfgHbOnline.ok, false);
    assert.ok(Array.isArray(cfgHbOnline.missingConfig));
    assert.equal(cfgHbOnline.missingConfig.includes('mode'), true);

    const cfgHbOff = service.configure({ enabled: true, strategy: 'heuristic_b', mode: 'offline' });
    assert.equal(cfgHbOff.ok, true, cfgHbOff.error);
    assert.equal(cfgHbOff.strategy, 'heuristic_b');
    assert.equal(cfgHbOff.mode, 'offline');

    const sidHbPos = uid + '-runtime-hb-pos';
    rememberSessionId(touchedSessions, sidHbPos);
    const outHbPos = await service.complete({
      sessionId: sidHbPos,
      completionId: uid + '-hb-pos',
      routingState: {
        predicatedLabels: ['Normal'],
        groundTruthLabels: ['Cardiomegaly', 'Edema']
      },
      singleOutput
    });
    assert.equal(outHbPos.ok, true, outHbPos.error);
    assert.equal(outHbPos.useMulti, true);
    assert.equal(outHbPos.returnedFrom, 'multi_agent_pipeline');
    assert.equal(outHbPos.pipelineInvoked, true);
    assert.equal(outHbPos.singleOutputSuppressed, true);
    assert.deepEqual(outHbPos.output, pipelineOutput);
    assert.equal(pipelineCalls, 2);

    const sidHbNeg = uid + '-runtime-hb-neg';
    rememberSessionId(touchedSessions, sidHbNeg);
    const outHbNeg = await service.complete({
      sessionId: sidHbNeg,
      completionId: uid + '-hb-neg',
      routingState: {
        predicatedLabels: ['Edema'],
        groundTruthLabels: ['Cardiomegaly', 'Edema']
      },
      singleOutput
    });
    assert.equal(outHbNeg.ok, true, outHbNeg.error);
    assert.equal(outHbNeg.useMulti, false);
    assert.equal(outHbNeg.returnedFrom, 'single');
    assert.equal(outHbNeg.pipelineInvoked, false);
    assert.equal(outHbNeg.singleOutputSuppressed, false);
    assert.deepEqual(outHbNeg.output, singleOutput);
    assert.equal(pipelineCalls, 2);

    const sidHbMissing = uid + '-runtime-hb-missing';
    rememberSessionId(touchedSessions, sidHbMissing);
    const outHbMissing = await service.complete({
      sessionId: sidHbMissing,
      completionId: uid + '-hb-missing',
      routingState: { predicatedLabels: ['Normal'] },
      singleOutput
    });
    assert.equal(outHbMissing.ok, false);
    assert.equal(outHbMissing.pipelineInvoked, false);
    assert.equal(outHbMissing.singleOutputSuppressed, true);
    assert.equal(pipelineCalls, 2);

    // Hindsight oracle: offline only; use_multi=1 only when multi macro F1 > single macro F1.
    const cfgOracleOnline = service.configure({ enabled: true, strategy: 'hindsight_oracle', mode: 'online' });
    assert.equal(cfgOracleOnline.ok, false);
    assert.equal(cfgOracleOnline.missingConfig.includes('mode'), true);
    const cfgOracle = service.configure({ enabled: true, strategy: 'hindsight_oracle', mode: 'offline' });
    assert.equal(cfgOracle.ok, true, cfgOracle.error);
    assert.equal(cfgOracle.strategy, 'hindsight_oracle');

    const sidOraclePos = uid + '-runtime-oracle-pos';
    rememberSessionId(touchedSessions, sidOraclePos);
    const outOraclePos = await service.complete({
      sessionId: sidOraclePos,
      completionId: uid + '-oracle-pos',
      routingState: { singleMacroF1: 0.2, multiMacroF1: 0.3 },
      singleOutput
    });
    assert.equal(outOraclePos.ok, true, outOraclePos.error);
    assert.equal(outOraclePos.useMulti, true);
    assert.equal(outOraclePos.returnedFrom, 'multi_agent_pipeline');
    assert.equal(pipelineCalls, 3);

    const sidOracleNeg = uid + '-runtime-oracle-neg';
    rememberSessionId(touchedSessions, sidOracleNeg);
    const outOracleNeg = await service.complete({
      sessionId: sidOracleNeg,
      completionId: uid + '-oracle-neg',
      routingState: { singleMacroF1: 0.3, multiMacroF1: 0.3 },
      singleOutput
    });
    assert.equal(outOracleNeg.ok, true, outOracleNeg.error);
    assert.equal(outOracleNeg.useMulti, false);
    assert.equal(outOracleNeg.returnedFrom, 'single');
    assert.equal(pipelineCalls, 3);

    // Learned logistic router: host-provided predictor is mandatory.
    const cfgLearnedMissing = service.configure({ enabled: true, strategy: 'learned_logistic', mode: 'online' });
    assert.equal(cfgLearnedMissing.ok, false);
    assert.equal(cfgLearnedMissing.missingConfig.includes('learnedPredictor'), true);

    let seenFeatures = null;
    service.setLearnedPredictor((features) => {
      seenFeatures = features;
      return features.predicatedLabelCount > 1;
    });
    const cfgLearned = service.configure({ enabled: true, strategy: 'learned_logistic', mode: 'online' });
    assert.equal(cfgLearned.ok, true, cfgLearned.error);
    assert.equal(cfgLearned.strategy, 'learned_logistic');

    const sidLearnedPos = uid + '-runtime-learned-pos';
    rememberSessionId(touchedSessions, sidLearnedPos);
    const outLearnedPos = await service.complete({
      sessionId: sidLearnedPos,
      completionId: uid + '-learned-pos',
      routingState: {
        normality: 'Abnormal',
        predicatedLabelCount: 2,
        tokenCount: 12,
        severityLevel: 2,
        partialMatchFlags: [0, 1],
        groundTruthLabels: ['synthetic-truth'],
        singleMacroF1: 0.1,
        multiMacroF1: 0.9
      },
      singleOutput
    });
    assert.equal(outLearnedPos.ok, true, outLearnedPos.error);
    assert.equal(outLearnedPos.useMulti, true);
    assert.equal(outLearnedPos.returnedFrom, 'multi_agent_pipeline');
    assert.equal(outLearnedPos.pipelineInvoked, true);
    assert.equal(outLearnedPos.singleOutputSuppressed, true);
    assert.deepEqual(outLearnedPos.output, pipelineOutput);
    assert.equal(pipelineCalls, 4);
    assert.deepEqual(seenFeatures, {
      predicatedLabelCount: 2,
      normalityFlag: false,
      tokenCount: 12,
      severityLevel: 2,
      partialMatchFlags: [0, 1]
    });
    assert.deepEqual(lastPipelineRequest.routingState, {
      normality: 'Abnormal',
      predicatedLabelCount: 2,
      tokenCount: 12,
      severityLevel: 2
    });

    const sidLearnedNeg = uid + '-runtime-learned-neg';
    rememberSessionId(touchedSessions, sidLearnedNeg);
    const outLearnedNeg = await service.complete({
      sessionId: sidLearnedNeg,
      completionId: uid + '-learned-neg',
      routingState: {
        normality: 'Abnormal',
        predicatedLabelCount: 1,
        tokenCount: 12,
        severityLevel: 2,
        partialMatchFlags: [0, 1]
      },
      singleOutput
    });
    assert.equal(outLearnedNeg.ok, true, outLearnedNeg.error);
    assert.equal(outLearnedNeg.useMulti, false);
    assert.equal(outLearnedNeg.returnedFrom, 'single');
    assert.equal(pipelineCalls, 4);

    const sidLearnedInvalid = uid + '-runtime-learned-invalid';
    rememberSessionId(touchedSessions, sidLearnedInvalid);
    const outLearnedInvalid = await service.complete({
      sessionId: sidLearnedInvalid,
      completionId: uid + '-learned-invalid',
      routingState: {
        normality: 'Abnormal',
        predicatedLabelCount: 2,
        tokenCount: 12,
        severityLevel: 2
      },
      singleOutput
    });
    assert.equal(outLearnedInvalid.ok, false);
    assert.equal(outLearnedInvalid.pipelineInvoked, false);
    assert.equal(outLearnedInvalid.singleOutputSuppressed, true);
    assert.equal(pipelineCalls, 4);

    // Independent switch and strategy toggling.
    const cfgAlwaysSingle = service.configure({ enabled: true, strategy: 'always_single', mode: 'online' });
    assert.equal(cfgAlwaysSingle.ok, true, cfgAlwaysSingle.error);
    assert.equal(cfgAlwaysSingle.strategy, 'always_single');
    const sidAlwaysSingle = uid + '-runtime-always-single';
    rememberSessionId(touchedSessions, sidAlwaysSingle);
    const outAlwaysSingle = await service.complete({
      sessionId: sidAlwaysSingle,
      completionId: uid + '-always-single',
      singleOutput
    });
    assert.equal(outAlwaysSingle.ok, true, outAlwaysSingle.error);
    assert.equal(outAlwaysSingle.useMulti, false);
    assert.equal(outAlwaysSingle.returnedFrom, 'single');
    assert.equal(outAlwaysSingle.pipelineInvoked, false);
    assert.equal(pipelineCalls, 4);

    const cfgAlwaysMulti = service.configure({ strategy: 'always_multi' });
    assert.equal(cfgAlwaysMulti.ok, true, cfgAlwaysMulti.error);
    assert.equal(cfgAlwaysMulti.strategy, 'always_multi');
    const sidAlwaysMulti = uid + '-runtime-always-multi';
    rememberSessionId(touchedSessions, sidAlwaysMulti);
    const outAlwaysMulti = await service.complete({
      sessionId: sidAlwaysMulti,
      completionId: uid + '-always-multi',
      singleOutput
    });
    assert.equal(outAlwaysMulti.ok, true, outAlwaysMulti.error);
    assert.equal(outAlwaysMulti.useMulti, true);
    assert.equal(outAlwaysMulti.returnedFrom, 'multi_agent_pipeline');
    assert.equal(outAlwaysMulti.pipelineInvoked, true);
    assert.equal(pipelineCalls, 5);

    const cfgDisabled = service.configure({ enabled: false });
    assert.equal(cfgDisabled.ok, true, cfgDisabled.error);
    assert.equal(cfgDisabled.strategy, 'always_multi');
    const sidDisabled = uid + '-runtime-disabled';
    rememberSessionId(touchedSessions, sidDisabled);
    const outDisabled = await service.complete({
      sessionId: sidDisabled,
      completionId: uid + '-disabled',
      singleOutput
    });
    assert.equal(outDisabled.ok, true, outDisabled.error);
    assert.equal(outDisabled.useMulti, false);
    assert.equal(outDisabled.returnedFrom, 'single');
    assert.equal(outDisabled.pipelineInvoked, false);
    assert.equal(outDisabled.singleOutputSuppressed, false);
    assert.equal(outDisabled.reason, 'routing-disabled');
    assert.deepEqual(outDisabled.output, singleOutput);
    assert.equal(pipelineCalls, 5);

    // Missing host pipeline runner must fail closed.
    assert.equal(
      service.configure({ enabled: true, strategy: 'always_multi', mode: 'online' }).ok,
      true
    );
    service.setPipelineRunner(null);
    const sidNoRunner = uid + '-runtime-no-runner';
    rememberSessionId(touchedSessions, sidNoRunner);
    const outNoRunner = await service.complete({
      sessionId: sidNoRunner,
      completionId: uid + '-no-runner',
      singleOutput
    });
    assert.equal(outNoRunner.ok, false);
    assert.equal(outNoRunner.useMulti, true);
    assert.equal(outNoRunner.returnedFrom, null);
    assert.equal(outNoRunner.pipelineInvoked, false);
    assert.equal(outNoRunner.singleOutputSuppressed, true);
    assert.ok(Array.isArray(outNoRunner.missingConfig));
    assert.equal(outNoRunner.missingConfig.includes('pipelineRunner'), true);
    assert.equal(pipelineCalls, 5);

    const cfgNoRunner = service.configure({ enabled: true, strategy: 'always_multi' });
    assert.equal(cfgNoRunner.ok, false);
    assert.equal(cfgNoRunner.missingConfig.includes('pipelineRunner'), true);

    // Registered tool path: valid status call and a rejected completion call.
    service.setPipelineRunner(async (request) => {
      pipelineCalls += 1;
      lastPipelineRequest = request;
      return pipelineOutput;
    });
    const cfgForTool = service.configure({ enabled: true, strategy: 'heuristic_a', mode: 'online' });
    assert.equal(cfgForTool.ok, true, cfgForTool.error);

    const statusCallId = uid + '-tool-status-call';
    const statusBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: statusCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ action: 'status' })
      }],
      signal: new AbortController().signal
    });
    const statusHit = statusBatch.results.find((item) => item.callId === statusCallId);
    assert.ok(statusHit, 'status tool call must have a result');
    const statusItem = statusHit.result;
    assert.equal(statusItem.isError, false, statusItem.error && statusItem.error.message);
    assert.ok(statusItem.value && typeof statusItem.value === 'object');
    assert.equal(statusItem.value.strategy, 'heuristic_a');
    assert.equal(statusItem.value.mode, 'online');

    const boundarySid = uid + '-runtime-tool-boundary';
    rememberSessionId(touchedSessions, boundarySid);
    const boundaryCallId = uid + '-tool-boundary-call';
    const boundaryBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: boundaryCallId,
        name: TOOL_NAME,
        arguments: JSON.stringify({
          action: 'complete',
          sessionId: boundarySid,
          completionId: uid + '-tool-boundary',
          singleOutput
        })
      }],
      signal: new AbortController().signal
    });
    const boundaryHit = boundaryBatch.results.find((item) => item.callId === boundaryCallId);
    assert.ok(boundaryHit, 'boundary tool call must have a result');
    const boundaryItem = boundaryHit.result;
    assert.equal(boundaryItem.isError, false, boundaryItem.error && boundaryItem.error.message);
    assert.ok(boundaryItem.value && typeof boundaryItem.value === 'object');
    assert.equal(boundaryItem.value.ok, false);
    assert.equal(boundaryItem.value.pipelineInvoked, false);
    assert.equal(boundaryItem.value.singleOutputSuppressed, true);
    assert.equal(pipelineCalls, 5);
  } finally {
    try {
      service.configure({ enabled: false, strategy: 'always_single', mode: 'online' });
    } catch (err) {}
    try {
      service.setPipelineRunner(null);
    } catch (err) {}
    try {
      service.setLearnedPredictor(null);
    } catch (err) {}
    try {
      service.setCompletionExtractor(null);
    } catch (err) {}
    try {
      service.setFinalResultHandler(null);
    } catch (err) {}
    for (const sid of touchedSessions) {
      try {
        service.clearSession(sid);
      } catch (err) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = getRoutingService(ctx);
  assert.ok(
    service &&
    typeof service.complete === 'function' &&
    typeof service.configure === 'function' &&
    typeof service.status === 'function' &&
    typeof service.clearSession === 'function',
    'med escalation routing service must be registered for integration'
  );

  const uid = globalThis.crypto.randomUUID();
  const touchedSessions = [];
  let pipelineCalls = 0;
  let lastPipelineRequest = null;
  const pipelineOutput = {
    labelSet: ['synthetic-integration-label'],
    from: 'integration-synthetic-pipeline',
    marker: uid
  };
  const singlePos = { labelSet: ['Normal'], marker: uid + '-single-pos' };
  const singleNeg = { labelSet: ['Normal'], marker: uid + '-single-neg' };

  let hookExtractorCalls = 0;
  let hookSessionId = null;
  const hookFinalOutcomes = [];

  try {
    service.setLearnedPredictor(null);
    service.setCompletionExtractor(null);
    service.setFinalResultHandler(null);
    service.setPipelineRunner(async (request) => {
      pipelineCalls += 1;
      lastPipelineRequest = request;
      return pipelineOutput;
    });

    const cfgTool = service.configure({ enabled: true, strategy: 'heuristic_a', mode: 'online' });
    assert.equal(cfgTool.ok, true, cfgTool.error);

    const toolRun = await runTask({
      prompt: 'Use medRouteControl to route two synthetic single-model completions: one with normality=Normal and severityLevel=2, then one with severityLevel=1.',
      responses: [
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'complete',
            completionId: uid + '-tool-pos',
            routingState: { normality: 'Normal', severityLevel: 2 },
            singleOutput: singlePos
          }
        },
        {
          tool: TOOL_NAME,
          arguments: {
            action: 'complete',
            completionId: uid + '-tool-neg',
            routingState: { normality: 'Normal', severityLevel: 1 },
            singleOutput: singleNeg
          }
        },
        'Synthetic tool routing checks complete.'
      ]
    });

    assert.ok(toolRun.requests.length >= 2, 'tool run must produce at least two requests');
    const toolCalls = toolRun.events.filter((item) => {
      return item && item.type === 'tool/call' && item.data && item.data.name === TOOL_NAME;
    });
    assert.ok(toolCalls.length >= 2, 'both synthetic tool calls must be recorded');
    const callPos = toolCalls[0];
    const callNeg = toolCalls[1];
    assert.ok(callPos.data && callPos.data.callId);
    assert.ok(callNeg.data && callNeg.data.callId);

    const messagePos = findToolResultMessage(toolRun, callPos.data.callId);
    assert.ok(messagePos, 'first tool result message must exist');
    assert.notEqual(messagePos.isError, true);
    const payloadPos = unwrapToolPayload(messagePos.content);
    assert.equal(payloadPos.ok, true, payloadPos.error);
    assert.equal(payloadPos.useMulti, true);
    assert.equal(payloadPos.returnedFrom, 'multi_agent_pipeline');
    assert.equal(payloadPos.pipelineInvoked, true);
    assert.equal(payloadPos.singleOutputSuppressed, true);
    assert.deepEqual(payloadPos.output, pipelineOutput);
    rememberSessionId(touchedSessions, payloadPos.sessionId);
    assert.equal(pipelineCalls, 1);
    assert.deepEqual(lastPipelineRequest.stages, EXPECTED_STAGES);
    assert.equal(lastPipelineRequest.routingState.normality, 'Normal');
    assert.equal(lastPipelineRequest.routingState.severityLevel, 2);

    const messageNeg = findToolResultMessage(toolRun, callNeg.data.callId);
    assert.ok(messageNeg, 'second tool result message must exist');
    assert.notEqual(messageNeg.isError, true);
    const payloadNeg = unwrapToolPayload(messageNeg.content);
    assert.equal(payloadNeg.ok, true, payloadNeg.error);
    assert.equal(payloadNeg.useMulti, false);
    assert.equal(payloadNeg.returnedFrom, 'single');
    assert.equal(payloadNeg.pipelineInvoked, false);
    assert.equal(payloadNeg.singleOutputSuppressed, false);
    assert.equal(payloadNeg.reason, 'use_multi_false');
    assert.deepEqual(payloadNeg.output, singleNeg);
    rememberSessionId(touchedSessions, payloadNeg.sessionId);
    assert.equal(pipelineCalls, 1);

    // Real-turn session/event hook: a turn end with a synthetic single-model completion
    // must be intercepted and escalated when the configured strategy matches.
    service.setCompletionExtractor((session, event) => {
      hookExtractorCalls += 1;
      hookSessionId = typeof session === 'string'
        ? session
        : (session && (session.id ?? session.sessionId));
      rememberSessionId(touchedSessions, hookSessionId);
      return {
        completionId: uid + '-hook-completion',
        routingState: { normality: 'Normal', severityLevel: 2 },
        singleOutput: { labelSet: ['Normal'], marker: uid + '-hook-single' }
      };
    });
    service.setFinalResultHandler((outcone) => {
      hookFinalOutcomes.push(outcone);
    });

    const hookRun = await runTask({
      prompt: 'Finish one synthetic single-model turn so the routing hook observes the completion event.',
      responses: ['Synthetic hook turn complete.']
    });
    assert.ok(hookRun.requests.length >= 1, 'hook run must produce at least one request');

    for (let i = 0; i < 25; i += 1) {
      await Promise.resolve();
    }

    assert.ok(hookExtractorCalls >= 1, 'session/event hook must extract the synthetic completion');
    assert.ok(hookFinalOutcomes.length >= 1, 'session/event hook must deliver an escalated outcome');
    const hookOut = hookFinalOutcomes[0];
    assert.equal(hookOut.ok, true, hookOut.error);
    assert.equal(hookOut.useMulti, true);
    assert.equal(hookOut.returnedFrom, 'multi_agent_pipeline');
    assert.equal(hookOut.pipelineInvoked, true);
    assert.equal(hookOut.singleOutputSuppressed, true);
    assert.deepEqual(hookOut.output, pipelineOutput);
    assert.equal(pipelineCalls, 2);
    rememberSessionId(touchedSessions, hookOut.sessionId);
  } finally {
    try {
      service.configure({ enabled: false, strategy: 'always_single', mode: 'online' });
    } catch (err) {}
    try {
      service.setPipelineRunner(null);
    } catch (err) {}
    try {
      service.setLearnedPredictor(null);
    } catch (err) {}
    try {
      service.setCompletionExtractor(null);
    } catch (err) {}
    try {
      service.setFinalResultHandler(null);
    } catch (err) {}
    for (const sid of touchedSessions) {
      try {
        service.clearSession(sid);
      } catch (err) {}
    }
  }
}
