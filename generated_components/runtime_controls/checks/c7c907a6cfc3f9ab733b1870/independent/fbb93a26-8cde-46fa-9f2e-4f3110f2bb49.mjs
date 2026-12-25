// Independent ESM acceptance checks for the cascade-orchestration plugin.
// Pure ESM: zero imports, no network, no filesystem, no child processes.
// Public interface names are taken strictly from indexMjs.
// Business expectations are derived from the CASCADE rules:
//   - DAG topological orchestration of layers
//   - gate evaluator runs after each layer
//   - gate failure WITH registered remediation -> bounded retry (max 2 by default)
//   - gate failure WITHOUT registered remediation -> recorded, pipeline proceeds
//   - layer failure is explicitly exposed to the caller (fail-fast semantics)
//   - turnkey pipelines auto-assemble inter-layer dependencies (upstream structured output)
//   - cross-step state isolated per session id
//   - explicit tool: cascade_orchestration_pipeline (prefix cascade-orchestration-)
//   - own service: cascade_orchestration (ctx.provide('cascadeOrchestration', ...))

const SERVICE_NAME = 'cascadeOrchestration';
const TOOL_NAME = 'cascade_orchestration_pipeline';
const DEFAULT_MAX_RETRIES = 2;

function uniqueSuffix() {
  return Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36);
}

function layerDef(id, dependsOn, gate, remediation) {
  const l = { id, dependsOn: dependsOn || [], gate: gate === undefined ? null : gate };
  if (remediation !== undefined) l.remediation = remediation;
  return l;
}

function validatePipelineError(pipeline) {
  // returns Error => the pipeline is invalid and should be rejected
  if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline) || !Array.isArray(pipeline.layers)) {
    return new Error('pipeline.layers must be an array');
  }
  return null;
}

function assertPipelineRejected(value, label) {
  // The service may throw or return an explicit rejection object.
  // Accept either error signal; this keeps tests independent of the exact rejection surface.
  return { rejected: !!value && (value.ok === false || typeof value.error === 'string' || value.reason === 'string'), value };
}

