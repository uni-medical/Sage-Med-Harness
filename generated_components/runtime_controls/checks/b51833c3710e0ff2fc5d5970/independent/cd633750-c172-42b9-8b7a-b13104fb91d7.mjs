function collectStrings(value, seen, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, seen, out);
    return;
  }
  for (const key of Object.keys(value)) collectStrings(value[key], seen, out);
}

function agentSessionId(agent) {
  const candidates = [agent?.sessionId, agent?.session?.id, agent?.id];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('turnBudgetCap');
  assert.ok(service, 'turnBudgetCap service must be registered');
  assert.equal(typeof service.setTurnInput, 'function');
  assert.equal(typeof service.resolveTurn, 'function');
  assert.equal(typeof service.clearTurn, 'function');

  const shots = [
    runId + '-shot-1',
    runId + '-shot-2',
    runId + '-shot-3',
    runId + '-shot-4',
    runId + '-shot-5'
  ];
  const sessionA = runId + '-session-A';
  const sessionB = runId + '-session-B';

  try {
    service.clearTurn();
    service.clearTurn(sessionA);
    service.clearTurn(sessionB);

    const ack = service.setTurnInput({
      screenshots: shots,
      outputConfig: { maxOutputTokens: 16000 }
    });
    assert.equal(ack.screenshotCount, 5);
    assert.equal(ack.sessionId, null);

    const selection = service.resolveTurn();
    assert.ok(selection, 'turn selection was not produced');
    assert.equal(selection.capped, true);
    assert.deepEqual(selection.screenshots, [shots[2], shots[3], shots[4]]);
    assert.equal(selection.maxOutputTokens, 4096);

    const assembled = await ctx.systemPrompt.assemble({});
    const pieces = [];
    collectStrings(assembled, new Set(), pieces);
    const promptText = pieces.join('\n');
    assert.equal(promptText.includes(shots[0]), false, 'old screenshot 1 leaked into prompt');
    assert.equal(promptText.includes(shots[1]), false, 'old screenshot 2 leaked into prompt');
    assert.ok(promptText.includes(shots[2]), 'recent screenshot 3 missing from prompt');
    assert.ok(promptText.includes(shots[3]), 'recent screenshot 4 missing from prompt');
    assert.ok(promptText.includes(shots[4]), 'recent screenshot 5 missing from prompt');
    assert.ok(promptText.includes('maxOutputTokens=4096'), 'output budget missing from prompt');
    assert.equal(promptText.includes('maxOutputTokens=16000'), false, 'caller output budget leaked into prompt');

    service.clearTurn();
    const shortAck = service.setTurnInput({ screenshots: [shots[0], shots[1]] });
    assert.equal(shortAck.screenshotCount, 2);
    const shortSelection = service.resolveTurn();
    assert.ok(shortSelection, 'short turn selection was not produced');
    assert.equal(shortSelection.capped, true);
    assert.deepEqual(shortSelection.screenshots, [shots[0], shots[1]]);
    assert.equal(shortSelection.maxOutputTokens, 4096);

    const shotsA = [runId + '-A-1', runId + '-A-2', runId + '-A-3', runId + '-A-4'];
    const shotsB = [runId + '-B-1', runId + '-B-2'];
    service.setTurnInput({ sessionId: sessionA, screenshots: shotsA });
    service.setTurnInput({ sessionId: sessionB, screenshots: shotsB });

    const selectionA = service.resolveTurn(sessionA);
    assert.ok(selectionA, 'session A selection missing');
    assert.deepEqual(selectionA.screenshots, [shotsA[1], shotsA[2], shotsA[3]]);
    assert.equal(selectionA.maxOutputTokens, 4096);

    const selectionB = service.resolveTurn(sessionB);
    assert.ok(selectionB, 'session B selection missing');
    assert.deepEqual(selectionB.screenshots, shotsB);
    assert.equal(selectionB.maxOutputTokens, 4096);

    assert.equal(service.resolveTurn(runId + '-never-set'), null);

    service.clearTurn(sessionA);
    assert.equal(service.resolveTurn(sessionA), null);
    assert.ok(service.resolveTurn(sessionB), 'clearing one session removed another session');

    service.clearTurn();
    service.setTurnInput({ screenshots: shots });
    let rejected = false;
    try {
      service.setTurnInput({ screenshots: 'not-an-array' });
    } catch (error) {
      rejected = error instanceof TypeError || error?.name === 'TypeError';
    }
    assert.ok(rejected, 'invalid screenshots must be rejected with TypeError');

    const preserved = service.resolveTurn();
    assert.ok(preserved, 'valid turn was lost after rejected input');
    assert.deepEqual(preserved.screenshots, [shots[2], shots[3], shots[4]]);
    assert.equal(preserved.maxOutputTokens, 4096);
  } finally {
    service.clearTurn();
    service.clearTurn(sessionA);
    service.clearTurn(sessionB);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const runId = globalThis.crypto.randomUUID();
  const service = ctx.reflect.get('turnBudgetCap');
  assert.ok(service, 'turnBudgetCap service must be registered');
  assert.equal(typeof service.setTurnInput, 'function');
  assert.equal(typeof service.resolveTurn, 'function');
  assert.equal(typeof service.clearTurn, 'function');

  const shots = [
    runId + '-shot-1',
    runId + '-shot-2',
    runId + '-shot-3',
    runId + '-shot-4',
    runId + '-shot-5'
  ];

  let sessionId = null;
  let hookRan = false;

  try {
    const result = await runTask({
      prompt: 'Verify per-turn screenshot window and output budget for ' + runId,
      responses: ['Context window verification completed for ' + runId + '.'],
      before: async (agent) => {
        hookRan = true;
        sessionId = agentSessionId(agent);
        if (sessionId) {
          service.setTurnInput({
            sessionId,
            screenshots: shots,
            outputConfig: { maxOutputTokens: 16000 }
          });
        }
      }
    });

    assert.ok(hookRan, 'runTask before hook was not invoked');
    assert.ok(sessionId, 'agent sessionId was not available in before hook');
    assert.ok(Array.isArray(result.requests), 'runTask did not return requests');
    assert.ok(result.requests.length >= 1, 'runTask made no model request');

    const pieces = [];
    collectStrings(result.requests[0]?.messages ?? result.requests[0], new Set(), pieces);
    const requestText = pieces.join('\n');

    assert.equal(requestText.includes(shots[0]), false, 'old screenshot 1 leaked into real turn request');
    assert.equal(requestText.includes(shots[1]), false, 'old screenshot 2 leaked into real turn request');
    assert.ok(requestText.includes(shots[2]), 'recent screenshot 3 missing from real turn request');
    assert.ok(requestText.includes(shots[3]), 'recent screenshot 4 missing from real turn request');
    assert.ok(requestText.includes(shots[4]), 'recent screenshot 5 missing from real turn request');
    assert.ok(requestText.includes('maxOutputTokens=4096'), 'output budget missing from real turn request');
    assert.equal(requestText.includes('maxOutputTokens=16000'), false, 'caller output budget leaked into real turn request');

    const resolved = service.resolveTurn(sessionId);
    assert.ok(resolved, 'service did not retain the turn selection for the real session');
    assert.equal(resolved.capped, true);
    assert.deepEqual(resolved.screenshots, [shots[2], shots[3], shots[4]]);
    assert.equal(resolved.maxOutputTokens, 4096);
  } finally {
    if (sessionId) service.clearTurn(sessionId);
    else service.clearTurn();
  }
}
