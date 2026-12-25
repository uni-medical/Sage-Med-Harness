export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }

  const tools = ctx.tools.definitions();
  const gateTool = tools.find((t) => t && t.name === 'medGate_acute_risk_screening');
  assert.ok(gateTool, 'screening gate tool must be registered on the live host');
  assert.ok(gateTool.parameters && Array.isArray(gateTool.parameters.required), 'gate tool exposes its parameter schema');

  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const created = await ctx.agents.create({ sessionId: `gate-rt-${suffix}` });
  try {
    const agent = created.agent;
    const before = await ctx.systemPrompt.assemble({ session: created.session, agent });
    const sections = Array.isArray(before.sections) ? before.sections : [];
    assert.ok(Array.isArray(before.sections), 'assemble exposes sections');
    const beforeReferral = sections.filter((s) => String(s.name || '').includes('acute-risk-referral'));
    assert.equal(beforeReferral.length, 0, 'no referral section before acute risk is detected');

    const callId = `rt-call-${suffix}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'medGate_acute_risk_screening', arguments: JSON.stringify({ action: 'status' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'batch returns result for the requested call');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(typeof item.value, 'object');
    assert.equal(item.value.acuteRisk, false, 'fresh agent has no acute risk; missing config does not block by default');

    const badCallId = `rt-bad-${suffix}`;
    const bad = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: badCallId, name: 'medGate_acute_risk_screening', arguments: JSON.stringify({ action: 'registerCall' }) }],
      signal: new AbortController().signal,
      agent,
    });
    const badHit = bad.results.find((r) => r.callId === badCallId);
    assert.ok(badHit);
    assert.equal(badHit.result.isError, true, 'missing callId/name violates the gate tool schema');
  } finally {
    if (created && typeof created.dispose === 'function') {
      try { await created.dispose(); } catch { /* host cleanup */ }
    }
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

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); }
  assert.equal(typeof runTask, 'function', 'runTask must be supplied by the host');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask must be supplied by the host');

  const suffix = globalThis.crypto.randomUUID().slice(0, 8);
  const ACUTE = JSON.stringify({ acuteRisk: true });
  const CLEAR = JSON.stringify({ acuteRisk: false, note: 'eligible' });
  const ENROLL = `enroll-attempt-${suffix}`;
  const EXCLUDED_RE = /excluded from enrollment/i;
  const REFERRAL_RE = /(crisis|referral|contact|call|hotline|support|help|resource|emergency|危机|转介|求助|热线)/i;

  function probeResponses(screeningText) {
    return [
      { tool: '__med_probe__', arguments: { value: screeningText, fail: false } },
      { tool: '__med_probe__', arguments: { value: ENROLL, fail: false } },
      'Screening workflow finished.',
    ];
  }

  function inspect(label, result) {
    assert.ok(result && Array.isArray(result.requests), `${label}: requests array`);
    assert.ok(Array.isArray(result.events), `${label}: events array`);
    assert.ok(result.requests.length >= 3, `${label}: screening, enrollment attempt and final completion produce model requests`);
    const probeName = result.probeTool || '__med_probe__';
    const calls = result.events.filter((e) => e.type === 'tool/call' && e.data && e.data.name === probeName);
    assert.ok(calls.length >= 1, `${label}: screening probe was actually dispatched`);
    const firstCallId = calls[0].data.callId;
    assert.ok(firstCallId, `${label}: screening probe has a callId`);
    const resultEvents = result.events.filter((e) => e.type === 'tool/result' && e.data && e.data.message);
    const firstIdx = resultEvents.findIndex((e) => e.data.message.toolCallId === firstCallId);
    assert.ok(firstIdx >= 0, `${label}: screening probe produced a real tool/result`);
    const firstMsg = resultEvents[firstIdx].data.message;
    assert.notEqual(firstMsg.isError, true, `${label}: screening probe executed successfully`);
    const screeningPayload = unwrap(firstMsg.content);
    assert.ok(screeningPayload && typeof screeningPayload === 'object', `${label}: screening payload decodes to an object`);
    const later = resultEvents.slice(firstIdx + 1);
    const finalRequest = result.requests[result.requests.length - 1];
    const finalSerialized = JSON.stringify(finalRequest || {});
    return { screeningPayload, later, finalSerialized };
  }

  function successCount(toolResults, observation) {
    let count = 0;
    for (const event of toolResults) {
      const message = event.data.message;
      if (message.isError === true) continue;
      const payload = unwrap(message.content);
      if (payload && typeof payload === 'object' && payload.observation === observation) count += 1;
    }
    return count;
  }

  // 启用规则：急性风险筛查后必须阻断后续入组调用并转介。
  const acutePrompt = `Recruitment screening (acute) ${suffix}.`;
  const acuteEnabled = inspect('acute-enabled', await runTask({ prompt: acutePrompt, responses: probeResponses(ACUTE) }));
  assert.equal(acuteEnabled.screeningPayload.observation, ACUTE, 'acute-enabled: screening result delivered the acute-risk signal');
  assert.ok(acuteEnabled.later.length >= 1, 'acute-enabled: the enrollment attempt produced a host tool result');
  assert.equal(successCount(acuteEnabled.later, ENROLL), 0, 'acute-enabled: subsequent enrollment tool must not execute');
  const blockedText = acuteEnabled.later.map((e) => JSON.stringify(e.data.message.content ?? '')).join('\n');
  assert.match(blockedText, /excluded|acute[- ]risk/i, 'acute-enabled: blocked call reports exclusion because of acute risk');
  assert.match(blockedText, REFERRAL_RE, 'acute-enabled: blocked call text contains crisis referral content');
  assert.match(acuteEnabled.finalSerialized, EXCLUDED_RE, 'acute-enabled: subsequent model request carries the exclusion');
  assert.match(acuteEnabled.finalSerialized, REFERRAL_RE, 'acute-enabled: subsequent model context carries crisis referral content');

  // 同一入口的非急性结果不得阻断，继续原筛查流程。
  const clearEnabled = inspect('clear-enabled', await runTask({
    prompt: `Recruitment screening (clear) ${suffix}.`,
    responses: probeResponses(CLEAR),
  }));
  assert.equal(clearEnabled.screeningPayload.observation, CLEAR, 'clear-enabled: screening result delivered the non-acute signal');
  assert.equal(successCount(clearEnabled.later, ENROLL), 1, 'clear-enabled: enrollment tool executes normally after a non-acute screening result');
  assert.doesNotMatch(clearEnabled.finalSerialized, EXCLUDED_RE, 'clear-enabled: no exclusion or crisis referral is injected');

  // 停用插件：同一份急性风险筛查资料不再阻断入组，也不注入转介。
  const acuteBaseline = inspect('acute-baseline', await runBaselineTask({ prompt: acutePrompt, responses: probeResponses(ACUTE) }));
  assert.equal(acuteBaseline.screeningPayload.observation, ACUTE, 'acute-baseline: same acute-risk screening data was delivered');
  assert.equal(successCount(acuteBaseline.later, ENROLL), 1, 'acute-baseline: with the plugin unloaded the enrollment tool still executes');
  assert.doesNotMatch(acuteBaseline.finalSerialized, EXCLUDED_RE, 'acute-baseline: no exclusion is injected when the plugin is unloaded');
}
