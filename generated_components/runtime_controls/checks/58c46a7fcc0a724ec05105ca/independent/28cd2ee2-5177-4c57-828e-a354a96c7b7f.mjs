const SERVICE_NAME = 'ctxmemAssembly';
const SECTION_NAME = 'ctxmem-assembly-state';
const STATE_MARKER = '[' + SECTION_NAME + ':state]';

function getService(ctx) {
  if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
    const found = ctx.reflect.get(SERVICE_NAME);
    if (found) return found;
  }
  if (ctx && ctx[SERVICE_NAME]) return ctx[SERVICE_NAME];
  return null;
}

function optionsOf(view, argument) {
  if (!view || !Array.isArray(view.questions)) return [];
  const question = view.questions.find((item) => item && item.argument === argument);
  if (!question || !Array.isArray(question.candidates)) return [];
  return question.candidates.map((item) => item.value);
}

function allCandidateValues(view) {
  const out = [];
  if (!view || !Array.isArray(view.questions)) return out;
  for (const question of view.questions) {
    if (!question || !Array.isArray(question.candidates)) continue;
    for (const candidate of question.candidates) out.push(candidate.value);
  }
  return out;
}

function collectStrings(node, out, depth) {
  if (depth > 12 || node === null || node === undefined) return;
  if (typeof node === 'string') { out.push(node); return; }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectStrings(item, out, depth + 1);
    return;
  }
  let keys;
  try { keys = Object.keys(node); } catch (error) { return; }
  for (const key of keys) {
    const value = node[key];
    if (typeof value === 'string') out.push(value);
    else if (value !== null && typeof value === 'object') collectStrings(value, out, depth + 1);
  }
}

function connectedText(node) {
  const parts = [];
  collectStrings(node, parts, 0);
  return parts.join('\n');
}

function requestsText(result) {
  const parts = [];
  if (result && Array.isArray(result.requests)) {
    for (const request of result.requests) collectStrings(request, parts, 0);
  }
  return parts.join('\n');
}

function agentSessionIds(input) {
  const ids = [];
  const add = (value) => {
    if (typeof value === 'string' && value.trim().length > 0 && !ids.includes(value)) ids.push(value);
  };
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 3 || Array.isArray(node)) return;
    add(node.sessionId);
    add(node.sessionID);
    if (typeof node.session === 'string') add(node.session);
    if (node.session && typeof node.session === 'object') {
      add(node.session.id);
      add(node.session.sessionId);
    }
    if (node.context && typeof node.context === 'object') {
      add(node.context.sessionId);
      if (node.context.session && typeof node.context.session === 'object') add(node.context.session.id);
    }
    if (node.request && typeof node.request === 'object') add(node.request.sessionId);
    add(node.id);
    if (node.agent && typeof node.agent === 'object') visit(node.agent, depth + 1);
  };
  visit(input, 0);
  return ids;
}

