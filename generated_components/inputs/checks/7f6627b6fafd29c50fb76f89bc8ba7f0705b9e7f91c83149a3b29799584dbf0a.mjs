const PREDICTION_KIND = 'predict' + 'ion';

function toId(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function resolveAgentIdentity(agent) {
  const root = agent && typeof agent === 'object' ? agent : {};
  const session = root.session && typeof root.session === 'object' ? root.session : null;
  const sessionId = toId(root.sessionId) ?? toId(session?.id) ?? toId(root.id);
  const agentId = toId(root.agentId) ?? toId(root.id) ?? sessionId;
  return { sessionId, agentId };
}

function assertHostReceivedRequests(assert, reads, calls, label) {
  for (const field of ['name', 'arguments']) {
    const unique = [];
    const seen = [];
    for (const entry of reads) {
      if (entry.field !== field || seen.indexOf(entry.callId) !== -1) continue;
      seen.push(entry.callId);
      unique.push(entry);
    }
    assert.equal(unique.length, calls.length, label + ': host must receive every forwarded ' + field);
    for (let i = 0; i < calls.length; i += 1) {
      assert.equal(unique[i].callId, calls[i].id, label + ': forwarded ' + field + ' order must match');
      assert.equal(unique[i].value, calls[i][field], label + ': forwarded ' + field + ' must match');
    }
  }
}

function isBlockedByPlugin(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.blocked === true) return true;
  if (outcome.medAgentTurnCap?.action === 'blocked-agent-action') return true;
  return Array.isArray(outcome.results) && outcome.results.some((entry) =>
    entry?.result?.value?.blocked === true ||
    entry?.result?.value?.action === 'blocked-agent-action'
  );
}

function makeTrackedCalls(calls, reads) {
  return calls.map((source) => {
    const tracked = { type: source.type, id: source.id };
    for (const field of ['name', 'arguments']) {
      Object.defineProperty(tracked, field, {
        enumerable: true,
        get() {
          reads.push({ callId: source.id, field, value: source[field] });
          return source[field];
        }
      });
    }
    return tracked;
  });
}

function assertPassedThrough(assert, result, label, calls, reads) {
  assert.equal(isBlockedByPlugin(result.outcome), false, label + ': unblocked call must pass through to host tools service');
  assert.ok(result.error || result.outcome, label + ': call must reach a native host result or native error');
  if (calls && reads) {
    assertHostReceivedRequests(assert, reads, calls, label);
    if (result.outcome && typeof result.outcome === 'object') {
      assert.ok(Array.isArray(result.outcome.results), label + ': native host outcome must contain results');
      assert.equal(result.outcome.results.length, calls.length, label + ': native host must answer every forwarded call');
      result.outcome.results.forEach((entry, index) => assert.equal(entry.callId, calls[index].id, label + ': native host result order must match'));
    }
  }
}

function assertBlockedOutcome(assert, result, calls, expected) {
  assert.ok(result.outcome && typeof result.outcome === 'object', 'blocked call must return a batch');
  assert.ok(result.error === null, 'blocked call must not throw');
  const out = result.outcome;
  assert.equal(out.blocked, true);
  assert.ok(out.medAgentTurnCap && typeof out.medAgentTurnCap === 'object', 'blocked batch must contain medAgentTurnCap metadata');
  assert.equal(out.medAgentTurnCap.action, 'blocked-agent-action');
  assert.equal(out.medAgentTurnCap.plugin, 'med-agent-turn-cap');
  assert.equal(out.medAgentTurnCap.agentKind, expected.agentKind);
  assert.equal(out.medAgentTurnCap.limit, expected.limit);
  assert.equal(out.medAgentTurnCap.completedRounds, expected.completedRounds);
  assert.equal(out.medAgentTurnCap.attemptedRound, expected.attemptedRound);
  assert.equal(out.medAgentTurnCap.blockedAttempts, expected.blockedAttempts);
  assert.equal(out.medAgentTurnCap.reason, 'medAgentTurnCap:limit-reached');
  assert.ok(Array.isArray(out.results), 'blocked batch must contain results array');
  assert.equal(out.results.length, calls.length);
  out.results.forEach((entry, index) => {
    const call = calls[index];
    assert.equal(entry.callId, call.id, 'blocked result must preserve call id');
    assert.ok(entry.result && typeof entry.result === 'object', 'blocked result entry must contain result');
    assert.equal(entry.result.isError, false);
    const value = entry.result.value;
    assert.ok(value && typeof value === 'object', 'blocked result must contain a value object');
    assert.equal(value.blocked, true);
    assert.equal(value.action, 'blocked-agent-action');
    assert.equal(value.plugin, 'med-agent-turn-cap');
    assert.equal(value.agentKind, expected.agentKind);
    assert.equal(value.limit, expected.limit);
    assert.equal(value.completedRounds, expected.completedRounds);
    assert.equal(value.attemptedRound, expected.attemptedRound);
    assert.equal(value.blockedAttempts, expected.blockedAttempts);
    assert.equal(value.reason, 'medAgentTurnCap:limit-reached');
  });
}

