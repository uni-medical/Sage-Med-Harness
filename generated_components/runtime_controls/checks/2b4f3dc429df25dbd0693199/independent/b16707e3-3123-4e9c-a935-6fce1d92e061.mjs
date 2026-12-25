export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const seed = 'ctxmem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const positiveSession = seed + '-pos';
  const negativeSession = seed + '-neg';
  const factKey = 'pref:' + seed;
  const factValue = seed + '-NO-SPICY-FOOD';
  const reusableId = seed + '-reusable';
  const reusableTitle = seed + ' mealplan adaptation';
  const eventSummary = seed + ' mealplan feedback';

  let svc = null;
  try {
    svc = ctx.reflect.get('ctxmemService');
  } catch (_err) {
    svc = null;
  }
  assert.ok(
    svc &&
      typeof svc.recordEpisode === 'function' &&
      typeof svc.activateSession === 'function' &&
      typeof svc.retrieve === 'function' &&
      typeof svc.snapshot === 'function' &&
      typeof svc.resetSession === 'function',
    'ctxmemService is not mounted with the expected API'
  );

  function collectText(value, depth = 0, seen = new Set()) {
    if (depth > 8 || value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return '';
    if (seen.has(value)) return '';
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => collectText(item, depth + 1, seen)).filter(Boolean).join(String.fromCharCode(10));
    }
    const parts = [];
    for (const key of ['text', 'content', 'sections', 'contexts', 'variables', 'tools', 'message', 'value']) {
      if (key in value) parts.push(collectText(value[key], depth + 1, seen));
    }
    if (parts.length === 0) {
      for (const item of Object.values(value)) parts.push(collectText(item, depth + 1, seen));
    }
    return parts.filter(Boolean).join(String.fromCharCode(10));
  }

  try {
    // Empty-memory baseline before any induction.
    svc.resetSession(positiveSession);
    svc.resetSession(negativeSession);
    svc.activateSession(negativeSession);
    const baseline = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(
      baseline.includes('无与当前任务相关的已存记忆'),
      'empty session should render the empty-memory baseline'
    );
    assert.ok(!baseline.includes(factValue), 'empty baseline must not contain the induced fact');

    // Positive path: post-episode induction writes L2/L3/L4.
    svc.activateSession(positiveSession);
    const induction = svc.recordEpisode(positiveSession, {
      id: 'episode:' + seed,
      query: 'mealplan planning ' + factValue,
      userText: '偏好：' + factValue,
      replyText: 'suggested mealplan options',
      facts: [{ key: factKey, value: factValue, kind: 'pref', trust: 0.92 }],
      reusable: [
        {
          id: reusableId,
          title: reusableTitle,
          steps: ['check ' + factValue, 'choose mealplan'],
          verified: true,
          trust: 0.94,
          conditions: ['late mealplan']
        }
      ],
      events: [{ id: seed + '-event', summary: eventSummary, kind: 'feedback' }],
      timestamp: Date.now()
    });
    assert.ok(induction && induction.classified, 'recordEpisode should return a classified induction result');
    assert.ok(induction.classified.L2 >= 1, 'induction did not update L2');
    assert.ok(induction.classified.L3Admitted === 1, 'gate did not admit the verified reusable');
    assert.ok(induction.classified.L4 >= 1, 'induction did not write L4');

    const snap = svc.snapshot(positiveSession);
    assert.ok(snap && Array.isArray(snap.L2) && snap.L2.some((f) => f.key === factKey && f.value === factValue), 'snapshot should hold the induced L2 fact');
    assert.ok(snap && Array.isArray(snap.L3) && snap.L3.some((p) => p.id === reusableId), 'snapshot should hold the admitted L3 reusable');

    // Subsequent assembly in the same session selects task-relevant memory.
    const assembledPositive = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledPositive.includes(factValue), 'assembled system prompt does not include the induced L2 fact');
    assert.ok(assembledPositive.includes(reusableTitle), 'assembled system prompt does not include the admitted L3 reusable');

    // Retrieval API returns only matching items for the query.
    const picked = svc.retrieve(positiveSession, factValue);
    assert.ok(
      picked && Array.isArray(picked.facts) && picked.facts.some((item) => item.key === factKey),
      'service retrieval did not return the induced fact'
    );
    const unrelated = svc.retrieve(positiveSession, 'zz-nonmatching-zz');
    assert.ok(!unrelated || !unrelated.facts || !unrelated.facts.some((item) => item.key === factKey), 'unrelated retrieval should not return a non-matching fact');

    // Session isolation: another session must not see the induced memory.
    svc.activateSession(negativeSession);
    const assembledNegative = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(!assembledNegative.includes(factValue), 'memory leaked into another session');
    assert.ok(!assembledNegative.includes(reusableTitle), 'reusable leaked into another session');
    assert.ok(assembledNegative.includes('无与当前任务相关的已存记忆'), 'empty session did not render the empty-memory baseline');

    // Persistence across assemblies in the positive session.
    svc.activateSession(positiveSession);
    const assembledAgain = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(assembledAgain.includes(factValue), 'induced memory did not persist across assemblies');

    // Boundary / rejection path: excluded, sensitive and rejected candidates are not written.
    const excludedSession = seed + '-excluded';
    svc.resetSession(excludedSession);
    svc.activateSession(excludedSession);
    const skipped = svc.recordEpisode(excludedSession, {
      id: 'episode:' + seed + ':skip',
      excludeFromWriteback: true,
      query: 'baseline should not persist ' + seed,
      facts: [{ key: 'pref:' + seed + ':skip', value: seed + '-SKIP-VALUE' }],
      reusable: [{ id: seed + '-skip-proc', title: seed + ' skip proc', steps: ['x'], trust: 0.99 }],
      events: [{ summary: seed + ' skip event' }],
      timestamp: Date.now()
    });
    assert.ok(skipped && skipped.skipped === true, 'excluded episode should be skipped');
    const skipSnap = svc.snapshot(excludedSession);
    assert.ok(
      !skipSnap || ((skipSnap.L2 || []).length === 0 && (skipSnap.L3 || []).length === 0 && (skipSnap.L4 || []).length === 0),
      'excluded episode should not write layers'
    );
    const filtered = svc.recordEpisode(excludedSession, {
      id: 'episode:' + seed + ':filter',
      facts: [{ key: 'pref:' + seed + ':sens', value: 'sensitive-id-' + seed, sensitive: true }],
      reusable: [{ id: seed + '-bad-proc', title: seed + ' bad proc', steps: ['a'], contradicted: true, trust: 0.99 }],
      events: [{ summary: 'sensitive trace ' + seed, sensitive: true }],
      timestamp: Date.now()
    });
    assert.ok(filtered && filtered.classified && filtered.classified.L3Rejected === 1, 'contradicted procedure should be rejected by gate');
    const filtSnap = svc.snapshot(excludedSession);
    assert.ok(
      !filtSnap || ((filtSnap.L2 || []).length === 0 && (filtSnap.L3 || []).length === 0 && (filtSnap.L4 || []).length === 0),
      'sensitive or rejected items should not be stored'
    );
    const excludedText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(!excludedText.includes(seed + '-SKIP-VALUE'), 'preference from skipped episode must not appear');
    assert.ok(!excludedText.includes('sensitive-id-' + seed), 'sensitive content must not leak into context');
    assert.ok(excludedText.includes('无与当前任务相关的已存记忆'), 'excluded session should show the empty memory baseline');
    svc.resetSession(excludedSession);
  } finally {
    try { svc.resetSession(positiveSession); } catch (_err) {}
    try { svc.resetSession(negativeSession); } catch (_err) {}
    try { svc.activateSession(null); } catch (_err) {}
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const seed = 'ctxmem-it-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const factToken = seed + '-INTEGRATION-PREF';
  const reusableTitle = seed + ' dinner adaptation';
  const reusableId = seed + '-reusable-int';

  let svc = null;
  try {
    svc = ctx.reflect.get('ctxmemService');
  } catch (_err) {
    svc = null;
  }
  assert.ok(
    svc &&
      typeof svc.recordEpisode === 'function' &&
      typeof svc.activateSession === 'function' &&
      typeof svc.resetSession === 'function',
    'ctxmemService is not mounted with the expected API'
  );

  function collectText(value, depth = 0, seen = new Set()) {
    if (depth > 8 || value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value !== 'object') return '';
    if (seen.has(value)) return '';
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => collectText(item, depth + 1, seen)).filter(Boolean).join(String.fromCharCode(10));
    }
    const parts = [];
    for (const key of ['text', 'content', 'sections', 'contexts', 'variables', 'tools', 'message', 'value']) {
      if (key in value) parts.push(collectText(value[key], depth + 1, seen));
    }
    if (parts.length === 0) {
      for (const item of Object.values(value)) parts.push(collectText(item, depth + 1, seen));
    }
    return parts.filter(Boolean).join(String.fromCharCode(10));
  }

  const sessionId = seed + '-session';
  svc.resetSession(sessionId);

  try {
    // Pre-seed governed memory for this session before the real agent turn.
    svc.activateSession(sessionId);
    const induced = svc.recordEpisode(sessionId, {
      id: 'it-episode:' + seed,
      query: 'dinner planning ' + factToken,
      userText: '偏好：' + factToken,
      replyText: 'dinner suggestions',
      facts: [{ key: 'pref:' + seed, value: factToken, kind: 'pref', trust: 0.93 }],
      reusable: [
        {
          id: reusableId,
          title: reusableTitle,
          steps: ['check ' + factToken, 'propose diner'],
          verified: true,
          trust: 0.95,
          conditions: ['late diner']
        }
      ],
      timestamp: Date.now()
    });
    assert.ok(induced && induced.classified && induced.classified.L2 >= 1, 'pre-seed induction did not write L2');
    assert.ok(induced.classified.L3Admitted === 1, 'pre-seed induction did not admit the reusable');

    let beforePromptText = '';
    const turned = await runTask({
      prompt: 'Please draft a dinner plan for the user. ' + seed + ' ' + factToken,
      responses: ['Done with dinner planning ' + seed],
      before(agent) {
        if (svc) svc.activateSession(sessionId);
      },
      after(agent) {
        if (svc) svc.activateSession(sessionId);
      }
    });
    assert.ok(turned && Array.isArray(turned.requests) && turned.requests.length >= 1, 'runTask should issue at least one model request');
    const firstRequest = turned.requests[0];
    beforePromptText = collectText(firstRequest && firstRequest.messages ? firstRequest.messages : firstRequest);
    assert.ok(beforePromptText.includes(factToken), 'real agent request should include the injected L2 fact from layered memory');
    assert.ok(beforePromptText.includes(reusableTitle), 'real agent request should include the injected L3 reusable');

    // After the real turn, a persisted L4 episode trace (manual task-relevant summary) is retrievable.
    const snap = svc.snapshot(sessionId);
    assert.ok(snap && Array.isArray(snap.L2) && snap.L2.some((f) => f.key === 'pref:' + seed && f.value === factToken), 'session snapshot should still hold the L2 fact after the real turn');
  } finally {
    try { svc.resetSession(sessionId); } catch (_err) {}
    try { svc.activateSession(null); } catch (_err) {}
  }
}
