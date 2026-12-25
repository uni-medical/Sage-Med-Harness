export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'orchestration') {
    const check = (cond, msg) => { if (!cond) assert.fail(msg); };
    const service = ctx.reflect.get('medSciStageOrch');
    assert.ok(service && typeof service.begin === 'function' && typeof service.reportGate === 'function' && typeof service.status === 'function', 'medSciStageOrch service must be mounted');

    const defs = ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');
    const names = [];
    for (const d of defs) {
      if (typeof d === 'string') names.push(d);
      else if (d && typeof d.name === 'string') names.push(d.name);
      else if (d && d.tool && typeof d.tool.name === 'string') names.push(d.tool.name);
    }
    for (const t of ['medSciStageOrch_plan', 'medSciStageOrch_report', 'medSciStageOrch_status']) {
      assert.ok(names.includes(t), 'missing tool ' + t);
    }

    const Controller = globalThis.AbortController;
    assert.ok(typeof Controller === 'function', 'AbortController unavailable');
    const signal = new Controller().signal;
    const token = 'orch_' + Math.floor(Math.random() * 1e9) + '_' + Date.now();
    const sessionId = 'medSciStageOrch_rt_' + token;

    let created = null;
    try {
      created = await ctx.agents.create({ sessionId });
      const agent = created && created.agent ? created.agent : created;
      assert.ok(agent && typeof agent.followup === 'function', 'ctx.agents.create must return an agent');

      // Positive path: register a two-stage plan bound to this agent session.
      const begin = await service.begin({
        agent,
        task: 'Runtime check manuscript ' + token,
        plan: [
          { skill: 'rt_draft', gate: 'rt_number_gate' },
          { skill: 'rt_package', gate: 'rt_package_gate' }
        ]
      });
      assert.equal(begin.accepted, true);
      assert.equal(begin.status, 'planned');
      assert.equal(begin.totalStages, 2);
      assert.equal(begin.sessionId, sessionId);

      // Status tool must read the same agent-bound session state.
      const statusCallId = 'call_' + Math.floor(Math.random() * 1e9) + '_' + Date.now();
      const statusBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: statusCallId, name: 'medSciStageOrch_status', arguments: JSON.stringify({}) }],
        signal,
        agent
      });
      assert.ok(statusBatch && Array.isArray(statusBatch.results), 'ctx.tools.execute must return results');
      const statusHit = statusBatch.results.find((r) => r.callId === statusCallId);
      assert.ok(statusHit, 'status tool result must be matched by callId');
      assert.equal(statusHit.result.isError, false);
      const statusValue = statusHit.result.value;
      assert.equal(statusValue.ok, true);
      assert.equal(statusValue.status, 'planned');
      assert.equal(statusValue.totalStages, 2);
      assert.equal(statusValue.currentStage.skill, 'rt_draft');
      assert.equal(statusValue.currentStage.gate, 'rt_number_gate');

      // Boundary/reject path 1: a second plan on the same session must be rejected.
      const dupCallId = 'call_' + Math.floor(Math.random() * 1e9) + '_' + Date.now();
      const dupBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: dupCallId, name: 'medSciStageOrch_plan', arguments: JSON.stringify({ task: 'duplicate', plan: [{ skill: 'other', gate: 'other_gate' }] }) }],
        signal,
        agent
      });
      const dupHit = dupBatch.results.find((r) => r.callId === dupCallId);
      assert.ok(dupHit, 'plan tool result must be matched by callId');
      assert.equal(dupHit.result.isError, false);
      assert.equal(dupHit.result.value.accepted, false);
      assert.equal(dupHit.result.value.reason, 'active_plan_exists');

      // Boundary/reject path 2: a gate verdict before the stage is running must be rejected.
      const preCallId = 'call_' + Math.floor(Math.random() * 1e9) + '_' + Date.now();
      const preBatch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: preCallId, name: 'medSciStageOrch_report', arguments: JSON.stringify({ passed: true, gateId: 'rt_number_gate', artifacts: ['rt-check-artifact.txt'] }) }],
        signal,
        agent
      });
      const preHit = preBatch.results.find((r) => r.callId === preCallId);
      assert.ok(preHit, 'report tool result must be matched by callId');
      assert.equal(preHit.result.isError, false);
      assert.equal(preHit.result.value.accepted, false);
      assert.equal(preHit.result.value.reason, 'stage_not_running');

      // Rejected calls must not mutate plan state.
      const afterReject = await service.status({ agent });
      assert.equal(afterReject.ok, true);
      assert.equal(afterReject.status, 'planned');
      assert.equal(afterReject.pendingGate, null);
      assert.equal(afterReject.gateIssue, null);

      // Session isolation: another session id must see no plan.
      const other = await service.status({ sessionId: 'medSciStageOrch_other_' + token });
      assert.equal(other.ok, false);
      assert.equal(other.reason, 'no_plan');
    } finally {
      let dispose = created && typeof created.dispose === 'function' ? created.dispose : null;
      if (!dispose && created && created.agent && typeof created.agent.dispose === 'function') dispose = created.agent.dispose.bind(created.agent);
      if (dispose) {
        try { await dispose(); } catch (e) {}
      }
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function unwrap(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (e) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (e) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (e) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (e) { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'orchestration') {
    const token = 'orch_int_' + Math.floor(Math.random() * 1e9) + '_' + Date.now();
    const result = await runTask({
      prompt: 'Prepare a manuscript with staged planning for ' + token + ' using medSciStageOrch_plan with task "integration check" and plan [{skill:"draft",gate:"number_gate"},{skill:"verify",gate:"citation_gate"}] then confirm completion.',
      responses: [
        {
          tool: 'medSciStageOrch_plan',
          arguments: {
            task: 'integration check ' + token,
            plan: [
              { skill: 'draft', gate: 'number_gate' },
              { skill: 'verify', gate: 'citation_gate' }
            ]
          }
        },
        'Plan registered.'
      ]
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return requests');
    assert.ok(result.requests.length >= 2, 'expected at least two requests');
    assert.ok(Array.isArray(result.events), 'runTask must return events');

    const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medSciStageOrch_plan');
    assert.ok(call && call.data.callId, 'tool/call for medSciStageOrch_plan must carry callId');
    const message = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, 'tool/result must be matched by toolCallId');
    assert.notEqual(message.isError, true);
    const payload = unwrap(message.content);
    assert.ok(payload && typeof payload === 'object', 'plan tool payload must decode to an object');
    assert.equal(payload.accepted, true);
    assert.equal(payload.status, 'planned');
    assert.equal(payload.totalStages, 2);
    assert.ok(typeof payload.sessionId === 'string' && payload.sessionId.length > 0, 'plan payload must carry sessionId');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
