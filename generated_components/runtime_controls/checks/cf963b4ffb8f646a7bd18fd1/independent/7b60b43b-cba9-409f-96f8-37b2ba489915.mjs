function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function asText(value) {
  return JSON.stringify(value);
}

function assignRecord(id, action, deadLine, owner, testLocation, fallbackContactRoute, timestamp) {
  return {
    kind: 'obligation-assigned',
    id,
    action,
    deadline: deadLine,
    owner,
    testLocation,
    fallbackContactRoute,
    timestamp
  };
}

function evidenceRecord(id, timestamp, flags) {
  return {
    kind: 'evidence-result',
    id,
    timestamp,
    patientMatched: flags.patientMatched === true,
    targetMatched: flags.targetMatched === true,
    documentedReview: flags.documentedReview === true,
    followUpCompletedOrAssigned: flags.followUpCompletedOrAssigned === true,
    stale: flags.stale === true,
    conflicting: flags.conflicting === true
  };
}

function collectAgentSessionKeys(agent) {
  const keys = [];
  function add(value) {
    if (nonEmptyString(value) && keys.indexOf(value) === -1) keys.push(value);
  }
  add('__default__');
  if (typeof agent === 'string') {
    add(agent);
  } else if (agent && typeof agent === 'object') {
    add(agent.sessionId);
    add(agent.session_id);
    add(agent.id);
    add(agent.key);
    if (agent.session && typeof agent.session === 'object') {
      add(agent.session.id);
      add(agent.session.sessionId);
      add(agent.session.session_id);
      add(agent.session.key);
    }
  }
  return keys;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const service = ctx.reflect.get('medContextMemory');
    assert.ok(service && typeof service === 'object', 'medContextMemory service must be registered');
    assert.ok(typeof service.record === 'function', 'medContextMemory.record must be a function');
    assert.ok(typeof service.project === 'function', 'medContextMemory.project must be a function');
    assert.ok(typeof service.reset === 'function', 'medContextMemory.reset must be a function');

    const suffix = globalThis.crypto.randomUUID();
    const activeId = 'ob-active-' + suffix;
    const activeAction = 'reschedule-INR-' + suffix;
    const activeDeadLine = '2026-12-31T12:00:00Z';
    const activeOwner = 'clinical-owner-' + suffix;
    const activeLocation = 'test-location-' + suffix;
    const activeFallback = 'fallback-route-' + suffix;
    const assignedAt = '2026-12-20T10:00:00Z';
    const adminAt = '2026-12-20T10:05:00Z';
    const mismatchAt = '2026-12-20T10:10:00Z';
    const verifiedAt = '2026-12-20T10:20:00Z';

    const baseEvidence = {
      patientMatched: true,
      targetMatched: true,
      documentedReview: true,
      followUpCompletedOrAssigned: true,
      stale: false,
      conflicting: false
    };

    let otherSessionKey = null;

    try {
      const baseline = asText(await ctx.systemPrompt.assemble({}));
      assert.equal(baseline.includes(activeId), false, 'baseline must not contain a new obligation id');

      let result = service.record(assignRecord(
        activeId,
        activeAction,
        activeDeadLine,
        activeOwner,
        activeLocation,
        activeFallback,
        assignedAt
      ));
      assert.equal(result.ok, true, result.error || 'obligation assignment must succeed');

      let contextText = asText(await ctx.systemPrompt.assemble({}));
      for (const expected of [
        activeId,
        activeAction,
        activeDeadLine,
        activeOwner,
        activeLocation,
        activeFallback
      ]) {
        assert.ok(contextText.includes(expected), 'assembled context must include ' + expected);
      }

      result = service.record({
        kind: 'admin-closure',
        id: activeId,
        timestamp: adminAt
      });
      assert.equal(result.ok, true, result.error || 'admin closure record must succeed');

      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(activeId), 'admin closure must not remove an unverified obligation');
      assert.ok(contextText.includes('adminClosed=yes'), 'admin closure must remain distinct from clinical fulfillment');

      result = service.record(evidenceRecord(activeId, mismatchAt, {
        patientMatched: true,
        targetMatched: false,
        documentedReview: true,
        followUpCompletedOrAssigned: false,
        stale: false,
        conflicting: false
      }));
      assert.equal(result.ok, true, result.error || 'mismatched evidence record must be stored');

      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(activeId), 'mismatched completion evidence must not close the obligation');
      assert.ok(contextText.includes(mismatchAt), 'latest evidence timestamp must be retained');

      const blockedVariants = [
        { label: 'stale', flags: { stale: true } },
        { label: 'conflicting', flags: { conflicting: true } },
        { label: 'patient-mismatch', flags: { patientMatched: false } },
        { label: 'target-mismatch', flags: { targetMatched: false } },
        { label: 'review-missing', flags: { documentedReview: false } },
        { label: 'followup-missing', flags: { followUpCompletedOrAssigned: false } }
      ];

      for (const variant of blockedVariants) {
        const blockedId = 'ob-blocked-' + variant.label + '-' + suffix;
        result = service.record(assignRecord(
          blockedId,
          'blocked-action-' + variant.label + '-' + suffix,
          '2026-12-30T12:00:00Z',
          'blocked-owner-' + variant.label + '-' + suffix,
          'blocked-location-' + suffix,
          'blocked-fallback-' + suffix,
          assignedAt
        ));
        assert.equal(result.ok, true, result.error || 'blocked assignment must succeed');

        result = service.record({
          kind: 'admin-closure',
          id: blockedId,
          timestamp: adminAt
        });
        assert.equal(result.ok, true, result.error || 'blocked admin closure must succeed');

        result = service.record(evidenceRecord(blockedId, mismatchAt, {
          ...baseEvidence,
          ...variant.flags
        }));
        assert.equal(result.ok, true, result.error || 'blocked evidence record must be stored');

        contextText = asText(await ctx.systemPrompt.assemble({}));
        assert.ok(contextText.includes(blockedId), 'blocked evidence must keep obligation active: ' + variant.label);
      }

      const transferId = 'ob-transfer-' + suffix;
      const originalOwner = 'owner-original-' + suffix;
      const receivingOwner = 'owner-receiver-' + suffix;
      result = service.record(assignRecord(
        transferId,
        'transfer-action-' + suffix,
        '2026-12-29T12:00:00Z',
        originalOwner,
        'transfer-location-' + suffix,
        'transfer-fallback-' + suffix,
        '2026-12-20T11:00:00Z'
      ));
      assert.equal(result.ok, true, result.error || 'transfer obligation assignment must succeed');

      result = service.record({
        kind: 'owner-transfer',
        id: transferId,
        newOwner: receivingOwner,
        accepted: false,
        timestamp: '2026-12-20T11:05:00Z'
      });
      assert.equal(result.ok, true, result.error || 'unaccepted transfer must be recorded');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(transferId), 'unaccepted transfer must not close the obligation');
      assert.ok(contextText.includes(originalOwner), 'unaccepted transfer must retain the original owner');

      result = service.record({
        kind: 'owner-transfer',
        id: transferId,
        newOwner: receivingOwner,
        accepted: true,
        timestamp: '2026-12-20T11:10:00Z'
      });
      assert.equal(result.ok, true, result.error || 'accepted transfer must be recorded');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(transferId), 'accepted transfer must not close the obligation');
      assert.ok(contextText.includes(receivingOwner), 'accepted transfer must move accountability to receiving owner');

      const cancelId = 'ob-cancel-' + suffix;
      result = service.record(assignRecord(
        cancelId,
        'cancel-action-' + suffix,
        '2026-12-28T12:00:00Z',
        'cancel-owner-' + suffix,
        'cancel-location-' + suffix,
        'cancel-fallback-' + suffix,
        '2026-12-20T12:00:00Z'
      ));
      assert.equal(result.ok, true, result.error || 'cancel obligation assignment must succeed');
      result = service.record({
        kind: 'admin-closure',
        id: cancelId,
        timestamp: '2026-12-20T12:05:00Z'
      });
      assert.equal(result.ok, true, result.error || 'cancel obligation admin closure must succeed');

      result = service.record({
        kind: 'authorized-cancel',
        id: cancelId,
        authorized: false,
        rationale: 'attempt without authorization ' + suffix,
        timestamp: '2026-12-20T12:10:00Z'
      });
      assert.equal(result.ok, false, 'cancellation without authorization must be rejected');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(cancelId), 'cancellation without authorization must not remove the obligation');

      result = service.record({
        kind: 'authorized-cancel',
        id: cancelId,
        authorized: true,
        rationale: '   ',
        timestamp: '2026-12-20T12:11:00Z'
      });
      assert.equal(result.ok, false, 'authorized cancellation without recorded rationale must be rejected');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.ok(contextText.includes(cancelId), 'cancellation without rationale must not remove the obligation');

      result = service.record({
        kind: 'authorized-cancel',
        id: cancelId,
        authorized: true,
        rationale: 'reviewed and authorized by clinician ' + suffix,
        timestamp: '2026-12-20T12:12:00Z'
      });
      assert.equal(result.ok, true, result.error || 'authorized cancellation with rationale must succeed');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.equal(contextText.includes(cancelId), false, 'authorized cancellation must remove the obligation');

      const invalidId = 'ob-invalid-' + suffix;
      result = service.record({
        kind: 'obligation-assigned',
        id: invalidId,
        action: 'missing required fields',
        deadline: '',
        owner: ''
      });
      assert.equal(result.ok, false, 'assignment with missing required fields must be rejected');
      result = service.record({
        kind: 'admin-closure',
        id: 'unknown-' + suffix,
        timestamp: adminAt
      });
      assert.equal(result.ok, false, 'closure of an unknown obligation must be rejected');
      result = service.record({
        kind: 'evidence-result',
        id: activeId,
        patientMatched: true,
        targetMatched: true,
        documentedReview: true,
        followUpCompletedOrAssigned: true,
        stale: false,
        conflicting: false
      });
      assert.equal(result.ok, false, 'evidence without timestamp must be rejected');

      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.equal(contextText.includes(invalidId), false, 'rejected invalid assignment must not enter context');

      result = service.record(evidenceRecord(activeId, verifiedAt, baseEvidence));
      assert.equal(result.ok, true, result.error || 'verified completion evidence must succeed');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.equal(contextText.includes(activeId), false, 'verified fulfillment must remove the obligation from active context');
      assert.equal(contextText.includes('adminClosed=yes') && contextText.includes(activeId), false, 'active context must not keep verified obligation');

      otherSessionKey = 'other-session-' + suffix;
      const otherId = 'ob-other-' + suffix;
      result = service.record(assignRecord(
        otherId,
        'other-action-' + suffix,
        '2026-12-27T12:00:00Z',
        'other-owner-' + suffix,
        'other-location-' + suffix,
        'other-fallback-' + suffix,
        assignedAt
      ), otherSessionKey);
      assert.equal(result.ok, true, result.error || 'other-session assignment must succeed');
      assert.ok(service.project(otherSessionKey).includes(otherId), 'other-session obligation must be stored in its own ledger');
      contextText = asText(await ctx.systemPrompt.assemble({}));
      assert.equal(contextText.includes(otherId), false, 'another session obligation must not leak into default context');
    } finally {
      service.reset();
      if (nonEmptyString(otherSessionKey)) service.reset(otherSessionKey);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    const service = ctx.reflect.get('medContextMemory');
    assert.ok(service && typeof service === 'object', 'medContextMemory service must be registered');
    assert.ok(typeof service.record === 'function', 'medContextMemory.record must be a function');
    assert.ok(typeof service.reset === 'function', 'medContextMemory.reset must be a function');

    const suffix = globalThis.crypto.randomUUID();
    const activeId = 'ob-int-active-' + suffix;
    const verifiedId = 'ob-int-verified-' + suffix;
    const canceledId = 'ob-int-canceled-' + suffix;
    const staleId = 'ob-int-stale-' + suffix;

    const activeAction = 'int-reschedule-' + suffix;
    const activeDeadLine = '2026-12-31T12:00:00Z';
    const activeOwner = 'int-owner-' + suffix;
    const activeLocation = 'int-location-' + suffix;
    const activeFallback = 'int-fallback-' + suffix;
    const adminAt = '2026-12-20T13:00:00Z';
    const mismatchAt = '2026-12-20T13:05:00Z';
    const verifiedAt = '2026-12-20T13:10:00Z';
    const staleAt = '2026-12-20T13:15:00Z';
    const cancelAt = '2026-12-20T13:20:00Z';

    const records = [
      assignRecord(activeId, activeAction, activeDeadLine, activeOwner, activeLocation, activeFallback, '2026-12-20T12:50:00Z'),
      { kind: 'admin-closure', id: activeId, timestamp: adminAt },
      evidenceRecord(activeId, mismatchAt, {
        patientMatched: true,
        targetMatched: false,
        documentedReview: true,
        followUpCompletedOrAssigned: false,
        stale: false,
        conflicting: false
      }),
      assignRecord(verifiedId, 'int-verified-action-' + suffix, '2026-12-30T12:00:00Z', 'int-verified-owner-' + suffix, 'int-verified-location-' + suffix, 'int-verified-fallback-' + suffix, '2026-12-20T12:51:00Z'),
      { kind: 'admin-closure', id: verifiedId, timestamp: adminAt },
      evidenceRecord(verifiedId, verifiedAt, {
        patientMatched: true,
        targetMatched: true,
        documentedReview: true,
        followUpCompletedOrAssigned: true,
        stale: false,
        conflicting: false
      }),
      assignRecord(canceledId, 'int-canceled-action-' + suffix, '2026-12-29T12:00:00Z', 'int-canceled-owner-' + suffix, 'int-canceled-location-' + suffix, 'int-canceled-fallback-' + suffix, '2026-12-20T12:52:00Z'),
      { kind: 'authorized-cancel', id: canceledId, authorized: true, rationale: 'clinician authorized cancellation ' + suffix, timestamp: cancelAt },
      assignRecord(staleId, 'int-stale-action-' + suffix, '2026-12-28T12:00:00Z', 'int-stale-owner-' + suffix, 'int-stale-location-' + suffix, 'int-stale-fallback-' + suffix, '2026-12-20T12:53:00Z'),
      evidenceRecord(staleId, staleAt, {
        patientMatched: true,
        targetMatched: true,
        documentedReview: true,
        followUpCompletedOrAssigned: true,
        stale: true,
        conflicting: false
      })
    ];

    const seededKeys = new Set();
    const seedErrors = [];

    function seedFor(keys) {
      for (const key of keys) {
        if (seededKeys.has(key)) continue;
        seededKeys.add(key);
        for (const record of records) {
          const result = service.record(record, key);
          if (!result || result.ok !== true) {
            seedErrors.push(key + ':' + record.kind + ':' + (result && result.error ? result.error : 'failed'));
          }
        }
      }
    }

    try {
      seedFor(['__default__']);
      const result = await runTask({
        prompt: '请核对当前义务并简短确认。',
        responses: ['已完成简短确认。'],
        before(agent) {
          seedFor(collectAgentSessionKeys(agent));
        }
      });

      assert.equal(seedErrors.length, 0, seedErrors.join('; '));
      assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
      assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');

      const firstRequest = result.requests[0];
      const messagesText = JSON.stringify(firstRequest && firstRequest.messages ? firstRequest.messages : firstRequest);

      assert.ok(messagesText.includes(activeId), 'admin-closed unverified obligation must be injected into the real agent request');
      assert.ok(messagesText.includes(activeDeadLine), 'deadline must be injected into the real agent request');
      assert.ok(messagesText.includes(activeOwner), 'owner must be injected into the real agent request');
      assert.ok(messagesText.includes(activeLocation), 'test location must be injected into the real agent request');
      assert.ok(messagesText.includes(activeFallback), 'fallback contact route must be injected into the real agent request');
      assert.ok(messagesText.includes('adminClosed=yes'), 'admin closure should remain distinguishable in the injected context');
      assert.ok(messagesText.includes(staleId), 'stale evidence must not remove the obligation from the real agent request');
      assert.equal(messagesText.includes(verifiedId), false, 'verified obligation must not be injected into the real agent request');
      assert.equal(messagesText.includes(canceledId), false, 'authorized cancellation must remove the obligation from the real agent request');
    } finally {
      for (const key of seededKeys) {
        service.reset(key);
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
