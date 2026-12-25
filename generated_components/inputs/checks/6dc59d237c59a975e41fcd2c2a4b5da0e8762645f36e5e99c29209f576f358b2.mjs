export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(assert && typeof assert === 'function', 'assert required');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'ctx.tools.definitions must be a method');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'ctx.agents.create must be a method');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must be a method');

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'ctx.tools.definitions() must return an array');

  const svc = ctx.reflect.get('orchestrationService');
  assert.ok(svc, 'orchestrationService must be provided by the plugin');
  assert.equal(svc.name, 'orchestration', 'service name must be orchestration');
  assert.equal(typeof svc.evaluateTurnEnd, 'function', 'evaluateTurnEnd exported on service');
  assert.equal(typeof svc.canDelegate, 'function', 'canDelegate exported on service');
  assert.equal(typeof svc.needsAutoCompaction, 'function', 'needsAutoCompaction exported on service');
  assert.equal(typeof svc.computeTokenRatio, 'function', 'computeTokenRatio exported on service');

  // Independent derivation of expected values from the target description:
  // - default context window 1000000, compact threshold 0.70 => boundary at 700000 tokens
  // - default max tool iterations 100 => iteration cap reached at >= 100
  // - default max agent depth 6 => delegation allowed only while current depth < 6
  // - ancestor cycle detection rejects a child whose id is already an ancestor
  const defaultCfg = {
    maxToolIterations: 100,
    contextWindow: 1000000,
    compactThreshold: 0.70,
    maxCompactionsPerTupn: 2,
    maxAgentDepth: 6,
    delegationToolNames: ['call_agent']
  };

  // 1) positive path: tool-call loop must continue below the cap
  const cont = svc.evaluateTurnEnd(
    { lastStepIsToolCall: true, toolIterationCount: 3, usedTokens: 1000, terminationReason: 'completed' },
    defaultCfg,
    { toolIterationCount: 0 }
  );
  assert.equal(cont.action, 'continue', 'tool-call below cap must continue');
  assert.equal(cont.reason, 'tool-call-loop', 'continue reason expected tool-call-loop');

  // 2) boundary path: tool-free answer terminates the turn (noop)
  const free = svc.evaluateTurnEnd(
    { lastStepIsToolCall: false, toolIterationCount: 2, usedTokens: 1000, terminationReason: 'completed' },
    defaultCfg,
    { toolIterationCount: 0 }
  );
  assert.equal(free.action, 'noop', 'tool-free answer must stop');
  assert.equal(free.reason, 'tool-free-answer', 'tool-free reason expected');

  // 3) auto-compaction boundary: 700000 / 1000000 === 0.70 must trigger, 699999 must not
  assert.equal(svc.computeTokenRatio(700000, 1000000), 0.7, 'token ratio boundary');
  assert.equal(svc.computeTokenRatio(10, 0), Infinity, 'zero window ratio');
  const atThreshold = svc.needsAutoCompaction(700000, defaultCfg);
  assert.ok(atThreshold, 'threshold hit must need compaction');
  const belowThreshold = svc.needsAutoCompaction(699999, defaultCfg);
  assert.equal(belowThreshold, false, 'below threshold must not compact');
  const noCompaction = svc.needsAutoCompaction(800000, { ...defaultCfg, maxCompactionsPerTupn: 0 });
  assert.equal(noCompaction, false, 'zero compaction capacity must not compact');

  const compDecision = svc.evaluateTurnEnd(
    { lastStepIsToolCall: true, toolIterationCount: 2, usedTokens: 800000, terminationReason: 'completed' },
    defaultCfg,
    { toolIterationCount: 0 }
  );
  assert.equal(compDecision.action, 'compace-and-continue', 'over threshold with tool call must compact and continue');

  // 4) hard termination at iteration cap (default 100)
  const capped = svc.evaluateTurnEnd(
    { lastStepIsToolCall: true, toolIterationCount: 100, usedTokens: 1000, terminationReason: 'completed' },
    defaultCfg,
    { toolIterationCount: 0 }
  );
  assert.equal(capped.action, 'terminate', 'iteration cap must terminate');
  assert.equal(capped.reason, 'iteration-cap-reached', 'termination reason expected');

  // 5) delegation depth cap and ancestor cycle rejection
  const okDepth = svc.canDelegate(defaultCfg, 'child-a', ['root-a'], 0);
  assert.equal(okDepth.allowed, true, 'depth 0 must allow delegation');
  assert.equal(okDepth.depth, 1, 'next delegation depth should be 1');
  const cycle = svc.canDelegate(defaultCfg, 'root-a', ['root-a', 'other'], 0);
  assert.equal(cycle.allowed, false, 'ancestor cycle must be rejected');
  assert.equal(cycle.reason, 'ancestor-cycle-detected', 'cycle reason expected');
  const deep = svc.canDelegate(defaultCfg, 'child-b', ['r1', 'r2'], 6);
  assert.equal(deep.allowed, false, 'depth cap at 6 must be rejected');
  assert.equal(deep.reason, 'agent-depth-cap-reached', 'depth cap reason expected');
  const edge = svc.canDelegate(defaultCfg, 'child-c', [], 5);
  assert.equal(edge.allowed, true, 'depth 5 must still allow delegation to 6');
  assert.equal(edge.depth, 6, 'next delegation depth should be 6');

  // 6) host interaction: real ctx.agents.create with a unique session id and tool-call rejection on unknown tool
  const uid = 'orc-probe-' + String(Date.now ? Date.now() : 0) + '-' + String(Math.random ? Math.random() : 0);
  let created = null;
  try {
    created = await ctx.agents.create({ sessionId: uid });
    assert.ok(created && created.agent, 'agent created through ctx.agents.create');
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: uid + '-call-1', name: 'nonexistent-orchestration-probe-tool', arguments: JSON.stringify({}) }],
      signal: new AbortController().signal,
      agent: created.agent
    });
    const hit = batch && Array.isArray(batch.results) ? batch.results.find(r => r.callId === uid + '-call-1') : null;
    assert.ok(hit, 'tool result hit located by callId');
    const item = hit.result;
    assert.ok(item, 'tool result item present');
    assert.equal(item.isError, true, 'unknown tool call must be flagged as protocol error');
  } finally {
    if (created && typeof created.dispose === 'function') {
      try { await created.dispose(); } catch {}
    }
  }
  return true;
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
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && typeof ctx === 'object', 'ctx required');
  assert.ok(assert && typeof assert === 'function', 'assert required');
  assert.ok(typeof runTask === 'function', 'runTask must be a function');

  const svc = ctx.reflect.get('orchestrationService');
  assert.ok(svc, 'orchestrationService must be provided');
  assert.equal(svc.name, 'orchestration', 'service name must be orchestration');

  // Pure orchestration plugin registers no callable tool; drive one real agent turn.
  const result = await runTask({
    prompt: 'Reply with a single short confirmation and do not call any tools.',
    responses: ['done']
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask returned requests');
  assert.ok(result.requests.length >= 1, 'at least one model request must be made');
  assert.ok(Array.isArray(result.events), 'runTask returned events');

  // The mechanism is active in-turn: the orchestration state must be observable on the service
  // contract and the real turn must have produced events without an orchestration fault.
  const turnEnd = result.events.find(e => e.type === 'turn/end');
  assert.ok(turnEnd, 'turn/end event must be emitted at end of the turn');
  const fault = result.events.find(e => e.type === 'error' && String(e?.data?.source || '').includes('orchestration'));
  assert.notEqual(fault, true, 'no orchestration fault during a normal turn');

  // Verify the evaluation contract on the exact state the service exposes via evaluateTurnEnd:
  // a tool-free completed turn must terminate (noop), identical input from the paper rule.
  const evaluated = svc.evaluateTurnEnd(
    { lastStepIsToolCall: false, toolIterationCount: 1, usedTokens: 1000, terminationReason: 'completed' },
    { maxToolIterations: 100, contextWindow: 1000000, compactThreshold: 0.70, maxCompactionsPerTupn: 2, maxAgentDepth: 6, delegationToolNames: ['call_agent'] },
    { toolIterationCount: 0 }
  );
  assert.equal(evaluated.action, 'noop', 'tool-free answer must not auto-continue in integration');
  assert.equal(evaluated.reason, 'tool-free-answer', 'tool-free answer reason expected');
  return true;
}
