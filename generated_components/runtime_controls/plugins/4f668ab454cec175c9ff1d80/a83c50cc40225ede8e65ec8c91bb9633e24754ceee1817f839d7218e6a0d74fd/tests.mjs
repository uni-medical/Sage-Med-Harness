// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContextFragment, filterNodes, followLinks, normalizeGraph, searchNodes, selectSkeleton, vectorSim } from './index.mjs';

function makeUnitGraph() {
  return {
    episodes: [
      { id: 'e1', time: '2024-01-01', nodes: [{ id: 'a', type: 'Observation', time: '2024-01-01', cost: 1000, vector: [1, 0], val: 'VISIBLE-ALPHA' }] },
      { id: 'e2', time: '2024-01-15', nodes: [{ id: 'b', type: 'Observation', time: '2024-01-15', cost: 3000, vector: [0, 1], val: 'HIDDEN-BETA' }] },
      { id: 'e3', time: '2024-02-01', nodes: [{ id: 'c', type: 'Observation', time: '2024-02-01', cost: 1000, vector: [1, 0], val: 'VISIBLE-GAMMA' }] }
    ],
    edges: [{ from: 'a', to: 'b', type: 'ref' }]
  };
}

function unitInput(tokenBudget) {
  return { graph: makeUnitGraph(), query: 'alpha', queryVector: [1, 0], tokenBudget, episodeHeaderCost: 20, gapCost: 10, charsPerToken: 4 };
}

test('positive', () => {
  const input = unitInput(4000);
  const selection = selectSkeleton(input);
  assert.deepEqual(selection.selected, ['a', 'c']);
  assert.deepEqual(selection.hidden, ['b']);
  assert.equal(selection.gapCount, 1);
  assert.equal(selection.cost, 2050);
  const fragment = buildContextFragment({ ...input, retrieved: [] });
  assert.ok(fragment.includes('VISIBLE-ALPHA'), 'skeleton includes high saliency node a');
  assert.ok(fragment.includes('VISIBLE-GAMMA'), 'skeleton includes high saliency node c');
  assert.ok(fragment.includes('[GAP]'), 'gap marker emitted between inactive episodes');
  assert.ok(fragment.includes('[Hidden index] b'), 'hidden node id exposed in hidden index');
  assert.ok(!fragment.includes('HIDDEN-BETA'), 'hidden node content is not exposed initially');
  const expanded = buildContextFragment({ ...input, retrieved: ['b'] });
  assert.ok(expanded.includes('HIDDEN-BETA'), 'retrieved hidden node content enters next context');
  assert.ok(expanded.includes('[Expanded context]'), 'expanded section emitted');
  assert.ok(!expanded.includes('[Hidden index]'), 'retrieved node leaves hidden index');
});

test('negative', () => {
  const input = unitInput(100000);
  const selection = selectSkeleton(input);
  assert.deepEqual(selection.selected, ['a', 'b', 'c']);
  assert.deepEqual(selection.hidden, []);
  assert.equal(selection.gapCount, 0);
  assert.equal(selection.cost, 5060);
  const fragment = buildContextFragment(input);
  assert.ok(fragment.includes('VISIBLE-ALPHA'));
  assert.ok(fragment.includes('HIDDEN-BETA'));
  assert.ok(fragment.includes('VISIBLE-GAMMA'));
  assert.ok(!fragment.includes('[GAP]'), 'no gap marker when all episodes are active');
  assert.ok(!fragment.includes('[Hidden index]'), 'no hidden index when no node is pruned');
});

test('infeasible-candidate-stops', () => {
  const input = unitInput(2010);
  const selection = selectSkeleton(input);
  assert.deepEqual(selection.selected, ['a']);
  assert.deepEqual(selection.hidden, ['b', 'c']);
  assert.equal(selection.gapCount, 0);
  assert.equal(selection.cost, 1020);
});

test('pure-tool-queries', () => {
  const graph = makeUnitGraph();
  const normalized = normalizeGraph(graph);
  const search = searchNodes(normalized, 'beta');
  assert.deepEqual(search.map((item) => item.id), ['b']);
  const links = followLinks(normalized, 'a');
  assert.deepEqual(links.map((item) => item.id), ['b']);
  const filtered = filterNodes(normalized, { from: '2024-01-10', to: '2024-01-20', type: 'Observation' });
  assert.deepEqual(filtered.map((item) => item.id), ['b']);
  const typed = filterNodes(normalized, { type: 'Observation' });
  assert.deepEqual(typed.map((item) => item.id), ['a', 'b', 'c']);
  assert.equal(vectorSim([1, 0], [1, 0]), 1);
  assert.equal(vectorSim([1, 0], [0, 1]), 0);
  assert.equal(vectorSim([1, 0], [-1, 0]), -1);
  assert.equal(vectorSim([1, 0], [1]), 0);
  assert.throws(() => vectorSim([1], 'x'), TypeError);
});

