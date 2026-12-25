export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const DAY = 24 * 60 * 60 * 1000;
  const toolName = 'proactive_reengagement_control';
  const uid = globalThis.crypto.randomUUID();
  const near = (actual, expected) => Math.abs(actual - expected) < 0.000000001;

  const definitions = ctx.tools.definitions();
  assert.ok(
    Array.isArray(definitions) && definitions.some(def => def.name === toolName),
    'proactive reengagement tool must be registered'
  );

  const callTool = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results are missing');
    const hit = batch.results.find(result => result.callId === callId);
    assert.ok(hit, 'tool result is missing for callId');
    return hit.result;
  };

  const callValue = async (args) => {
    const item = await callTool(args);
    assert.equal(item.isError, false, item.error?.message);
    assert.ok(item.value !== undefined && item.value !== null, 'tool return value is missing');
    return item.value;
  };

  const base = 2000000000000;

  const missingTopicId = `rt-missing-switch-${uid}`;
  const missing = await callValue({
    action: 'ingest-topics',
    now: base,
    topics: [{
      topicId: missingTopicId,
      topic: 'synthetic-missing-switch',
      relevance: 'high',
      intervalDays: 2
    }]
  });
  assert.equal(missing.ok, false, 'missing control switch must block scheduling');
  assert.equal(missing.reason, 'missing-control-switch');

  const switchOn = await callValue({ action: 'set-switch', isOn: true });
  assert.equal(switchOn.ok, true);
  assert.equal(switchOn.switchEnabled, true);

  const highId = `rt-high-${uid}`;
  const mediumId = `rt-medium-${uid}`;
  const lowId = `rt-low-${uid}`;
  const scheduled = await callValue({
    action: 'ingest-topics',
    now: base,
    topics: [
      { topicId: highId, topic: 'synthetic-emotional-followup', relevance: 'high', intervalDays: 2 },
      { topicId: mediumId, topic: 'synthetic-habit-followup', relevance: 'medium', intervalDays: 5 },
      { topicId: lowId, topic: 'synthetic-general-education', relevance: 'low', intervalDays: 9 }
    ]
  });
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.updated, true);
  assert.equal(scheduled.calendar.length, 3);
  assert.equal(scheduled.calendar[0].topicId, highId);
  assert.equal(scheduled.calendar[1].topicId, mediumId);
  assert.equal(scheduled.calendar[2].topicId, lowId);

  const highEntry = scheduled.calendar.find(entry => entry.topicId === highId);
  const mediumEntry = scheduled.calendar.find(entry => entry.topicId === mediumId);
  const lowEntry = scheduled.calendar.find(entry => entry.topicId === lowId);
  assert.ok(highEntry && mediumEntry && lowEntry, 'all scheduled topics must be present');
  assert.equal(highEntry.scheduledFor, base + 2 * DAY);
  assert.equal(mediumEntry.scheduledFor, base + 5 * DAY);
  assert.equal(lowEntry.scheduledFor, base + 9 * DAY);
  assert.ok(highEntry.scheduledFor < mediumEntry.scheduledFor, 'high relevance must schedule before medium');
  assert.ok(mediumEntry.scheduledFor < lowEntry.scheduledFor, 'medium relevance must schedule before low');
  assert.ok(highEntry.reason.includes('high'), 'calendar reason must record the high relevance label');
  assert.ok(lowEntry.reason.includes('low'), 'calendar reason must record the low relevance label');
  assert.equal(highEntry.triggered, false);
  assert.equal(mediumEntry.triggered, false);
  assert.equal(lowEntry.triggered, false);

  const readBack = await callValue({ action: 'read' });
  assert.equal(readBack.ok, true);
  assert.equal(readBack.switchEnabled, true);
  assert.ok(Array.isArray(readBack.calendar) && readBack.calendar.length === 3, 'calendar must be readable');
  const readHigh = readBack.calendar.find(entry => entry.topicId === highId);
  assert.ok(readHigh && readHigh.scheduledFor === base + 2 * DAY, 'read must return the scheduled high entry');

  const lastInteractionAt = base - 4 * DAY;
  const userName = `Synthetic User ${uid.slice(0, 8)}`;
  const contextReference = `synthetic-ref-${uid}`;
  const state = {
    userName,
    lastInteractionAt,
    contextReference,
    v1: 0.9,
    v2: 0.1,
    v3: 0.2,
    v4: 0.3,
    v5: 0.8,
    v6: 0.1
  };
  const expectedP = (0.3 * 0.9) + (0.05 * 0.1) + (0.10 * 0.2) + (0.15 * 0.3) + (0.3 * 0.8) + (0.1 * 0.1);
  assert.ok(near(expectedP, 0.59), 'expected weighted score must be 0.59');
  const evalAt = base + 2 * DAY;

  const triggered = await callValue({
    action: 'ingest-state',
    now: evalAt,
    state
  });
  assert.equal(triggered.ok, true);
  const trigger = triggered.trigger;
  assert.ok(trigger, 'a due topic with P >= 0.55 must produce a proactive trigger');
  assert.equal(trigger.type, 'proactive-dialogue-event');
  assert.equal(trigger.topicId, highId);
  assert.equal(trigger.userName, userName);
  assert.equal(trigger.lastInteractionAt, lastInteractionAt);
  assert.equal(trigger.elapsedMs, evalAt - lastInteractionAt);
  assert.ok(near(trigger.elapsedDays, (evalAt - lastInteractionAt) / DAY), 'elapsedDays must match elapsing milliseconds');
  assert.equal(trigger.contextReference, contextReference);
  assert.ok(near(trigger.p, expectedP), 'computed P must use the paper weights');
  assert.equal(trigger.threshold, 0.55);
  assert.equal(trigger.scheduledFor, highEntry.scheduledFor);

  const consumedHigh = triggered.calendar.find(entry => entry.topicId === highId);
  assert.equal(consumedHigh.triggered, true);
  assert.equal(consumedHigh.triggeredAt, evalAt);
  assert.equal(consumedHigh.triggerId, trigger.id);
  assert.equal(triggered.calendar.find(entry => entry.topicId === mediumId).triggered, false);
  assert.equal(triggered.calendar.find(entry => entry.topicId === lowId).triggered, false);

  const noDue = await callValue({
    action: 'ingest-state',
    now: base + 4 * DAY,
    state
  });
  assert.equal(noDue.trigger, null, 'no due topic must not trigger');
  assert.equal(noDue.calendar.find(entry => entry.topicId === highId).triggered, true);
  assert.equal(noDue.calendar.find(entry => entry.topicId === mediumId).triggered, false);

  const switchOff = await callValue({ action: 'set-switch', isOn: false });
  assert.equal(switchOff.ok, true);
  assert.equal(switchOff.switchEnabled, false);

  const blockedTopicId = `rt-blocked-${uid}`;
  const blockedSchedule = await callValue({
    action: 'ingest-topics',
    now: base + 4 * DAY,
    topics: [{
      topicId: blockedTopicId,
      topic: 'synthetic-blocked',
      relevance: 'low',
      intervalDays: 8
    }]
  });
  assert.equal(blockedSchedule.ok, true);
  assert.equal(blockedSchedule.updated, false, 'disabled control must not rebuild the calendar');
  assert.equal(blockedSchedule.calendar.length, 3);
  assert.equal(blockedSchedule.calendar.some(entry => entry.topicId === blockedTopicId), false);
  assert.equal(
    blockedSchedule.calendar.find(entry => entry.topicId === mediumId).scheduledFor,
    base + 5 * DAY
  );

  const blockedState = await callValue({
    action: 'ingest-state',
    now: base + 5 * DAY,
    state: {
      userName,
      lastInteractionAt: base - DAY,
      p: 0.9
    }
  });
  assert.equal(blockedState.ok, true);
  assert.equal(blockedState.trigger, null, 'disabled control must not produce a trigger');
  assert.equal(blockedState.calendar.find(entry => entry.topicId === mediumId).triggered, false);

  const readOff = await callValue({ action: 'read' });
  assert.equal(readOff.switchEnabled, false);
  assert.equal(readOff.calendar.length, 3);
  assert.equal(readOff.calendar.find(entry => entry.topicId === mediumId).triggered, false);

  const switchOnAgain = await callValue({ action: 'set-switch', isOn: true });
  assert.equal(switchOnAgain.switchEnabled, true);

  const base2 = base + 10 * DAY;
  const providedId = `rt-provided-${uid}`;
  const scheduledProvided = await callValue({
    action: 'ingest-topics',
    now: base2,
    topics: [{
      topicId: providedId,
      topic: 'synthetic-provided',
      relevance: 'high',
      intervalDays: 1
    }]
  });
  assert.equal(scheduledProvided.calendar.length, 1);
  assert.equal(scheduledProvided.calendar[0].scheduledFor, base2 + DAY);

  const providedDue = base2 + DAY;
  const atThreshold = await callValue({
    action: 'ingest-state',
    now: providedDue,
    state: {
      userName: `Synthetic User ${uid.slice(0, 8)}-provided`,
      lastInteractionAt: base2 - 2 * DAY,
      p: 0.55,
      v1: 0,
      v2: 0,
      v3: 0,
      v4: 0,
      v5: 0,
      v6: 0
    }
  });
  assert.ok(atThreshold.trigger, 'explicit P at 0.55 must meet the threshold');
  assert.equal(atThreshold.trigger.topicId, providedId);
  assert.ok(near(atThreshold.trigger.p, 0.55), 'explicit P must be read directly');
  assert.equal(atThreshold.trigger.contextReference, null);

  const base3 = base + 20 * DAY;
  const belowId = `rt-below-${uid}`;
  const scheduledBelow = await callValue({
    action: 'ingest-topics',
    now: base3,
    topics: [{
      topicId: belowId,
      topic: 'synthetic-below',
      relevance: 'high',
      intervalDays: 1
    }]
  });
  assert.equal(scheduledBelow.calendar.length, 1);
  assert.equal(scheduledBelow.calendar[0].scheduledFor, base3 + DAY);

  const belowDue = base3 + DAY;
  const belowUserName = `Synthetic User ${uid.slice(0, 8)}-below`;
  const providedBelow = await callValue({
    action: 'ingest-state',
    now: belowDue,
    state: {
      userName: belowUserName,
      lastInteractionAt: base3 - DAY,
      p: 0.549
    }
  });
  assert.equal(providedBelow.trigger, null, 'provided P below 0.55 must not trigger');
  assert.equal(providedBelow.calendar.find(entry => entry.topicId === belowId).triggered, false);

  const computedBelow = await callValue({
    action: 'ingest-state',
    now: belowDue,
    state: {
      userName: belowUserName,
      lastInteractionAt: base3 - DAY,
      v1: 0.4,
      v2: 0.4,
      v3: 0.4,
      v4: 0.4,
      v5: 0.4,
      v6: 0.4
    }
  });
  assert.equal(computedBelow.trigger, null, 'computed P below 0.55 must not trigger');
  assert.equal(computedBelow.calendar.find(entry => entry.topicId === belowId).triggered, false);

  const afterFailedAttempts = await callValue({
    action: 'ingest-state',
    now: belowDue,
    state: {
      userName: belowUserName,
      lastInteractionAt: base3 - DAY,
      p: 0.55
    }
  });
  assert.ok(afterFailedAttempts.trigger, 'failed threshold attempts must not consume the due topic');
  assert.equal(afterFailedAttempts.trigger.topicId, belowId);
  assert.ok(near(afterFailedAttempts.trigger.p, 0.55));

  const base4 = base + 30 * DAY;
  const stableId = `rt-stable-${uid}`;
  const stable = await callValue({
    action: 'ingest-topics',
    now: base4,
    topics: [{
      topicId: stableId,
      topic: 'synthetic-stable',
      relevance: 'high',
      intervalDays: 2
    }]
  });
  assert.equal(stable.calendar.length, 1);
  assert.equal(stable.calendar[0].topicId, stableId);

  const invalidHighId = `rt-invalid-high-${uid}`;
  const invalidHigh = await callTool({
    action: 'ingest-topics',
    now: base4,
    topics: [{
      topicId: invalidHighId,
      topic: 'synthetic-invalid-high',
      relevance: 'high',
      intervalDays: 4
    }]
  });
  assert.equal(invalidHigh.isError, true, 'high relevance with intervalDays > 3 must be rejected');

  const invalidLowId = `rt-invalid-low-${uid}`;
  const invalidLow = await callTool({
    action: 'ingest-topics',
    now: base4,
    topics: [{
      topicId: invalidLowId,
      topic: 'synthetic-invalid-low',
      relevance: 'low',
      intervalDays: 6
    }]
  });
  assert.equal(invalidLow.isError, true, 'low relevance with intervalDays < 7 must be rejected');

  const afterInvalid = await callValue({ action: 'read' });
  assert.equal(afterInvalid.calendar.length, 1);
  assert.equal(afterInvalid.calendar[0].topicId, stableId);
  assert.equal(afterInvalid.calendar.some(entry => entry.topicId === invalidHighId), false);
  assert.equal(afterInvalid.calendar.some(entry => entry.topicId === invalidLowId), false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const DAY = 24 * 60 * 60 * 1000;
  const toolName = 'proactive_reengagement_control';
  const uid = globalThis.crypto.randomUUID();
  const near = (actual, expected) => Math.abs(actual - expected) < 0.000000001;

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  }

  const decodeFollowupPayload = (message) => {
    if (!message) return null;
    const content = message.content;
    if (Array.isArray(content) && content[0] && typeof content[0].text === 'string') {
      try { return JSON.parse(content[0].text); } catch { return content[0].text; }
    }
    if (typeof content === 'string') {
      try { return JSON.parse(content); } catch { return content; }
    }
    return content;
  };

  const collectToolCalls = (result, minimum) => {
    const calls = result.events.filter(event => event.type === 'tool/call' && event.data && event.data.name === toolName);
    assert.ok(calls.length >= minimum, `expected at least ${minimum} tool calls`);
    return calls.map(call => {
      assert.ok(call.data && call.data.callId, 'tool callId is missing');
      const message = result.events.find(event =>
        event.type === 'tool/result' &&
        event.data &&
        event.data.message &&
        event.data.message.toolCallId === call.data.callId
      )?.data?.message;
      assert.ok(message, 'tool result is missing for callId');
      assert.notEqual(message.isError, true);
      return { call, message, payload: unwrap(message.content) };
    });
  };

  const startNow = Date.now();
  const base = startNow - 5 * DAY;
  const highId = `integration-high-${uid}`;
  const userName = `Synthetic User ${uid.slice(0, 8)}`;
  const contextReference = `synthetic-integration-ref-${uid}`;
  const lastInteractionAt = base - 2 * DAY;
  const expectedP = (0.3 * 0.9) + (0.05 * 0.1) + (0.10 * 0.2) + (0.15 * 0.3) + (0.3 * 0.8) + (0.1 * 0.1);
  const positiveFollowups = [];
  let positiveSnapshot = null;

  const positive = await runTask({
    prompt: '使用主动再接触控制工具登记已到期的合成主题与高合成状态，然后完成本轮。',
    responses: [
      { tool: toolName, arguments: { action: 'set-switch', isOn: true } },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-topics',
          now: base,
          topics: [{
            topicId: highId,
            topic: 'synthetic-integration-followup',
            relevance: 'high',
            intervalDays: 1
          }]
        }
      },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-state',
          now: base,
          state: {
            userName,
            lastInteractionAt,
            contextReference,
            v1: 0.9,
            v2: 0.1,
            v3: 0.2,
            v4: 0.3,
            v5: 0.8,
            v6: 0.1
          }
        }
      },
      '本轮完成。',
      '已收到主动触发并完成。'
    ],
    before(agent) {
      const original = agent.followup.bind(agent);
      agent.followup = (message) => {
        positiveFollowups.push(message);
        return original(message);
      };
    },
    after(agent, result) {
      const appended = positiveFollowups.filter(message => message && message.id !== result.initialMessageId);
      positiveSnapshot = appended.map(message => ({
        id: message.id,
        payload: decodeFollowupPayload(message)
      }));
    }
  });

  assert.ok(positive.requests.length >= 2, 'positive run must issue at least two requests');
  assert.ok(positive.initialMessageId !== undefined && positive.initialMessageId !== null, 'initialMessageId must be present');
  const positiveCalls = collectToolCalls(positive, 3);
  const positiveLast = positiveCalls[positiveCalls.length - 1];
  assert.equal(positiveLast.payload.ok, true);
  assert.equal(positiveLast.payload.trigger, null, 'state ingestion before the due time must not trigger inside the tool call');
  const pendingBeforeTurnEnd = positiveLast.payload.calendar.find(entry => entry.topicId === highId);
  assert.ok(pendingBeforeTurnEnd && pendingBeforeTurnEnd.triggered === false, 'due topic must still be pending before turn end');

  assert.ok(positiveSnapshot, 'after hook must produce a snapshot');
  assert.equal(positiveSnapshot.length, 1, 'expected exactly one proactive followup');
  const appended = positiveSnapshot[0];
  assert.ok(appended.id !== positive.initialMessageId, 'appended followup must not be the host initial message');
  const payload = appended.payload;
  assert.ok(payload && typeof payload === 'object', 'followup content must decode to a payload object');
  assert.equal(payload.type, 'proactive-dialogue-event');
  assert.equal(payload.topicId, highId);
  assert.equal(payload.userName, userName);
  assert.equal(payload.contextReference, contextReference);
  assert.equal(payload.lastInteractionAt, lastInteractionAt);
  assert.ok(near(payload.p, expectedP), 'proactive trigger P must equal the weighted score');
  assert.equal(payload.threshold, 0.55);
  assert.equal(payload.scheduledFor, base + DAY);
  assert.ok(payload.elapsedMs >= 7 * DAY, 'elapsed time must reflect time since the last interaction');
  const endNow = Date.now();
  assert.ok(payload.elapsedMs <= endNow - lastInteractionAt, 'elapsed time must not be in the future');
  assert.ok(near(payload.elapsedDays, payload.elapsedMs / DAY), 'elapsedDays must derive from elapsing milliseconds');

  const lowPBase = Date.now() - 5 * DAY;
  const lowPTopicId = `integration-lowp-${uid}`;
  const lowPUserName = `Synthetic Low P ${uid.slice(0, 8)}`;
  const lowPFollowups = [];
  let lowPSnapshot = null;
  const lowPRun = await runTask({
    prompt: '登记已到期的合成主题与低合成状态，然后完成本轮。',
    responses: [
      { tool: toolName, arguments: { action: 'set-switch', isOn: true } },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-topics',
          now: lowPBase,
          topics: [{
            topicId: lowPTopicId,
            topic: 'synthetic-low-p',
            relevance: 'high',
            intervalDays: 1
          }]
        }
      },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-state',
          now: lowPBase,
          state: {
            userName: lowPUserName,
            lastInteractionAt: lowPBase - DAY,
            v1: 0.4,
            v2: 0.4,
            v3: 0.4,
            v4: 0.4,
            v5: 0.4,
            v6: 0.4
          }
        }
      },
      '本轮完成。',
      '若收到主动触发则完成。'
    ],
    before(agent) {
      const original = agent.followup.bind(agent);
      agent.followup = (message) => {
        lowPFollowups.push(message);
        return original(message);
      };
    },
    after(agent, result) {
      const appendedMessages = lowPFollowups.filter(message => message && message.id !== result.initialMessageId);
      lowPSnapshot = appendedMessages.map(message => ({
        id: message.id,
        payload: decodeFollowupPayload(message)
      }));
    }
  });

  assert.ok(lowPRun.requests.length >= 2, 'low-P run must issue at least two requests');
  const lowPCalls = collectToolCalls(lowPRun, 3);
  assert.equal(lowPCalls[lowPCalls.length - 1].payload.trigger, null, 'P below threshold must not trigger inside the tool call');
  assert.ok(lowPSnapshot && lowPSnapshot.length === 0, 'P below 0.55 must not auto trigger a followup');

  const offBase = Date.now() - 5 * DAY;
  const offTopicId = `integration-off-${uid}`;
  const offUserName = `Synthetic Off ${uid.slice(0, 8)}`;
  const offFollowups = [];
  let offSnapshot = null;
  const offRun = await runTask({
    prompt: '登记已到期的合成主题与高合成状态，随后关闭控制开关并完成本轮。',
    responses: [
      { tool: toolName, arguments: { action: 'set-switch', isOn: true } },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-topics',
          now: offBase,
          topics: [{
            topicId: offTopicId,
            topic: 'synthetic-off',
            relevance: 'high',
            intervalDays: 1
          }]
        }
      },
      {
        tool: toolName,
        arguments: {
          action: 'ingest-state',
          now: offBase,
          state: {
            userName: offUserName,
            lastInteractionAt: offBase - DAY,
            contextReference: `off-ref-${uid}`,
            v1: 0.9,
            v2: 0.1,
            v3: 0.2,
            v4: 0.3,
            v5: 0.8,
            v6: 0.1
          }
        }
      },
      { tool: toolName, arguments: { action: 'set-switch', isOn: false } },
      '本轮完成。',
      '若收到主动触发则完成。'
    ],
    before(agent) {
      const original = agent.followup.bind(agent);
      agent.followup = (message) => {
        offFollowups.push(message);
        return original(message);
      };
    },
    after(agent, result) {
      const appendedMessages = offFollowups.filter(message => message && message.id !== result.initialMessageId);
      offSnapshot = appendedMessages.map(message => ({
        id: message.id,
        payload: decodeFollowupPayload(message)
      }));
    }
  });

  assert.ok(offRun.requests.length >= 2, 'switch-off run must issue at least two requests');
  const offCalls = collectToolCalls(offRun, 4);
  assert.equal(offCalls[2].payload.trigger, null, 'pre-due state ingestion must not trigger inside the tool call');
  assert.equal(offCalls[3].payload.switchEnabled, false, 'switch-off call must turn the control off');
  assert.ok(offSnapshot && offSnapshot.length === 0, 'disabled control must not auto trigger a followup');
}
