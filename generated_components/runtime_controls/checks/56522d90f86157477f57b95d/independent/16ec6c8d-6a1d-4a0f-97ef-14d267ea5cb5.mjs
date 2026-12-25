function pickText() {
  for (let i = 0; i < arguments.length; i += 1) {
    const value = arguments[i];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function identityFromAgent(agent) {
  const a = agent && typeof agent === 'object' ? agent : {};
  const session = a.session && typeof a.session === 'object' ? a.session : null;
  const user = a.user && typeof a.user === 'object' ? a.user : null;
  return {
    userId: pickText(
      a.userId,
      typeof a.user === 'string' ? a.user : null,
      user && user.id,
      session && session.userId
    ),
    sessionId: pickText(
      a.sessionId,
      typeof a.session === 'string' ? a.session : null,
      session && session.id,
      session && session.sessionId
    )
  };
}

function scopeContext(userId, sessionId) {
  return {
    userId,
    sessionId
  };
}

function assembledText(value) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch (err) {
    return String(value);
  }
  return typeof encoded === 'string' ? encoded : String(value);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const api = ctx.reflect.get('fastomopContextMemory');
  assert.ok(
    api &&
    typeof api.remember === 'function' &&
    typeof api.snapshot === 'function' &&
    typeof api.clear === 'function' &&
    typeof api.render === 'function',
    'fastomopContextMemory service should expose remember/snapshot/clear/render'
  );
  if (!api || typeof api.remember !== 'function' || typeof api.snapshot !== 'function' || typeof api.clear !== 'function' || typeof api.render !== 'function') return;

  const uid = globalThis.crypto.randomUUID();
  const markerA = 'ctx-mem-A-' + uid;
  const markerB = 'ctx-mem-B-' + uid;
  const markerC = 'ctx-mem-C-' + uid;
  const markerDefault = 'ctx-mem-default-' + uid;
  const userId = 'ctx-user-' + uid;
  const sessionId = 'ctx-session-' + uid;
  const otherUser = 'ctx-user-other-' + uid;
  const otherSession = 'ctx-session-other-' + uid;
  const conceptA = 'CONCEPT-A-' + uid;
  const conceptB = 'CONCEPT-B-' + uid;
  const conceptC = 'CONCEPT-C-' + uid;
  const conceptDefault = 'CONCEPT-DEFAULT-' + uid;
  const candidateA = 'CAND-A-' + uid;
  // Independent expected values supplied upstream: exact normalized range and confidence.
  const startDate = '2026-01-01';
  const endDate = '2026-01-31';
  const confidenceText = '0.82';

  const payloadA = {
    mappings: [{ term: markerA, conceptId: conceptA }],
    timeRanges: [{ term: markerA + '-time', start: startDate, end: endDate }],
    ambiguous: [{ term: markerA + '-ambiguous', candidates: [{ conceptId: candidateA, confidence: 0.82 }] }]
  };
  const payloadB = {
    mappings: [{ term: markerB, conceptId: conceptB }]
  };
  const payloadC = {
    mappings: [{ term: markerC, conceptId: conceptC }]
  };
  const payloadDefault = {
    mappings: [{ term: markerDefault, conceptId: conceptDefault }]
  };
  const scope = { userId, sessionId };

  try {
    api.clear(scope);
    api.clear({});

    const baseline = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, sessionId)));
    assert.ok(baseline.indexOf(markerA) < 0, 'baseline assembly for an empty scope must not contain the new marker');

    const first = api.remember({ userId, sessionId, result: payloadA });
    assert.equal(first.ok, true, first.reason);
    assert.equal(first.entryCount, 1);
    assert.equal(first.replaced, false);

    const snap1 = api.snapshot(scope);
    assert.equal(snap1.ok, true, snap1.reason);
    assert.equal(snap1.entries.length, 1);
    assert.deepEqual(snap1.entries[0].result, payloadA);

    const rendered1 = api.render(scope);
    assert.equal(rendered1.ok, true, rendered1.reason);
    assert.ok(rendered1.text.indexOf(conceptA) >= 0, 'rendered memory must include the mapped concept ID');
    assert.ok(rendered1.text.indexOf(startDate) >= 0, 'rendered memory must include the normalized start date');
    assert.ok(rendered1.text.indexOf(endDate) >= 0, 'rendered memory must include the normalized end date');
    assert.ok(rendered1.text.indexOf(candidateA) >= 0, 'rendered memory must include ambiguous candidates');
    assert.ok(rendered1.text.indexOf(confidenceText) >= 0, 'rendered memory must include candidate confidence');

    const afterFirst = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, sessionId)));
    assert.ok(afterFirst.indexOf(markerA) >= 0, 'assembled prompt must contain the retained term marker');
    assert.ok(afterFirst.indexOf(conceptA) >= 0, 'assembled prompt must contain the concept ID');
    assert.ok(afterFirst.indexOf(startDate) >= 0, 'assembled prompt must contain the normalized start date');
    assert.ok(afterFirst.indexOf(endDate) >= 0, 'assembled prompt must contain the normalized end date');
    assert.ok(afterFirst.indexOf(candidateA) >= 0, 'assembled prompt must contain the ambiguous candidate ID');
    assert.ok(afterFirst.indexOf(confidenceText) >= 0, 'assembled prompt must contain the candidate confidence');
    assert.ok(afterFirst.indexOf('do not reinterpret') >= 0, 'assembled prompt must instruct downstream consumers not to reinterpret');

    const otherSessionText = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, otherSession)));
    assert.ok(otherSessionText.indexOf(markerA) < 0, 'memory must be isolated by session');
    const otherUserText = assembledText(await ctx.systemPrompt.assemble(scopeContext(otherUser, sessionId)));
    assert.ok(otherUserText.indexOf(markerA) < 0, 'memory must be isolated by user');
    assert.equal(api.snapshot({ userId, sessionId: otherSession }).entries.length, 0);
    assert.equal(api.snapshot({ userId: otherUser, sessionId }).entries.length, 0);

    const stepOne = api.remember({ userId, sessionId, stepId: 'step-1', result: payloadB });
    assert.equal(stepOne.ok, true, stepOne.reason);
    assert.equal(stepOne.entryCount, 2);
    assert.equal(stepOne.replaced, false);

    const duplicateA = api.remember({ userId, sessionId, result: payloadA });
    assert.equal(duplicateA.ok, true, duplicateA.reason);
    assert.equal(duplicateA.entryCount, 2);

    const replaced = api.remember({ userId, sessionId, stepId: 'step-1', result: payloadC });
    assert.equal(replaced.ok, true, replaced.reason);
    assert.equal(replaced.entryCount, 2);
    assert.equal(replaced.replaced, true);

    const snap2 = api.snapshot(scope);
    assert.equal(snap2.ok, true, snap2.reason);
    assert.equal(snap2.entries.length, 2);
    assert.deepEqual(snap2.entries[0].result, payloadA);
    assert.deepEqual(snap2.entries[1].result, payloadC);

    const afterSteps = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, sessionId)));
    assert.ok(afterSteps.indexOf(markerA) >= 0, 'earlier structured result must remain for later steps');
    assert.ok(afterSteps.indexOf(conceptC) >= 0, 'replacement step result must be present');
    assert.ok(afterSteps.indexOf(markerB) < 0, 'replaced step result must not remain in assembled prompt');

    const cleared = api.clear(scope);
    assert.equal(cleared.ok, true, cleared.reason);
    assert.equal(cleared.removed, 2);
    assert.equal(api.render(scope).text, '');
    assert.equal(api.snapshot(scope).entries.length, 0);
    const afterClear = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, sessionId)));
    assert.ok(afterClear.indexOf(conceptA) < 0, 'cleared scope must not expose the earlier result');
    assert.ok(afterClear.indexOf(markerC) < 0, 'cleared scope must not expose the step result');

    api.clear({});
    const defaultRemember = api.remember({ result: payloadDefault });
    assert.equal(defaultRemember.ok, true, defaultRemember.reason);
    assert.equal(defaultRemember.entryCount, 1);
    const defaultAssembled = assembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(defaultAssembled.indexOf(markerDefault) >= 0, 'no-identity memory must render in the isolated default scope');
    const explicitAssembled = assembledText(await ctx.systemPrompt.assemble(scopeContext(userId, sessionId)));
    assert.ok(explicitAssembled.indexOf(markerDefault) < 0, 'default scope must not leak into an explicit user/session scope');
    const defaultCleared = api.clear({});
    assert.equal(defaultCleared.removed, 1);
    assert.ok(assembledText(await ctx.systemPrompt.assemble({})).indexOf(markerDefault) < 0, 'cleared default scope must not render');

    assert.equal(api.remember(null).reason, 'invalid-input');
    assert.equal(api.remember({ userId, sessionId, result: null }).reason, 'invalid-result');
    assert.equal(api.remember({ userId, sessionId, result: [] }).reason, 'invalid-result');
    assert.equal(api.remember({ userId: {}, sessionId, result: { value: 1 } }).reason, 'invalid-identity');
    assert.equal(api.remember({ userId, sessionId, stepId: 42, result: { value: 1 } }).reason, 'invalid-step-id');
    const cyclic = {};
    cyclic.self = cyclic;
    assert.equal(api.remember({ userId, sessionId, result: cyclic }).reason, 'not-json-serializable');
    assert.equal(api.snapshot(scope).entries.length, 0);
    assert.equal(api.snapshot('not-an-object').reason, 'invalid-input');
    assert.equal(api.clear('not-an-object').reason, 'invalid-input');
  } finally {
    api.clear(scope);
    api.clear({});
    api.clear({ userId, sessionId: otherSession });
    api.clear({ userId: otherUser, sessionId });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const api = ctx.reflect.get('fastomopContextMemory');
  assert.ok(
    api && typeof api.remember === 'function' && typeof api.clear === 'function',
    'fastomopContextMemory service should expose remember and clear'
  );
  if (!api || typeof api.remember !== 'function' || typeof api.clear !== 'function') return;

  const uid = globalThis.crypto.randomUUID();
  const marker = 'ctx-inc-ctx-' + uid;
  const conceptId = 'CONCEPT-RT-' + uid;
  const candidateId = 'CAND-RT-' + uid;
  // Independent expected values supplied upstream: exact range and confidence.
  const startDate = '2026-02-01';
  const endDate = '2026-02-28';
  const confidenceText = '0.77';
  const payload = {
    mappings: [{ term: marker, conceptId }],
    timeRanges: [{ term: marker + '-range', startDate, endDate }],
    ambiguous: [{ term: marker + '-ambiguous', candidates: [{ conceptId: candidateId, confidence: 0.77 }] }]
  };
  let primedScope = null;

  try {
    const result = await runTask({
      prompt: '请直接沿用当前用户与会话中已经保留的结构化语义解析结果，并简短确认已收到。',
      responses: ['已完成。'],
      before: async (agent) => {
        const identity = identityFromAgent(agent);
        const remembered = api.remember({
          userId: identity.userId,
          sessionId: identity.sessionId,
          result: payload
        });
        assert.equal(remembered.ok, true, remembered.reason);
        primedScope = { userId: identity.userId, sessionId: identity.sessionId };
      }
    });

    assert.ok(
      result && Array.isArray(result.requests) && result.requests.length >= 1,
      'real agent turn must issue at least one model request'
    );
    const firstRequest = result.requests[0];
    const requestText = assembledText(firstRequest && firstRequest.messages);
    assert.ok(requestText.indexOf(marker) >= 0, 'first real request must include the retained term mapping');
    assert.ok(requestText.indexOf(conceptId) >= 0, 'first real request must include the mapped concept ID');
    assert.ok(requestText.indexOf(startDate) >= 0, 'first real request must include the normalized start date');
    assert.ok(requestText.indexOf(endDate) >= 0, 'first real request must include the normalized end date');
    assert.ok(requestText.indexOf(candidateId) >= 0, 'first real request must include the ambiguous candidate ID');
    assert.ok(requestText.indexOf(confidenceText) >= 0, 'first real request must include the candidate confidence');
    assert.ok(requestText.indexOf('do not reinterpret') >= 0, 'first real request must carry the no-reinterpretation instruction');
  } finally {
    if (primedScope) {
      api.clear(primedScope);
    }
  }

  assert.equal(typeof runBaselineTask, 'function', 'baseline task runner should be available');
  const baseline = await runBaselineTask({
    prompt: '请直接沿用当前用户与会话中已经保留的结构化语义解析结果，并简短确认已收到。',
    responses: ['已完成。']
  });
  assert.ok(baseline && Array.isArray(baseline.requests) && baseline.requests.length >= 1, 'baseline turn must issue at least one model request');
  const baselineText = assembledText(baseline.requests[0] && baseline.requests[0].messages);
  assert.equal(baselineText.indexOf(marker) >= 0, false, 'baseline without the plugin must not contain the seeded structured result');
  assert.equal(baselineText.indexOf('do not reinterpret') >= 0, false, 'baseline without the plugin must not carry the injected no-reinterpretation section');
}
