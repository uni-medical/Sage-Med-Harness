/**
 * Independent acceptance check for the Polaris constellation orchestrator Entry.
 *
 * This check is intentionally written against the Entry's declared host-facing
 * surface (the uniquely prefixed orchestration service plus the prompt context),
 * not against the plugin's pure helper functions. It drives the real registered
 * service and, in the integration phase, the real DSH Agent turn.
 *
 * Paper basis: Polaris Algorithm 1 (per-turn support-agent dispatch, deterministic
 * UpdateState/ExtractTasks, primary-prompt construction from history+state+tasks,
 * TTL/turn/superseded-key task GC, and preemption by new speech).
 */

const SERVICE = 'polarisOrchestratorService';
const CONTEXT_PREFIX = 'polarisOrchestrator';

/** Read only model-visible text blocks from a message content field. */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

/**
 * Model-visible text for each real request. Only request.messages[].content
 * text blocks are read; request metadata is deliberately ignored.
 */
function requestTexts(requests) {
  const out = [];
  for (const request of requests) {
    const messages = Array.isArray(request?.messages) ? request.messages : [];
    out.push(messages.map((message) => contentText(message?.content)).join('\n'));
  }
  return out;
}

function resetQuietly(service, sessionIds) {
  for (const sessionId of sessionIds) {
    try {
      service.reset(sessionId);
    } catch {
      /* cleanup must not mask the real assertion */
    }
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `service ${SERVICE} must be registered`);
  for (const method of ['plan', 'recordResponse', 'preempt', 'snapshot', 'reset']) {
    assert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const assembly = await ctx.systemPrompt.assemble({});
  const contextNames = (assembly.contexts ?? []).map((context) => context.name);
  assert.ok(
    contextNames.some((name) => typeof name === 'string' && name.startsWith(CONTEXT_PREFIX)),
    `a prompt context with the ${CONTEXT_PREFIX} unique prefix must be registered (got ${JSON.stringify(contextNames)})`,
  );

  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const sessions = [];

  try {
    /* ---- configured support agents are discoverable through the service ---- */
    const probeSession = `mc-probe-${nonce}`;
    sessions.push(probeSession);
    const probe = service.plan(probeSession, 'agent discovery', {});
    assert.ok(probe && typeof probe === 'object', 'plan must return a plan object');
    assert.ok(Array.isArray(probe.syncAgents), 'plan.syncAgents must be an array');
    assert.ok(Array.isArray(probe.asyncAgents), 'plan.asyncAgents must be an array');
    assert.ok(probe.supportPrompts && typeof probe.supportPrompts === 'object', 'plan.supportPrompts must be an object');
    assert.ok(
      Object.keys(probe.supportPrompts).length >= 1,
      'the installed profile must register at least one support agent; otherwise the constellation never dispatches',
    );
    assert.ok(
      probe.syncAgents.length >= 1,
      'at least one sync support agent must be registered to exercise the declared sync mode',
    );
    assert.ok(
      probe.asyncAgents.length >= 1,
      'at least one async support agent must be registered to exercise the declared async mode',
    );
    const syncId = probe.syncAgents[0];
    const asyncId = probe.asyncAgents[0];

    /* ---- UpdateState + ExtractTasks + primary prompt (sync mode) ---- */
    const syncSession = `mc-sync-${nonce}`;
    sessions.push(syncSession);
    const syncTask = 'RUNTIME-SYNC-TASK-9f4c1';
    const syncPlan = service.plan(syncSession, 'my a1c is 5.6', {
      [syncId]: {
        fields: { a1c: 5.6 },
        tasks: [{ key: 'a1c', text: syncTask, ttlTurns: 2 }],
      },
    });
    assert.equal(syncPlan.preempted, false, 'a normal turn must not be preempted');
    assert.equal(syncPlan.nextState.a1c, 5.6, 'UpdateState must merge structured fields');
    assert.equal(syncPlan.tasks.length, 1, 'ExtractTasks must materialize the short-horizon task');
    assert.equal(syncPlan.tasks[0].text, syncTask, 'the extracted task text must be preserved');
    assert.equal(syncPlan.tasks[0].source, syncId, 'the task must record its source support agent');
    assert.ok(syncPlan.primaryPrompt.includes('a1c=5.6'), 'the primary prompt must carry merged state');
    assert.ok(syncPlan.primaryPrompt.includes(syncTask), 'the primary prompt must carry the pending task');
    assert.ok(syncPlan.syncAgents.includes(syncId), 'the sync agent must be dispatched in this turn');

    /* ---- async mode: absent output is deferred; the next turn merges it ---- */
    const asyncSession = `mc-async-${nonce}`;
    sessions.push(asyncSession);
    const deferredPlan = service.plan(asyncSession, 'what should I eat?', {});
    assert.ok(deferredPlan.deferred.includes(asyncId), 'async support output must be deferred when absent');
    assert.ok(!deferredPlan.primaryPrompt.includes('low-sodium'), 'absent async output must not fabricate state');

    const asyncTask = 'RUNTIME-ASYNC-TASK-2b7d';
    const returnedPlan = service.plan(asyncSession, '', {
      [asyncId]: {
        fields: { diet: 'low-sodium' },
        tasks: [{ key: 'diet', text: asyncTask, ttlTurns: 2 }],
      },
    });
    assert.ok(!returnedPlan.deferred.includes(asyncId), 'the returned async output must no longer be deferred');
    assert.equal(returnedPlan.nextState.diet, 'low-sodium', 'the returned async output must update state');
    assert.ok(returnedPlan.primaryPrompt.includes(asyncTask), 'the returned async task must reach the primary prompt');

    /* ---- GC: TTL expiry, turn boundary, superseded key ---- */
    const gcSession = `mc-gc-${nonce}`;
    sessions.push(gcSession);
    const expiredTask = 'RUNTIME-GC-EXPIRED-5e3a';
    const oldTask = 'RUNTIME-GC-OLD-8c2f';
    const newTask = 'RUNTIME-GC-NEW-1d6b';
    const gcFirst = service.plan(gcSession, 'first', {
      [syncId]: {
        tasks: [
          { key: 'ttl', text: expiredTask, ttlTurns: 0 },
          { key: 'dup', text: oldTask, ttlTurns: 3 },
        ],
      },
    });
    assert.equal(gcFirst.tasks.length, 2, 'both fresh tasks must be visible on their creation turn');

    const gcSecond = service.plan(gcSession, 'second', {
      [syncId]: { tasks: [{ key: 'dup', text: newTask, ttlTurns: 3 }] },
    });
    assert.equal(gcSecond.tasks.length, 1, 'GC must drop the TTL-expired task and the superseded key');
    assert.equal(gcSecond.tasks[0].key, 'dup', 'GC must keep the superseded key');
    assert.equal(gcSecond.tasks[0].text, newTask, 'GC must keep the newest task for a key');
    assert.ok(gcSecond.primaryPrompt.includes(newTask), 'the surviving task must reach the primary prompt');
    assert.ok(!gcSecond.primaryPrompt.includes(expiredTask), 'the expired task must not reach the primary prompt');
    assert.ok(!gcSecond.primaryPrompt.includes(oldTask), 'the superseded task must not reach the primary prompt');

    const snapshot = service.snapshot(gcSession);
    assert.equal(snapshot.tasks.length, 1, 'snapshot must expose the GC result');
    assert.equal(snapshot.tasks[0].text, newTask, 'snapshot must keep the surviving task');

    /* ---- preemption: new speech restarts the turn, prior state/tasks survive ---- */
    const preemptSession = `mc-preempt-${nonce}`;
    sessions.push(preemptSession);
    const keepTask = 'RUNTIME-PREEMPT-KEEP-3a9e';
    const dropTask = 'RUNTIME-PREEMPT-DROP-7b4c';
    service.plan(preemptSession, 'seed', {
      [syncId]: {
        fields: { stable: 'kept' },
        tasks: [{ key: 'keep', text: keepTask, ttlTurns: 3 }],
      },
    });
    const beforePreempt = service.snapshot(preemptSession);
    const preemptedPlan = service.plan(
      preemptSession,
      'interrupting speech',
      {
        [syncId]: {
          fields: { stable: 'replaced' },
          tasks: [{ key: 'drop', text: dropTask, ttlTurns: 3 }],
        },
      },
      { preempted: true },
    );
    assert.equal(preemptedPlan.preempted, true, 'the new-speech turn must be marked preempted');
    assert.equal(preemptedPlan.primaryPrompt, null, 'a preempted turn must not produce a primary prompt');
    const afterPreempt = service.snapshot(preemptSession);
    assert.equal(afterPreempt.turn, beforePreempt.turn, 'preemption must not advance the turn');
    assert.equal(afterPreempt.state.stable, 'kept', 'preemption must preserve prior state');
    assert.ok(afterPreempt.tasks.some((task) => task.text === keepTask), 'preemption must preserve prior tasks');
    assert.ok(!afterPreempt.tasks.some((task) => task.text === dropTask), 'preemption must discard the preempted output');

    /* ---- history closure used by the primary prompt ---- */
    service.recordResponse(syncSession, 'noted');
    const closed = service.snapshot(syncSession);
    assert.ok(closed.history.length >= 1, 'recordResponse must keep turn history');
    assert.equal(closed.history[closed.history.length - 1].response, 'noted', 'recordResponse must close the current turn');
  } finally {
    resetQuietly(service, sessions);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'orchestration', 'entry role must be orchestration');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service.plan === 'function', `service ${SERVICE} must be registered`);

  const nonce = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const staleTask = 'INTEGRATION-STALE-TASK-c41f';
  const freshTask = 'INTEGRATION-FRESH-TASK-a82d';
  const stateMarker = 'INTEGRATION-STATE-7e2b';

  const probeSession = `mc-it-probe-${nonce}`;
  const probe = service.plan(probeSession, 'discovery', {});
  const syncId = probe.syncAgents?.[0];
  assert.ok(syncId, 'integration needs a registered sync support agent to drive the turn');

  let targetSession = null;

  const result = await runTask({
    prompt: 'My A1C came back 5.6 and my feet are swelling. What should I watch?',
    responses: ['I noted your A1C and the swelling; let us review both.'],
    before(agent) {
      targetSession = agent.id;

      /* turn 0: the stale task must be expired before the model turn */
      service.plan(agent.id, 'My A1C came back 5.6', {
        [syncId]: {
          fields: { a1c: 5.6 },
          tasks: [{ key: 'old', text: staleTask, ttlTurns: 0 }],
        },
      });

      /* turn 1: the live state and task that must reach the next model request */
      const seeded = service.plan(agent.id, 'and my feet are swelling', {
        [syncId]: {
          fields: { carePlan: stateMarker, swelling: 'mild' },
          tasks: [{ key: 'live', text: freshTask, ttlTurns: 3 }],
        },
      });
      assert.equal(seeded.preempted, false, 'the seeded turn must not be preempted');
      assert.equal(seeded.nextState.a1c, 5.6, 'the live service must retain merged state across turns');
      assert.equal(seeded.nextState.carePlan, stateMarker, 'the live service must merge the new state field');
      assert.ok(seeded.primaryPrompt.includes(freshTask), 'the live task must be in the planned primary prompt');
      assert.ok(!seeded.primaryPrompt.includes(staleTask), 'the expired task must already be gone from the planned primary prompt');
    },
    after(agent, outcome) {
      const requests = outcome?.requests ?? [];
      const events = outcome?.events ?? [];
      assert.ok(requests.length >= 1, 'the real agent turn must issue at least one model request');

      const visible = requestTexts(requests).join('\n\n');
      assert.ok(
        visible.includes(freshTask),
        `the next model request must carry the live task (${freshTask}); this proves orchestration state drives execution`,
      );
      assert.ok(
        !visible.includes(staleTask),
        `the next model request must not carry the expired task (${staleTask})`,
      );
      assert.ok(
        visible.includes(stateMarker),
        `the next model request must carry the merged state (${stateMarker}) from UpdateState`,
      );
      assert.ok(events.length > 0, 'the real turn must emit session events');

      const snapshot = service.snapshot(agent.id);
      assert.equal(snapshot.state.a1c, 5.6, 'the live service snapshot must retain merged state after the turn');
      assert.equal(snapshot.state.carePlan, stateMarker, 'the live service snapshot must retain the merged care plan');
      assert.ok(
        snapshot.tasks.some((task) => task.text === freshTask),
        'the live service snapshot must retain the fresh task after the turn',
      );
      assert.ok(
        !snapshot.tasks.some((task) => task.text === staleTask),
        'the live service snapshot must not resurrect the expired task',
      );

      const assistantMessages = events.filter(
        (event) => event?.type === 'assistant/message' || event?.event === 'assistant/message',
      );
      assert.ok(assistantMessages.length >= 1, 'the deterministic response must be recorded as an assistant message');
    },
  });

  try {
    assert.ok(result && Array.isArray(result.requests), 'runTask must return the real requests');
    assert.ok(result.requests.length >= 1, 'the returned run must contain the real model request');
  } finally {
    resetQuietly(service, [probeSession]);
    if (targetSession !== null) resetQuietly(service, [targetSession]);
  }
}