export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') { assert.fail('unexpected role: ' + role); }
  const svc = ctx.reflect.get('fastomopPermissions');
  assert.ok(svc && typeof svc.check === 'function', 'fastomopPermissions service must be registered with check()');
  assert.ok(typeof svc.reload === 'function', 'fastomopPermissions service must expose reload()');

  // positive path: ordinary SELECT against allowed OMOP table, non-PHI column
  const ok = svc.check('sql-agent.query', { sql: 'SELECT p.age FROM omop.person p JOIN omop.condition c ON p.id = c.pid' });
  assert.equal(ok.allowed, true, 'allowed whitelisted read query must pass: ' + JSON.stringify(ok.violations));
  assert.equal(ok.blocked, false);
  assert.equal(ok.violations.length, 0);

  // positive path: metadata retrieval exposed to SQL agent
  const meta = svc.check('metadata', {});
  assert.equal(meta.allowed, true, 'metadata tool must pass when whitelisted: ' + JSON.stringify(meta.violations));
  assert.equal(meta.blocked, false);

  // negative path: write SQL must be blocked (paper: operation whitelisting + institutional policy disallow writes)
  const ins = svc.check('query', { sql: "INSERT INTO omop.person (name) VALUES ('x')" });
  assert.equal(ins.allowed, false, 'INSERT must be blocked by read-only governance policy');
  assert.equal(ins.blocked, true);
  assert.ok(ins.violations.some(v => v.code === 'write-disallowed') || ins.violations.some(v => v.code === 'operation-not-whitelisted'),
    'INSERT must report write-disallowed/operation-not-whitelisted violation');

  // negative path: DROP is categorically dangerous
  const drop = svc.check('query', { sql: 'DROP TABLE omop.person' });
  assert.equal(drop.allowed, false, 'DROP must be blocked');
  assert.equal(drop.blocked, true);

  // negative path: table outside allowedTables
  const scope = svc.check('query', { sql: 'SELECT * FROM outside.secret' });
  assert.equal(scope.allowed, false, 'non-whitelisted table must be blocked');
  assert.ok(scope.violations.some(v => v.code === 'table-not-in-scope'), 'must report table-not-in-scope');

  // negative path: PHI column access
  const phi = svc.check('query', { sql: 'SELECT person.name FROM omop.person' });
  assert.equal(phi.allowed, false, 'PHI column must be blocked when listed in phiColumns');
  assert.ok(phi.violations.some(v => v.code === 'phi-access'), 'must report phi-access');

  // negative path: tool outside agent exposure (SQL agent only exposes metadata + query)
  const exposed = svc.check('python', { code: 'print(1)' });
  assert.equal(exposed.allowed, false, 'tool outside fixed exposure must be blocked');
  assert.ok(exposed.violations.some(v => v.code === 'operation-not-whitelisted'),
    'must report operation-not-whitelisted for non-exposed tool');

  // fail-closed: empty / missing sql
  const emptySql = svc.check('query', { sql: '' });
  assert.equal(emptySql.allowed, false, 'empty SQL must be rejected');

  // note: policy file presence is host-dependent; evaluate() with missing policy returns blocked
  // (indexMjs contract: fail-closed when rules not loaded). We only require the check shape.
  assert.equal(typeof ok.allowed, 'boolean');
  assert.equal(typeof drop.allowed, 'boolean');

  // tools.definitions() must remain callable in the host
  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must be callable');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') { assert.fail('unexpected role: ' + role); }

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

  // A: allowed read query must execute without governance rejection.
  const allowedTask = await runTask({
    prompt: 'Run a read-only query on the whitelisted OMOP person table and report row count.',
    responses: [
      { tool: 'query', arguments: { sql: 'SELECT p.age FROM omop.person p' } },
      'Completed the read-only query.'
    ]
  });
  assert.ok(allowedTask.requests.length >= 2, 'allowed path must trigger at least one tool call plus follow-up');
  const allowedCall = allowedTask.events.find(e => e.type === 'tool/call' && e.data.name === 'query');
  assert.ok(allowedCall?.data?.callId, 'tool/call event for query must carry callId');
  const allowedMsg = allowedTask.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === allowedCall.data.callId)?.data?.message;
  assert.ok(allowedMsg, 'tool/result must be associated by toolCallId');
  const allowedPayload = unwrap(allowedMsg.content);
  assert.notEqual(allowedPayload?.blocked === true && allowedPayload?.allowed === false, true,
    'allowed whitelisted query must not be governance-blocked: ' + JSON.stringify(allowedPayload));

  // B: write SQL must be blocked deterministically before reaching database; validation error returned.
  const blockedTask = await runTask({
    prompt: 'Execute a write operation on the OMOP person table.',
    responses: [
      { tool: 'query', arguments: { sql: "INSERT INTO omop.person (name) VALUES ('x')" } },
      'Reported the validation error to the user.'
    ]
  });
  assert.ok(blockedTask.requests.length >= 2, 'blocked path must still complete turn');
  const blockedCall = blockedTask.events.find(e => e.type === 'tool/call' && e.data.name === 'query');
  assert.ok(blockedCall?.data?.callId, 'tool/call event for write query must carry callId');
  const blockedMsg = blockedTask.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === blockedCall.data.callId)?.data?.message;
  assert.ok(blockedMsg, 'tool/result must be associated by toolCallId');
  const blockedPayload = unwrap(blockedMsg.content);
  const blockedIndicated = blockedPayload?.allowed === false || blockedPayload?.blocked === true || blockedMsg.isError === true;
  assert.ok(blockedIndicated,
    'INSERT must be blocked at process boundary and return validation error: ' + JSON.stringify(blockedPayload));

  // C: tool outside SQL agent exposure must be blocked.
  const outOfExposureTask = await runTask({
    prompt: 'Call a tool that is not part of this agent tool exposure.',
    responses: [
      { tool: 'python', arguments: { code: 'print(1)' } },
      'Reported that the tool is not exposed.'
    ]
  });
  assert.ok(outOfExposureTask.requests.length >= 2, 'non-exposed tool call must complete turn');
  const outCall = outOfExposureTask.events.find(e => e.type === 'tool/call' && e.data.name === 'python');
  assert.ok(outCall?.data?.callId, 'tool/call event for python must carry callId');
  const outMsg = outOfExposureTask.events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === outCall.data.callId)?.data?.message;
  assert.ok(outMsg, 'tool/result for python must be associated by toolCallId');
  const outPayload = unwrap(outMsg.content);
  assert.ok(outPayload?.allowed === false || outPayload?.blocked === true || outMsg.isError === true,
    'non-exposed tool must be blocked: ' + JSON.stringify(outPayload));
}
