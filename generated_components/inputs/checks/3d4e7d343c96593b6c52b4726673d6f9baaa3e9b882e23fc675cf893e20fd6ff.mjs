export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const SUBMIT = 'simulation-validator-rerun-submit';
  const CTX = 'simulation-validator-rerun-ctx';
  const NL = String.fromCharCode(10);

  const toolNames = ctx.tools.definitions().map((d) => d.name);
  assert.ok(toolNames.includes(SUBMIT), 'submit tool must be registered');
  assert.ok(toolNames.includes(CTX), 'ctx tool must be registered');

  const memory = ctx.reflect.get('simulationValidatorRerunMemory');
  assert.ok(memory, 'simulationValidatorRerunMemory service must be provided');
  assert.equal(typeof memory.previousUserErrors, 'function');
  assert.equal(typeof memory.promptContext, 'function');

  async function runTool(name, args, agent) {
    const callId = 'call-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'result for ' + name + ' must exist');
    return hit.result;
  }

  function spyFollowup(agent) {
    const calls = [];
    const original = agent.followup;
    const wrapped = function (message, ...rest) {
      calls.push(message);
      return original.apply(this, [message, ...rest]);
    };
    agent.followup = wrapped;
    return {
      calls,
      reset() { calls.length = 0; },
      restore() { if (agent.followup === wrapped) agent.followup = original; }
    };
  }

  function followupText(message) {
    const content = message && message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map((part) => (typeof part === 'string' ? part : (part && typeof part.text === 'string' ? part.text : ''))).join('');
    }
    return '';
  }

  const sessions = [];
  const spies = [];
  try {
    // Sessions are isolated: each uses its own sessionId.
    const sessionA = 'accept-A-' + globalThis.crypto.randomUUID();
    const createA = await ctx.agents.create({ sessionId: sessionA });
    sessions.push(createA);
    assert.ok(createA?.agent, 'agent for session A');
    const spyA = spyFollowup(createA.agent);
    spies.push(spyA);

    // Fresh context: no errors yet.
    const empty = await runTool(CTX, { sessionId: sessionA }, createA.agent);
    assert.equal(empty.isError, false, empty.error?.message);
    assert.deepEqual(empty.value.previousUserErrors, []);
    assert.equal(empty.value.verifierPromptContext, '');
    assert.equal(empty.value.reflectionPromptContext, '');
    assert.equal(empty.value.rerunPromptContext, '');
    assert.equal(spyA.calls.length, 0, 'context read must not trigger a rerun');

    const err1 = 'user asked to include discontinued patients before agent mentioned it';
    const err2 = 'user ended conversation without double-checking the final answer';
    const traceA = 'agent: retrieved N rows' + NL + 'user: thanks';

    // First user-error verdict: invalid, rerun required, error appended.
    spyA.reset();
    const pos1 = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: traceA,
      validationResult: { verdict: 'user error', errorExplanation: err1 }
    }, createA.agent);
    assert.equal(pos1.isError, false, pos1.error?.message);
    assert.equal(pos1.value.invalid, true);
    assert.equal(pos1.value.evaluationAllowed, false);
    assert.equal(pos1.value.rerunRequired, true);
    assert.equal(pos1.value.rerunTriggered, true, pos1.value.rerunReason || '');
    assert.deepEqual(pos1.value.updatedErrors, [err1]);
    assert.equal(spyA.calls.length, 1, 'user error must actually invoke agent.followup once');
    assert.equal(spyA.calls[0].id, pos1.value.followupId, 'followupId must identify the actual followup message');
    assert.equal(spyA.calls[0].role, 'user');
    assert.match(followupText(spyA.calls[0]), /rerun/i);

    // The host has no user simulator; the user simulator itself is the LLM or provider.
    // Check the error memory read via service and ctx tool.
    assert.deepEqual(memory.previousUserErrors(sessionA), [err1]);
    assert.equal(memory.promptContext(sessionA), 'Previous user mistakes:' + NL + '- ' + err1);

    const afterErr1 = await runTool(CTX, { sessionId: sessionA }, createA.agent);
    assert.equal(afterErr1.isError, false, afterErr1.error?.message);
    assert.deepEqual(afterErr1.value.previousUserErrors, [err1]);
    assert.equal(afterErr1.value.verifierPromptContext, 'Previous user mistakes:' + NL + '- ' + err1);
    assert.equal(afterErr1.value.reflectionPromptContext, 'Previous user mistakes:' + NL + '- ' + err1);
    assert.equal(spyA.calls.length, 1, 'context read must not add rerun followups');

    // Second user-error verdict on same session: appended in order.
    spyA.reset();
    const pos2 = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: traceA,
      validationResult: { verdict: 'user error', errorExplanation: err2 }
    }, createA.agent);
    assert.equal(pos2.isError, false, pos2.error?.message);
    assert.equal(pos2.value.invalid, true);
    assert.equal(pos2.value.evaluationAllowed, false);
    assert.equal(pos2.value.rerunTriggered, true, pos2.value.rerunReason || '');
    assert.deepEqual(pos2.value.updatedErrors, [err1, err2]);
    assert.equal(pos2.value.promptContext, 'Previous user mistakes:' + NL + '- ' + err1 + NL + '- ' + err2);
    assert.equal(spyA.calls.length, 1, 'second user error must invoke agent.followup once');
    assert.equal(spyA.calls[0].id, pos2.value.followupId, 'second followup id must match actual message');
    assert.match(followupText(spyA.calls[0]), /rerun/i);

    const afterErr2 = await runTool(CTX, { sessionId: sessionA }, createA.agent);
    assert.deepEqual(afterErr2.value.previousUserErrors, [err1, err2]);

    // Separate session B must not see session A's accumulated errors.
    const sessionB = 'accept-B-' + globalThis.crypto.randomUUID();
    const createB = await ctx.agents.create({ sessionId: sessionB });
    sessions.push(createB);
    assert.ok(createB?.agent, 'agent for session B');
    const spyB = spyFollowup(createB.agent);
    spies.push(spyB);
    const freshB = await runTool(CTX, { sessionId: sessionB }, createB.agent);
    assert.deepEqual(freshB.value.previousUserErrors, []);
    assert.equal(spyB.calls.length, 0, 'separate session must not inherit or trigger reruns');

    // Negative: no error verdict on a fresh session does not invalidate or rerun.
    const noErrTrace = 'agent: retrieved rows' + NL + 'user: ###END###';
    spyB.reset();
    const neg = await runTool(SUBMIT, {
      sessionId: sessionB,
      trace: noErrTrace,
      validationResult: { verdict: 'no error' }
    }, createB.agent);
    assert.equal(neg.isError, false, neg.error?.message);
    assert.equal(neg.value.invalid, false);
    assert.equal(neg.value.evaluationAllowed, true);
    assert.equal(neg.value.rerunRequired, false);
    assert.equal(neg.value.rerunTriggered, false);
    assert.deepEqual(neg.value.updatedErrors, []);
    assert.deepEqual(memory.previousUserErrors(sessionB), []);
    assert.equal(memory.promptContext(sessionB), '');
    assert.equal(spyB.calls.length, 0, 'no-error verdict must not enqueue a rerun followup');

    // Negative on session A: no-error leaves accumulated list unchanged and does not rerun.
    spyA.reset();
    const negKeep = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: noErrTrace,
      validationResult: { verdict: 'no error', errorExplanation: 'ignored' }
    }, createA.agent);
    assert.equal(negKeep.isError, false, negKeep.error?.message);
    assert.equal(negKeep.value.invalid, false);
    assert.equal(negKeep.value.evaluationAllowed, true);
    assert.equal(negKeep.value.rerunTriggered, false);
    assert.deepEqual(negKeep.value.updatedErrors, [err1, err2]);
    assert.deepEqual(memory.previousUserErrors(sessionA), [err1, err2]);
    assert.equal(spyA.calls.length, 0, 'no-error verdict must not trigger a rerun on an existing session');

    // Serialized JSON validation result is accepted too.
    const sessionC = 'accept-C-' + globalThis.crypto.randomUUID();
    const createC = await ctx.agents.create({ sessionId: sessionC });
    sessions.push(createC);
    assert.ok(createC?.agent, 'agent for session C');
    const spyC = spyFollowup(createC.agent);
    spies.push(spyC);
    const err3 = 'user requested months instead of 180 days';
    const jsonSubmit = await runTool(SUBMIT, {
      sessionId: sessionC,
      trace: traceA,
      validationResult: JSON.stringify({ verdict: 'user error', errorExplanation: err3 })
    }, createC.agent);
    assert.equal(jsonSubmit.isError, false, jsonSubmit.error?.message);
    assert.equal(jsonSubmit.value.invalid, true);
    assert.equal(jsonSubmit.value.evaluationAllowed, false);
    assert.equal(jsonSubmit.value.rerunTriggered, true, jsonSubmit.value.rerunReason || '');
    assert.deepEqual(jsonSubmit.value.updatedErrors, [err3]);
    assert.equal(spyC.calls.length, 1, 'serialized user error must invoke agent.followup once');
    assert.equal(spyC.calls[0].id, jsonSubmit.value.followupId);

    // Boundary: user error without explanation must be rejected and must not alter memory.
    spyA.reset();
    const rejectSubmit = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: traceA,
      validationResult: { verdict: 'user error' }
    }, createA.agent);
    assert.equal(rejectSubmit.isError, true, 'missing errorExplanation must fail');
    assert.equal(spyA.calls.length, 0, 'rejected validation must not trigger a rerun');

    // Boundary: invalid verdict value rejected.
    const badVerdict = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: traceA,
      validationResult: { verdict: 'maybe', errorExplanation: 'x' }
    }, createA.agent);
    assert.equal(badVerdict.isError, true, 'unknown verdict must fail');

    // Empty trace rejected by schema boundary.
    const emptyTrace = await runTool(SUBMIT, {
      sessionId: sessionA,
      trace: '   ',
      validationResult: { verdict: 'no error' }
    }, createA.agent);
    assert.equal(emptyTrace.isError, true, 'blank trace must fail');

    // Memory remains unchanged after failed submissions.
    assert.deepEqual(memory.previousUserErrors(sessionA), [err1, err2]);
    assert.equal(spyA.calls.length, 0, 'failed submissions must not trigger followups');
  } finally {
    for (const spy of spies) {
      try { spy.restore(); } catch (_err) {}
    }
    for (const created of sessions) {
      try {
        if (created && typeof created.dispose === 'function') await created.dispose();
      } catch (_err) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const SUBMIT = 'simulation-validator-rerun-submit';
  const CTX = 'simulation-validator-rerun-ctx';

  function unwrap(raw) {
    if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
      try { return JSON.parse(raw[0].text); } catch (_err) { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (_err) { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch (_err) { return raw; }
    }
    if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch (_err) { return raw; }
    }
    return raw;
  }

  async function runSubmitTask(trace, validationResult, options = {}) {
    const calls = [];
    let snap = null;
    let orig = null;
    let wrapped = null;
    const responses = [{ tool: SUBMIT, arguments: { trace, validationResult } }, 'Done.'];
    if (options.expectRerunTurn) responses.push('Rerun complete.');
    const result = await runTask({
      prompt: 'Run simulation validation.',
      responses,
      before(agent) {
        orig = agent.followup;
        wrapped = function (message, ...rest) {
          const content = message && message.content;
          const text = Array.isArray(content)
            ? content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('')
            : String(content || '');
          calls.push({ id: message?.id ?? null, role: message?.role ?? null, text });
          return orig.apply(this, [message, ...rest]);
        };
        agent.followup = wrapped;
      },
      after(agent) {
        snap = calls.map((entry) => ({ ...entry }));
        if (wrapped && agent.followup === wrapped) agent.followup = orig;
      }
    });
    assert.ok(result && Array.isArray(result.events), 'runTask must return events');
    assert.ok(result.requests.length >= 2, 'validator tool call plus final response');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === SUBMIT);
    assert.ok(call?.data?.callId, 'submit tool call must be present');
    const callArgs = JSON.parse(call.data.arguments);
    assert.ok(typeof callArgs.trace === 'string' && callArgs.trace.length > 0);

    const message = result.events.find(
      (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId
    )?.data?.message;
    assert.ok(message, 'tool result must correspond to the submit call');
    assert.notEqual(message.isError, true, 'submit call must succeed');
    const payload = unwrap(message.content);

    const turnEnds = result.events.filter((e) => e.type === 'turn/end');
    assert.ok(turnEnds.length >= 1, 'at least one completed turn');
    assert.equal(turnEnds[turnEnds.length - 1].data.reason.kind, 'completed', 'task turn must complete');

    const recorded = snap ?? calls.map((entry) => ({ ...entry }));
    const initial = recorded.filter((entry) => entry.id === result.initialMessageId);
    assert.equal(initial.length, 1, 'host initial submission must be identified by result.initialMessageId');
    return {
      result,
      payload,
      followups: recorded,
      pluginFollowups: recorded.filter((entry) => entry.id !== result.initialMessageId)
    };
  }

  // User-error trace: invalid, evaluation disallowed, rerun triggered.
  const errExplanation = 'The simulated user ended the conversation without double-checking before finishing.';
  const posTrace = 'Assistant: The query returned two tied records.' + String.fromCharCode(10) + 'User: ###END###';
  const pos = await runSubmitTask(
    posTrace,
    { verdict: 'user error', errorExplanation: errExplanation },
    { expectRerunTurn: true }
  );
  assert.equal(pos.payload.invalid, true, 'user error must mark trace invalid');
  assert.equal(pos.payload.evaluationAllowed, false, 'invalid trace must not enter rule evaluation');
  assert.equal(pos.payload.rerunRequired, true, 'user error must require rerun');
  assert.equal(pos.payload.rerunTriggered, true, pos.payload.rerunReason || '');
  assert.equal(typeof pos.payload.followupId, 'string', 'rerun must enqueue a followup message id');
  assert.deepEqual(pos.payload.updatedErrors, [errExplanation]);
  assert.equal(pos.pluginFollowups.length, 1, 'user error must actually enqueue exactly one rerun followup');
  assert.equal(pos.pluginFollowups[0].id, pos.payload.followupId, 'followupId must match the real followup message');
  assert.equal(pos.pluginFollowups[0].role, 'user');
  assert.match(pos.pluginFollowups[0].text, /rerun/i);

  // No-error trace: not invalid, rerun not triggered, evaluation allowed.
  const negTrace = 'Assistant: The query returned one record.' + String.fromCharCode(10) + 'User: ###END###';
  const neg = await runSubmitTask(negTrace, { verdict: 'no error' });
  assert.equal(neg.payload.invalid, false, 'no error must not invalidate');
  assert.equal(neg.payload.evaluationAllowed, true, 'no error allows rule evaluation');
  assert.equal(neg.payload.rerunRequired, false, 'no error must not require rerun');
  assert.equal(neg.payload.rerunTriggered, false, 'no error must not trigger rerun');
  assert.equal(neg.payload.followupId, null, 'no error must not enqueue a followup');
  assert.equal(neg.pluginFollowups.length, 0, 'no error must not append any followup');
  assert.equal(neg.followups.length, 1, 'no error leaves only the host initial followup');

  // Disabled control: the baseline profile has no plugin; deliver the same user-error
  // validation input through the harmless host probe and verify no rerun or error memory appears.
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask is required for disabled-control check');
  const basePayload = JSON.stringify({
    trace: posTrace,
    validationResult: { verdict: 'user error', errorExplanation: errExplanation }
  });
  const base = await runBaselineTask({
    prompt: 'Run simulation validation.',
    responses: [
      { tool: '__med_probe__', arguments: { value: basePayload, fail: false } },
      'Done.'
    ]
  });
  assert.ok(base && Array.isArray(base.events), 'baseline runTask must return events');
  assert.ok(Array.isArray(base.requests), 'baseline runTask must return requests');
  assert.equal(typeof base.probeTool, 'string', 'baseline probe tool must be registered');
  const baseCall = base.events.find((e) => e.type === 'tool/call' && e.data.name === base.probeTool);
  assert.ok(baseCall?.data?.callId, 'baseline probe call must be recorded');
  const baseMessage = base.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === baseCall.data.callId
  )?.data?.message;
  assert.ok(baseMessage, 'baseline probe call must produce a result');
  assert.notEqual(baseMessage.isError, true, 'baseline probe must execute normally');
  assert.ok(JSON.stringify(baseMessage.content).includes('user error'), 'baseline probe must receive the user-error verdict');
  const baseTurnEnds = base.events.filter((e) => e.type === 'turn/end');
  assert.ok(baseTurnEnds.length >= 1, 'baseline task must complete a turn');
  assert.equal(baseTurnEnds[baseTurnEnds.length - 1].data.reason.kind, 'completed');
  assert.equal(baseTurnEnds.length, 1, 'disabled control must not trigger a rerun turn');
  const baseText = JSON.stringify(base.requests);
  assert.equal(baseText.includes('Previous user mistakes:'), false, 'disabled control must not inject previous-user-mistakes context');
  assert.equal(baseText.includes('Rerun the original task for this simulation.'), false, 'disabled control must not enqueue a rerun followup');

  // Verify the ctx tool through the real tool registry, reading accumulated memory per session.
  const sessionId = 'accept-rerun-' + globalThis.crypto.randomUUID();
  const created = await ctx.agents.create({ sessionId });
  try {
    async function callCtx() {
      const callId = 'ctx-' + globalThis.crypto.randomUUID();
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: callId, name: CTX, arguments: JSON.stringify({ sessionId }) }],
        signal: new AbortController().signal,
        agent: created.agent
      });
      const hit = batch.results.find((r) => r.callId === callId);
      assert.ok(hit, 'ctx tool result must exist');
      assert.equal(hit.result.isError, false, hit.result.error?.message);
      return hit.result.value;
    }

    const initial = await callCtx();
    assert.deepEqual(initial.previousUserErrors, []);

    const submitId = 'sub-' + globalThis.crypto.randomUUID();
    const submitBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: submitId,
        name: SUBMIT,
        arguments: JSON.stringify({
          sessionId,
          trace: posTrace,
          validationResult: { verdict: 'user error', errorExplanation: errExplanation }
        })
      }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const submitHit = submitBatch.results.find((r) => r.callId === submitId);
    assert.ok(submitHit, 'submit result must exist');
    assert.equal(submitHit.result.isError, false, submitHit.result.error?.message);
    assert.equal(submitHit.result.value.rerunTriggered, true, submitHit.result.value.rerunReason || '');

    const after = await callCtx();
    assert.deepEqual(after.previousUserErrors, [errExplanation]);
    assert.ok(after.verifierPromptContext.includes(errExplanation), 'verifier context exposes the user error');
    assert.ok(after.reflectionPromptContext.includes(errExplanation), 'reflection context exposes the user error');
  } finally {
    try {
      if (created && typeof created.dispose === 'function') await created.dispose();
    } catch (_err) {}
  }
}