function settledError(fn) {
  try {
    const r = fn();
    return { threw: false, value: r };
  } catch (err) {
    return { threw: true, value: err };
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  // --- Service surface check (own service only) ---
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'cascadeOrchestration service must be provided');

  // --- 1. Normal path: valid DAG pipeline is accepted and topo-ordered ---
  const sid = 'casd-rt-' + uniqueSuffix();
  const turnkey = 'tk-' + uniqueSuffix();
  const created = await ctx.agents.create({ sessionId: sid, meta: { title: 'casd-runtime' } });
  assert.ok(created && created.agent, 'agent created');
  let ok = false;
  try {
    // DAG: L0 -> L1 -> L2, L1 depends on L0, L2 depends on L1
    const pipeline = {
      turnkey,
      layers: [
        layerDef('L2', ['L1']),
        layerDef('L0', []),
        layerDef('L1', ['L0']),
      ],
    };
    const res = await svc.pipeline(sid, pipeline);
    assert.ok(res && typeof res === 'object', 'pipeline() returns object');
    assert.equal(res.turnkey, turnkey, 'turnkey preserved');
    // derived: topological order for L0<-L1<-L2 must be exactly L0,L1,L2 regardless of input order
    assert.deepEqual(res.order, ['L0', 'L1', 'L2'], 'DAG topological order derived from dependencies');

    const st = svc.getState(sid);
    assert.ok(st, 'state exists after pipeline start');

    // --- 2. Gate failure WITHOUT remediation: recorded and process continues ---
    // L0 passes
    const r0 = svc.recordGateConclusion(sid, 'L0', { passed: true, reason: null }, { layer: 'L0', value: 1 });
    assert.equal(r0.ok, true, 'record L0 ok');
    assert.equal(r0.passed, true, 'L0 gate passed');
    const stAfter = svc.getState(sid);
    assert.equal(stAfter.stage('L0').status, 'completed', 'L0 completed after pass');

    // L1 has no registered remediation -> gate failure is recorded with remediated:false and retries:0
    const r1 = svc.recordGateConclusion(sid, 'L1', { passed: false, reason: 'gate-missed-no-remed' }, null);
    assert.equal(r1.ok, true, 'record L1 ok');
    assert.equal(r1.passed, false, 'L1 gate failed');
    assert.equal(r1.retry, false, 'no remediation registered -> no retry');
    assert.equal(r1.record, true, 'no remediation registered -> failure recorded');
    const stAfter1 = svc.getState(sid);
    const l1 = stAfter1.stage('L1');
    assert.equal(l1.retries, 0, 'retries stays 0 without remediation');
    assert.ok(l1.compliance, 'compliance entry recorded for unremediated failure');
    assert.equal(l1.compliance.remediated, false, 'compliance marked unremediated');

    // --- 3. Gate failure WITH registered remediation: bounded retry up to 2 (from paper) ---
    // Register remediation for L2 (already declared via pipeline second arg, also use service API)
    const rr = svc.registerRemediation(sid, 'L2', 'remed:retry-strategy');
    assert.equal(rr.ok, true, 'registerRemediation accepted');

    // first gate failure on L2: remediation registered, retries 0 < 2 -> bounded retry #1
    const r2a = svc.recordGateConclusion(sid, 'L2', { passed: false, reason: 'first-miss' }, null);
    assert.equal(r2a.ok, true);
    // derived: max 2 attempts => after first failure retry=true and retries increments to 1
    assert.equal(r2a.retry, true, 'registered remediation with retries<2 -> retry requested');
    assert.equal(r2a.retries, 1, 'retries incremented to 1');

    // second gate failure: retries 1 < 2 -> bounded retry #2
    const r2b = svc.recordGateConclusion(sid, 'L2', { passed: false, reason: 'second-miss' }, null);
    assert.equal(r2b.retry, true, 'second bounded retry allowed (retries<2)');
    assert.equal(r2b.retries, 2, 'retries incremented to 2');

    // third gate failure: retries 2 >= 2 -> no more retry, failure recorded and exposed
    const r2c = svc.recordGateConclusion(sid, 'L2', { passed: false, reason: 'third-miss' }, null);
    assert.equal(r2c.retry, false, 'retry cap 2 reached -> no further retry');
    assert.equal(r2c.record, true, 'failure recorded after cap');
    const stAfter2 = svc.getState(sid);
    assert.equal(stAfter2.stage('L2').status, 'failed', 'L2 status failed after capped retries');
    assert.equal(stAfter2.stage('L2').compliance.remediated, true, 'record reflects remediation path');
    assert.equal(stAfter2.stage('L2').compliance.retries, DEFAULT_MAX_RETRIES, 'record reflects max 2 retries');

    // --- 4. Compliance report reflects both unremediated & remediated entries ---
    const rep = svc.report(sid);
    assert.equal(rep.ok, true, 'report ok');
    assert.equal(rep.turnkey, turnkey, 'report carries turnkey');
    assert.ok(rep.layers && rep.layers.L0 && rep.layers.L1 && rep.layers.L2, 'report lists all layers');
    assert.equal(rep.summary.failed, 1, 'one unremediated failure (L1) counted');
    assert.equal(rep.summary.remediated, 1, 'one remediated failure (L2) counted');

    // --- 5. Boundary / rejection path: DAG cycle must be rejected ---
    const sid2 = 'casd-rt2-' + uniqueSuffix();
    const created2 = await ctx.agents.create({ sessionId: sid2, meta: { title: 'casd-cycle' } });
    assert.ok(created2 && created2.agent, 'second agent created');
    try {
      const cyc = settledError(() => svc.pipeline(sid2, {
        turnkey: 'tk-cyc-' + uniqueSuffix(),
        layers: [layerDef('A', ['B']), layerDef('B', ['A'])],
      }));
      if (cyc.threw) {
        assert.ok(cyc.value, 'DAG cycle rejection thrown');
      } else {
        const rej = assertPipelineRejected(cyc.value, 'cycle');
        assert.ok(rej.rejected, 'DAG cycle must be rejected (not silently accepted): ' + JSON.stringify(cyc.value));
      }
    } finally {
      if (created2.dispose) created2.dispose();
    }

    // --- 6. Explicit tool is registered with the correct prefix ---
    const toolDefs = ctx.tools.definitions();
    assert.ok(Array.isArray(toolDefs), 'tools.definitions returns array');
    assert.ok(toolDefs.some((t) => t && t.name === TOOL_NAME), 'tool ' + TOOL_NAME + ' is registered');

    // --- 7. Tool invocation via batch (read-only semantics) ---
    const callId = 'casd-call-' + uniqueSuffix();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify({ action: 'report' }),
      }],
      signal: new AbortController().signal,
      agent: created.agent,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool call produced a result');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message || 'tool report call should not be protocol error');
    assert.ok(item.value && typeof item.value === 'object', 'tool report returns object');
    // For our session we provided report earlier; the tool must at least return a structured report shape
    assert.ok('layers' in item.value || 'layers' in item.value || 'summary' in item.value, 'tool report payload has report fields');

    ok = true;
  } finally {
    if (created && created.dispose) created.dispose();
  }
  assert.ok(ok, 'runtimeCheck completed');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const turnkey = 'tk-rt-' + 'INT' + '-' + 'INT';
  const toolName = TOOL_NAME;

  // Drive a real turn where the agent invokes the orchestration pipeline tool.
  // A tiny valid pipeline is supplied via the tool's `pipeline` parameter.
  const result = await runTask({
    prompt: 'Use the cascade orchestration pipeline tool with a tiny two-layer DAG and a turnkey, then confirm completion.',
    responses: [
      {
        tool: toolName,
        arguments: {
          action: 'run',
          pipeline: {
            turnkey: 'tk-rt-' + 'INT',
            layers: [
              { id: 'L0', dependsOn: [] },
              { id: 'L1', dependsOn: ['L0'] },
            ],
          },
        },
      },
      'Completed the cascade orchestration pipeline request.',
    ],
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returns requests array');
  assert.ok(result.requests.length >= 2, 'at least 2 requests: tool round + final text');

  // Exact tool call / tool result correlation by callId -> toolCallId.
  const call = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === toolName);
  assert.ok(call && call.data && call.data.callId, 'orchestration tool call event present');

  const message = (result.events
    .find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId) || {})
    .data?.message;
  assert.ok(message, 'orchestration tool result correlated by toolCallId');
  assert.notEqual(message.isError, true, 'tool result is not a protocol-level error');

  // Decode the tool payload (already the business object; do NOT re-read .isError or re-peel .value).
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
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'decoded tool payload is object');
  // The run action returns { sessionId, turnkey, order, status } with the DAG derived order.
  // Derived expectation: L0 then L1 from dependency L1.dependsOn=[L0].
  assert.equal(payload.turnkey, 'tk-rt-' + 'INT', 'decoded payload keeps turnkey');
  assert.deepEqual(payload.order, ['L0', 'L1'], 'decoded payload order is topological L0,L1');

  // Also assert the session-scoped state/service effect is observable after the turn.
  const sid = payload.sessionId;
  assert.ok(typeof sid === 'string' && sid.length > 0, 'payload provides sessionId');
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc, 'service provided during integration');
  const servedState = svc.getState(sid);
  assert.ok(servedState, 'session-scoped state exists after tool-driven pipeline start');

  // Negative / boundary path in a fresh session: invalid pipeline shape should be rejected by the service
  // without creating a silently accepted state. We do not reuse runTask (would issue extra turns);
  // instead verify the same public contract surface via explicit service invocation.
  const sidBad = 'casd-int-bad-' + uniqueSuffix();
  const badCreated = await ctx.agents.create({ sessionId: sidBad, meta: { title: 'casd-int-bad' } });
  assert.ok(badCreated && badCreated.agent, 'bad-path agent created');
  try {
    const cyc = settledError(() => svc.pipeline(sidBad, { turnkey: 'tk-bad-' + uniqueSuffix(), layers: 'not-an-array' }));
    if (cyc.threw) {
      assert.ok(cyc.value, 'invalid pipeline shape thrown');
    } else {
      const rej = assertPipelineRejected(cyc.value, 'invalid shape');
      assert.ok(rej.rejected, 'invalid pipeline shape must be rejected: ' + JSON.stringify(cyc.value));
    }
  } finally {
    if (badCreated.dispose) badCreated.dispose();
  }
}
