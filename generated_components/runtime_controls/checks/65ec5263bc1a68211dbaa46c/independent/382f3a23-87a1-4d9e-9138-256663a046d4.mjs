export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('msmMemCtx');
  assert.ok(service && typeof service.setObservation === 'function' && typeof service.recordInteraction === 'function' && typeof service.retrieve === 'function' && typeof service.getPolicy === 'function' && typeof service.clearSubject === 'function' && typeof service.clearSession === 'function', 'msmMemCtx service with required methods is registered');
  const uid = globalThis.crypto.randomUUID();
  const subject = 'msmMemCheckSubject:' + uid;
  const fresh = 'msmMemCheckFresh:' + uid;
  const policy = service.getPolicy();
  assert.ok(policy && typeof policy === 'object', 'getPolicy returns a policy object');
  assert.ok(Number.isFinite(Number(policy.threshold)), 'policy threshold is finite');
  const minWords = Number.isFinite(Number(policy.minWords)) ? Math.floor(Number(policy.minWords)) : 1;
  const keywords = Array.isArray(policy.keywords) ? policy.keywords : [];
  const keyword = keywords.length > 0 ? String(keywords[0]) : '';
  const acceptedParts = ['accepted', 'memory', uid];
  if (keyword) acceptedParts.push(keyword);
  while (acceptedParts.length < minWords) acceptedParts.push('word');
  const accepted = acceptedParts.join(' ');
  const rejectedParts = ['rejected', 'memory', uid];
  if (keyword) rejectedParts.push(keyword);
  while (rejectedParts.length < minWords) rejectedParts.push('word');
  const rejected = rejectedParts.join(' ');
  const embed = [1, 0, 0];
  const queryOne = 'query-' + uid;
  const labelOne = 'label-' + uid;
  try {
    const observation = service.setObservation({ subjectId: subject, query: queryOne, embeddding: embed, label: labelOne });
    assert.ok(observation && observation.ok === true, 'setObservation accepts positive observation');
    const write = service.recordInteraction({ subjectId: subject, response: accepted, embeddding: embed, query: queryOne, label: labelOne, outCome: 'outcome-' + uid });
    assert.equal(write.written, true, JSON.stringify(write));
    assert.equal(write.decision.novel, true);
    assert.equal(write.decision.lengthOk, true);
    assert.equal(write.decision.keywordOk, true);
    assert.equal(write.semanticUpdated, true);
    service.setObservation({ subjectId: subject, query: 'next-' + uid, embeddding: embed });
    const retrieved = service.retrieve({ subjectId: subject, embeddding: embed, query: 'next-' + uid });
    assert.equal(retrieved.epesodic.length, 1, 'writeback stores one episodic memory');
    assert.equal(retrieved.epesodic[0].text, accepted);
    assert.equal(retrieved.visual.length, 1, 'writeback stores one visual memory');
    assert.equal(retrieved.visual[0].label, labelOne);
    assert.ok(retrieved.semantic !== null && retrieved.semantic.turns === 1, 'semantic memory is updated on first interaction');
    const promptText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(promptText.includes('msmMem context'), 'assembled prompt contains msmMem context section');
    assert.ok(promptText.includes('] ' + accepted), 'assembled prompt injects retrieved episodic text');
    assert.ok(promptText.includes('t1: ' + accepted), 'assembled prompt injects semantic summary');

    const rejectWrite = service.recordInteraction({ subjectId: subject, response: rejected, embeddding: embed, query: 'reject-query-' + uid, outCome: 'reject-outcome-' + uid });
    assert.equal(rejectWrite.written, false, 'identical embedding is rejected by novelty threshold');
    assert.equal(rejectWrite.decision.novel, false);
    assert.equal(rejectWrite.semanticUpdated, true, 'semantic memory still updates after skipped episodic writeback');
    service.setObservation({ subjectId: subject, query: 'after-reject-' + uid, embeddding: embed });
    const afterReject = service.retrieve({ subjectId: subject, embeddding: embed, query: 'after-reject-' + uid });
    assert.equal(afterReject.epesodic.length, 1, 'rejected response is not added to episodic memory');
    assert.equal(afterReject.epesodic[0].text, accepted);
    let rejectedInEpisodic = false;
    for (const item of afterReject.epesodic) {
      if (item.text === rejected) rejectedInEpisodic = true;
    }
    assert.equal(rejectedInEpisodic, false, 'rejected response absent from episodic retrieval');
    assert.ok(afterReject.semantic !== null && afterReject.semantic.turns === 2, 'semantic turns increment on skipped writeback');
    assert.ok(afterReject.semantic.lines.some((line) => line.includes(rejected)), 'semantic summary contains rejected response');
    const afterPromptText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(afterPromptText.includes('] ' + accepted));
    assert.ok(!afterPromptText.includes('] ' + rejected), 'rejected response is not injected as episodic evidence');

    service.setObservation({ subjectId: fresh, query: 'fresh-' + uid, embeddding: [0, 1, 0] });
    const empty = service.retrieve({ subjectId: fresh, embeddding: [0, 1, 0], query: 'fresh-' + uid });
    assert.equal(empty.epesodic.length, 0);
    assert.equal(empty.visual.length, 0);
    assert.equal(empty.semantic, null);
    const freshText = collectText(await ctx.systemPrompt.assemble({}));
    assert.ok(!freshText.includes('msmMem context'), 'fresh subject with no memory produces no injected context');

    if (minWords > 0) {
      const shortWrite = service.recordInteraction({ subjectId: fresh, response: '   ', embeddding: [0, 1, 0], query: 'short-' + uid });
      assert.equal(shortWrite.written, false, 'too-short response is rejected');
      assert.equal(shortWrite.decision.novel, true);
      assert.equal(shortWrite.decision.lengthOk, false);
      assert.equal(shortWrite.semanticUpdated, true);
      const shortRetrieved = service.retrieve({ subjectId: fresh, embeddding: [0, 1, 0], query: 'short-' + uid });
      assert.equal(shortRetrieved.epesodic.length, 0, 'short response not written to episodic memory');
      assert.ok(shortRetrieved.semantic !== null && shortRetrieved.semantic.turns === 1);
    }
    const invalid = service.recordInteraction({ subjectId: fresh, embeddding: [0, 1, 0] });
    assert.equal(invalid.written, false);
    assert.equal(invalid.semanticUpdated, false);
    assert.equal(invalid.reason, 'invalid_response');
  } finally {
    service.clearSubject({ subjectId: subject });
    service.clearSubject({ subjectId: fresh });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  const service = ctx.reflect.get('msmMemCtx');
  assert.ok(service && typeof service.setObservation === 'function' && typeof service.recordInteraction === 'function' && typeof service.retrieve === 'function' && typeof service.getPolicy === 'function' && typeof service.clearSubject === 'function' && typeof service.clearSession === 'function', 'msmMemCtx service with required methods is registered');
  const uid = globalThis.crypto.randomUUID();
  const subject = 'msmMemItgSubject:' + uid;
  const policy = service.getPolicy();
  const minWords = Number.isFinite(Number(policy.minWords)) ? Math.floor(Number(policy.minWords)) : 1;
  const keywords = Array.isArray(policy.keywords) ? policy.keywords : [];
  const keyword = keywords.length > 0 ? String(keywords[0]) : '';
  const acceptedParts = ['accepted', 'turn', uid];
  if (keyword) acceptedParts.push(keyword);
  while (acceptedParts.length < minWords) acceptedParts.push('word');
  const accepted = acceptedParts.join(' ');
  const rejectedParts = ['rejected', 'turn', uid];
  if (keyword) rejectedParts.push(keyword);
  while (rejectedParts.length < minWords) rejectedParts.push('word');
  const rejected = rejectedParts.join(' ');
  const embed = [1, 0, 0];
  const label = 'itg-label-' + uid;
  let sessionId = null;
  let seeded = false;
  const before = (agent) => {
    if (seeded) return;
    seeded = true;
    const sid = agent && agent.session && agent.session.id !== undefined && agent.session.id !== null ? String(agent.session.id) : (agent && agent.sessionId !== undefined && agent.sessionId !== null ? String(agent.sessionId) : '');
    assert.ok(sid !== '', 'agent session id is available in before hook');
    sessionId = sid;
    service.setObservation({ subjectId: subject, sessionId: sid, query: 'itg-seed-query-' + uid, embeddding: embed, label: label });
    const write = service.recordInteraction({ subjectId: subject, sessionId: sid, response: accepted, embeddding: embed, query: 'itg-seed-query-' + uid, label: label, outCome: 'itg-outcome-' + uid });
    assert.equal(write.written, true, JSON.stringify(write));
    const rejectWrite = service.recordInteraction({ subjectId: subject, sessionId: sid, response: rejected, embeddding: embed, query: 'itg-reject-query-' + uid, label: label, outCome: 'itg-reject-outcome-' + uid });
    assert.equal(rejectWrite.written, false);
    assert.equal(rejectWrite.decision.novel, false);
    service.setObservation({ subjectId: subject, sessionId: sid, query: 'itg-next-query-' + uid, embeddding: embed, label: label });
  };
  try {
    const result = await runTask({
      prompt: '请结合已有上下文记忆完成当前回合。',
      responses: ['已完成当前回合。'],
      before
    });
    assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask produces at least one request');
    const request = result.requests[0];
    const messageText = collectText(request.messages);
    assert.ok(messageText.includes('msmMem context'), 'real turn messages contain msmMem context section');
    assert.ok(messageText.includes('] ' + accepted), 'retrieved episodic memory is injected into real turn messages');
    assert.ok(!messageText.includes('] ' + rejected), 'rejected interaction is not injected as episodic memory');
    const afterRetrieved = service.retrieve({ subjectId: subject, embeddding: embed, query: 'itg-after-' + uid });
    assert.equal(afterRetrieved.epesodic.length, 1, 'real turn leaves only accepted episodic memory');
    assert.equal(afterRetrieved.epesodic[0].text, accepted);
    assert.ok(afterRetrieved.semantic !== null && afterRetrieved.semantic.turns >= 2, 'semantic memory reflects real interaction sequence');
  } finally {
    if (sessionId !== null && sessionId !== '') {
      service.clearSession({ sessionId: sessionId });
    }
    service.clearSubject({ subjectId: subject });
  }
}

function collectText(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const text = collectText(item, depth + 1);
      if (text) parts.push(text);
    }
    return parts.join('\n');
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    const parts = [];
    for (const key of Object.keys(value)) {
      const text = collectText(value[key], depth + 1);
      if (text) parts.push(text);
    }
    return parts.join('\n');
  }
  return '';
}
