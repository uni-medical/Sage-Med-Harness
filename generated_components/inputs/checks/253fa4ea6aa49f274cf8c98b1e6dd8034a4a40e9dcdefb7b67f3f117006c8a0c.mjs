export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.ok(ctx !== null && ctx !== undefined, 'ctx must be provided');
  assert.ok(ctx.reflect !== null && ctx.reflect !== undefined && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist');
  assert.ok(ctx.agents !== null && ctx.agents !== undefined && typeof ctx.agents.create === 'function', 'ctx.agents.create must exist');

  const service = ctx.reflect.get('orchestrationStepBudget');
  assert.ok(service !== null && service !== undefined, 'orchestrationStepBudget service must be registered');
  assert.equal(typeof service.snapshot, 'function', 'orchestrationStepBudget.snapshot must be a function');

  assert.equal(service.snapshot(''), null, 'empty session id must have no state');
  assert.equal(service.snapshot(null), null, 'null session id must have no state');
  assert.equal(service.snapshot(undefined), null, 'undefined session id must have no state');
  assert.equal(service.snapshot({}), null, 'non-string session id must have no state');
  assert.equal(service.snapshot(uniqueId('orchestration-missing')), null, 'unknown session id must have no state');

  const sessionId = uniqueId('orchestration-accept');
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId });
    assert.ok(created !== null && created !== undefined, 'ctx.agents.create must return a result');
    assert.ok(created.agent !== null && created.agent !== undefined, 'ctx.agents.create must return an agent');

    let snapshot = null;
    let snapshotId = sessionId;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      snapshot = service.snapshot(sessionId);
      if (snapshot === null && typeof created.agent.id === 'string' && created.agent.id.length > 0) {
        snapshot = service.snapshot(created.agent.id);
        if (snapshot !== null) {
          snapshotId = created.agent.id;
        }
      }
      if (snapshot !== null) {
        break;
      }
      await wait(5);
    }

    assert.ok(snapshot !== null, 'created agent must be tracked by the plugin service');
    assert.equal(snapshot.sessionId, snapshotId, 'snapshot must identify the queried session');
    assert.equal(snapshot.agentBound, true, 'agent must be bound to the tracked session');
    assert.equal(snapshot.steps, 0, 'newly bound session must start with zero steps');
    assert.equal(snapshot.terminated, false, 'newly bound session must not be terminated');
    assert.equal(snapshot.finalRequested, false, 'newly bound session must not have requested final answer');
    assert.equal(snapshot.maxSteps, 15, 'strict step limit from the source must be 15 by default');
    assert.ok(Number.isInteger(snapshot.maxSteps) && snapshot.maxSteps >= 1, 'maxSteps must be a positive integer');
  } finally {
    if (created !== null && created !== undefined && typeof created.dispose === 'function') {
      await created.dispose();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask must be provided');
  assert.ok(ctx !== null && ctx !== undefined, 'ctx must be provided');
  assert.ok(ctx.reflect !== null && ctx.reflect !== undefined && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist');

  const service = ctx.reflect.get('orchestrationStepBudget');
  assert.ok(service !== null && service !== undefined, 'orchestrationStepBudget service must be registered');
  assert.equal(typeof service.snapshot, 'function', 'orchestrationStepBudget.snapshot must be a function');

  let beforeRan = false;
  let afterRan = false;
  let observed = null;
  let observedId = null;
  let turnSessionId = null;
  let hadSessionId = false;
  let afterSnapshot = 'not-observed';

  const before = async (agent) => {
    beforeRan = true;
    if (agent === null || agent === undefined) {
      return;
    }
    const candidates = [];
    const sessionId = agentSessionId(agent);
    if (sessionId !== null) {
      turnSessionId = sessionId;
      hadSessionId = true;
      candidates.push(sessionId);
    }
    if (typeof agent.id === 'string' && agent.id.length > 0 && candidates.indexOf(agent.id) < 0) {
      candidates.push(agent.id);
    }
    for (let attempt = 0; attempt < 80; attempt += 1) {
      for (const id of candidates) {
        const snapshot = service.snapshot(id);
        if (snapshot !== null) {
          observed = snapshot;
          observedId = id;
          if (turnSessionId === null) {
            turnSessionId = id;
          }
          return;
        }
      }
      await wait(5);
    }
  };

  const after = async (agent) => {
    afterRan = true;
    if (turnSessionId === null) {
      turnSessionId = agentSessionId(agent);
    }
    if (turnSessionId === null || !hadSessionId) {
      return;
    }
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const snapshot = service.snapshot(turnSessionId);
      if (snapshot === null) {
        afterSnapshot = null;
        return;
      }
      afterSnapshot = snapshot;
      await wait(5);
    }
  };

  const taskTag = uniqueId('orchestration-integration');
  const result = await runTask({
    prompt: '请直接确认本次验收任务已经完成，不要调用任何工具。任务标记：' + taskTag,
    responses: ['简短完成确认'],
    before,
    after
  });

  assert.ok(result !== null && result !== undefined, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask result must contain a requests array');
  assert.ok(result.requests.length >= 1, 'runTask must issue at least one model request');
  assert.equal(result.requests.length, 1, 'normal answer before the 15-step limit must not trigger an extra final-answer request');

  assert.equal(beforeRan, true, 'runTask before hook must run');
  assert.equal(afterRan, true, 'runTask after hook must run');
  assert.ok(observed !== null, 'plugin must expose tracked state during the real agent turn');
  assert.equal(observed.agentBound, true, 'real agent must be bound to the tracked state');
  assert.equal(observed.steps, 0, 'real turn must start from zero completed steps');
  assert.equal(observed.terminated, false, 'real turn must not be terminated before reaching 15 steps');
  assert.equal(observed.finalRequested, false, 'real turn must not request a forced final answer before 15 steps');
  assert.equal(observed.maxSteps, 15, 'real turn must be governed by the strict default 15-step limit');
  assert.equal(afterSnapshot, null, 'turn/end must clear per-turn state when the step limit was not reached');
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueId(prefix) {
  return prefix + '-' + globalThis.crypto.randomUUID();
}

function agentSessionId(agent) {
  if (agent === null || agent === undefined) {
    return null;
  }
  if (agent.session !== null && agent.session !== undefined && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (typeof agent.id === 'string' && agent.id.length > 0) {
    return agent.id;
  }
  return null;
}