export async function runtimeCheck(ctx, assert, { role }) {
  const service = getService(ctx);
  assert.ok(service, 'ctxmemAssembly service is registered in the host');
  assert.equal(typeof service.prepare, 'function', 'prepare is exposed by the service');
  assert.equal(typeof service.settel, 'function', 'settel is exposed by the service');
  assert.equal(typeof service.resolveOwnership, 'function', 'resolveOwnership is exposed by the service');
  assert.equal(typeof service.get, 'function', 'get is exposed by the service');
  assert.equal(typeof service.clear, 'function', 'clear is exposed by the service');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble is available');

  const unique = globalThis.crypto.randomUUID();
  const sid = 'ctxmem-runtime-' + unique;
  let sid2 = null;
  const csvPath = 'data-' + unique + '.csv';
  const prefix = '{"pick":"beta","rows":3}';
  const longResult = prefix + 'A'.repeat(1200 - prefix.length) + 'TAIL';

  try {
    const view = service.prepare({
      sessionId: sid,
      request: 'Read alpha_reader for ' + csvPath + '; column: age; sort_column: score; limit: 42; turn on; named "alpha_reader"; call "filesrv"; 50%',
      tool: {
        name: 'alpha_reader',
        server: 'filesrv',
        description: 'Reads delimited tables.',
        schema: {
          type: 'object',
          properties: {
            input_path: { type: 'string', description: 'Delimited table file path' },
            column: { type: 'string', description: 'Table column to inspect' },
            sort_column: { type: 'string', description: 'Table column to sort by' },
            limit: { type: 'number', description: 'Maximum rows' },
            label: { type: 'string', description: 'Free label or search name' },
            flag: { type: 'boolean', description: 'Turns the option on or off' },
            mode: { type: 'string', enum: ['fast', 'safe'], description: 'One of: fast, safe' }
          },
          required: ['input_path', 'column']
        }
      },
      environment: { csvHeaders: { [csvPath]: ['id', 'age', 'score', 'rank'] } },
      steps: [{ call: 'previous_tool({"x":1})', result: longResult }]
    });

    assert.ok(view && Array.isArray(view.questions), 'prepare returns the bounded question state');
    // request source
    assert.ok(optionsOf(view, 'input_path').includes(csvPath), 'request path candidate offered');
    // request label plus environment CSV header
    assert.ok(optionsOf(view, 'column').includes('age'), 'request/environment column candidate offered');
    // label sharing: column label reaches sort_column and sort_column label offers score
    assert.ok(optionsOf(view, 'sort_column').includes('age'), 'column label candidate reaches sort_column');
    assert.ok(optionsOf(view, 'sort_column').includes('score'), 'sort_column label candidate offered');
    // request numeric plus fixed-rule percent 50% -> 0.5
    assert.ok(optionsOf(view, 'limit').includes(42), 'numeric request candidate 42 offered');
    assert.ok(optionsOf(view, 'limit').includes(0.5), 'fixed-rule percent candidate 0.5 offered');
    // request boolean on
    assert.ok(optionsOf(view, 'flag').includes(true), 'boolean on candidate offered');
    // schema enum
    assert.ok(optionsOf(view, 'mode').includes('fast') && optionsOf(view, 'mode').includes('safe'), 'schema enum candidates offered');
    // earlier step result candidate
    assert.ok(optionsOf(view, 'label').includes('beta'), 'earlier step result value offered as candidate');
    // tool and server names filtered out of all candidates
    const allCandidates = allCandidateValues(view);
    assert.equal(allCandidates.includes('alpha_reader'), false, 'tool name is not offered as a candidate');
    assert.equal(allCandidates.includes('filesrv'), false, 'server name is not offered as a candidate');
    // value capacity and ownership: age written once, claimed by column and sort_column
    const ownershipAge = view.ownershipQuestions.find((item) => item.value === 'age');
    assert.ok(ownershipAge, 'ownership question generated for shared age value');
    assert.deepEqual(ownershipAge.arguments, ['column', 'sort_column'], 'contending arguments are column and sort_column');
    assert.equal(ownershipAge.threshold, 0.7, 'ownership threshold is 0.7');
    assert.equal(view.usedValues.length, 0, 'no used values before settling');
    // state text content and 1200 char truncation
    assert.ok(view.stateText.includes(STATE_MARKER), 'state text contains the section marker');
    assert.ok(view.stateText.includes('Tool name: alpha_reader'), 'state text contains the tool name');
    assert.ok(view.stateText.includes('previous_tool'), 'state text contains the prior call');
    assert.ok(view.stateText.includes('{"pick":"beta"'), 'state text contains the prior result prefix');
    assert.ok(view.stateText.includes('A'.repeat(50)), 'state text contains prior result content inside 1,200 chars');
    assert.equal(view.stateText.includes('TAIL'), false, 'state text excludes prior result content beyond 1,200 chars');

    // dynamic prompt injection
    const assembled = await ctx.systemPrompt.assemble({});
    const assembledText = connectedText(assembled);
    assert.ok(assembledText.includes(STATE_MARKER), 'prepared state is injected into systemPrompt');
    assert.ok(assembledText.includes(csvPath), 'injected state contains the csv path');
    assert.ok(assembledText.includes('previous_tool'), 'injected state contains the prior call');
    assert.ok(assembledText.includes('A'.repeat(50)), 'injected state contains truncated prior result');
    assert.equal(assembledText.includes('TAIL'), false, 'injected state excludes truncated tail');

    // rejection and boundary paths
    const noState = service.settel({ sessionId: 'unprepared-' + unique, argument: 'column', value: 'age' });
    assert.equal(noState.accepted, false, 'settle without prepared state rejected');
    assert.equal(noState.reason, 'no-prepared-state', 'no-prepared-state reason');

    const unknown = service.settel({ sessionId: sid, argument: 'does_not_exist', value: 'x' });
    assert.equal(unknown.accepted, false, 'unknown argument rejected');
    assert.equal(unknown.reason, 'unknown-argument', 'unknown-argument reason');

    const notAllowed = service.settel({ sessionId: sid, argument: 'flag', value: false });
    assert.equal(notAllowed.accepted, false, 'value outside the candidate set rejected');
    assert.equal(notAllowed.reason, 'not-allowed', 'not-allowed reason');

    const badNumber = service.settel({ sessionId: sid, argument: 'limit', value: 'not_a_number' });
    assert.equal(badNumber.accepted, false, 'non-numeric value for a number argument rejected');
    assert.equal(badNumber.reason, 'invalid-value', 'invalid-value reason');

    const directHijack = service.settel({ sessionId: sid, argument: 'sort_column', value: 'age' });
    assert.equal(directHijack.accepted, false, 'direct settle of a contested value rejected');
    assert.equal(directHijack.reason, 'ownership-required', 'ownership-required reason');

    // normal settle: limit 42 written once, so capacity 1 and exhausts on first use
    const settledLimit = service.settel({ sessionId: sid, argument: 'limit', value: 42 });
    assert.equal(settledLimit.accepted, true, 'settle of limit 42 accepted');
    const used42 = settledLimit.view.usedValues.find((item) => item.value === 42);
    assert.ok(used42, 'used value 42 tracked');
    assert.deepEqual(used42, { value: 42, used: 1, capacity: 1, exhausted: true }, '42 capacity equals one request write and is exhausted');
    assert.equal(optionsOf(settledLimit.view, 'limit').includes(42), false, 'exhausted value is not offered again');
    const again = service.settel({ sessionId: sid, argument: 'limit', value: 42 });
    assert.equal(again.accepted, false, 'already settled argument rejected');
    assert.equal(again.reason, 'already-settled', 'already-settled reason');

    // ownership decision below threshold is rejected
    const low = service.resolveOwnership({ sessionId: sid, value: 'age', argument: 'column', probability: 0.6999 });
    assert.equal(low.accepted, false, 'probability 0.6999 below threshold is rejected');
    assert.equal(low.reason, 'below-threshold', 'below-threshold reason');
    assert.equal(low.view.usedValues.some((item) => item.value === 'age'), false, 'age not consumed below threshold');
    assert.ok(optionsOf(low.view, 'sort_column').includes('age'), 'age remains selectable below threshold');

    // invalid probability is rejected
    let threw = false;
    try { service.resolveOwnership({ sessionId: sid, value: 'age', argument: 'column', probability: 1.2 }); } catch (error) { threw = true; }
    assert.ok(threw, 'out-of-range probability rejected');

    // ownership decision at threshold is accepted
    const high = service.resolveOwnership({ sessionId: sid, value: 'age', argument: 'column', probability: 0.7 });
    assert.equal(high.accepted, true, 'probability 0.7 reaches threshold and is accepted');
    const usedAge = high.view.usedValues.find((item) => item.value === 'age');
    assert.deepEqual(usedAge, { value: 'age', used: 1, capacity: 1, exhausted: true }, 'age capacity equals one write and is exhausted');
    assert.equal(optionsOf(high.view, 'sort_column').includes('age'), false, 'age is not offered to sort_column after ownership');
    const assembledHigh = await ctx.systemPrompt.assemble({});
    assert.ok(connectedText(assembledHigh).includes('"age" used=1/1 exhausted'), 'updated used value appears in the injected prompt');

    // capacity equal to the number of request writes: value written twice can fill two arguments without ownership
    sid2 = 'ctxmem-runtime-pair-' + unique;
    const pairView = service.prepare({
      sessionId: sid2,
      request: 'column: age; other: age',
      tool: {
        name: 'pair_reader',
        server: 'pairsrv',
        description: 'Reads pair table columns.',
        schema: {
          type: 'object',
          properties: {
            column: { type: 'string', description: 'Table column to inspect' },
            other: { type: 'string', description: 'Table column to compare' }
          }
        }
      },
      environment: {},
      steps: []
    });
    assert.ok(pairView && Array.isArray(pairView.questions), 'pair prepare returns questions');
    assert.ok(optionsOf(pairView, 'column').includes('age'), 'column receives age');
    assert.ok(optionsOf(pairView, 'other').includes('age'), 'other receives age');
    assert.equal(pairView.ownershipQuestions.length, 0, 'no ownership question when capacity equals two writes');
    const firstPair = service.settel({ sessionId: sid2, argument: 'column', value: 'age' });
    assert.equal(firstPair.accepted, true, 'first use of twice-written age accepted');
    const usedFirst = firstPair.view.usedValues.find((item) => item.value === 'age');
    assert.deepEqual(usedFirst, { value: 'age', used: 1, capacity: 2, exhausted: false }, 'age capacity 2 is not exhausted after one use');
    assert.ok(optionsOf(firstPair.view, 'other').includes('age'), 'age still offered to other after one use');
    const secondPair = service.settel({ sessionId: sid2, argument: 'other', value: 'age' });
    assert.equal(secondPair.accepted, true, 'second use of twice-written age accepted');
    const usedSecond = secondPair.view.usedValues.find((item) => item.value === 'age');
    assert.deepEqual(usedSecond, { value: 'age', used: 2, capacity: 2, exhausted: true }, 'age capacity 2 exhausted after two uses');

    const storedPair = service.get(sid2);
    assert.ok(storedPair && storedPair.stateText.includes(STATE_MARKER), 'service retains per-session state');

    // clearing removes the injected state
    service.clear(sid);
    service.clear(sid2);
    sid2 = null;
    const assembledCleared = await ctx.systemPrompt.assemble({});
    assert.equal(connectedText(assembledCleared).includes(STATE_MARKER), false, 'cleared state is no longer injected');
  } finally {
    if (service) {
      try { service.clear(sid); } catch (error) {}
      if (sid2) { try { service.clear(sid2); } catch (error) {} }
      try { service.clear(); } catch (error) {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  const service = getService(ctx);
  assert.ok(service, 'ctxmemAssembly service is mounted in integration phase');
  assert.equal(typeof service.prepare, 'function', 'prepare is exposed by the mounted service');

  const unique = globalThis.crypto.randomUUID();
  const markerCsv = 'ctxmem-int-' + unique + '.csv';
  const preparedInput = {
    request: 'Read ' + markerCsv + '; column: age; limit: 42',
    tool: {
      name: 'probe_reader',
      server: 'probe_srv',
      description: 'Reads delimited tables.',
      schema: {
        type: 'object',
        properties: {
          input_path: { type: 'string', description: 'Delimited table file path' },
          column: { type: 'string', description: 'Table column to inspect' },
          limit: { type: 'number', description: 'Maximum rows' }
        },
        required: ['input_path', 'column']
      }
    },
    environment: { csvHeaders: { [markerCsv]: ['id', 'age', 'score'] } },
    steps: []
  };

  const preparedSids = [];
  try {
    // negative control: a plain turn without preparing any session state gets no injected ctxmem section
    const baseline = await runTask({
      prompt: 'Please confirm the short task.',
      responses: ['done']
    });
    assert.ok(baseline && Array.isArray(baseline.requests), 'baseline runTask returns requests');
    assert.ok(baseline.requests.length >= 1, 'baseline runTask has at least one request');
    assert.equal(requestsText(baseline).includes(STATE_MARKER), false, 'baseline agent request has no injected ctxmem state');

    // positive path: prepare the agent session state before the turn and observe injected prompt content
    const result = await runTask({
      prompt: 'Please confirm the short task with assembled context.',
      responses: ['done'],
      before: (agent) => {
        const ids = agentSessionIds(agent);
        if (ids.length === 0) ids.push('default');
        for (const sid of ids) {
          service.prepare({ sessionId: sid, ...preparedInput });
          if (!preparedSids.includes(sid)) preparedSids.push(sid);
        }
      }
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
    assert.ok(result.requests.length >= 1, 'runTask has at least one request');
    const injectedText = requestsText(result);
    assert.ok(injectedText.includes(STATE_MARKER), 'prepared context-memory state is injected into the real agent request');
    assert.ok(injectedText.includes(markerCsv), 'prepared csv path appears in the real agent request');
    assert.ok(injectedText.includes('Question argument="column"'), 'prepared candidate question appears in the real agent request');

    let storedView = null;
    for (const sid of preparedSids) {
      const view = service.get(sid);
      if (view && typeof view.stateText === 'string' && view.stateText.includes(STATE_MARKER) && view.stateText.includes(markerCsv)) {
        storedView = view;
        break;
      }
    }
    assert.ok(storedView, 'prepared view is retained by the service for the agent session');
    assert.ok(storedView.stateText.includes('Question argument="column"'), 'retained view contains the bounded question');
  } finally {
    if (service) {
      try { service.clear(); } catch (error) {}
    }
  }
}
