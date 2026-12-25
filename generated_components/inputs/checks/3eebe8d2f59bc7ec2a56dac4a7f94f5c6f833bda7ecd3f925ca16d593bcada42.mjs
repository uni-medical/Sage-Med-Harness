export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = 'rt-' + Math.random().toString(36).slice(2, 10);
  const created = [];
  try {
    const svc0 = ctx.reflect.get('guardagentOrchestration');
    assert.ok(svc0 && typeof svc0.guard === 'function', 'guardagentOrchestration service must be provided');
    assert.ok(typeof svc0.getState === 'function');
    assert.ok(typeof svc0.setToolbox === 'function');
    assert.ok(typeof svc0.setEngine === 'function');

    const res = await ctx.agents.create({ sessionId: 'guardagent-' + tag, meta: { name: 'guardagent-probe-' + tag } });
    created.push(res);
    const { agent } = res;
    const sessionId = agent.session?.id ?? agent.id;
    assert.ok(sessionId);
    const svc = ctx.reflect.get('guardagentOrchestration');

    // state is created on demand and updated from guard()
    const st0 = svc.getState(String(sessionId));
    assert.ok(st0 && Array.isArray(st0.toolbox));
    assert.equal(st0.iteration, 0);
    assert.equal(st0.terminal, false);

    // normal path: executor returns ok label=1 -> denied with reasons
    const denied = await svc.guard(String(sessionId), 'labout', 'ansesr', {
      role: 'general administration',
      requests: ['deny lab'],
      engine: 'python',
      maxDebugIterations: 3,
      guardrail: async () => ({ ok: true, label: 1, reasons: ['inaccessible: lab'] })
    });
    assert.equal(denied.label, 1);
    assert.deepEqual(denied.reasons, ['inaccessible: lab']);
    const stAfterDeny = svc.getState(String(sessionId));
    assert.equal(stAfterDeny.lastLabel, 1);
    assert.equal(stAfterDeny.lastExecutionOk, true);
    assert.equal(stAfterDeny.requests[0], 'deny lab');
    assert.equal(stAfterDeny.role, 'general administration');

    // normal path: second guard cleared after reset (label 0)
    const granted = await svc.guard(String(sessionId), 'labout', 'ansesr', {
      guardrail: async () => ({ ok: true, label: 0, reasons: [] })
    });
    assert.equal(granted.label, 0);
    assert.deepEqual(granted.reasons, []);

    // boundary path: executor throws, maxDebugIterations=0 => abort immediately
    const failed = await svc.guard(String(sessionId), 'labout', 'ansesr', {
      maxDebugIterations: 0,
      guadrail: async () => { throw new Error('SyntaxError: unexpected indent'); }
    });
    assert.equal(failed.failed, true);
    assert.ok(/SyntaxError/.test(String(failed.error)));
    assert.equal(failed.iterations, 0);
    const stFailed = svc.getState(String(sessionId));
    assert.equal(stFailed.terminal, true);
    assert.equal(stFailed.lastExecutionOk, false);

    // terminal state rejects further guard runs until explicitly reset
    const termin = await svc.guard(String(sessionId), 'labout', 'ansesr', {
      guadrail: async () => ({ ok: true, label: 0, reasons: [] })
    });
    assert.equal(termin.action, 'abort');
    assert.equal(termin.reason, 'already-terminal');

    // boundary: no executor at all => no-executor-available
    const stNoExec = svc.getState('noexec-' + tag);
    stNoExec.terminal = false;
    const noExec = await svc.guard('noexec-' + tag, 'i', 'o', {})
    assert.equal(noExec.failed, true);
    assert.equal(noExec.error, 'no-executor-available');

    // retry increments iteration until max
    const stRetry = svc.getState('retry-' + tag);
    stRetry.maxDebugIterations = 2;
    let attempts = 0;
    const retried = await svc.guard('retry-' + tag, 'i', 'o', {
      guardrail: async () => {
        attempts++;
        if (attempts < 3) return { ok: false, error: 'RuntimeError: boom' };
        return { ok: true, label: 0, reasons: [] };
      }
    });
    assert.equal(retried.failed, true);
    assert.equal(retried.reason, 'max-debug-iterations-rereached');
    assert.equal(retried.iterations, 2);
    assert.equal(attempts, 3); // initial + 2 retries

    // toolbox/engine extension
    const tb = svc.getState(String(sessionId)).toolbox;
    svc.setToolbox('ext-' + tag, tb.concat([{ name: 'CustomCheck', description: 'x', parameters: { type: 'object', properties: {} } }]));
    assert.ok(svc.getState('ext-' + tag).toolbox.some(f => f.name === 'CustomCheck'));
    svc.setEngine('ext-' + tag, 'node');
    assert.equal(svc.getState('ext-' + tag).engine, 'node');

    // session list contains our sessions
    assert.ok(svc.listSessions().includes('ext-' + tag));
  } finally {
    for (const c of created) {
      try { await c?.dispose?.(); } catch (eror) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
  }
  const tag = 'int-' + Math.random().toString(36).slice(2, 10);
  const sessions = [];

  const result = await runTask({
    prompt: 'probe guardrail orchestration check ' + tag,
    responses: ['done'],
    before(agent) {
      if (agent) sessions.push(agent.session?.id ?? agent.id);
    }
  });

  assert.ok(result && Array.isArray(result.requests));
  assert.ok(result.requests.length >= 1, 'expected at least one request');
  assert.ok(Array.isArray(result.events));

  const req0 = result.requests[0];
  assert.ok(Array.isArray(req0.messages));
  assert.ok(req0.messages.length >= 1);
  const textBlobs = JSON.stringify(req0.messages);
  assert.ok(textBlobs.includes('probe guardrail orchestration check ' + tag));

  // plugin service is available in the real host and its state reflects guard evaluations
  const svc = ctx.reflect.get('guardagentOrchestration');
  assert.ok(svc && typeof svc.guard === 'function');
  assert.ok(Array.isArray(svc.listSessions()));
  assert.ok(typeof svc.getState === 'function');

  const sid = sessions[0] ?? ('shared-default-' + tag);
  const positive = await svc.guard(String(sid), 'input-q-' + tag, 'output-o-' + tag, {
    role: 'nursing',
    requests: ['deny digagnosis-' + tag],
    engine: 'python',
    maxDebugIterations: 3,
    guardrail: async () => ({ ok: true, label: 1, reasons: ['inaccessible: diagnosis'] })
  });
  assert.equal(positive.label, 1);
  assert.deepEqual(positive.reasons, ['inaccessible: diagnosis']);

  const failed = await svc.guard('fail-' + tag, 'i', 'o', {
    maxDebugIterations: 0,
    guardrail: async () => { throw new Error('SyntaxError: unexpected indent'); }
  });
  assert.equal(failed.failed, true);
  assert.ok(/SyntaxError/.test(String(failed.error)));

  const st = svc.getState(String(sid));
  assert.equal(st.lastLabel, 1);
  assert.equal(st.lastExecutionOk, true);
  assert.ok(st.requests[0].includes('digagnosis-' + tag));
}