async function executeProbe(ctx, calls, agent, AbortCtor) {
  let outcome = null;
  let error = null;
  try {
    outcome = await ctx.tools.execute({
      calls,
      signal: new AbortCtor().signal,
      agent
    });
  } catch (err) {
    error = err;
  }
  return { outcome, error };
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medAgentTurnCap');
  assert.ok(service && typeof service === 'object', 'medAgentTurnCap service must be registered');
  assert.equal(typeof service.bind, 'function');
  assert.equal(typeof service.unbind, 'function');
  assert.equal(typeof service.inspect, 'function');
  assert.equal(typeof service.check, 'function');
  assert.equal(service.limits?.qc, 16, 'QC turn limit must come from the original rule');
  assert.equal(service.limits?.[PREDICTION_KIND], 8, 'prediction turn limit must come from the original rule');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function', 'host tools service must expose execute');
  const AbortCtor = globalThis.AbortController;
  assert.equal(typeof AbortCtor, 'function', 'AbortController must be available in host');

  const uid = globalThis.crypto.randomUUID();
  const makeAgent = (sessionId, agentId) => ({ id: agentId, session: { id: sessionId } });
  const refs = [];
  const bindTracked = (input) => {
    const result = service.bind(input);
    if (result && result.ok) refs.push({ sessionId: input.sessionId, agentId: input.agentId });
    return result;
  };

  try {
    const invalidMissing = service.bind({ sessionId: 'rc-bad-s-' + uid, agentKind: 'qc' });
    assert.equal(invalidMissing.ok, false);
    assert.equal(invalidMissing.reason, 'missing-agent-identity');
    const invalidKind = service.bind({
      sessionId: 'rc-bad-k-' + uid,
      agentId: 'rc-bad-ka-' + uid,
      agentKind: 'unknown'
    });
    assert.equal(invalidKind.ok, false);
    assert.equal(invalidKind.reason, 'unknown-agent-kind');

    const cases = [
      { label: 'qc', agentKind: 'qc', limit: 16 },
      { label: 'prediction', agentKind: PREDICTION_KIND, limit: 8 }
    ];

    for (const spec of cases) {
      const sessionId = 'rc-' + spec.label + '-s-' + uid;
      const agentId = 'rc-' + spec.label + '-a-' + uid;
      const ref = { sessionId, agentId };
      const agent = makeAgent(sessionId, agentId);

      const bound = bindTracked({
        sessionId,
        agentId,
        agentKind: spec.agentKind,
        completedRounds: spec.limit - 1
      });
      assert.equal(bound.ok, true, spec.label + ': bind should succeed');
      assert.equal(bound.agentKind, spec.agentKind);
      assert.equal(bound.limit, spec.limit);
      assert.equal(bound.completedRounds, spec.limit - 1);
      assert.equal(bound.remaining, 1);
      assert.equal(bound.atLimit, false);
      assert.equal(bound.blockedAttempts, 0);

      const inspectBefore = service.inspect(ref);
      assert.ok(inspectBefore, spec.label + ': bound state must be inspectable');
      assert.equal(inspectBefore.completedRounds, spec.limit - 1);
      assert.equal(inspectBefore.remaining, 1);

      const underCheck = service.check({
        sessionId,
        agentId,
        calls: [{ id: 'rc-' + spec.label + '-check-under-' + uid }]
      });
      assert.equal(underCheck.controlled, true);
      assert.equal(underCheck.allowed, true);
      assert.equal(underCheck.blocked, false);
      assert.equal(underCheck.counted, true);
      assert.equal(underCheck.attemptedRound, spec.limit);
      assert.equal(underCheck.completedRounds, spec.limit - 1);
      assert.equal(underCheck.nextRounds, spec.limit);
      assert.equal(underCheck.remaining, 0);

      const allowedCalls = [
        {
          type: 'tool-call',
          id: 'rc-' + spec.label + '-allowed-1-' + uid,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: spec.label + '-allowed-1' })
        },
        {
          type: 'tool-call',
          id: 'rc-' + spec.label + '-allowed-2-' + uid,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: spec.label + '-allowed-2' })
        }
      ];
      const allowedReads = [];
      const beforeAllowedReads = allowedReads.length;
      const allowedTrackedCalls = makeTrackedCalls(allowedCalls, allowedReads);
      const allowedResult = await executeProbe(ctx, allowedTrackedCalls, agent, AbortCtor);
      const allowedReadsAfter = allowedReads.slice(beforeAllowedReads);
      assertPassedThrough(assert, allowedResult, spec.label + ' runtime under-cap', allowedCalls, allowedReadsAfter);
      const inspectAfterAllowed = service.inspect(ref);
      assert.ok(inspectAfterAllowed, spec.label + ': state must remain after allowed call');
      assert.equal(inspectAfterAllowed.completedRounds, spec.limit, spec.label + ': one non-empty batch must count as exactly one round');
      assert.equal(inspectAfterAllowed.remaining, 0);
      assert.equal(inspectAfterAllowed.blockedAttempts, 0);
      assert.equal(inspectAfterAllowed.atLimit, true);

      const afterLimitCheck = service.check({
        sessionId,
        agentId,
        calls: [{ id: 'rc-' + spec.label + '-check-limit-' + uid }]
      });
      assert.equal(afterLimitCheck.allowed, false);
      assert.equal(afterLimitCheck.blocked, true);
      assert.equal(afterLimitCheck.counted, false);
      assert.equal(afterLimitCheck.attemptedRound, spec.limit + 1);
      assert.equal(afterLimitCheck.completedRounds, spec.limit);
      assert.equal(afterLimitCheck.nextRounds, spec.limit);
      assert.equal(afterLimitCheck.remaining, 0);

      const emptyCheck = service.check({ sessionId, agentId, calls: [] });
      assert.equal(emptyCheck.allowed, true);
      assert.equal(emptyCheck.blocked, false);
      assert.equal(emptyCheck.counted, false);
      assert.equal(emptyCheck.completedRounds, spec.limit);
      assert.equal(emptyCheck.nextRounds, spec.limit);

      const blockedCalls = [
        {
          type: 'tool-call',
          id: 'rc-' + spec.label + '-blocked-1-' + uid,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: spec.label + '-blocked-1' })
        },
        {
          type: 'tool-call',
          id: 'rc-' + spec.label + '-blocked-2-' + uid,
          name: 'medAgentTurnCapProbeTool',
          arguments: JSON.stringify({ probe: spec.label + '-blocked-2' })
        }
      ];
      const blockedReads = [];
      const beforeBlockedReads = blockedReads.length;
      const blockedTrackedCalls = makeTrackedCalls(blockedCalls, blockedReads);
      const blockedResult = await executeProbe(ctx, blockedTrackedCalls, agent, AbortCtor);
      assertBlockedOutcome(assert, blockedResult, blockedCalls, {
        agentKind: spec.agentKind,
        limit: spec.limit,
        completedRounds: spec.limit,
        attemptedRound: spec.limit + 1,
        blockedAttempts: 1
      });
      assert.equal(blockedReads.length, beforeBlockedReads, spec.label + ': at-limit call must not reach host tools service');

      const inspectAfterBlock = service.inspect(ref);
      assert.ok(inspectAfterBlock, spec.label + ': state must remain after blocked call');
      assert.equal(inspectAfterBlock.completedRounds, spec.limit);
      assert.equal(inspectAfterBlock.blockedAttempts, 1);
      assert.equal(inspectAfterBlock.remaining, 0);

      const unbound = service.unbind(ref);
      assert.equal(unbound.ok, true);
      assert.equal(unbound.removed, true);
      assert.equal(service.inspect(ref), null, spec.label + ': unbind must remove state');

      const afterUnbindCheck = service.check({
        sessionId,
        agentId,
        calls: [{ id: 'rc-' + spec.label + '-check-unbound-' + uid }]
      });
      assert.equal(afterUnbindCheck.controlled, false);
      assert.equal(afterUnbindCheck.allowed, true);
      assert.equal(afterUnbindCheck.blocked, false);
      assert.equal(afterUnbindCheck.reason, 'unbound-agent');

      const afterUnbindCalls = [{
        type: 'tool-call',
        id: 'rc-' + spec.label + '-after-unbind-' + uid,
        name: 'medAgentTurnCapProbeTool',
        arguments: JSON.stringify({ probe: spec.label + '-after-unbind' })
      }];
      const afterUnbindReads = [];
      const beforeAfterUnbindReads = afterUnbindReads.length;
      const afterUnbindTrackedCalls = makeTrackedCalls(afterUnbindCalls, afterUnbindReads);
      const afterUnbindResult = await executeProbe(ctx, afterUnbindTrackedCalls, agent, AbortCtor);
      const afterUnbindReadsAfter = afterUnbindReads.slice(beforeAfterUnbindReads);
      assertPassedThrough(assert, afterUnbindResult, spec.label + ' runtime after unbind', afterUnbindCalls, afterUnbindReadsAfter);
    }

    const unboundSession = 'rc-unbound-s-' + uid;
    const unboundAgent = 'rc-unbound-a-' + uid;
    const unboundRef = { sessionId: unboundSession, agentId: unboundAgent };
    assert.equal(service.inspect(unboundRef), null);
    const unboundCheck = service.check({
      sessionId: unboundSession,
      agentId: unboundAgent,
      calls: [{ id: 'rc-unbound-check-' + uid }]
    });
    assert.equal(unboundCheck.controlled, false);
    assert.equal(unboundCheck.allowed, true);
    assert.equal(unboundCheck.blocked, false);
    assert.equal(unboundCheck.counted, false);
    assert.equal(unboundCheck.reason, 'unbound-agent');
    const unboundCalls = [{
      type: 'tool-call',
      id: 'rc-unbound-call-' + uid,
      name: 'medAgentTurnCapProbeTool',
      arguments: JSON.stringify({ probe: 'unbound' })
    }];
    const unboundReads = [];
    const beforeUnboundReads = unboundReads.length;
    const unboundTrackedCalls = makeTrackedCalls(unboundCalls, unboundReads);
    const unboundResult = await executeProbe(ctx, unboundTrackedCalls, makeAgent(unboundSession, unboundAgent), AbortCtor);
    const unboundReadsAfter = unboundReads.slice(beforeUnboundReads);
    assertPassedThrough(assert, unboundResult, 'runtime unbound agent', unboundCalls, unboundReadsAfter);
    assert.equal(service.inspect(unboundRef), null);
  } finally {
    for (const ref of refs) {
      service.unbind(ref);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medAgentTurnCap');
  assert.ok(service && typeof service === 'object', 'medAgentTurnCap service must be registered');
  assert.equal(typeof service.bind, 'function');
  assert.equal(typeof service.unbind, 'function');
  assert.equal(typeof service.inspect, 'function');
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  assert.ok(ctx.tools && typeof ctx.tools.execute === 'function', 'host tools service must expose execute');
  const AbortCtor = globalThis.AbortController;
  assert.equal(typeof AbortCtor, 'function', 'AbortController must be available in host');

  const uid = globalThis.crypto.randomUUID();
  const cases = [
    { label: 'qc', agentKind: 'qc', limit: 16 },
    { label: 'prediction', agentKind: PREDICTION_KIND, limit: 8 }
  ];
  const pendingRefs = [];

  try {
    for (const spec of cases) {
      const state = {
        ids: null,
        bound: null,
        allowed: null,
        blocked: null,
        after: null
      };

      const result = await runTask({
        prompt: 'Run the orchestration turn-cap integration case for ' + spec.label + '.',
        responses: ['简短完成确认'],
        before: async (agent) => {
          const ids = resolveAgentIdentity(agent);
          assert.ok(ids.sessionId && ids.agentId, spec.label + ': host agent must have a resolvable identity');
          state.ids = ids;
          pendingRefs.push(ids);

          const bound = service.bind({
            sessionId: ids.sessionId,
            agentId: ids.agentId,
            agentKind: spec.agentKind,
            completedRounds: spec.limit - 1
          });
          assert.equal(bound.ok, true, spec.label + ': integration bind should succeed');
          assert.equal(bound.completedRounds, spec.limit - 1);
          state.bound = bound;

          const beforeInspect = service.inspect(ids);
          assert.ok(beforeInspect, spec.label + ': integration state must be inspectable before call');
          assert.equal(beforeInspect.completedRounds, spec.limit - 1);

          const allowedCalls = [{
            type: 'tool-call',
            id: 'ic-' + spec.label + '-allowed-' + uid,
            name: 'medAgentTurnCapProbeTool',
            arguments: JSON.stringify({ probe: spec.label + '-integration-allowed' })
          }];
          const allowedResult = await executeProbe(ctx, allowedCalls, agent, AbortCtor);
          assertPassedThrough(assert, allowedResult, spec.label + ' integration under-cap');
          state.allowed = allowedResult;

          const midInspect = service.inspect(ids);
          assert.ok(midInspect, spec.label + ': integration state must remain after allowed call');
          assert.equal(midInspect.completedRounds, spec.limit);
          assert.equal(midInspect.blockedAttempts, 0);

          const blockedCalls = [{
            type: 'tool-call',
            id: 'ic-' + spec.label + '-blocked-' + uid,
            name: 'medAgentTurnCapProbeTool',
            arguments: JSON.stringify({ probe: spec.label + '-integration-blocked' })
          }];
          const blockedResult = await executeProbe(ctx, blockedCalls, agent, AbortCtor);
          assertBlockedOutcome(assert, blockedResult, blockedCalls, {
            agentKind: spec.agentKind,
            limit: spec.limit,
            completedRounds: spec.limit,
            attemptedRound: spec.limit + 1,
            blockedAttempts: 1
          });
          state.blocked = blockedResult;

          const afterInspect = service.inspect(ids);
          assert.ok(afterInspect, spec.label + ': integration state must remain after blocked call');
          assert.equal(afterInspect.completedRounds, spec.limit);
          assert.equal(afterInspect.blockedAttempts, 1);
        },
        after: (agent, runResult) => {
          if (state.ids) {
            state.after = service.inspect(state.ids);
            service.unbind(state.ids);
          }
        }
      });

      assert.ok(result && typeof result === 'object', spec.label + ': runTask must return an object');
      assert.ok(Array.isArray(result.requests), spec.label + ': runTask must return requests array');
      assert.ok(result.requests.length >= 1, spec.label + ': real agent turn must produce at least one request');
      assert.ok(Array.isArray(result.events), spec.label + ': runTask must return events array');
      assert.ok(state.bound && state.bound.ok === true, spec.label + ': integration bind must have happened');
      assert.ok(state.allowed && (state.allowed.error || state.allowed.outcome), spec.label + ': under-cap call must have reached host');
      assert.ok(state.blocked && state.blocked.outcome, spec.label + ': blocked call must have returned a result');
      assert.ok(state.after, spec.label + ': state must be inspectable in after hook before cleanup');
      assert.equal(state.after.completedRounds, spec.limit);
      assert.equal(state.after.blockedAttempts, 1);
      assert.equal(service.inspect(state.ids), null, spec.label + ': integration cleanup must remove bound state');
    }
  } finally {
    for (const ref of pendingRefs) {
      service.unbind(ref);
    }
  }
}
