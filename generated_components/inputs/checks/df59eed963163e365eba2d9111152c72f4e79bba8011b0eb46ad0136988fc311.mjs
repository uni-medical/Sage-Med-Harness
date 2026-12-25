// Independent ESM acceptance checks for the sbl-context-memory contextMemory plugin.

function sessionIdOfAgent(agent) {
  const first = agent?.session?.id;
  if (typeof first === 'string' && first.length > 0) return first;
  const second = agent?.sessionId;
  if (typeof second === 'string' && second.length > 0) return second;
  return '__default__';
}

function collectText(value, output = []) {
  if (typeof value === 'string') {
    output.push(value);
    return output;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, output);
    return output;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) collectText(value[key], output);
  }
  return output;
}

async function assembleText(ctx) {
  const assembled = await ctx.systemPrompt.assemble({});
  return collectText(assembled).join('\n');
}

async function executeTool(ctx, assert, toolName, args) {
  const callId = `sbl-check-call-${globalThis.crypto.randomUUID()}`;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit, `missing tool result for ${toolName}`);
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message ?? `${toolName} failed`);
  return item.value;
}

function makeFixture(tag) {
  const a = `a-${tag}`;
  const b = `b-${tag}`;
  const c = `c-${tag}`;
  const visibleA = `VISIBLE-ALPHA-${tag}`;
  const hiddenB = `HIDDEN-BETA-${tag}`;
  const visibleC = `VISIBLE-GAMMA-${tag}`;
  return {
    ids: { a, b, c },
    visibleA,
    hiddenB,
    visibleC,
    graph: {
      episodes: [
        {
          id: `e1-${tag}`,
          time: '2024-01-01',
          nodes: [{ id: a, type: 'Observation', time: '2024-01-01', cost: 1000, vector: [1, 0], val: visibleA }]
        },
        {
          id: `e2-${tag}`,
          time: '2024-01-15',
          nodes: [{ id: b, type: 'Observation', time: '2024-01-15', cost: 3000, vector: [0, 1], val: hiddenB }]
        },
        {
          id: `e3-${tag}`,
          time: '2024-02-01',
          nodes: [{ id: c, type: 'Observation', time: '2024-02-01', cost: 1000, vector: [1, 0], val: visibleC }]
        }
      ],
      edges: [{ from: a, to: b, type: 'ref' }]
    }
  };
}

