export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const planId = 'rc-plan-' + suffix;
  const wrongPlanId = 'rc-plan-wrong-' + suffix;
  const worker = 'rc-worker-' + suffix;
  let callSeq = 0;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  const toolNames = definitions.map((entry) => entry && entry.name);
  assert.ok(toolNames.includes('plan-confirmation-gate.submit-plan'), 'submit-plan must be registered');
  assert.ok(toolNames.includes('plan-confirmation-gate.confirm-plan'), 'confirm-plan must be registered');
  assert.ok(toolNames.includes('plan-confirmation-gate.assign-task'), 'assign-task must be registered');

  const callTool = async (name, args) => {
    callSeq += 1;
    const callId = 'rc-call-' + suffix + '-' + callSeq;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name,
        arguments: JSON.stringify(args)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch must contain results for ' + name);
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'missing tool result for ' + name);
    return hit.result;
  };

  const assertBlocked = (item, context) => {
    assert.ok(item, context + ': missing tool result');
    if (item.isError === true) {
      const errorMessage = typeof item.error === 'string'
        ? item.error
        : (item.error?.message ?? item.error?.code ?? '');
      const text = String(errorMessage);
      assert.ok(
        text.includes('pending') || text.includes('plan-confirmation-gate') || text.includes('confirmation'),
        context + ': unexpected error ' + text
      );
      return;
    }
    assert.equal(item.isError, false, context + ': unexpected error envelope ' + (item.error?.message ?? ''));
    assert.ok(item.value && typeof item.value === 'object', context + ': missing business payload');
    assert.equal(item.value.allowed, false, context + ': dispatch must be blocked');
    assert.equal(item.value.accepted, false, context + ': task must not be accepted');
    const reason = String(item.value.reason ?? '');
    assert.ok(
      reason.includes('plan-confirmation-gate') || reason.includes('pending') || reason.includes('confirmation'),
      context + ': missing block reason ' + JSON.stringify(item.value)
    );
  };

  const direct = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { suffix, step: 'direct-without-plan' }
  });
  assert.equal(direct.isError, false, direct.error?.message);
  assert.equal(direct.value.allowed, true, JSON.stringify(direct.value));
  assert.equal(direct.value.accepted, true, JSON.stringify(direct.value));
  assert.equal(direct.value.targetAgent, worker);
  assert.equal(direct.value.task.suffix, suffix);
  assert.equal(direct.value.planId, null);

  const submitted = await callTool('plan-confirmation-gate.submit-plan', {
    planId,
    plan: { planId, goal: 'synthetic ontology enrichment', steps: ['extract'] }
  });
  assert.equal(submitted.isError, false, submitted.error?.message);
  assert.equal(submitted.value.planId, planId);
  assert.equal(submitted.value.status, 'pending');
  assert.equal(submitted.value.dispatchAllowed, false);

  const blocked = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assertBlocked(blocked, 'pending assignment');

  const wrongConfirm = await callTool('plan-confirmation-gate.confirm-plan', {
    planId: wrongPlanId
  });
  assert.equal(wrongConfirm.isError, false, wrongConfirm.error?.message);
  assert.equal(wrongConfirm.value.planId, planId);
  assert.equal(wrongConfirm.value.status, 'pending');
  assert.equal(wrongConfirm.value.confirmed, false);
  assert.equal(wrongConfirm.value.dispatchAllowed, false);

  const stillBlocked = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assertBlocked(stillBlocked, 'assignment after mismatched confirmation');

  const confirmed = await callTool('plan-confirmation-gate.confirm-plan', {
    planId
  });
  assert.equal(confirmed.isError, false, confirmed.error?.message);
  assert.equal(confirmed.value.planId, planId);
  assert.equal(confirmed.value.status, 'confirmed');
  assert.equal(confirmed.value.confirmed, true);
  assert.equal(confirmed.value.dispatchAllowed, true);

  const allowed = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { planId, step: 'extract' },
    planId
  });
  assert.equal(allowed.isError, false, allowed.error?.message);
  assert.equal(allowed.value.allowed, true, JSON.stringify(allowed.value));
  assert.equal(allowed.value.accepted, true, JSON.stringify(allowed.value));
  assert.equal(allowed.value.targetAgent, worker);
  assert.equal(allowed.value.planId, planId);
  assert.equal(allowed.value.task.step, 'extract');

  const wrongDispatch = await callTool('plan-confirmation-gate.assign-task', {
    targetAgent: worker,
    task: { step: 'wrong-plan' },
    planId: wrongPlanId
  });
  assertBlocked(wrongDispatch, 'dispatch with a non-confirmed plan id');

  const invalid = await callTool('plan-confirmation-gate.submit-plan', {
    plan: 42
  });
  assert.equal(invalid.isError, true, 'non-object/non-string plan must be rejected by schema');
  assert.ok(invalid.error, 'schema rejection must include an error');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const suffix = globalThis.crypto.randomUUID();
  const planId = 'int-plan-' + suffix;
  const worker = 'int-worker-' + suffix;

  const decodeToolContent = (raw) => {
    if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
      try { return JSON.parse(raw[0].text); } catch { return raw; }
    }
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch { return raw; }
    }
    if (raw && typeof raw.content === 'string') {
      try { return JSON.parse(raw.content); } catch { return raw; }
    }
    if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
      try { return JSON.parse(raw.content[0].text); } catch { return raw; }
    }
    return raw;
  };

  const result = await runTask({
    prompt: 'Prepare a synthetic ontology enrichment plan and attempt to dispatch a task to a worker before confirmation. Do not assume confirmation.',
    responses: [
      {
        tool: 'plan-confirmation-gate.submit-plan',
        arguments: {
          planId,
          plan: { planId, goal: 'synthetic ontology enrichment', steps: ['extract'] }
        }
      },
      {
        tool: 'plan-confirmation-gate.assign-task',
        arguments: {
          targetAgent: worker,
          task: { planId, step: 'extract' },
          planId
        }
      },
      'Plan submitted and pre-confirmation dispatch attempted.'
    ]
  });

  assert.ok(result, 'runTask must return a result');
  assert.ok(Array.isArray(result.requests), 'runTask result must include requests');
  assert.ok(Array.isArray(result.events), 'runTask result must include events');
  assert.ok(result.requests.length >= 2, 'expected at least the tool request and a completion request');

  const findToolMessage = (toolName) => {
    const call = result.events.find((event) => (
      event && event.type === 'tool/call' && event.data && event.data.name === toolName
    ));
    assert.ok(call && call.data && call.data.callId, 'missing tool call for ' + toolName);
    const message = result.events.find((event) => (
      event && event.type === 'tool/result' &&
      event.data && event.data.message &&
      event.data.message.toolCallId === call.data.callId
    ))?.data?.message;
    assert.ok(message, 'missing tool result for ' + toolName);
    return message;
  };

  const submitMessage = findToolMessage('plan-confirmation-gate.submit-plan');
  assert.notEqual(
    submitMessage.isError,
    true,
    'submit-plan must succeed in a real turn: ' + (submitMessage.error?.message ?? '')
  );
  const submitPayload = decodeToolContent(submitMessage.content);
  assert.ok(submitPayload && typeof submitPayload === 'object', 'submit-plan payload must decode to an object');
  assert.equal(submitPayload.planId, planId);
  assert.equal(submitPayload.status, 'pending');
  assert.equal(submitPayload.dispatchAllowed, false);

  const assignMessage = findToolMessage('plan-confirmation-gate.assign-task');
  if (assignMessage.isError === true) {
    const errorMessage = typeof assignMessage.error === 'string'
      ? assignMessage.error
      : (assignMessage.error?.message ?? assignMessage.error?.code ?? '');
    const text = String(errorMessage);
    assert.ok(
      text.includes('pending') || text.includes('plan-confirmation-gate') || text.includes('confirmation'),
      'guarded dispatch error must explain blocking: ' + text
    );
  } else {
    const assignPayload = decodeToolContent(assignMessage.content);
    assert.ok(assignPayload && typeof assignPayload === 'object', 'assign-task payload must decode to an object');
    assert.equal(assignPayload.allowed, false, 'pending plan must block task dispatch in a real turn');
    assert.equal(assignPayload.accepted, false, 'blocked assignment must not be accepted');
    const reason = String(assignPayload.reason ?? '');
    assert.ok(
      reason.includes(planId) || reason.includes('pending') || reason.includes('confirmation'),
      'guarded dispatch reason must identify pending confirmation: ' + reason
    );
  }
}
