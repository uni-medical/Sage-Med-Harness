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

async function callGateTool(ctx, assert, agent, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'skipEmptySnapshotGate',
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal,
    ...(agent ? { agent } : {})
  });
  const hit = batch.results.find((entry) => entry.callId === callId);
  assert.ok(hit, 'tool batch must contain the requested call');
  return hit.result;
}

function containsUserPrompt(node, targetText, seen = new Set()) {
  if (!node || typeof node !== 'object') return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) if (containsUserPrompt(item, targetText, seen)) return true;
    return false;
  }
  if (node.role === 'user') {
    if (typeof node.content === 'string' && node.content.includes(targetText)) return true;
    if (Array.isArray(node.content)) {
      for (const part of node.content) {
        if (part && typeof part.text === 'string' && part.text.includes(targetText)) return true;
      }
    }
  }
  for (const key of Object.keys(node)) {
    if (containsUserPrompt(node[key], targetText, seen)) return true;
  }
  return false;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === 'skipEmptySnapshotGate'),
    'skipEmptySnapshotGate must be registered'
  );

  const service = ctx.reflect.get('skipEmptySnapshotGateService');
  assert.ok(service, 'skipEmptySnapshotGateService must be provided');
  assert.equal(typeof service.getDecision, 'function');
  assert.equal(typeof service.getSkipMarker, 'function');
  assert.equal(typeof service.clearSession, 'function');

  const suffix = globalThis.crypto.randomUUID();
  const sessionIdA = 'synthetic-session-a-' + suffix;
  const sessionIdB = 'synthetic-session-b-' + suffix;
  const episodeSkip = 'synthetic-episode-skip-' + suffix;
  const episodeOff = 'synthetic-episode-off-' + suffix;
  const episodeNonEmpty = 'synthetic-episode-nonempty-' + suffix;
  const episodeNonEmptyOff = 'synthetic-episode-nonempty-off-' + suffix;
  const episodeMissingSwitch = 'synthetic-episode-missing-switch-' + suffix;
  const episodeInvalidSnapshot = 'synthetic-episode-invalid-snapshot-' + suffix;
  const episodeAbsent = 'synthetic-episode-absent-' + suffix;
  const episodeNoSession = 'synthetic-episode-no-session-' + suffix;

  let handleA = null;
  let handleB = null;

  try {
    handleA = await ctx.agents.create({ sessionId: sessionIdA });
    handleB = await ctx.agents.create({ sessionId: sessionIdB });
    assert.ok(handleA && handleA.agent, 'session A agent must be created');
    assert.ok(handleB && handleB.agent, 'session B agent must be created');

    // Paper: "Empty snapshots are skipped." Explicit empty=true + skipEnabled=true => skip with no downstream dispatch.
    const skipItem = await callGateTool(ctx, assert, handleA.agent, {
      episodeId: episodeSkip,
      snapshot: { empty: true },
      skipEnabled: true,
      nextStagePrompt: 'synthetic-downstream-planning-' + episodeSkip
    });
    assert.equal(skipItem.isError, false, skipItem.error?.message);
    const skipValue = skipItem.value;
    assert.equal(skipValue.applied, true);
    assert.equal(skipValue.action, 'skip');
    assert.equal(skipValue.skipped, true);
    assert.equal(skipValue.dispatched, false);
    assert.equal(skipValue.recordWritten, true);
    assert.equal(skipValue.episodeId, episodeSkip);

    const skipMarker = service.getSkipMarker(sessionIdA, episodeSkip);
    assert.ok(skipMarker, 'skip marker must be stored for the session and episode');
    assert.equal(skipMarker.episodeId, episodeSkip);
    assert.equal(skipMarker.action, 'skip');
    assert.equal(skipMarker.skipped, true);
    assert.equal(skipMarker.snapshotEmpty, true);
    assert.equal(skipMarker.skipEnabled, true);
    assert.equal(skipMarker.reason, 'empty-snapshot');

    const skipDecision = service.getDecision(sessionIdA, episodeSkip);
    assert.ok(skipDecision, 'skip decision must be stored');
    assert.equal(skipDecision.action, 'skip');
    assert.equal(skipDecision.skipped, true);

    const history = await ctx.sessionQuery.readSession(sessionIdA);
    const historyText = JSON.stringify(history) ?? '';
    assert.ok(
      historyText.includes('plugin:skip-empty-snapshot/skip'),
      'skip marker record must be appended to the real session history'
    );
    assert.ok(
      historyText.includes(episodeSkip),
      'skip marker record must carry the abstract episode id'
    );
    assert.equal(
      containsUserPrompt(history, 'synthetic-downstream-planning-' + episodeSkip),
      false,
      'skip must not enqueue the downstream prompt in the real session'
    );
    assert.equal(service.getSkipMarker(sessionIdB, episodeSkip), null);

    // Paper: non-skip setting must allow the episode through; explicit skipEnabled=false cannot fabricate a skip.
    const offItem = await callGateTool(ctx, assert, handleA.agent, {
      episodeId: episodeOff,
      snapshot: { empty: true },
      skipEnabled: false,
      nextStagePrompt: 'synthetic-downstream-planning-' + episodeOff
    });
    assert.equal(offItem.isError, false, offItem.error?.message);
    const offValue = offItem.value;
    assert.equal(offValue.applied, true);
    assert.equal(offValue.action, 'continue');
    assert.equal(offValue.skipped, false);
    assert.equal(offValue.dispatched, true);
    assert.equal(offValue.reason, 'skip-disabled');
    assert.equal(service.getSkipMarker(sessionIdA, episodeOff), null);

    const offDecision = service.getDecision(sessionIdA, episodeOff);
    assert.ok(offDecision, 'continue decision must be stored');
    assert.equal(offDecision.action, 'continue');
    assert.equal(offDecision.skipped, false);
    assert.equal(offDecision.snapshotEmpty, true);
    assert.equal(offDecision.skipEnabled, false);
    assert.equal(offDecision.reason, 'skip-disabled');
    const offHistory = await ctx.sessionQuery.readSession(sessionIdA);
    assert.equal(
      containsUserPrompt(offHistory, 'synthetic-downstream-planning-' + episodeOff),
      true,
      'skip-disabled control must enqueue the downstream prompt in the real session'
    );

    // Paper: non-empty snapshot is not skipped regardless of the skip switch.
    const nonEmptyItem = await callGateTool(ctx, assert, handleB.agent, {
      episodeId: episodeNonEmpty,
      snapshot: { empty: false },
      skipEnabled: true,
      nextStagePrompt: 'synthetic-downstream-planning-' + episodeNonEmpty
    });
    assert.equal(nonEmptyItem.isError, false, nonEmptyItem.error?.message);
    const nonEmptyValue = nonEmptyItem.value;
    assert.equal(nonEmptyValue.applied, true);
    assert.equal(nonEmptyValue.action, 'continue');
    assert.equal(nonEmptyValue.skipped, false);
    assert.equal(nonEmptyValue.dispatched, true);
    const nonEmptyHistory = await ctx.sessionQuery.readSession(sessionIdB);
    assert.equal(
      containsUserPrompt(nonEmptyHistory, 'synthetic-downstream-planning-' + episodeNonEmpty),
      true,
      'non-empty control must enqueue the downstream prompt in the real session'
    );
    assert.equal(nonEmptyValue.reason, 'non-empty-snapshot');
    assert.equal(service.getSkipMarker(sessionIdB, episodeNonEmpty), null);

    const nonEmptyDecision = service.getDecision(sessionIdB, episodeNonEmpty);
    assert.ok(nonEmptyDecision, 'non-empty continue decision must be stored');
    assert.equal(nonEmptyDecision.action, 'continue');
    assert.equal(nonEmptyDecision.skipped, false);
    assert.equal(nonEmptyDecision.snapshotEmpty, false);
    assert.equal(nonEmptyDecision.skipEnabled, true);
    assert.equal(nonEmptyDecision.reason, 'non-empty-snapshot');

    const nonEmptyOffItem = await callGateTool(ctx, assert, handleB.agent, {
      episodeId: episodeNonEmptyOff,
      snapshot: { empty: false },
      skipEnabled: false
    });
    assert.equal(nonEmptyOffItem.isError, false, nonEmptyOffItem.error?.message);
    const nonEmptyOffValue = nonEmptyOffItem.value;
    assert.equal(nonEmptyOffValue.applied, true);
    assert.equal(nonEmptyOffValue.action, 'continue');
    assert.equal(nonEmptyOffValue.skipped, false);
    assert.equal(nonEmptyOffValue.reason, 'non-empty-snapshot');
    assert.equal(service.getSkipMarker(sessionIdB, episodeNonEmptyOff), null);

    const nonEmptyOffDecision = service.getDecision(sessionIdB, episodeNonEmptyOff);
    assert.ok(nonEmptyOffDecision, 'non-empty disabled decision must be stored');
    assert.equal(nonEmptyOffDecision.action, 'continue');
    assert.equal(nonEmptyOffDecision.skipped, false);
    assert.equal(nonEmptyOffDecision.snapshotEmpty, false);
    assert.equal(nonEmptyOffDecision.skipEnabled, false);
    assert.equal(nonEmptyOffDecision.reason, 'non-empty-snapshot');

    // State is isolated by sessionId.
    assert.equal(service.getDecision(sessionIdB, episodeSkip), null);
    assert.equal(service.getSkipMarker(sessionIdB, episodeSkip), null);
    assert.equal(service.getDecision(sessionIdA, episodeNonEmpty), null);
    assert.equal(service.getSkipMarker(sessionIdA, episodeNonEmpty), null);

    // Missing skip switch must not continue with a fabricated default.
    const missingItem = await callGateTool(ctx, assert, handleA.agent, {
      episodeId: episodeMissingSwitch,
      snapshot: { empty: true }
    });
    assert.equal(missingItem.isError, true);
    assert.equal(service.getDecision(sessionIdA, episodeMissingSwitch), null);
    assert.equal(service.getSkipMarker(sessionIdA, episodeMissingSwitch), null);

    // Only the explicit boolean empty flag is accepted; malformed flags are rejected.
    const invalidItem = await callGateTool(ctx, assert, handleA.agent, {
      episodeId: episodeInvalidSnapshot,
      snapshot: { empty: 'yes' },
      skipEnabled: true
    });
    assert.equal(invalidItem.isError, true);
    assert.equal(service.getDecision(sessionIdA, episodeInvalidSnapshot), null);
    assert.equal(service.getSkipMarker(sessionIdA, episodeInvalidSnapshot), null);

    // Event not reached / no session: no skip state may appear.
    assert.equal(service.getDecision(sessionIdA, episodeAbsent), null);
    assert.equal(service.getSkipMarker(sessionIdA, episodeAbsent), null);
    const noSessionItem = await callGateTool(ctx, assert, null, {
      episodeId: episodeNoSession,
      snapshot: { empty: true },
      skipEnabled: true
    });
    assert.equal(noSessionItem.isError, false, noSessionItem.error?.message);
    const noSessionValue = noSessionItem.value;
    assert.equal(noSessionValue.applied, false);
    assert.equal(noSessionValue.action, 'blocked');
    assert.equal(noSessionValue.skipped, false);
    assert.equal(noSessionValue.dispatched, false);

    // Session-scoped cleanup must remove only the targeted session.
    assert.ok(service.getDecision(sessionIdA, episodeSkip), 'session A skip state must exist before clearSession');
    assert.ok(service.getSkipMarker(sessionIdA, episodeSkip), 'session A skip marker must exist before clearSession');
    assert.ok(service.getDecision(sessionIdB, episodeNonEmpty), 'session B state must exist before clearing session A');
    service.clearSession(sessionIdA);
    assert.equal(service.getDecision(sessionIdA, episodeSkip), null);
    assert.equal(service.getSkipMarker(sessionIdA, episodeSkip), null);
    assert.equal(service.getDecision(sessionIdA, episodeOff), null);
    assert.ok(
      service.getDecision(sessionIdB, episodeNonEmpty),
      'clearing session A must not clear session B state'
    );
  } finally {
    if (service && typeof service.clearSession === 'function') {
      service.clearSession(sessionIdA);
      service.clearSession(sessionIdB);
    }
    if (handleA && typeof handleA.dispose === 'function') {
      await handleA.dispose();
    }
    if (handleB && typeof handleB.dispose === 'function') {
      await handleB.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const episodeId = 'synthetic-integration-episode-' + globalThis.crypto.randomUUID();
  const result = await runTask({
    prompt: 'Run the synthetic empty snapshot gate for episode ' + episodeId + ' and report the decision.',
    responses: [
      {
        tool: 'skipEmptySnapshotGate',
        arguments: {
          episodeId,
          snapshot: { empty: true },
          skipEnabled: true,
          nextStagePrompt: 'synthetic-integration-downstream-' + episodeId
        }
      },
      'Synthetic empty snapshot gate processed.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
  assert.ok(result.requests.length >= 2, 'registered tool turn must produce at least two requests');
  assert.ok(Array.isArray(result.events), 'runTask must return an events array');

  const call = result.events.find(
    (event) => event.type === 'tool/call' && event.data.name === 'skipEmptySnapshotGate'
  );
  assert.ok(call && call.data && call.data.callId, 'tool/call must expose the gate callId');

  const resultEvent = result.events.find(
    (event) => event.type === 'tool/result' &&
      event.data &&
      event.data.message &&
      event.data.message.toolCallId === call.data.callId
  );
  const message = resultEvent && resultEvent.data && resultEvent.data.message;
  assert.ok(message, 'tool/result message must correlate by toolCallId');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool result must be an object');
  // Paper: empty snapshots are skipped; gate must record/block rather than dispatch downstream.
  assert.equal(payload.applied, true);
  assert.equal(payload.action, 'skip');
  assert.equal(payload.skipped, true);
  assert.equal(payload.dispatched, false);
  assert.equal(payload.recordWritten, true);
  assert.equal(payload.episodeId, episodeId);
  assert.equal(
    containsUserPrompt(result.events, 'synthetic-integration-downstream-' + episodeId),
    false,
    'skipped episode must not enqueue the downstream prompt'
  );
}