function unwrap(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try {
      return JSON.parse(raw[0].text);
    } catch {
      return raw;
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw.content === 'string') {
    try {
      return JSON.parse(raw.content);
    } catch {
      return raw;
    }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try {
      return JSON.parse(raw.content[0].text);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function runRuntimeRole(ctx, assert) {
  const service = ctx.reflect.get('sblContextMemory');
  assert.ok(service && typeof service.loadGraph === 'function', 'sblContextMemory service is available');
  assert.ok(typeof service.setQuery === 'function', 'sblContextMemory.setQuery is available');
  assert.ok(typeof service.clear === 'function', 'sblContextMemory.clear is available');

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() returns an array');
  const registered = new Set(definitions.map((definition) => definition?.name));
  for (const toolName of ['sbl_inspect_node', 'sbl_search_graph', 'sbl_follow_links', 'sbl_filter_time']) {
    assert.ok(registered.has(toolName), `registered tool ${toolName}`);
  }

  const sessionId = '__default__';
  const tag = String(globalThis.crypto.randomUUID());
  const fixture = makeFixture(tag);

  service.clear(sessionId);
  try {
    const baseline = await assembleText(ctx);
    assert.ok(!baseline.includes(fixture.visibleA), 'no skeleton content before graph is loaded');
    assert.ok(!baseline.includes(fixture.hiddenB), 'no hidden content before graph is loaded');

    service.loadGraph({
      sessionId,
      graph: fixture.graph,
      query: 'alpha',
      queryVector: [1, 0]
    });

    const initial = await assembleText(ctx);
    // Query alpha: a,c have phi=1, cost 1000 each; 1000+1000+2*20+1*10=2050<=4000.
    // Adding b costs 3000 more, total 5060>4000, so b stays hidden.
    assert.ok(initial.includes(fixture.visibleA), 'query alpha skeleton includes high-saliency node a');
    assert.ok(initial.includes(fixture.visibleC), 'query alpha skeleton includes high-saliency node c');
    assert.ok(initial.includes('[GAP]'), 'query alpha skeleton emits gap marker between inactive episode e2');
    assert.ok(initial.includes(`[Hidden index] ${fixture.ids.b}`), 'query alpha exposes hidden node b id only');
    assert.ok(!initial.includes(fixture.hiddenB), 'query alpha does not expose hidden node b content');

    service.setQuery(sessionId, 'beta', [0, 1]);
    const betaContext = await assembleText(ctx);
    // Query beta: b has phi=1, cost 3000+header20=3020<=4000.
    // Adding a would yield 3000+1000+2*20=4040>4000, so a,c are hidden.
    assert.ok(betaContext.includes(fixture.hiddenB), 'query beta promotes hidden node b into skeleton');
    assert.ok(betaContext.includes(`[Hidden index] ${fixture.ids.a}, ${fixture.ids.c}`), 'query beta hides a and c by id');
    assert.ok(!betaContext.includes(fixture.visibleA), 'query beta does not expose hidden node a content');
    assert.ok(!betaContext.includes(fixture.visibleC), 'query beta does not expose hidden node c content');
    assert.ok(!betaContext.includes('[GAP]'), 'query beta has only one active episode and no gap');

    service.loadGraph({ sessionId, graph: fixture.graph, query: 'alpha', queryVector: [1, 0] });
    const inspected = await executeTool(ctx, assert, 'sbl_inspect_node', { id: fixture.ids.b });
    assert.equal(inspected.found, true, 'inspect node b found');
    assert.equal(inspected.id, fixture.ids.b, 'inspect returns the requested id');
    assert.equal(inspected.resource.val, fixture.hiddenB, 'inspect returns full hidden node JSON');
    assert.equal(inspected.markedVisible, true, 'inspect marks node b visible');
    const afterInspect = await assembleText(ctx);
    assert.ok(afterInspect.includes(fixture.hiddenB), 'inspected node enters next assembled context');
    assert.ok(afterInspect.includes('[Expanded context]'), 'expanded section emitted after inspection');
    assert.ok(!afterInspect.includes('[Hidden index]'), 'inspected node leaves the hidden index');

    service.loadGraph({ sessionId, graph: fixture.graph, query: 'alpha', queryVector: [1, 0] });
    const missingId = `missing-${tag}`;
    const missing = await executeTool(ctx, assert, 'sbl_inspect_node', { id: missingId });
    assert.equal(missing.found, false, 'unknown node id is rejected as not found');
    const afterMissing = await assembleText(ctx);
    assert.ok(!afterMissing.includes(fixture.hiddenB), 'rejected inspect does not expose hidden content');
    assert.ok(afterMissing.includes(`[Hidden index] ${fixture.ids.b}`), 'rejected inspect leaves hidden index intact');

    service.loadGraph({ sessionId, graph: fixture.graph, query: 'alpha', queryVector: [1, 0] });
    const searched = await executeTool(ctx, assert, 'sbl_search_graph', { keywords: 'beta' });
    assert.ok(searched.matches.some((match) => match.id === fixture.ids.b), 'search graph finds pruned beta node');
    const afterSearch = await assembleText(ctx);
    assert.ok(afterSearch.includes(fixture.hiddenB), 'searched node enters next assembled context');

    service.loadGraph({ sessionId, graph: fixture.graph, query: 'alpha', queryVector: [1, 0] });
    const followed = await executeTool(ctx, assert, 'sbl_follow_links', { id: fixture.ids.a });
    assert.equal(followed.found, true, 'follow links source node found');
    assert.ok(
      followed.neighbors.some((neighbor) => neighbor.id === fixture.ids.b && neighbor.edgeType === 'ref'),
      'follow links returns referenced hidden node b'
    );
    const afterFollow = await assembleText(ctx);
    assert.ok(afterFollow.includes(fixture.hiddenB), 'linked node enters next assembled context');

    service.loadGraph({ sessionId, graph: fixture.graph, query: 'alpha', queryVector: [1, 0] });
    const filtered = await executeTool(ctx, assert, 'sbl_filter_time', {
      from: '2024-01-10',
      to: '2024-01-20',
      type: 'Observation'
    });
    assert.equal(filtered.matches.length, 1, 'filter time selects exactly the in-range observation');
    assert.equal(filtered.matches[0].id, fixture.ids.b, 'filter time selects hidden node b');
    const afterFilter = await assembleText(ctx);
    assert.ok(afterFilter.includes(fixture.hiddenB), 'filtered node enters next assembled context');
  } finally {
    service.clear(sessionId);
  }
}

async function runIntegrationRole(ctx, assert, runTask) {
  const service = ctx.reflect.get('sblContextMemory');
  assert.ok(service && typeof service.loadGraph === 'function', 'sblContextMemory service is available');

  const tag = String(globalThis.crypto.randomUUID());
  const fixture = makeFixture(tag);
  const toolName = 'sbl_inspect_node';
  let sessionId = null;

  try {
    const result = await runTask({
      prompt: `请检查当前预算化上下文骨架，并按需读取隐藏节点（${tag}）`,
      responses: [
        { tool: toolName, arguments: { id: fixture.ids.b } },
        '已完成核对'
      ],
      before(agent) {
        sessionId = sessionIdOfAgent(agent);
        service.clear(sessionId);
        service.loadGraph({
          sessionId,
          graph: fixture.graph,
          query: 'alpha',
          queryVector: [1, 0]
        });
      }
    });

    assert.ok(Array.isArray(result?.requests), 'runTask returns requests array');
    assert.ok(result.requests.length >= 2, 'tool-calling turn produces at least two LLM requests');

    const firstText = collectText(result.requests[0]).join('\n');
    // Same alpha budget derivation as runtimeCheck: a,c visible; b hidden by cost 5060>4000.
    assert.ok(firstText.includes(fixture.visibleA), 'initial real-turn context includes skeleton node a');
    assert.ok(firstText.includes(fixture.visibleC), 'initial real-turn context includes skeleton node c');
    assert.ok(firstText.includes('[GAP]'), 'initial real-turn context emits gap marker');
    assert.ok(firstText.includes(`[Hidden index] ${fixture.ids.b}`), 'initial real-turn context exposes hidden node id');
    assert.ok(!firstText.includes(fixture.hiddenB), 'initial real-turn context omits hidden node content');

    const laterText = result.requests
      .slice(1)
      .map((request) => collectText(request).join('\n'))
      .join('\n');
    assert.ok(laterText.includes('[Expanded context]'), 'tool result expands next real-turn context');
    assert.ok(laterText.includes(fixture.hiddenB), 'inspected hidden node content appears after tool call');

    const call = result.events.find((event) => event.type === 'tool/call' && event.data.name === toolName);
    assert.ok(call?.data?.callId, 'matching tool/call event found');
    const message = result.events
      .find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)
      ?.data?.message;
    assert.ok(message, 'matching tool/result event found by toolCallId');
    assert.notEqual(message.isError, true, message.error?.message ?? 'tool call failed');
    const payload = unwrap(message.content);
    assert.equal(payload.found, true, 'inspect_node finds hidden node in real turn');
    assert.equal(payload.id, fixture.ids.b, 'inspect_node returns requested hidden id');
    assert.equal(payload.resource.val, fixture.hiddenB, 'inspect_node returns hidden node JSON');
    assert.equal(payload.markedVisible, true, 'inspect_node marks hidden node visible');
  } finally {
    if (typeof sessionId === 'string' && sessionId.length > 0) service.clear(sessionId);
  }
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    await runRuntimeRole(ctx, assert);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    await runIntegrationRole(ctx, assert, runTask);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
