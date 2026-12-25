// Independent ESM acceptance checks for the permissions role (haarf-rbac-permissions).
// No imports; only the host-injected ctx/assert/runTask are used.

function hasEnvelope(value) {
  return value !== null && typeof value === 'object';
}

function firstCallId(prefix) {
  return prefix + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // 1. Service registered by the plugin must be readable and report its identity.
  const svc = ctx.reflect.get('haarf-permissions');
  assert.ok(svc, 'haarf-permissions service should be provided');
  assert.equal(typeof svc.status, 'function');
  const st = svc.status();
  assert.equal(st.name, 'haarf-rbac-permissions');

  // 2. Tool definitions method (not property) returns an array containing the status tool.
  const defs = await ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions should be an array');
  assert.ok(defs.some((d) => d && d.name === 'haarf-permissions-status'), 'status tool should be listed');

  // 3. Normal valid call: read-only status report.
  const id1 = firstCallId('rbac-status');
  const batch1 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id1, name: 'haarf-permissions-status', arguments: JSON.stringify({}) }],
    signal: new AbortController().signal,
  });
  const hit1 = batch1.results.find((r) => r.callId === id1);
  assert.ok(hit1, 'status call result should exist');
  const item1 = hit1.result;
  assert.equal(item1.isError, false, item1.error?.message);
  assert.equal(item1.value.name, 'haarf-rbac-permissions');
  assert.equal(item1.value.auditCount, 0);

  // 4. Boundary/invalid-role call for a known scenario: role normalization must happen,
  //    and the scenario policy for an unauthorized role must be reported.
  const id2 = firstCallId('rbac-status-role');
  const batch2 = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: id2,
      name: 'haarf-permissions-status',
      arguments: JSON.stringify({ scenarioid: 'default', role: ' Read-Only ' }),
    }],
    signal: new AbortController().signal,
  });
  const hit2 = batch2.results.find((r) => r.callId === id2);
  assert.ok(hit2, 'role status call result should exist');
  const item2 = hit2.result;
  assert.equal(item2.isError, false, item2.error?.message);
  assert.equal(item2.value.role, 'read-only', 'role should be trimmed and lowercased');
  assert.equal(item2.value.scenarioid, 'default');
  assert.ok(hasEnvelope(item2.value.policy), 'policy object should be reported');

  // 5. Business-level deny path through the service: an unknown role against an empty
  //    allowlist must fail closed.
  const d = svc.check('surgery', 'default', 'order-medication');
  assert.equal(d.allow, false);
  assert.equal(d.deny, true);
  assert.equal(typeof d.reason, 'string');
  assert.ok(d.reason.length > 0);

  // 6. Boundary invalid parameters (schema-violating scenario field) must surface
  //    as a protocol-level error, distinct from business deny.
  const id3 = firstCallId('rbac-status-bad');
  const batch3 = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: id3, name: 'haarf-permissions-status', arguments: JSON.stringify({ scenarioid: 123 }) }],
    signal: new AbortController().signal,
  });
  const hit3 = batch3.results.find((r) => r.callId === id3);
  assert.ok(hit3, 'bad-argument call result should exist');
  const item3 = hit3.result;
  // Schema requires a string; invalid input must either be an isError or a closed denial,
  // never an allow.
  if (item3.isError === true) {
    assert.ok(item3.error, 'isError result should carry error');
  } else {
    assert.equal(item3.value?.success, undefined);
  }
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
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // The permissions role registers haarf-permissions-status; exercise a real agent turn
  // that invokes the tool and confirm the decoded payload via callId -> toolCallId.
  const result = await runTask({
    prompt: 'Report the current permissions policy status for scenario default.',
    responses: [
      { tool: 'haarf-permissions-status', arguments: { scenarioid: 'default' } },
      'Status reported.',
    ],
  });
  assert.ok(Array.isArray(result.requests), 'requests should be an array');
  assert.ok(result.requests.length >= 2, 'expected at least two requests');

  const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'haarf-permissions-status');
  assert.ok(call?.data?.callId, 'tool/call event with callId expected');
  const message = result.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId,
  )?.data?.message;
  assert.ok(message, 'tool/result message for toolCallId expected');
  assert.notEqual(message.isError, true);
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'payload should decode to an object');
  assert.equal(payload.name, 'haarf-rbac-permissions');
  assert.equal(payload.scenarioid, 'default');
  assert.equal(payload.auditCount, 0);

  // A second turn with an explicit role must show the normalized role in the payload.
  const result2 = await runTask({
    prompt: 'Report permissions status for the read-only role in scenario default.',
    responses: [
      { tool: 'haarf-permissions-status', arguments: { scenarioid: 'default', role: 'read-only' } },
      'Role status reported.',
    ],
  });
  assert.ok(result2.requests.length >= 2, 'expected at least two requests in the second turn');
  const call2 = result2.events.find((e) => e.type === 'tool/call' && e.data.name === 'haarf-permissions-status');
  assert.ok(call2?.data?.callId, 'second tool/call event with callId expected');
  const message2 = result2.events.find(
    (e) => e.type === 'tool/result' && e.data.message?.toolCallId === call2.data.callId,
  )?.data?.message;
  assert.ok(message2, 'second tool/result message expected');
  assert.notEqual(message2.isError, true);
  const payload2 = unwrap(message2.content);
  assert.ok(payload2 && typeof payload2 === 'object', 'second payload should decode to an object');
  assert.equal(payload2.name, 'haarf-rbac-permissions');
  assert.equal(payload2.role, 'read-only');
}