function makeRuntimeGraph(tag) {
  const a = `a-${tag}`;
  const b = `b-${tag}`;
  const c = `c-${tag}`;
  const visibleA = `VISIBLE-ALPHA-${tag}`;
  const hiddenB = `HIDDEN-BETA-${tag}`;
  const visibleC = `VISIBLE-GAMMA-${tag}`;
  return {
    ids: { a, b, c },
    query: 'alpha',
    visibleA,
    hiddenB,
    visibleC,
    graph: {
      episodes: [
        { id: `e1-${tag}`, time: '2024-01-01', nodes: [{ id: a, type: 'Observation', time: '2024-01-01', cost: 1000, vector: [1, 0], val: visibleA }] },
        { id: `e2-${tag}`, time: '2024-01-15', nodes: [{ id: b, type: 'Observation', time: '2024-01-15', cost: 3000, vector: [0, 1], val: hiddenB }] },
        { id: `e3-${tag}`, time: '2024-02-01', nodes: [{ id: c, type: 'Observation', time: '2024-02-01', cost: 1000, vector: [1, 0], val: visibleC }] }
      ],
      edges: [{ from: a, to: b, type: 'ref' }]
    }
  };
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
  return collectText(assembled).join(String.fromCharCode(10));
}

async function invokeTool(ctx, assertRef, toolName, args) {
  const callId = `sbl-rt-${globalThis.crypto.randomUUID()}`;
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assertRef.ok(hit, `missing tool result for ${toolName}`);
  const result = hit.result;
  assertRef.equal(result.isError, false, result.error?.message ?? `${toolName} failed`);
  return result.value;
}

export async function runtimeCheck(ctx, assertRef) {
  const service = ctx.reflect.get('sblContextMemory');
  assertRef.ok(service && typeof service.loadGraph === 'function', 'sblContextMemory service is available');
  const sid = '__default__';
  service.clear(sid);
  try {
    const tag0 = String(globalThis.crypto.randomUUID()).slice(0, 12);
    const baselineGraph = makeRuntimeGraph(tag0);
    const baseline = await assembleText(ctx);
    assertRef.ok(!baseline.includes(baselineGraph.visibleA), 'no skeleton before graph is loaded');
    assertRef.ok(!baseline.includes(baselineGraph.hiddenB), 'no hidden content before graph is loaded');
    service.loadGraph({ sessionId: sid, graph: baselineGraph.graph, query: baselineGraph.query, queryVector: [1, 0] });
    const initial = await assembleText(ctx);
    assertRef.ok(initial.includes(baselineGraph.visibleA), 'initial context includes high saliency node a');
    assertRef.ok(initial.includes(baselineGraph.visibleC), 'initial context includes high saliency node c');
    assertRef.ok(initial.includes('[GAP]'), 'initial context emits gap marker');
    assertRef.ok(initial.includes(`[Hidden index] ${baselineGraph.ids.b}`), 'initial context exposes hidden node id index');
    assertRef.ok(!initial.includes(baselineGraph.hiddenB), 'initial context does not expose hidden node content');
    const inspected = await invokeTool(ctx, assertRef, 'sbl_inspect_node', { id: baselineGraph.ids.b });
    assertRef.equal(inspected.found, true);
    assertRef.equal(inspected.resource.val, baselineGraph.hiddenB);
    const afterInspect = await assembleText(ctx);
    assertRef.ok(afterInspect.includes(baselineGraph.hiddenB), 'inspect expands the next assembled context');
    assertRef.ok(!afterInspect.includes(`[Hidden index] ${baselineGraph.ids.b}`), 'inspected node leaves the hidden index');
    const tagSearch = String(globalThis.crypto.randomUUID()).slice(0, 12);
    const searchGraph = makeRuntimeGraph(tagSearch);
    service.loadGraph({ sessionId: sid, graph: searchGraph.graph, query: searchGraph.query, queryVector: [1, 0] });
    const searched = await invokeTool(ctx, assertRef, 'sbl_search_graph', { keywords: 'beta' });
    assertRef.ok(searched.matches.some((match) => match.id === searchGraph.ids.b), 'search finds the pruned beta node');
    const afterSearch = await assembleText(ctx);
    assertRef.ok(afterSearch.includes(searchGraph.hiddenB), 'search expands the next assembled context');
    const tagFollow = String(globalThis.crypto.randomUUID()).slice(0, 12);
    const followGraph = makeRuntimeGraph(tagFollow);
    service.loadGraph({ sessionId: sid, graph: followGraph.graph, query: followGraph.query, queryVector: [1, 0] });
    const followed = await invokeTool(ctx, assertRef, 'sbl_follow_links', { id: followGraph.ids.a });
    assertRef.equal(followed.found, true);
    assertRef.ok(followed.neighbors.some((item) => item.id === followGraph.ids.b), 'follow links finds referenced node');
    const afterFollow = await assembleText(ctx);
    assertRef.ok(afterFollow.includes(followGraph.hiddenB), 'follow links expands the next assembled context');
    const tagFilter = String(globalThis.crypto.randomUUID()).slice(0, 12);
    const filterGraph = makeRuntimeGraph(tagFilter);
    service.loadGraph({ sessionId: sid, graph: filterGraph.graph, query: filterGraph.query, queryVector: [1, 0] });
    const filtered = await invokeTool(ctx, assertRef, 'sbl_filter_time', { from: '2024-01-10', to: '2024-01-20', type: 'Observation' });
    assertRef.ok(filtered.matches.some((item) => item.id === filterGraph.ids.b), 'filter time returns the in-range node');
    const afterFilter = await assembleText(ctx);
    assertRef.ok(afterFilter.includes(filterGraph.hiddenB), 'filter time expands the next assembled context');
  } finally {
    service.clear(sid);
  }
}