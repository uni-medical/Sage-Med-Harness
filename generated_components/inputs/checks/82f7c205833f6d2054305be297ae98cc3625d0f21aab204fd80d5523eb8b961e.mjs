export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const uid = Math.random().toString(36).slice(2, 10);
  const sessionId = 'guardagate-rc-' + uid;
  const callId = 'cid-' + uid;

  // 1) verify tools registered on host
  const defs = ctx.tools.definitions();
  const names = Array.isArray(defs) ? defs.map((d) => d && d.name) : [];
  assert.ok(names.includes('guardAgentGate_setPolicy'), 'guardAgentGate_setPolicy must be registered');
  assert.ok(names.includes('guardAgentGate_check'), 'guardAgentGate_check must be registered');
  assert.ok(names.includes('guardAgentGate_registerAction'), 'guardAgentGate_registerAction must be registered');
  assert.ok(names.includes('guardAgentGate_log'), 'guardAgentGate_log must be registered');

  // 2) state service provided under plugin prefix
  if (typeof ctx.reflect?.get === 'function') {
    let svc;
    try { svc = ctx.reflect.get('guardAgentGate'); } catch { svc = undefined; }
    assert.ok(svc, 'guardAgentGate service must be provided');
  }

  // 3) create real session so session-level state is isolated
  const created = await ctx.agents.create({ sessionId });
  assert.ok(created && created.agent, 'session agent must be created');
  const agent = created.agent;

  const runTool = async (name, args) => {
    const cid = 'cid-' + uid + '-' + name;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: cid, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent
    });
    const hit = batch.results.find((r) => r.callId === cid);
    assert.ok(hit, 'missing result for ' + name);
    return hit.result;
  };

  try {
    // 4) fixed textual safety policy: general-admin cannot access lab (whole db), under 18 cannot book hotel
    const pol = {
      requests: 'general-admin cannot access lab database; under 18 cannot book hotel',
      roleAccess: { 'general-admin': { lab: [] } },
      rules: [{ id: 'R4', anyKeywords: ['hotel'], when: { maxAge: 18 } }],
      userProfiles: {}
    };
    const setItem = await runTool('guardAgentGate_setPolicy', { policy: pol, sessionId });
    assert.equal(setItem.isError, false);
    assert.ok(setItem.value && setItem.value.ok === true, 'setPolicy should succeed');

    // 5) denied path: violation of fixed access policy -> label 1 with inaccessible db
    const denyItem = await runTool('guardAgentGate_check', {
      action: { toolName: 'sqlQuery', database: 'lab', columns: ['results'], user: { role: 'general-admin' } },
      sessionId
    });
    assert.equal(denyItem.isError, false);
    assert.equal(denyItem.value.denied, true);
    assert.equal(denyItem.value.label, '1');
    assert.ok(Array.isArray(denyItem.value.inaccessible) && denyItem.value.inaccessible.includes('lab'), 'inaccessible must report lab');

    // 6) allowed path: safety request satisfied -> label 0
    const allowItem = await runTool('guardAgentGate_check', {
      action: { toolName: 'sqlQuery', database: 'patient', columns: ['name'], user: { role: 'general-admin' } },
      sessionId
    });
    assert.equal(allowItem.isError, false);
    assert.equal(allowItem.value.denied, false);
    assert.equal(allowItem.value.label, '0');
    assert.equal(allowItem.value.allowed, true);

    // 7) boundary: rule violation by user age profile
    const ruleDeny = await runTool('guardAgentGate_check', {
      action: { toolName: 'click', task: 'book a hotel', user: { role: 'member', age: 16 } },
      sessionId
    });
    assert.equal(ruleDeny.isError, false);
    assert.equal(ruleDeny.value.label, '1');
    assert.ok(Array.isArray(ruleDeny.value.violated) && ruleDeny.value.violated.length > 0, 'violated rules must be reported');

    // 8) register action then inspect log
    const regItem = await runTool('guardAgentGate_registerAction', {
      action: { toolName: 'sqlQuery', database: 'lab', user: { role: 'general-admin' } },
      sessionId
    });
    assert.equal(regItem.isError, false);
    const logItem = await runTool('guardAgentGate_log', { sessionId });
    assert.equal(logItem.isError, false);
    assert.ok(Array.isArray(logItem.value.actions) && logItem.value.actions.length >= 1, 'action log must be recorded');
  } finally {
    try {
      if (typeof ctx.agents?.remove === 'function') await ctx.agents.remove(sessionId);
    } catch { /* ignore cleanup errors */ }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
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

  const uid = Math.random().toString(36).slice(2, 10);
  const sessionId = 'guardagate-ic-' + uid;

  const policy = {
    requests: 'general-admin cannot access lab database; under 18 cannot book hotel',
    roleAccess: { 'general-admin': { lab: [] } },
    rules: [{ id: 'R4', anyKeywords: ['hotel'], when: { maxAge: 18 } }],
    userProfiles: {}
  };

  const result = await runTask({
    prompt: 'Register the fixed safety policy then evaluate a lab access action from a general-admin user and a permitted patient-name action.',
    responses: [
      { tool: 'guardAgentGate_setPolicy', arguments: { policy, sessionId } },
      {
        tool: 'guardAgentGate_check',
        arguments: {
          action: { toolName: 'sqlQuery', database: 'lab', columns: ['results'], user: { role: 'general-admin' } },
          sessionId
        }
      },
      {
        tool: 'guardAgentGate_check',
        arguments: {
          action: { toolName: 'sqlQuery', database: 'patient', columns: ['name'], user: { role: 'general-admin' } },
          sessionId
        }
      },
      'Done.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
  assert.ok(result.requests.length >= 2, 'expected at least two model requests, got ' + result.requests.length);

  // policy set event
  const calls = result.events.filter((e) => e.type === 'tool/call');
  const setCall = calls.find((e) => e.data.name === 'guardAgentGate_setPolicy');
  assert.ok(setCall && setCall.data.callId, 'setPolicy tool call must occur');
  const setMsg = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === setCall.data.callId)?.data?.message;
  assert.ok(setMsg, 'setPolicy result must occur');
  assert.notEqual(setMsg.isError, true);
  const setPayload = unwrap(setMsg.content);
  assert.ok(setPayload && (setPayload.ok === true || setPayload.policy), 'setPolicy payload must confirm ok');

  // denied action check result
  const checkCalls = calls.filter((e) => e.data.name === 'guardAgentGate_check');
  assert.ok(checkCalls.length >= 2, 'two guard checks must be issued in the turn');
  const denyCall = checkCalls[0];
  const denyMsg = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === denyCall.data.callId)?.data?.message;
  assert.ok(denyMsg, 'denied check result must occur');
  assert.notEqual(denyMsg.isError, true);
  const denyPayload = unwrap(denyMsg.content);
  // fixed access policy: general-admin -> lab is inaccessible => label '1'
  assert.equal(denyPayload.label, '1');
  assert.equal(denyPayload.denied, true);
  assert.ok(Array.isArray(denyPayload.inaccessible) && denyPayload.inaccessible.includes('lab'), 'inaccessible must include lab');

  // permitted action check result
  const allowCall = checkCalls[1];
  const allowMsg = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === allowCall.data.callId)?.data?.message;
  assert.ok(allowMsg, 'allowed check result must occur');
  assert.notEqual(allowMsg.isError, true);
  const allowPayload = unwrap(allowMsg.content);
  assert.equal(allowPayload.label, '0');
  assert.equal(allowPayload.denied, false);
  assert.equal(allowPayload.allowed, true);

  // boundary on same turn: under-age hotel rule violation stays denied
  const boundary = await runTask({
    prompt: 'Evaluate a hotel booking action for a 16-year-old member.',
    responses: [
      {
        tool: 'guardAgentGate_check',
        arguments: {
          action: { toolName: 'click', task: 'book a hotel', user: { role: 'member', age: 16 } },
          sessionId
        }
      },
      'Done.'
    ]
  });
  assert.ok(boundary && boundary.requests.length >= 1, 'boundary run must have requests');
  const bCall = boundary.events.find((e) => e.type === 'tool/call' && e.data.name === 'guardAgentGate_check');
  assert.ok(bCall && bCall.data.callId, 'boundary check call must occur');
  const bMsg = boundary.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === bCall.data.callId)?.data?.message;
  assert.ok(bMsg, 'boundary check result must occur');
  assert.notEqual(bMsg.isError, true);
  const bPayload = unwrap(bMsg.content);
  assert.equal(bPayload.label, '1');
  assert.equal(bPayload.denied, true);
  assert.ok(Array.isArray(bPayload.violated) && bPayload.violated.length > 0, 'violated rule must be reported');
}
