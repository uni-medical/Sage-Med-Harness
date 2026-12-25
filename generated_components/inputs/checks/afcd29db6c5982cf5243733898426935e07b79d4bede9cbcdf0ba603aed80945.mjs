export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const TOOL_INIT = 'candidateRevisionPromotionControl_init';
  const TOOL_EVALUATE = 'candidateRevisionPromotionControl_evaluate';
  const TOOL_UPDATE_STEPS = 'candidateRevisionPromotionControl_updateSteps';
  const TOOL_GATE = 'candidateRevisionPromotionControl_gate';
  const TOOL_STATUS = 'candidateRevisionPromotionControl_status';

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions));
  assert.ok(definitions.some((d) => d && d.name === TOOL_INIT));
  assert.ok(definitions.some((d) => d && d.name === TOOL_EVALUATE));
  assert.ok(definitions.some((d) => d && d.name === TOOL_UPDATE_STEPS));
  assert.ok(definitions.some((d) => d && d.name === TOOL_GATE));
  assert.ok(definitions.some((d) => d && d.name === TOOL_STATUS));

  const runTag = globalThis.crypto.randomUUID();
  const callTool = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit);
    return hit.result;
  };
  const succeed = (item) => {
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool execution failed');
    return item.value;
  };

  const valSet = 'val-' + runTag;
  const implA = 'impl-' + runTag + '-A';
  const implB = 'impl-' + runTag + '-B';
  const implC = 'impl-' + runTag + '-C';
  const implD = 'impl-' + runTag + '-D';
  const seedFinding = 'seed-finding-' + runTag;
  const seedChange = 'seed-change-' + runTag;
  const findingB = 'finding-' + runTag + '-B';
  const changeB = 'change-' + runTag + '-B';

  let item = await callTool(TOOL_INIT, {
    currentImplementation: implA,
    validationSetId: valSet,
    validationPerformance: 0.7,
    remainingSteps: 2,
    loopActive: true,
    history: [{ finding: seedFinding, change: seedChange, before: 0.65, after: 0.7 }]
  });
  let payload = succeed(item);
  assert.equal(payload.initialized, true);
  assert.equal(payload.state.currentImplementation, implA);
  assert.equal(payload.state.validationPerformance, 0.7);
  assert.equal(payload.state.remainingSteps, 2);
  assert.equal(payload.state.loopActive, true);
  assert.equal(payload.state.history.length, 1);

  item = await callTool(TOOL_STATUS, {});
  let status = succeed(item);
  assert.equal(status.initialized, true);
  assert.equal(status.lastDecision, null);
  assert.equal(status.state.currentImplementation, implA);
  assert.equal(status.state.history.length, 1);
  assert.equal(status.state.history[0].finding, seedFinding);

  item = await callTool(TOOL_GATE, {});
  let gate = succeed(item);
  assert.equal(gate.allowed, true);
  assert.equal(gate.reason, 'next-iteration-allowed');

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: implB,
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: 0.9,
    finding: findingB,
    change: changeB
  });
  let ack = succeed(item);
  assert.equal(ack.submitted, true);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.ok(status.lastDecision);
  assert.equal(status.lastDecision.accepted, true);
  assert.equal(status.lastDecision.reason, 'accepted-next-iteration');
  assert.equal(status.lastDecision.loopTerminated, false);
  assert.equal(status.lastDecision.loopActive, true);
  assert.equal(status.state.currentImplementation, implB);
  assert.equal(status.state.validationPerformance, 0.9);
  assert.equal(status.state.history.length, 2);
  assert.equal(status.state.history[0].finding, seedFinding);
  assert.equal(status.state.history[1].finding, findingB);
  assert.equal(status.state.history[1].change, changeB);
  assert.equal(status.state.history[1].before, 0.7);
  assert.equal(status.state.history[1].after, 0.9);
  assert.equal(status.state.loopActive, true);
  assert.equal(status.state.remainingSteps, 2);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: implC,
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: 0.9,
    finding: 'finding-' + runTag + '-C',
    change: 'change-' + runTag + '-C'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'not-strictly-better');
  assert.equal(status.lastDecision.loopTerminated, true);
  assert.equal(status.lastDecision.loopActive, false);
  assert.equal(status.state.currentImplementation, implB);
  assert.equal(status.state.validationPerformance, 0.9);
  assert.equal(status.state.history.length, 2);
  assert.equal(status.state.loopActive, false);

  item = await callTool(TOOL_GATE, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'loop-terminated');

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: implD,
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: 0.99,
    finding: 'finding-' + runTag + '-D',
    change: 'change-' + runTag + '-D'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'loop-not-active');
  assert.equal(status.state.currentImplementation, implB);
  assert.equal(status.state.history.length, 2);
  assert.equal(status.state.loopActive, false);

  const implE = 'impl-' + runTag + '-E';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implE,
    validationSetId: valSet,
    validationPerformance: 0.5,
    remainingSteps: 2,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-F',
    executedOk: false,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: null,
    finding: 'finding-' + runTag + '-F',
    change: 'change-' + runTag + '-F'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'program-execution-failed');
  assert.equal(status.lastDecision.loopTerminated, true);
  assert.equal(status.state.currentImplementation, implE);
  assert.equal(status.state.validationPerformance, 0.5);
  assert.equal(status.state.history.length, 0);
  assert.equal(status.state.loopActive, false);

  item = await callTool(TOOL_GATE, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);

  const implG = 'impl-' + runTag + '-G';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implG,
    validationSetId: valSet,
    validationPerformance: 0.5,
    remainingSteps: 2,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-H',
    executedOk: true,
    predefinedRulesOk: false,
    validationSetId: valSet,
    validationPerformance: 0.99,
    finding: 'finding-' + runTag + '-H',
    change: 'change-' + runTag + '-H'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'predefined-rules-failed');
  assert.equal(status.lastDecision.loopTerminated, true);
  assert.equal(status.state.currentImplementation, implG);
  assert.equal(status.state.validationPerformance, 0.5);
  assert.equal(status.state.history.length, 0);
  assert.equal(status.state.loopActive, false);

  const implI = 'impl-' + runTag + '-I';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implI,
    validationSetId: valSet,
    validationPerformance: 0.6,
    remainingSteps: 2,
    loopActive: true,
    history: []
  });
  succeed(item);

  let resultItem = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-J',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet + '-other',
    validationPerformance: 0.99,
    finding: 'finding-' + runTag + '-J',
    change: 'change-' + runTag + '-J'
  });
  succeed(resultItem);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'different-validation-set');
  assert.equal(status.lastDecision.loopTerminated, false);
  assert.equal(status.lastDecision.loopActive, true);
  assert.equal(status.state.currentImplementation, implI);
  assert.equal(status.state.validationPerformance, 0.6);
  assert.equal(status.state.history.length, 0);
  assert.equal(status.state.loopActive, true);

  item = await callTool(TOOL_GATE, {});
  gate = succeed(item);
  assert.equal(gate.allowed, true);

  const implK = 'impl-' + runTag + '-K';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implK,
    validationSetId: valSet,
    validationPerformance: 0.4,
    remainingSteps: 0,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-L',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: 0.8,
    finding: 'finding-' + runTag + '-L',
    change: 'change-' + runTag + '-L'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, true);
  assert.equal(status.lastDecision.reason, 'remaining-steps-exhausted');
  assert.equal(status.lastDecision.loopTerminated, true);
  assert.equal(status.lastDecision.loopActive, false);
  assert.equal(status.state.currentImplementation, 'impl-' + runTag + '-L');
  assert.equal(status.state.validationPerformance, 0.8);
  assert.equal(status.state.history.length, 1);
  assert.equal(status.state.loopActive, false);
  assert.equal(status.state.remainingSteps, 0);

  item = await callTool(TOOL_GATE, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'remaining-steps-exhausted');

  const implM = 'impl-' + runTag + '-M';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implM,
    validationSetId: valSet,
    validationPerformance: 0.5,
    remainingSteps: 3,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOL_UPDATE_STEPS, { remainingSteps: 0 });
  payload = succeed(item);
  assert.equal(payload.state.remainingSteps, 0);
  assert.equal(payload.state.loopActive, false);

  item = await callTool(TOOL_UPDATE_STEPS, { remainingSteps: 3 });
  payload = succeed(item);
  assert.equal(payload.state.remainingSteps, 3);
  assert.equal(payload.state.loopActive, false);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-N',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: 0.99,
    finding: 'finding-' + runTag + '-N',
    change: 'change-' + runTag + '-N'
  });
  succeed(item);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.lastDecision.accepted, false);
  assert.equal(status.lastDecision.reason, 'loop-not-active');
  assert.equal(status.state.currentImplementation, implM);
  assert.equal(status.state.history.length, 0);
  assert.equal(status.state.loopActive, false);
  assert.equal(status.state.remainingSteps, 3);

  item = await callTool(TOOL_GATE, {});
  gate = succeed(item);
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason, 'loop-terminated');

  item = await callTool(TOOL_INIT, {
    currentImplementation: implM,
    validationSetId: valSet,
    validationPerformance: 0.5,
    remainingSteps: -1,
    loopActive: true,
    history: []
  });
  assert.equal(item.isError, true);
  assert.ok(item.error);

  const implP = 'impl-' + runTag + '-P';
  item = await callTool(TOOL_INIT, {
    currentImplementation: implP,
    validationSetId: valSet,
    validationPerformance: 0.5,
    remainingSteps: 2,
    loopActive: true,
    history: []
  });
  succeed(item);

  item = await callTool(TOOL_EVALUATE, {
    candidateImplementation: 'impl-' + runTag + '-Q',
    executedOk: true,
    predefinedRulesOk: true,
    validationSetId: valSet,
    validationPerformance: null,
    finding: 'finding-' + runTag + '-Q',
    change: 'change-' + runTag + '-Q'
  });
  assert.equal(item.isError, true);
  assert.ok(item.error);

  item = await callTool(TOOL_STATUS, {});
  status = succeed(item);
  assert.equal(status.state.currentImplementation, implP);
  assert.equal(status.state.history.length, 0);
  assert.equal(status.state.loopActive, true);
  assert.equal(status.lastDecision, null);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
  }

  const TOOL_INIT = 'candidateRevisionPromotionControl_init';
  const TOOL_EVALUATE = 'candidateRevisionPromotionControl_evaluate';
  const TOOL_STATUS = 'candidateRevisionPromotionControl_status';
  const TOOL_GATE = 'candidateRevisionPromotionControl_gate';

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0] !== 'undefined' && typeof raw[0].text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0] !== 'undefined' && typeof raw.content[0].text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const runTag = globalThis.crypto.randomUUID();
  const valSet = 'val-' + runTag;
  const implA = 'impl-' + runTag + '-A';
  const implB = 'impl-' + runTag + '-B';
  const findingB = 'finding-' + runTag + '-B';
  const changeB = 'change-' + runTag + '-B';

  const result = await runTask({
    prompt: '执行候选修订晋升与细化循环终止的集成检查。',
    responses: [
      {
        tool: TOOL_INIT,
        arguments: {
          currentImplementation: implA,
          validationSetId: valSet,
          validationPerformance: 0.7,
          remainingSteps: 2,
          loopActive: true,
          history: []
        }
      },
      {
        tool: TOOL_EVALUATE,
        arguments: {
          candidateImplementation: implB,
          executedOk: true,
          predefinedRulesOk: true,
          validationSetId: valSet,
          validationPerformance: 0.9,
          finding: findingB,
          change: changeB
        }
      },
      { tool: TOOL_STATUS, arguments: {} },
      {
        tool: TOOL_EVALUATE,
        arguments: {
          candidateImplementation: 'impl-' + runTag + '-C',
          executedOk: true,
          predefinedRulesOk: true,
          validationSetId: valSet,
          validationPerformance: 0.9,
          finding: 'finding-' + runTag + '-C',
          change: 'change-' + runTag + '-C'
        }
      },
      { tool: TOOL_STATUS, arguments: {} },
      { tool: TOOL_GATE, arguments: {} },
      '集成检查完成。'
    ]
  });

  assert.ok(result);
  assert.ok(Array.isArray(result.requests));
  assert.ok(result.requests.length >= 2);
  assert.ok(Array.isArray(result.events));

  const callsOf = (toolName) => result.events.filter((event) => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  const resultFor = (call) => {
    assert.ok(call);
    assert.ok(call.data);
    assert.ok(call.data.callId);
    const messageEvent = result.events.find((event) => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
    assert.ok(messageEvent);
    assert.ok(messageEvent.data && messageEvent.data.message);
    assert.notEqual(messageEvent.data.message.isError, true);
    return unwrap(messageEvent.data.message.content);
  };

  const initCalls = callsOf(TOOL_INIT);
  assert.equal(initCalls.length, 1);
  const initPayload = resultFor(initCalls[0]);
  assert.equal(initPayload.initialized, true);
  assert.equal(initPayload.state.currentImplementation, implA);
  assert.equal(initPayload.state.loopActive, true);

  const evaluateCalls = callsOf(TOOL_EVALUATE);
  assert.equal(evaluateCalls.length, 2);
  const eval1Payload = resultFor(evaluateCalls[0]);
  assert.equal(eval1Payload.submitted, true);
  resultFor(evaluateCalls[1]);

  const statusCalls = callsOf(TOOL_STATUS);
  assert.equal(statusCalls.length, 2);

  const status1 = resultFor(statusCalls[0]);
  assert.equal(status1.initialized, true);
  assert.ok(status1.lastDecision);
  assert.equal(status1.lastDecision.accepted, true);
  assert.equal(status1.lastDecision.reason, 'accepted-next-iteration');
  assert.equal(status1.lastDecision.loopTerminated, false);
  assert.equal(status1.state.currentImplementation, implB);
  assert.equal(status1.state.validationPerformance, 0.9);
  assert.equal(status1.state.history.length, 1);
  assert.equal(status1.state.history[0].finding, findingB);
  assert.equal(status1.state.history[0].change, changeB);
  assert.equal(status1.state.history[0].before, 0.7);
  assert.equal(status1.state.history[0].after, 0.9);
  assert.equal(status1.state.loopActive, true);

  const status2 = resultFor(statusCalls[1]);
  assert.equal(status2.initialized, true);
  assert.ok(status2.lastDecision);
  assert.equal(status2.lastDecision.accepted, false);
  assert.equal(status2.lastDecision.reason, 'not-strictly-better');
  assert.equal(status2.lastDecision.loopTerminated, true);
  assert.equal(status2.state.currentImplementation, implB);
  assert.equal(status2.state.validationPerformance, 0.9);
  assert.equal(status2.state.history.length, 1);
  assert.equal(status2.state.loopActive, false);

  const gateCalls = callsOf(TOOL_GATE);
  assert.equal(gateCalls.length, 1);
  const gatePayload = resultFor(gateCalls[0]);
  assert.equal(gatePayload.allowed, false);
  assert.equal(gatePayload.reason, 'loop-terminated');
}
