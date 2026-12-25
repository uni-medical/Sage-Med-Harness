export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const suffix = Math.random().toString().slice(2, 10);
    const sessionId = 'orch-runtime-' + suffix;
    const callId = (n) => 'call-' + suffix + '-' + n;

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'tool definitions must be an array');
    for (const t of ['autoresearch_state', 'autoresearch_signal', 'autoresearch_network']) {
      assert.ok(defs.some((d) => d.name === t), 'missing tool ' + t);
    }

    const runTool = async (name, args, agent) => {
      const id = callId(Math.random().toString().slice(2, 8));
      const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        ...(agent ? { agent } : {}),
      });
      const hit = batch.results.find((r) => r.callId === id);
      assert.ok(hit, 'missing tool result for ' + name);
      return hit.result;
    };

    let created = null;
    try {
      // normal path: create managed agent, add team, drive roster operations
      const c = await runTool('autoresearch_network', { op: 'create', sessionId, prompt: 'begin' });
      assert.equal(c.isError, false, c.error?.message);
      assert.equal(c.value.ok, true, JSON.stringify(c.value));
      created = true;

      const add = await runTool('autoresearch_state', { op: 'addTeam', sessionId, team: 'T1', direction: 'd0', members: ['m1', 'm2'] });
      assert.equal(add.isError, false, add.error?.message);
      assert.equal(add.value.ok, true, JSON.stringify(add.value));
      // roster must now contain T1 (version bumped from 0)
      assert.ok(add.value.rosterVersion >= 1);
      assert.ok(Array.isArray(add.value.roster) && add.value.roster.some((r) => r.team === 'T1'));

      // invalid path: propose while not in discussion is a business-level rejection
      const bad = await runTool('autoresearch_state', { op: 'propose', sessionId, kind: 'create', team: 'T2', direction: 'd1', members: ['m1'] });
      assert.equal(bad.isError, false, bad.error?.message);
      assert.equal(bad.value.ok, false);
      assert.equal(bad.value.reason, 'not_in_discussion');

      // invalid path: unknown op
      const unk = await runTool('autoresearch_state', { op: 'no_such_op', sessionId });
      assert.equal(unk.isError, false, unk.error?.message);
      assert.equal(unk.value.ok, false);
      assert.equal(unk.value.reason, 'unknown_op');

      // boundary: 10 unproductive experiments (N default = 10 per target) trigger discussion
      // derivation: window length N=10 all false => phase becomes 'discussion', discussionCount increments once
      let last;
      for (let i = 0; i < 10; i++) {
        last = await runTool('autoresearch_state', { op: 'experiment', sessionId, team: 'T1', score: -1 });
        assert.equal(last.isError, false, last.error?.message);
      }
      assert.equal(last.value.phase, 'discussion');
      assert.equal(last.value.window.length, 10);
      assert.ok(last.value.window.every((w) => w === false));
      assert.equal(last.value.champion.version, 0);

      // discussion: propose create T2; no affected existing team => accepted without endorsement on consolidate
      const prop = await runTool('autoresearch_state', { op: 'propose', sessionId, kind: 'create', team: 'T2', direction: 'd1', members: ['m1'] });
      assert.equal(prop.isError, false, prop.error?.message);
      assert.equal(prop.value.ok, true);
      assert.equal(prop.value.pending, 1);
      const con = await runTool('autoresearch_state', { op: 'consolidate', sessionId });
      assert.equal(con.isError, false, con.error?.message);
      assert.equal(con.value.ok, true);
      assert.equal(con.value.phase, 'execution');
      assert.ok(con.value.roster.some((r) => r.team === 'T2'));

      // signal tool: read-only step returns phase
      const sig = await runTool('autoresearch_signal', { sessionId });
      assert.equal(sig.isError, false, sig.error?.message);
      assert.equal(sig.value.phase, 'execution');

      // schema violation: missing required op must be protocol error
      const schemaBad = await runTool('autoresearch_state', { sessionId });
      assert.equal(schemaBad.isError, true);
    } finally {
      await runTool('autoresearch_state', { op: 'get', sessionId }).catch(() => {});
      await runTool('autoresearch_network', { op: 'stop', sessionId }).catch(() => {});
    }
  } else {
    assert.fail('unexpected role: ' + role);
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
  if (role === 'orchestration') {
    const suffix = Math.random().toString().slice(2, 10);
    const sessionId = 'orch-int-' + suffix;

    const result = await runTask({
      prompt: 'Start an AutoResearch session and check the shared state.',
      responses: [
        { tool: 'autoresearch_state', arguments: { op: 'get', sessionId } },
        'completed',
      ],
    });
    assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'expected at least 2 requests');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data.name === 'autoresearch_state');
    assert.ok(call?.data?.callId, 'missing tool/call event for autoresearch_state');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'missing tool/result for callId');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'decoded payload must be object');
    assert.equal(payload.ok, true, 'get state must succeed');
    assert.ok('phase' in payload.state || 'phase' in payload, 'state payload must expose phase');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
