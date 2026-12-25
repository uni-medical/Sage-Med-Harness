function releaseListener(handle) {
  try {
    if (typeof handle === 'function') handle();
    else if (handle && typeof handle.dispose === 'function') handle.dispose();
  } catch {}
}

const NOTIFICATION_SKIP_KEYS = new Set([
  'id',
  'agentId',
  'sessionId',
  'agent',
  'session',
  'ctx',
  'context',
  'runtime',
  'store',
  'tools',
  'meta',
  'events'
]);

function collectNotificationIds(value, ids, seen, depth) {
  if (depth > 5 || value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  try {
    if (typeof value.id === 'string') ids.add(value.id);
    if (typeof value.agentId === 'string') ids.add(value.agentId);
    if (typeof value.sessionId === 'string') ids.add(value.sessionId);
  } catch {}
  if (Array.isArray(value)) {
    for (const item of value) collectNotificationIds(item, ids, seen, depth + 1);
    return;
  }
  for (const key of ['agent', 'session', 'target', 'handle', 'payload', 'item', 'data']) {
    let child;
    try { child = value[key]; } catch { continue; }
    collectNotificationIds(child, ids, seen, depth + 1);
  }
}

function collectNotificationStrings(value, out, seen, depth) {
  if (depth > 8 || value === null) return;
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectNotificationStrings(item, out, seen, depth + 1);
    return;
  }
  try {
    if (typeof value.followup === 'function' && typeof value.id === 'string') return;
  } catch {}
  let keys;
  try { keys = Object.keys(value); } catch { return; }
  for (const key of keys) {
    if (NOTIFICATION_SKIP_KEYS.has(key)) continue;
    let child;
    try { child = value[key]; } catch { continue; }
    collectNotificationStrings(child, out, seen, depth + 1);
  }
}

function notificationStrings(args) {
  const out = [];
  collectNotificationStrings(args, out, new WeakSet(), 0);
  return out;
}

function inboxNotificationMatches(args, targetSessionId, topic) {
  const ids = new Set();
  collectNotificationIds(args, ids, new WeakSet(), 0);
  if (!ids.has(targetSessionId)) return false;
  return notificationStrings(args).some((text) => text.includes(topic));
}

function inboxNotificationTargetMatches(args, targetSessionId) {
  const ids = new Set();
  collectNotificationIds(args, ids, new WeakSet(), 0);
  return ids.has(targetSessionId);
}

function containsString(value, needle, seen, depth) {
  if (depth > 8 || value === null) return false;
  if (typeof value === 'string') return value.includes(needle);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsString(item, needle, seen, depth + 1)) return true;
    }
    return false;
  }
  let keys;
  try { keys = Object.keys(value); } catch { return false; }
  for (const key of keys) {
    if (NOTIFICATION_SKIP_KEYS.has(key)) continue;
    let child;
    try { child = value[key]; } catch { continue; }
    if (containsString(child, needle, seen, depth + 1)) return true;
  }
  return false;
}

function collectMessageRoles(value, topic, out, seen, depth) {
  if (depth > 7 || value === null) return;
  if (typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectMessageRoles(item, topic, out, seen, depth + 1);
    return out;
  }
  let role;
  try { role = value.role; } catch {}
  if (typeof role === 'string' && containsString(value, topic, new WeakSet(), 0)) {
    out.push(role);
  }
  for (const key of ['message', 'messages', 'payload', 'data', 'item', 'content', 'entry', 'value', 'body']) {
    let child;
    try { child = value[key]; } catch { continue; }
    collectMessageRoles(child, topic, out, seen, depth + 1);
  }
  return out;
}

