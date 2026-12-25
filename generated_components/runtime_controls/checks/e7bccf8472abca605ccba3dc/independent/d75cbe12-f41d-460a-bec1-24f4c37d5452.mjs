export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get('orchestrationKosmos');
  assert.ok(service);
  assert.equal(typeof service.begin, 'function');
  assert.equal(typeof service.recordSummaries, 'function');
  assert.equal(typeof service.inspect, 'function');
  assert.equal(typeof service.release, 'function');

  const uid = globalThis.crypto.randomUUID();
  const goal = 'runtime-goal-' + uid;
  const base = 'runtime-base-' + uid;
  const firstSummary = 'runtime-first-' + uid;
  const secondSummary = 'runtime-second-' + uid;

  let runId = null;
  let beginRunId = null;

  try {
    const first = service.recordSummaries({
      researchGoal: goal,
      worldModelSummaries: [base],
      taskSummaries: [firstSummary, secondSummary]
    });
    runId = first.runId;
    assert.ok(runId);
    // default guard maxCycles=2: first completed cycle advances to 1 and stays active
    assert.equal(first.cycle, 1);
    assert.equal(first.stopped, false);
    assert.deepEqual(first.worldModelSummaries, [base, firstSummary, secondSummary]);
    assert.ok(first.query);
    assert.equal(first.query.researchGoal, goal);
    assert.deepEqual(first.query.worldModelSummaries, [base, firstSummary, secondSummary]);

    const inspected = service.inspect(runId);
    assert.ok(inspected);
    assert.equal(inspected.researchGoal, goal);
    // paper: up to ten literature/analysis tasks per cycle
    assert.equal(inspected.maxTasksPerCycle, 10);
    assert.equal(inspected.maxCycles, 2);

    const many = [];
    for (let index = 1; index <= 11; index += 1) {
      many.push('runtime-summary-' + index + '-' + uid);
    }
    const limited = service.recordSummaries({ runId, taskSummaries: many });
    // second completed cycle hits default guard maxCycles=2; 11 inputs keep only first 10
    assert.equal(limited.cycle, 2);
    assert.equal(limited.stopped, true);
    assert.equal(limited.query, null);
    assert.equal(limited.worldModelSummaries.length, 3 + 10);
    assert.equal(limited.worldModelSummaries[12], 'runtime-summary-10-' + uid);
    assert.equal(limited.worldModelSummaries.includes('runtime-summary-11-' + uid), false);

    const afterStop = service.recordSummaries({ runId, taskSummaries: ['runtime-ignored-' + uid] });
    assert.equal(afterStop.cycle, 2);
    assert.equal(afterStop.stopped, true);
    assert.equal(afterStop.query, null);
    assert.equal(afterStop.worldModelSummaries.length, 13);
    assert.equal(afterStop.worldModelSummaries.includes('runtime-ignored-' + uid), false);

    assert.throws(
      () => service.recordSummaries({ researchGoal: '   ', taskSummaries: ['runtime-x-' + uid] }),
      Error
    );
    assert.throws(
      () => service.recordSummaries({ runId, taskSummaries: 'runtime-not-array' }),
      Error
    );

    const unchanged = service.inspect(runId);
    assert.ok(unchanged);
    assert.equal(unchanged.cycle, 2);
    assert.deepEqual(unchanged.worldModelSummaries, afterStop.worldModelSummaries);

    const beginGoal = 'runtime-begin-goal-' + uid;
    const beginBase = 'runtime-begin-base-' + uid;
    const started = await service.begin({
      researchGoal: beginGoal,
      initialTasks: ['runtime-initial-' + uid],
      worldModelSummaries: [beginBase]
    });
    beginRunId = started.runId;
    assert.ok(beginRunId);
    assert.equal(beginRunId !== runId, true);
    assert.equal(started.researchGoal, beginGoal);
    assert.equal(started.maxTasksPerCycle, 10);
    assert.equal(started.maxCycles, 2);
    assert.ok(started.worldModelSummaries.includes(beginBase));

    const beginObserved = service.inspect(beginRunId);
    assert.ok(beginObserved);
    assert.equal(beginObserved.researchGoal, beginGoal);
    assert.ok(beginObserved.worldModelSummaries.includes(beginBase));
  } finally {
    if (beginRunId) {
      try { service.release(beginRunId); } catch {}
    }
    if (runId) {
      try { service.release(runId); } catch {}
    }
  }

  assert.equal(service.inspect(beginRunId), null);
  assert.equal(service.inspect(runId), null);
  assert.equal(service.inspect('runtime-missing-' + uid), null);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }

  const service = ctx.reflect.get('orchestrationKosmos');
  assert.ok(service);

  const uid = globalThis.crypto.randomUUID();
  const goal = 'integration-goal-' + uid;
  const base = 'integration-base-' + uid;
  const firstSummary = 'integration-first-' + uid;
  const secondSummary = 'integration-second-' + uid;

  let runId = null;

  try {
    const first = service.recordSummaries({
      researchGoal: goal,
      worldModelSummaries: [base],
      taskSummaries: [firstSummary]
    });
    runId = first.runId;
    assert.ok(runId);
    assert.equal(first.cycle, 1);
    assert.equal(first.stopped, false);
    assert.deepEqual(first.worldModelSummaries, [base, firstSummary]);
    assert.ok(first.query);
    assert.equal(first.query.researchGoal, goal);
    assert.deepEqual(first.query.worldModelSummaries, [base, firstSummary]);

    const result = await runTask({
      prompt: 'Complete the integration task for ' + uid,
      responses: ['integration done ' + uid]
    });
    assert.ok(result);
    assert.ok(Array.isArray(result.requests));
    assert.ok(result.requests.length >= 1);

    const observed = service.inspect(runId);
    assert.ok(observed);
    assert.equal(observed.researchGoal, goal);
    assert.equal(observed.cycle, 1);
    assert.deepEqual(observed.worldModelSummaries, [base, firstSummary]);

    const second = service.recordSummaries({ runId, taskSummaries: [secondSummary] });
    assert.equal(second.cycle, 2);
    assert.equal(second.stopped, true);
    assert.equal(second.query, null);
    assert.deepEqual(second.worldModelSummaries, [base, firstSummary, secondSummary]);
  } finally {
    if (runId) {
      try { service.release(runId); } catch {}
    }
  }

  assert.equal(service.inspect(runId), null);
  assert.equal(service.inspect('integration-missing-' + uid), null);
}
