function decodeToolContent(raw) {
  if (Array.isArray(raw)) {
    if (raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
      try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
    }
    return raw;
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch (error) {}
    }
    if (Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch (error) {}
    }
    if (typeof raw.text === 'string') {
      try { return JSON.parse(raw.text); } catch (error) {}
    }
  }
  return raw;
}

async function runGateTool(ctx, assert, toolName, args, agent) {
  const callId = 'call-' + globalThis.crypto.randomUUID();
  const request = {
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  };
  if (agent) request.agent = agent;
  const batch = await ctx.tools.execute(request);
  assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return results array');
  const hit = batch.results.find(entry => entry && entry.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const pickToolName = 'med-stage-scope-gate-pick';
  const retrieveToolName = 'med-stage-scope-gate-retrieve';

  const gate = ctx.reflect.get('medStageScopeGate');
  assert.ok(gate && typeof gate.configure === 'function', 'medStageScopeGate.configure must be registered');
  assert.ok(typeof gate.getState === 'function', 'medStageScopeGate.getState must be registered');
  assert.ok(typeof gate.reset === 'function', 'medStageScopeGate.reset must be registered');

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
  const pickDef = defs.find(entry => entry && entry.name === pickToolName);
  const retrieveDef = defs.find(entry => entry && entry.name === retrieveToolName);
  assert.ok(pickDef, 'missing tool definition: ' + pickToolName);
  assert.ok(retrieveDef, 'missing tool definition: ' + retrieveToolName);
  assert.ok(
    pickDef.parameters && pickDef.parameters.properties &&
    pickDef.parameters.properties.item &&
    pickDef.parameters.properties.item.type === 'string',
    'pick tool schema must expose string item parameter'
  );

  const uid = globalThis.crypto.randomUUID();
  const examItem = 'exam-current-' + uid;
  const patientItem = 'patient-current-' + uid;
  const historyItem = 'hist-previous-' + uid;
  const futureItem = 'future-stage-' + uid;
  const nonHistoryItem = 'hist-not-selected-' + uid;
  const otherSessionId = 'session-other-' + uid;
  const otherExamItem = 'exam-other-' + uid;

  try {
    // 显式合成状态：当前阶段 s2，检查目录 C_i^exam、患者目录 C_i^patient、历史 H_{i-1}
    gate.configure({
      stage: 2,
      exam: [examItem],
      patient: [patientItem],
      history: [historyItem],
      selected: [],
      enabled: true
    });

    const initial = gate.getState();
    assert.ok(initial, 'getState must return a state snapshot');
    assert.equal(initial.stage, 2);
    assert.equal(initial.enabled, true);
    assert.deepEqual(initial.exam, [examItem]);
    assert.deepEqual(initial.patient, [patientItem]);
    assert.deepEqual(initial.history, [historyItem]);
    assert.deepEqual(initial.selected, []);

    // 非法阶段索引应被拒绝，且不覆盖已有合成状态
    let invalidRejected = false;
    try {
      gate.configure({ stage: -1, exam: [], patient: [], history: [] });
    } catch (error) {
      invalidRejected = true;
    }
    assert.ok(invalidRejected, 'negative stage configuration must be rejected');
    assert.equal(gate.getState().stage, 2);

    // pick(c) with c ∈ C_i^exam 且首次进入 X_i ⇒ 放行且 feeMarked=true
    let res = await runGateTool(ctx, assert, pickToolName, { item: examItem });
    assert.equal(res.isError, false, res.error && res.error.message);
    assert.equal(res.value.allowed, true);
    assert.equal(res.value.action, 'pick');
    assert.equal(res.value.feeMarked, true);
    assert.equal(res.value.historical, false);
    assert.equal(res.value.state.selected.length, 1);
    assert.ok(res.value.state.selected.includes(examItem));
    assert.deepEqual(gate.getState().selected, [examItem]);

    // 同一阶段重复 pick 同一检查项 ⇒ 放行但 feeMarked=false，不重复计费
    res = await runGateTool(ctx, assert, pickToolName, { item: examItem });
    assert.equal(res.isError, false, res.error && res.error.message);
    assert.equal(res.value.allowed, true);
    assert.equal(res.value.feeMarked, false);
    assert.equal(res.value.state.selected.length, 1);
    assert.deepEqual(gate.getState().selected, [examItem]);

    // pick(c) with c ∈ C_i^patient ⇒ 放行并入 X_i，但患者目录 pick 不计当前阶段检查费用
    res = await runGateTool(ctx, assert, pickToolName, { item: patientItem });
    assert.equal(res.isError, false, res.error && res.error.message);
    assert.equal(res.value.allowed, true);
    assert.equal(res.value.feeMarked, false);
    assert.equal(res.value.state.selected.length, 2);
    assert.ok(res.value.state.selected.includes(examItem));
    assert.ok(res.value.state.selected.includes(patientItem));
    assert.equal(gate.getState().selected.length, 2);

    // retrieve(h) with h ∈ H_{i-1} ⇒ 放行、historical=true、feeMarked=false，X_i 不变
    res = await runGateTool(ctx, assert, retrieveToolName, { item: historyItem });
    assert.equal(res.isError, false, res.error && res.error.message);
    assert.equal(res.value.allowed, true);
    assert.equal(res.value.historical, true);
    assert.equal(res.value.feeMarked, false);
    assert.equal(res.value.state.selected.length, 2);
    assert.ok(!res.value.state.selected.includes(historyItem));
    assert.ok(res.value.state.history.includes(historyItem));

    // 既往条目不是当前阶段目录条目，pick(h) 必须被守卫拒绝
    res = await runGateTool(ctx, assert, pickToolName, { item: historyItem });
    assert.equal(res.isError, true, 'pick of non-current-catalog history item must be blocked');
    assert.ok(res.error && typeof res.error.message === 'string' && res.error.message.length > 0);
    assert.equal(gate.getState().selected.length, 2);

    // 未来阶段条目 pick ⇒ 由宿主守卫拒绝，且不进入 X_i
    res = await runGateTool(ctx, assert, pickToolName, { item: futureItem });
    assert.equal(res.isError, true, 'future-stage pick must be blocked by host guard');
    assert.ok(res.error && typeof res.error.message === 'string' && res.error.message.length > 0);
    assert.equal(gate.getState().selected.length, 2);
    assert.ok(!gate.getState().selected.includes(futureItem));

    // retrieve(h) with h ∉ H_{i-1} ⇒ 守卫拒绝，X_i 不变
    res = await runGateTool(ctx, assert, retrieveToolName, { item: nonHistoryItem });
    assert.equal(res.isError, true, 'non-history retrieve must be blocked by host guard');
    assert.ok(res.error && typeof res.error.message === 'string' && res.error.message.length > 0);
    assert.equal(gate.getState().selected.length, 2);

    // 独立启停对照：enabled=false 时放行未来阶段条目，且其不会获得检查费用标记
    gate.configure({
      stage: 2,
      exam: [examItem],
      patient: [patientItem],
      history: [historyItem],
      selected: [],
      enabled: false
    });
    res = await runGateTool(ctx, assert, pickToolName, { item: futureItem });
    assert.equal(res.isError, false, res.error && res.error.message);
    assert.equal(res.value.allowed, true);
    assert.equal(res.value.feeMarked, false);
    assert.ok(res.value.state.selected.includes(futureItem));
    assert.ok(gate.getState().selected.includes(futureItem));

    // 会话隔离：显式 sessionId 配置与默认键状态彼此隔离
    gate.configure({
      stage: 7,
      exam: [otherExamItem],
      patient: [],
      history: [],
      selected: [],
      enabled: true
    }, otherSessionId);
    const otherSnap = gate.getState(otherSessionId);
    assert.ok(otherSnap, 'explicit session state must be readable');
    assert.equal(otherSnap.stage, 7);
    assert.deepEqual(otherSnap.exam, [otherExamItem]);
    assert.deepEqual(otherSnap.selected, []);
    const defaultSnap = gate.getState();
    assert.ok(defaultSnap, 'default session state must remain readable');
    assert.equal(defaultSnap.stage, 2);
    assert.equal(defaultSnap.enabled, false);
    assert.ok(defaultSnap.selected.includes(futureItem));
    assert.ok(!defaultSnap.exam.includes(otherExamItem));
  } finally {
    try { gate.reset(); } catch (error) {}
    try { gate.reset(otherSessionId); } catch (error) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const pickToolName = 'med-stage-scope-gate-pick';
  const gate = ctx.reflect.get('medStageScopeGate');
  assert.ok(gate && typeof gate.configure === 'function', 'medStageScopeGate.configure must be registered');
  assert.ok(typeof gate.getState === 'function', 'medStageScopeGate.getState must be registered');
  assert.ok(typeof gate.reset === 'function', 'medStageScopeGate.reset must be registered');

  const uid = globalThis.crypto.randomUUID();
  const examItem = 'exam-integration-' + uid;
  const patientItem = 'patient-integration-' + uid;
  const historyItem = 'hist-integration-' + uid;
  let sessionKey = undefined;
  let setupError = null;

  try {
    const result = await runTask({
      prompt: '请调用工具 ' + pickToolName + ' 选取当前阶段检查目录中的合成条目 ' + examItem + '，然后简短确认完成。',
      responses: [
        { tool: pickToolName, arguments: { item: examItem } },
        '已完成对 ' + examItem + ' 的选取。'
      ],
      before(agent) {
        try {
          if (agent && agent.session && agent.session.id !== undefined && agent.session.id !== null) {
            sessionKey = agent.session.id;
          } else if (agent && agent.sessionId !== undefined && agent.sessionId !== null) {
            sessionKey = agent.sessionId;
          }
          gate.configure({
            stage: 1,
            exam: [examItem],
            patient: [patientItem],
            history: [historyItem],
            selected: [],
            enabled: true
          }, sessionKey);
        } catch (error) {
          setupError = error;
        }
      }
    });

    assert.equal(setupError, null, setupError && setupError.message);
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
    assert.ok(result.requests.length >= 2, 'expected tool-call request and final confirmation request');
    assert.ok(result && Array.isArray(result.events), 'runTask must return events array');

    const call = result.events.find(event => event.type === 'tool/call' && event.data && event.data.name === pickToolName);
    assert.ok(call && call.data && call.data.callId, 'missing tool/call event for ' + pickToolName);

    const resultEvent = result.events.find(
      event => event.type === 'tool/result' && event.data && event.data.message &&
        event.data.message.toolCallId === call.data.callId
    );
    assert.ok(resultEvent, 'missing tool/result linked by toolCallId');
    const message = resultEvent.data.message;
    assert.notEqual(message.isError, true, message.error && message.error.message);

    const payload = decodeToolContent(message.content);
    assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload), 'decoded tool payload must be an object');
    assert.equal(payload.allowed, true);
    assert.equal(payload.action, 'pick');
    assert.equal(payload.item, examItem);
    assert.equal(payload.feeMarked, true);
    assert.equal(payload.historical, false);
    assert.ok(payload.state && Array.isArray(payload.state.selected));
    assert.ok(payload.state.selected.includes(examItem));

    const stateAfter = gate.getState(sessionKey);
    assert.ok(stateAfter, 'gate must retain state for the run session');
    assert.ok(Array.isArray(stateAfter.selected));
    assert.ok(stateAfter.selected.includes(examItem));
    assert.equal(stateAfter.selected.length, 1);
  } finally {
    try { gate.reset(sessionKey); } catch (error) {}
    try { gate.reset(); } catch (error) {}
  }
}
