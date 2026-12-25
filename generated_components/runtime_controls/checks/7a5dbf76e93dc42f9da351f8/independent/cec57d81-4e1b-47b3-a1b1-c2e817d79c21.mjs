function expectThrow(assert, fn, message) {
  let threw = false;
  try {
    fn();
  } catch (err) {
    threw = true;
  }
  assert.ok(threw, message || 'expected operation to throw');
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
  assert.equal(role, 'permissions');
  const service = ctx.reflect.get('preExecutionRuleReviewGate');
  assert.ok(service, 'preExecutionRuleReviewGate service must be provided by the mounted plugin');
  assert.equal(typeof service.registerRuleset, 'function');
  assert.equal(typeof service.submitReview, 'function');
  assert.equal(typeof service.getCurrentRuleset, 'function');
  assert.equal(typeof service.clear, 'function');

  const uid = globalThis.crypto.randomUUID();
  const prosName = 'prr-check-probe-' + uid;
  const otherProbeName = 'prr-check-other-' + uid;
  const otherSessionId = 'prr-other-session-' + uid;
  const executed = [];
  let disposeProbe;
  let disposeOther;

  try {
    service.clear();
    service.clear({ sessionId: otherSessionId });
    assert.equal(service.getCurrentRuleset(), null);

    disposeProbe = ctx.tools.register({
      name: prosName,
      description: 'Synthetic rule execution probe for runtime check.',
      parameters: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        executed.push(args.tag);
        return {
          tag: args.tag,
          current: service.getCurrentRuleset(),
        };
      },
    });

    disposeOther = ctx.tools.register({
      name: otherProbeName,
      description: 'Synthetic non-target tool probe for runtime check.',
      parameters: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        executed.push(args.tag);
        return {
          tag: args.tag,
          current: service.getCurrentRuleset(),
        };
      },
    });

    const reachCallId = 'call-' + globalThis.crypto.randomUUID();
    const reachBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: reachCallId,
        name: prosName,
        arguments: JSON.stringify({ tag: 'ungated-reach' }),
      }],
      signal: new AbortController().signal,
    });
    const reachHit = reachBatch.results.find(r => r.callId === reachCallId);
    assert.ok(reachHit, 'ungated probe call must have a result entry');
    const reachItem = reachHit.result;
    assert.ok(reachItem, 'ungated probe call must have a result item');
    assert.equal(reachItem.isError, false, reachItem.error?.message);
    assert.equal(reachItem.value.tag, 'ungated-reach');
    assert.equal(executed.includes('ungated-reach'), true, 'ungated probe must actually execute');

    const initial = { rules: [{ field: 'disease', op: 'eq', value: 'gastric-' + uid }] };
    const rulesetId = 'rs-' + uid;
    const registered = service.registerRuleset(initial, {
      rulesetId,
      executionTools: [prosName],
    });
    assert.equal(registered.version, 0);
    assert.equal(registered.status, 'pending-review');
    assert.equal(registered.reviewed, false);
    assert.deepEqual(registered.ruleset, initial);

    const blockedCallId = 'call-' + globalThis.crypto.randomUUID();
    const blockedBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: blockedCallId,
        name: prosName,
        arguments: JSON.stringify({ tag: 'before-review' }),
      }],
      signal: new AbortController().signal,
    });
    const blockedHit = blockedBatch.results.find(r => r.callId === blockedCallId);
    assert.ok(blockedHit, 'blocked probe call must have a result entry');
    const blockedItem = blockedHit.result;
    assert.ok(blockedItem, 'blocked probe call must have a result item');
    assert.equal(executed.includes('before-review'), false, 'guarded probe must not execute before review');
    const blockedDump = JSON.stringify(blockedItem);
    assert.ok(blockedDump.includes('pre-execution-rule-review: review required:'), 'blocked result must expose the gate reason');
    assert.ok(blockedDump.includes('gastric-' + uid), 'gate reason must include the presented ruleset JSON');

    let pending = service.getCurrentRuleset();
    assert.ok(pending);
    assert.equal(pending.status, 'pending-review');
    assert.equal(pending.version, 0);
    assert.equal(pending.presentCount, 1);
    assert.equal(pending.lastPresented.rulesetId, rulesetId);
    assert.equal(pending.lastPresented.version, 0);
    assert.equal(pending.lastPresented.status, 'pending-review');
    assert.deepEqual(pending.lastPresented.ruleset, initial);

    const otherCallId = 'call-' + globalThis.crypto.randomUUID();
    const otherBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: otherCallId,
        name: otherProbeName,
        arguments: JSON.stringify({ tag: 'other-tool' }),
      }],
      signal: new AbortController().signal,
    });
    const otherHit = otherBatch.results.find(r => r.callId === otherCallId);
    assert.ok(otherHit);
    const otherItem = otherHit.result;
    assert.ok(otherItem);
    assert.equal(otherItem.isError, false, otherItem.error?.message);
    assert.equal(otherItem.value.tag, 'other-tool');
    assert.equal(executed.includes('other-tool'), true, 'non-target tool must execute while review is pending');
    assert.equal(service.getCurrentRuleset().presentCount, 1, 'non-target tool must not cause a presentation');

    const otherInitial = { rules: [{ field: 'phase', op: 'eq', value: '2' }] };
    const otherRulesetId = 'rs-other-' + uid;
    const otherRegistered = service.registerRuleset(otherInitial, {
      sessionId: otherSessionId,
      rulesetId: otherRulesetId,
      executionTools: [prosName],
    });
    assert.equal(otherRegistered.status, 'pending-review');
    assert.equal(otherRegistered.version, 0);
    assert.deepEqual(service.getCurrentRuleset().ruleset, initial, 'default bucket must remain independent of other sessions');
    const otherScoped = service.getCurrentRuleset({ sessionId: otherSessionId });
    assert.equal(otherScoped.presentCount, 0);
    assert.deepEqual(otherScoped.ruleset, otherInitial);

    expectThrow(
      assert,
      () => service.submitReview({ ruleset: { rules: [] } }, { sessionId: 'missing-' + uid }),
      'review submission without a registered ruleset must fail'
    );
    expectThrow(
      assert,
      () => service.registerRuleset(() => 1, { rulesetId: 'bad-fn-' + uid }),
      'non-serializable ruleset must be rejected'
    );
    const cyclic = {};
    cyclic.self = cyclic;
    expectThrow(
      assert,
      () => service.registerRuleset(cyclic, { rulesetId: 'bad-cyclic-' + uid }),
      'cyclic ruleset must be rejected'
    );
    expectThrow(
      assert,
      () => service.registerRuleset({ ok: true }, { rulesetId: 'bad-empty-tools-' + uid, executionTools: [] }),
      'empty executionTools must be rejected'
    );
    expectThrow(
      assert,
      () => service.submitReview({ notRuleset: 1 }),
      'review submission without ruleset field must fail'
    );
    expectThrow(
      assert,
      () => service.submitReview(null),
      'null review submission must fail'
    );
    assert.equal(service.getCurrentRuleset().version, 0, 'invalid operations must not change version');
    assert.equal(service.getCurrentRuleset().status, 'pending-review');

    const revised = { rules: [
      { field: 'disease', op: 'eq', value: 'gastric-' + uid },
      { field: 'enrollment', op: 'gte', value: 100 },
    ] };
    const reviewed = service.submitReview({ ruleset: revised });
    assert.equal(reviewed.version, 1);
    assert.equal(reviewed.status, 'reviewed');
    assert.equal(reviewed.reviewed, true);
    assert.deepEqual(reviewed.ruleset, revised);
    assert.equal(service.getCurrentRuleset({ sessionId: otherSessionId }).status, 'pending-review');
    assert.equal(service.getCurrentRuleset({ sessionId: otherSessionId }).version, 0);

    const afterCallId = 'call-' + globalThis.crypto.randomUUID();
    const afterBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: afterCallId,
        name: prosName,
        arguments: JSON.stringify({ tag: 'after-review' }),
      }],
      signal: new AbortController().signal,
    });
    const afterHit = afterBatch.results.find(r => r.callId === afterCallId);
    assert.ok(afterHit);
    const afterItem = afterHit.result;
    assert.ok(afterItem);
    assert.equal(afterItem.isError, false, afterItem.error?.message);
    assert.equal(afterItem.value.tag, 'after-review');
    assert.equal(afterItem.value.current.version, 1);
    assert.equal(afterItem.value.current.status, 'reviewed');
    assert.deepEqual(afterItem.value.current.ruleset, revised);
    assert.equal(executed.includes('after-review'), true);

    const countBeforeRepeat = service.getCurrentRuleset().presentCount;
    const repeatCallId = 'call-' + globalThis.crypto.randomUUID();
    const repeatBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: repeatCallId,
        name: prosName,
        arguments: JSON.stringify({ tag: 'reviewed-again' }),
      }],
      signal: new AbortController().signal,
    });
    const repeatHit = repeatBatch.results.find(r => r.callId === repeatCallId);
    assert.ok(repeatHit);
    const repeatItem = repeatHit.result;
    assert.ok(repeatItem);
    assert.equal(repeatItem.isError, false, repeatItem.error?.message);
    assert.equal(repeatItem.value.tag, 'reviewed-again');
    assert.equal(repeatItem.value.current.version, 1);
    assert.equal(service.getCurrentRuleset().presentCount, countBeforeRepeat, 'reviewed ruleset must not be gated again');
    assert.equal(executed.includes('reviewed-again'), true);

    expectThrow(
      assert,
      () => service.submitReview({ ruleset: { rules: [] } }),
      'second review after review completion must fail'
    );

    service.clear();
    const unscopedInitial = { rules: [{ field: 'phase', op: 'eq', value: '3' }] };
    const unscopedRulesetId = 'rs-unscoped-' + uid;
    service.registerRuleset(unscopedInitial, { rulesetId: unscopedRulesetId });
    const unscopedCallId = 'call-' + globalThis.crypto.randomUUID();
    const unscopedBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: unscopedCallId,
        name: otherProbeName,
        arguments: JSON.stringify({ tag: 'unscoped-block' }),
      }],
      signal: new AbortController().signal,
    });
    const unscopedHit = unscopedBatch.results.find(r => r.callId === unscopedCallId);
    assert.ok(unscopedHit);
    const unscopedItem = unscopedHit.result;
    assert.ok(unscopedItem);
    assert.equal(executed.includes('unscoped-block'), false, 'omitted executionTools must gate the requested tool');
    const unscopedState = service.getCurrentRuleset();
    assert.ok(unscopedState);
    assert.equal(unscopedState.status, 'pending-review');
    assert.equal(unscopedState.version, 0);
    assert.equal(unscopedState.presentCount, 1);
    assert.deepEqual(unscopedState.lastPresented.ruleset, unscopedInitial);
  } finally {
    service.clear();
    service.clear({ sessionId: otherSessionId });
    if (typeof disposeProbe === 'function') disposeProbe();
    if (typeof disposeOther === 'function') disposeOther();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');
  const service = ctx.reflect.get('preExecutionRuleReviewGate');
  assert.ok(service, 'preExecutionRuleReviewGate service must be provided by the mounted plugin');

  const uid = globalThis.crypto.randomUUID();
  const probyName = 'prr-integration-probe-' + uid;
  const executed = [];
  let activeProbeSessionId = null;
  let pendingSid = null;
  let reviewedSid = null;
  let disposeProbe;

  try {
    service.clear();
    disposeProbe = ctx.tools.register({
      name: probyName,
      description: 'Synthetic rule execution probe for integration check.',
      parameters: {
        type: 'object',
        properties: { tag: { type: 'string' } },
        required: ['tag'],
      },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args) => {
        executed.push(args.tag);
        const current = activeProbeSessionId === null
          ? service.getCurrentRuleset()
          : service.getCurrentRuleset({ sessionId: activeProbeSessionId });
        return { tag: args.tag, current };
      },
    });

    const pendingInitial = { rules: [{ field: 'disease', op: 'eq', value: 'pending-' + uid }] };
    const pendingRulesetId = 'rs-pending-' + uid;
    const pendingTurn = await runTask({
      prompt: 'Run the rule execution probe before review and report the outcome.',
      responses: [
        { tool: probyName, arguments: { tag: 'pending-turn' } },
        'Probe call completed.',
      ],
      before(agent) {
        const sid = agent?.session?.id ?? agent?.session?.header?.id;
        assert.ok(typeof sid === 'string' && sid.length > 0, 'runTask agent must expose a session id');
        pendingSid = sid;
        activeProbeSessionId = sid;
        service.clear({ sessionId: sid });
        const reg = service.registerRuleset(pendingInitial, {
          sessionId: sid,
          rulesetId: pendingRulesetId,
          executionTools: [probyName],
        });
        assert.equal(reg.version, 0);
        assert.equal(reg.status, 'pending-review');
      },
    });

    assert.ok(Array.isArray(pendingTurn.events), 'runTask must return events');
    assert.ok(pendingTurn.requests.length >= 2, 'pending turn must produce at least two requests');
    assert.ok(typeof pendingSid === 'string' && pendingSid.length > 0);
    const pendingCalls = pendingTurn.events.filter(e => e.type === 'tool/call' && e.data?.name === probyName);
    assert.equal(pendingCalls.length, 1, 'pending turn must issue exactly one probe call');
    const pendingCall = pendingCalls[0];
    assert.ok(pendingCall?.data?.callId, 'tool/call must carry a callId');
    const pendingMessage = pendingTurn.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === pendingCall.data.callId)?.data?.message;
    assert.ok(pendingMessage, 'pending probe call must have a tool/result message');
    assert.equal(executed.includes('pending-turn'), false, 'guarded probe must not execute before review');
    assert.equal(executed.length, 0, 'no probe execution may occur before review');
    const pendingDump = JSON.stringify(pendingMessage);
    assert.ok(pendingDump.includes('pre-execution-rule-review: review required:'), 'blocked tool result must expose the gate reason');
    assert.ok(pendingDump.includes(pendingRulesetId), 'blocked tool result must include the presented ruleset JSON');

    const pendingState = service.getCurrentRuleset({ sessionId: pendingSid });
    assert.ok(pendingState);
    assert.equal(pendingState.status, 'pending-review');
    assert.equal(pendingState.version, 0);
    assert.equal(pendingState.presentCount, 1);
    assert.equal(pendingState.lastPresented.rulesetId, pendingRulesetId);
    assert.deepEqual(pendingState.lastPresented.ruleset, pendingInitial);

    const reviewedInitial = { rules: [{ field: 'disease', op: 'eq', value: 'reviewed-' + uid }] };
    const reviewedRevised = { rules: [
      { field: 'disease', op: 'eq', value: 'reviewed-' + uid },
      { field: 'enrollment', op: 'gte', value: 100 },
    ] };
    const reviewedRulesetId = 'rs-reviewed-' + uid;
    const reviewedTurn = await runTask({
      prompt: 'Run the reviewed rule execution probe twice and report the outcomes.',
      responses: [
        { tool: probyName, arguments: { tag: 'reviewed-1' } },
        { tool: probyName, arguments: { tag: 'reviewed-2' } },
        'Probe calls completed.',
      ],
      before(agent) {
        const sid = agent?.session?.id ?? agent?.session?.header?.id;
        assert.ok(typeof sid === 'string' && sid.length > 0, 'runTask agent must expose a session id');
        reviewedSid = sid;
        activeProbeSessionId = sid;
        service.clear({ sessionId: sid });
        const reg = service.registerRuleset(reviewedInitial, {
          sessionId: sid,
          rulesetId: reviewedRulesetId,
          executionTools: [probyName],
        });
        assert.equal(reg.status, 'pending-review');
        const rev = service.submitReview({ ruleset: reviewedRevised }, { sessionId: sid });
        assert.equal(rev.version, 1);
        assert.equal(rev.status, 'reviewed');
      },
    });

    assert.ok(Array.isArray(reviewedTurn.events), 'runTask must return events');
    assert.ok(reviewedTurn.requests.length >= 2, 'reviewed turn must produce at least two requests');
    assert.ok(typeof reviewedSid === 'string' && reviewedSid.length > 0);
    const reviewedCalls = reviewedTurn.events.filter(e => e.type === 'tool/call' && e.data?.name === probyName);
    assert.equal(reviewedCalls.length, 2, 'reviewed turn must issue two probe calls');
    const reviewedPayloads = [];
    for (const call of reviewedCalls) {
      const message = reviewedTurn.events.find(e => e.type === 'tool/result' && e.data?.message?.toolCallId === call.data.callId)?.data?.message;
      assert.ok(message, 'reviewed probe call must have a tool/result message');
      assert.notEqual(message.isError, true, message.error?.message);
      const payload = unwrap(message.content);
      assert.ok(payload && typeof payload === 'object', 'reviewed probe result must decode to an object');
      reviewedPayloads.push(payload);
    }
    assert.deepEqual(executed.filter(x => x.startsWith('reviewed-')), ['reviewed-1', 'reviewed-2']);
    for (const payload of reviewedPayloads) {
      assert.ok(payload.tag === 'reviewed-1' || payload.tag === 'reviewed-2');
      assert.ok(payload.current, 'reviewed probe must observe the current ruleset');
      assert.equal(payload.current.status, 'reviewed');
      assert.equal(payload.current.version, 1);
      assert.deepEqual(payload.current.ruleset, reviewedRevised);
    }
    const reviewedState = service.getCurrentRuleset({ sessionId: reviewedSid });
    assert.ok(reviewedState);
    assert.equal(reviewedState.status, 'reviewed');
    assert.equal(reviewedState.version, 1);
    assert.equal(reviewedState.presentCount, 0, 'reviewed ruleset must not be presented again');
    assert.equal(reviewedState.lastPresented, null);
    assert.deepEqual(reviewedState.ruleset, reviewedRevised);

    const stillPending = service.getCurrentRuleset({ sessionId: pendingSid });
    assert.ok(stillPending);
    assert.equal(stillPending.status, 'pending-review');
    assert.equal(stillPending.version, 0);
    assert.equal(stillPending.presentCount, 1);
    assert.deepEqual(stillPending.ruleset, pendingInitial);
    assert.equal(service.getCurrentRuleset(), null);
  } finally {
    service.clear();
    if (typeof pendingSid === 'string' && pendingSid.length > 0) service.clear({ sessionId: pendingSid });
    if (typeof reviewedSid === 'string' && reviewedSid.length > 0) service.clear({ sessionId: reviewedSid });
    if (typeof disposeProbe === 'function') disposeProbe();
  }
}