async function waitTicks(count) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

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

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration');
  const signal = new AbortController().signal;
  const newId = () => globalThis.crypto.randomUUID();
  const inbox = [];
  const listener = ctx.on('agent/inbox/inserted', (...args) => {
    inbox.push(args);
  });
  let initialWasOn = false;
  let touched = false;

  const callTool = async (name, args) => {
    const callId = newId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message ?? ('tool failed: ' + name));
    return item.value;
  };

  try {
    const defs = ctx.tools.definitions();
    const names = defs.map((d) => d.name);
    assert.ok(names.includes('external-campaign-switch'), 'missing external-campaign-switch tool');
    assert.ok(names.includes('external-campaign-dispatch'), 'missing external-campaign-dispatch tool');

    const initialOff = await callTool('external-campaign-switch', { on: false });
    touched = true;
    initialWasOn = initialOff.previous === true;
    assert.equal(initialOff.on, false);
    assert.equal(initialOff.switched, true);

    const suffix = newId().slice(0, 8);
    const expectedTopic = 'nutrition basics ' + suffix;
    const rawTopic = '  nutrition' + String.fromCharCode(10) + ' basics ' + suffix;
    const target = 'synthetic-runtime-target-' + newId();

    const beforeDisabled = inbox.length;
    const rejected = await callTool('external-campaign-dispatch', {
      topic: rawTopic,
      targetSessionId: target
    });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.reason, 'external-campaign-control-disabled');
    assert.equal(rejected.proactiveEducationEvent, undefined);
    await waitTicks(5);
    assert.equal(inbox.slice(beforeDisabled).length, 0, 'disabled control must not insert a proactive education message into any agent inbox');

    const enabled = await callTool('external-campaign-switch', { on: true });
    assert.equal(enabled.on, true);
    assert.equal(enabled.switched, true);
    assert.equal(enabled.previous, false);

    const beforeNoTrigger = inbox.length;
    await waitTicks(5);
    assert.equal(inbox.slice(beforeNoTrigger).length, 0, 'enabling the control without an external trigger must not initiate proactively');

    const otherSid = 'synthetic-other-' + newId();
    const otherText = 'other topic ' + otherSid;
    const otherAgent = await ctx.agents.create({ sessionId: otherSid });
    try {
      const of = inbox.length;
      otherAgent.agent.followup({ id: newId(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: otherText }] });
      for (let i = 0; i < 20 && !inbox.slice(of).some((a) => inboxNotificationMatches(a, otherSid, otherText)); i += 1) await waitTicks(1);
      const oh = inbox.slice(of).filter((a) => inboxNotificationMatches(a, otherSid, otherText));
      assert.equal(oh.length, 1, 'other trigger still delivers');
      const or = collectMessageRoles(oh[0], otherText, [], new WeakSet(), 0);
      assert.ok(or.includes('user') && !or.includes('assistant'), 'other trigger keeps user dialogue pre-reply path');
    } finally {
      try { await otherAgent?.dispose?.(); } catch {}
    }

    const beforeInsert = inbox.length;
    const accepted = await callTool('external-campaign-dispatch', {
      topic: rawTopic,
      targetSessionId: target
    });
    assert.equal(accepted.accepted, true, accepted.reason ?? 'dispatch should be accepted when control is on');
    assert.ok(accepted.proactiveEducationEvent);
    const event = accepted.proactiveEducationEvent;
    assert.equal(event.type, 'proactive-education-event');
    assert.equal(event.initType, 'maria-education-dialogue-init');
    assert.equal(event.source, 'external-campaign');
    assert.equal(event.topic, expectedTopic);
    assert.equal(event.targetSessionId, target);
    assert.equal(event.reviewRequired, true);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (inbox.slice(beforeInsert).some((args) => inboxNotificationMatches(args, target, expectedTopic))) break;
      await waitTicks(1);
    }
    const insertions = inbox.slice(beforeInsert).filter((args) => inboxNotificationMatches(args, target, expectedTopic));
    assert.equal(insertions.length, 1, 'enabled dispatch must insert exactly one proactive education message into the target agent inbox');
    const deliveredTexts = notificationStrings(insertions[0]);
    const topicText = deliveredTexts.find((text) => text.includes(expectedTopic));
    assert.ok(topicText, 'proactive education message must carry the normalized campaign topic into the target agent dialogue entry');
    const roles = collectMessageRoles(insertions[0], expectedTopic, [], new WeakSet(), 0);
    assert.ok(roles.includes('user'), 'proactive campaign must enter the target agent as a user dialogue message so the existing pre-reply review path is not bypassed');
    assert.ok(!roles.includes('assistant'), 'campaign control must not bypass dialogue generation with a direct assistant message');

    const beforeInvalid = inbox.length;
    const invalidCases = [
      { topic: '   ', targetSessionId: target, reason: 'empty-education-topic' },
      { topic: 'a'.repeat(201), targetSessionId: target, reason: 'education-topic-length' },
      { topic: expectedTopic, targetSessionId: '   ', reason: 'empty-target-session-id' }
    ];
    for (const invalid of invalidCases) {
      const denied = await callTool('external-campaign-dispatch', {
        topic: invalid.topic,
        targetSessionId: invalid.targetSessionId
      });
      assert.equal(denied.accepted, false, 'invalid trigger must be rejected: ' + invalid.reason);
      assert.equal(denied.reason, invalid.reason);
      assert.equal(denied.proactiveEducationEvent, undefined);
    }
    await waitTicks(5);
    assert.equal(inbox.slice(beforeInvalid).length, 0, 'rejected invalid triggers must not insert a proactive education message into any agent inbox');

    const disabled = await callTool('external-campaign-switch', { on: false });
    assert.equal(disabled.on, false);
    const beforeDisabledInsert = inbox.length;
    const afterOff = await callTool('external-campaign-dispatch', {
      topic: rawTopic,
      targetSessionId: target
    });
    assert.equal(afterOff.accepted, false);
    assert.equal(afterOff.reason, 'external-campaign-control-disabled');
    assert.equal(afterOff.proactiveEducationEvent, undefined);
    await waitTicks(5);
    assert.equal(inbox.slice(beforeDisabledInsert).length, 0, 'disabled control must not insert another proactive education message for the same trigger');
  } finally {
    releaseListener(listener);
    if (touched) {
      try { await callTool('external-campaign-switch', { on: initialWasOn }); } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration');
  const inbox = [];
  const listener = ctx.on('agent/inbox/inserted', (...args) => {
    inbox.push(args);
  });
  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const targetSessionId = 'synthetic-target-' + globalThis.crypto.randomUUID();
  const topic = 'synthetic nutrition campaign ' + suffix;

  const callOneTool = async (prompt, name, args, completion) => {
    const result = await runTask({
      prompt,
      responses: [
        { tool: name, arguments: args },
        completion
      ]
    });
    assert.ok(result.requests.length >= 2, 'expected at least two model requests for ' + name + ' tool + follow-up');
    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === name);
    assert.ok(call?.data?.callId, 'missing tool/call for ' + name);
    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'missing tool/result for ' + name);
    assert.notEqual(message.isError, true, 'tool call failed: ' + name);
    return unwrap(message.content);
  };

  const targetInsertionsSince = (from) => inbox.slice(from).filter((args) => inboxNotificationTargetMatches(args, targetSessionId));

  try {
    const onPayload = await callOneTool(
      'Toggle the external campaign control on, then finish.',
      'external-campaign-switch',
      { on: true },
      'Control enabled.'
    );
    assert.equal(onPayload.on, true);

    const beforeNoTrigger = inbox.length;
    await waitTicks(5);
    assert.equal(targetInsertionsSince(beforeNoTrigger).length, 0, 'enabled control without an external trigger must not initiate a message for the target');

    const beforeDispatch = inbox.length;
    const dispatchPayload = await callOneTool(
      'Dispatch the synthetic external education topic to the target session, then finish.',
      'external-campaign-dispatch',
      { topic, targetSessionId },
      'Dispatched.'
    );
    assert.equal(dispatchPayload.accepted, true, dispatchPayload.reason ?? 'dispatch should be accepted when control is on');
    assert.ok(dispatchPayload.proactiveEducationEvent, 'expected proactive education event in dispatch result');
    assert.equal(dispatchPayload.proactiveEducationEvent.type, 'proactive-education-event');
    assert.equal(dispatchPayload.proactiveEducationEvent.initType, 'maria-education-dialogue-init');
    assert.equal(dispatchPayload.proactiveEducationEvent.source, 'external-campaign');
    assert.equal(dispatchPayload.proactiveEducationEvent.topic, topic);
    assert.equal(dispatchPayload.proactiveEducationEvent.targetSessionId, targetSessionId);
    assert.equal(dispatchPayload.proactiveEducationEvent.reviewRequired, true);

    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (inbox.slice(beforeDispatch).some((args) => inboxNotificationMatches(args, targetSessionId, topic))) break;
      await waitTicks(1);
    }
    const enabledInsertions = inbox.slice(beforeDispatch).filter((args) => inboxNotificationMatches(args, targetSessionId, topic));
    assert.equal(enabledInsertions.length, 1, 'enabled external trigger must insert exactly one proactive education message into the target agent inbox');
    const deliveredTexts = notificationStrings(enabledInsertions[0]);
    const topicText = deliveredTexts.find((text) => text.includes(topic));
    assert.ok(topicText, 'proactive education message must carry the external topic into the target agent dialogue entry');
    const roles = collectMessageRoles(enabledInsertions[0], topic, [], new WeakSet(), 0);
    assert.ok(roles.includes('user'), 'proactive campaign must enter the target agent as a user dialogue message so the existing pre-reply review path is not bypassed');
    assert.ok(!roles.includes('assistant'), 'campaign control must not bypass dialogue generation with a direct assistant message');

    const offPayload = await callOneTool(
      'Toggle the external campaign control off, then finish.',
      'external-campaign-switch',
      { on: false },
      'Control disabled.'
    );
    assert.equal(offPayload.on, false);

    const beforeOffDispatch = inbox.length;
    const offDispatch = await callOneTool(
      'Dispatch the synthetic external education topic after the control is off, then finish.',
      'external-campaign-dispatch',
      { topic, targetSessionId },
      'Rejected.'
    );
    assert.equal(offDispatch.accepted, false);
    assert.equal(offDispatch.reason, 'external-campaign-control-disabled');
    assert.equal(offDispatch.proactiveEducationEvent, undefined);
    await waitTicks(5);
    const disabledInsertions = targetInsertionsSince(beforeOffDispatch);
    assert.equal(disabledInsertions.length, 0, 'disabled control must not add a new proactive education message for the target');
    const otherSid = 'synthetic-other-' + globalThis.crypto.randomUUID();
    const otherText = 'other topic ' + otherSid;
    const otherAgent = await ctx.agents.create({ sessionId: otherSid });
    try {
      const of = inbox.length;
      otherAgent.agent.followup({ id: globalThis.crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: otherText }] });
      for (let i = 0; i < 20 && !inbox.slice(of).some((a) => inboxNotificationMatches(a, otherSid, otherText)); i += 1) await waitTicks(1);
      const oh = inbox.slice(of).filter((a) => inboxNotificationMatches(a, otherSid, otherText));
      assert.equal(oh.length, 1, 'other trigger still delivers');
      const or = collectMessageRoles(oh[0], otherText, [], new WeakSet(), 0);
      assert.ok(or.includes('user') && !or.includes('assistant'), 'other trigger keeps user dialogue pre-reply path');
    } finally {
      try { await otherAgent?.dispose?.(); } catch {}
    }
  } finally {
    releaseListener(listener);
  }
}
