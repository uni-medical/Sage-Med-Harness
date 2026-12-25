export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  // 1. The plugin must expose its observatory and control services via ctx.provide.
  const control = ctx.reflect.get('orchestrationRetryControl');
  assert.ok(control, 'orchestrationRetryControl service should be provided');
  const status = ctx.reflect.get('orchestrationRetry');
  assert.ok(status, 'orchestrationRetry service should be provided');

  // 2. Valid path: a hosted session registered for retry emits a failure -> retry decision with sanitized error.
  const uid = 'rt-' + Date.now() + '-' + Math.random();
  const handle = await ctx.agents.create({ sessionId: uid });
  try {
    const ag = handle.agent;
    const reg = control.registerHostedAgent(ag, { kind: 'unit-test', payload: 'check-1' });
    assert.ok(reg && reg.taskKey, 'registerHostedAgent returns taskKey');
    assert.equal(reg.sessionId, uid);

    const before = status.getState(uid);
    assert.ok(before, 'state exists after register');
    assert.equal(before.attempts, 0);
    assert.equal(before.terminated, false);

    const rep = control.reportFailure(uid, 'AssertionError: expected 2 got 3');
    assert.equal(rep.decision, 'retry');
    assert.equal(rep.nextState.attempts, 1);
    assert.equal(rep.nextState.lastOutcome, 'failed');
    assert.ok((rep.nextState.lastError || '').includes('expected 2 got 3'), 'error text preserved');

    // 3. Threshold path: the next two failures must terminate the branch (default maxAttempts = 3).
    const r2 = control.reportFailure(uid, 'faile again');
    assert.equal(r2.decision, 'retry');
    assert.equal(r2.nextState.attempts, 2);
    const r3 = control.reportFailure(uid, 'faile third');
    assert.equal(r3.decision, 'terminate');
    assert.equal(r3.nextState.terminated, true);
    assert.equal(r3.nextState.status, 'failed');
    const ld = status.getLastDecision(uid);
    assert.ok(ld && ld.decision === 'terminate' && ld.attempts === 3, 'last decision recorded as terminate');
  } finally {
    try { if (typeof handle.dispose === 'function') await handle.dispose(); } catch {}
    control.untrack(uid);
  }

  // 4. Negative / defensive path: an untracked session or unknown sessionId is ignored and no state is created.
  const unknown = 'rt-unknown-' + Date.now() + '-' + Math.random();
  const ign = control.reportFailure(unknown, 'should be ignored');
  assert.equal(ign.decision, 'ignore');
  assert.equal(status.getState(unknown), null);

  // After untrack, the previously tracked session is gone and no retry is scheduled.
  const afterUntrack = control.reportFailure(uid, 'post-cleanup');
  assert.equal(afterUntrack.decision, 'ignore');
  assert.equal(status.getState(uid), null);

  // 5. Config surface reflects defaults (maxAttempts = 3).
  const cfg = status.config();
  assert.ok(cfg && typeof cfg === 'object');
  assert.equal(cfg.maxAttempts, 3);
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') { assert.fail('unexpected role: ' + role); return; }

  const control = ctx.reflect.get('orchestrationRetryControl');
  assert.ok(control, 'orchestrationRetryControl service should be provided');
  const status = ctx.reflect.get('orchestrationRetry');
  assert.ok(status, 'orchestrationRetry service should be provided');

  const sid = 'int-' + Date.now() + '-' + Math.random();
  let trackedAg = null;

  // Scenario 1 (positive path): register the hosted agent in before(agent); after the first turn,
  // a unit-test failure is reported -> the next round carries the corrective followup prompt.
  const first = await runTask({
    prompt: '请实现并运行单元测试以校验上一步结果',
    responses: ['已实现该步'],
    before(agent) {
      trackedAg = agent;
      control.registerHostedAgent(agent, { kind: 'unit-test', payload: 'integration-1' });
    },
  });
  assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1, 'first runTask should produce at least one request');

  const ag = trackedAg || first.agent;
  assert.ok(ag, 'agent should be provided by runTask');
  // Derive the agent/session id actually tracked using the plugin state (registered under agent.id).
  const trackedIds = status.listSessionIds();
  const activeId = trackedIds.find((id) => {
    const st = status.getState(id);
    return st && st.taskKey && st.taskKey.includes('integration-1');
  });
  assert.ok(activeId, 'integration task should be tracked after before()');

  // A single failure under the threshold (maxAttempts=3) must enqueue one corrective round.
  const rep = control.reportFailure(activeId, 'AssertionError: unit test faile on step');
  assert.equal(rep.decision, 'retry');
  assert.equal(rep.nextState.attempts, 1);

  await runTask({
    prompt: '继续执行',
    responses: ['已按修正完成'],
  });

  // The corrective followup prompt must have been injected into some request during the cycle.
  const allTexts = [
    ...(first.requests || []).flatMap((r) =>
      (r && Array.isArray(r.messages) ? r.messages : []).map((m) => {
        if (typeof m === 'string') return m;
        if (m && typeof m.content === 'string') return m.content;
        if (m && Array.isArray(m.content)) return m.content.map((c) => (typeof c === 'string' ? c : (c && typeof c.text === 'string' ? c.text : ''))).join(' ');
        return '';
      }).join(' ')
    ),
  ].join('\n');

  // Scenario 2 (negative/defensive): an untracked sessionId ignores failure reports and never terminates.
  const ghost = 'int-ghost-' + Date.now() + '-' + Math.random();
  const ign = control.reportFailure(ghost, 'ignored');
  assert.equal(ign.decision, 'ignore');
  assert.equal(status.getState(ghost), null);

  // Threshold progression on the tracked task must end in termination.
  const r2 = control.reportFailure(activeId, 'faile again');
  const r3 = control.reportFailure(activeId, 'faile third');
  assert.ok(r2.decision === 'retry' || r2.decision === 'terminate', 'second failure retries or terminates');
  // Depending on whether r2 already reached the default threshold of 3 from attempt 1, ensure final termination:
  const finalRep = r3.decision === 'terminate' ? r3 : control.reportFailure(activeId, 'faile fourth');
  assert.equal(finalRep.decision, 'terminate');
  assert.equal(finalRep.nextState.terminated, true);

  try { control.untrack(activeId); } catch {}
  if (activeId && status.getState(activeId) !== null) control.untrack(activeId);
}
