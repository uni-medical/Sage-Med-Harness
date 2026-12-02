// LOCKED: false
// Tests for the ESCARGOT-style orchestration plugin.
//
// `node --test` runs the deterministic unit tests below; the DSH admission
// contract additionally calls the exported `runtimeCheck(ctx, assert)` with
// the real installed host (and, for the native profile self-check, without
// entry metadata). The self-test therefore asserts role/entry identity only
// when the caller supplies that metadata, and always asserts behaviour against
// the already-installed service — it never calls apply() on the live host.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_WEIGHTS,
  STRATEGY_DIMENSIONS,
  NODE_KINDS,
  SERVICE_NAME,
  TOOL_NAME,
  normalizeWeights,
  scoreStrategy,
  selectBestStrategy,
  compilePlan,
  topologicalOrder,
  serializePlanToXml,
  parsePlanXml,
  compileOrReject,
  classifyError,
  shouldRetry,
  chooseRetrievalChannel,
  createOrchestrator,
  createEscargotTool,
  apply,
  ERROR_CLASSES,
  CHANNEL,
} from './index.mjs';

/* ------------------------- 策略打分 ------------------------- */

test('normalizeWeights sums to 1', () => {
  const w = normalizeWeights({ clarity: 2, comprehensiveness: 1, schemaAlignment: 1 });
  assert.equal(w.clarity, 0.5);
  assert.equal(w.comprehensiveness, 0.25);
  assert.equal(w.schemaAlignment, 0.25);
});

test('normalizeWeights rejects all-zero and negative', () => {
  assert.throws(() => normalizeWeights({ clarity: 0, comprehensiveness: 0, schemaAlignment: 0 }), RangeError);
  assert.throws(() => normalizeWeights({ clarity: -1, comprehensiveness: 1, schemaAlignment: 1 }), RangeError);
  assert.throws(() => normalizeWeights(null), TypeError);
});

test('scoreStrategy computes weighted sum', () => {
  const s = { clarity: 1, comprehensiveness: 0, schemaAlignment: 0 };
  assert.equal(scoreStrategy(s, { clarity: 1, comprehensiveness: 1, schemaAlignment: 1 }), 1 / 3);
});

test('scoreStrategy rejects out-of-range dimension', () => {
  assert.throws(() => scoreStrategy({ clarity: 1.5, comprehensiveness: 0, schemaAlignment: 0 }), RangeError);
  assert.throws(() => scoreStrategy({ clarity: 0, comprehensiveness: 0 }), RangeError);
});

test('selectBestStrategy picks highest weighted score', () => {
  const strategies = [
    { clarity: 0.2, comprehensiveness: 0.2, schemaAlignment: 0.2 },
    { clarity: 0.9, comprehensiveness: 0.9, schemaAlignment: 0.9 },
    { clarity: 0.5, comprehensiveness: 0.5, schemaAlignment: 0.5 },
  ];
  const best = selectBestStrategy(strategies, DEFAULT_WEIGHTS);
  assert.equal(best.index, 1);
  assert.ok(Math.abs(best.score - 0.9) < 1e-9);
});

test('selectBestStrategy rejects empty input', () => {
  assert.throws(() => selectBestStrategy([]), RangeError);
  assert.throws(() => selectBestStrategy(null), RangeError);
});

/* ------------------------- 计划编译 ------------------------- */

const samplePlan = [
  { id: 'a', code: 'x = 1', inputs: [], kind: 'compute' },
  { id: 'b', code: 'y = x + 1', inputs: ['a'], kind: 'compute' },
  { id: 'c', code: 'z = y * 2', inputs: ['b'], kind: 'synthesis' },
];

test('compilePlan accepts valid plan and defaults kind to compute', () => {
  const c = compilePlan(samplePlan);
  assert.equal(c.length, 3);
  assert.deepEqual(c[1].inputs, ['a']);
  const defaulted = compilePlan([{ id: 'a', code: 'return 1', inputs: [] }]);
  assert.equal(defaulted[0].kind, 'compute');
});

test('compilePlan rejects duplicate ids, unknown deps, self deps, empty code', () => {
  assert.throws(() => compilePlan([{ id: 'a', code: 'x', inputs: [] }, { id: 'a', code: 'y', inputs: [] }]), RangeError);
  assert.throws(() => compilePlan([{ id: 'a', code: 'x', inputs: ['zzz'] }]), RangeError);
  assert.throws(() => compilePlan([{ id: 'a', code: 'x', inputs: ['a'] }]), RangeError);
  assert.throws(() => compilePlan([{ id: 'a', code: '   ', inputs: [] }]), TypeError);
  assert.throws(() => compilePlan([]), RangeError);
  assert.throws(() => compilePlan([{ id: 'a', code: 'x', inputs: [], kind: 'nope' }]), RangeError);
});

test('unknown dependency defect names the offending node and dependency', () => {
  assert.throws(
    () => compilePlan([{ id: 'solo', code: 'return 1', inputs: ['ghost'] }]),
    (err) => {
      assert.match(String(err.message), /solo/);
      assert.match(String(err.message), /ghost/);
      return true;
    },
  );
});

test('topologicalOrder respects dependencies, not declaration order', () => {
  const order = topologicalOrder([
    { id: 'c', code: 'z = y + 1', inputs: ['b'], kind: 'synthesis' },
    { id: 'a', code: 'x = 2', inputs: [], kind: 'compute' },
    { id: 'b', code: 'y = x * 3', inputs: ['a'], kind: 'compute' },
  ]);
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(topologicalOrder(samplePlan), ['a', 'b', 'c']);
});

test('topologicalOrder detects cycles', () => {
  assert.throws(
    () => topologicalOrder([
      { id: 'a', code: 'x', inputs: ['b'], kind: 'compute' },
      { id: 'b', code: 'y', inputs: ['a'], kind: 'compute' },
    ]),
    RangeError,
  );
});

test('XML serialize/parse round trip preserves ids, kinds, inputs and escapes code', () => {
  const xml = serializePlanToXml(samplePlan);
  assert.match(xml, /<got>[\s\S]*<\/got>/);
  for (const node of samplePlan) assert.ok(xml.includes(`id="${node.id}"`));
  assert.ok(xml.includes('<edge from="a"/>'));
  const escaped = serializePlanToXml([
    { id: 'n1', code: 'answer = <b>n1 & "quoted"</b>', inputs: [], kind: 'compute' },
  ]);
  assert.ok(escaped.includes('&lt;b&gt;n1 &amp; &quot;quoted&quot;&lt;/b&gt;'));
  assert.deepEqual(parsePlanXml(xml), samplePlan);
});

test('parsePlanXml rejects malformed graphs', () => {
  assert.throws(() => parsePlanXml('not xml'), SyntaxError);
  assert.throws(() => parsePlanXml('<got></got>'), SyntaxError);
  assert.throws(
    () => parsePlanXml('<got><node id="a" kind="compute"><edge from="ghost"/><code>return 1</code></node></got>'),
    (err) => {
      assert.match(String(err.message), /ghost/);
      return true;
    },
  );
});

test('compileOrReject reports the concrete defect instead of executing', () => {
  const bad = compileOrReject([{ id: 'solo', code: 'return 1', inputs: ['ghost'], kind: 'compute' }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error.message, /ghost/);
  const good = compileOrReject(samplePlan);
  assert.equal(good.ok, true);
  assert.deepEqual(good.plan, samplePlan);
});

/* ------------------------- 自调试分类 ------------------------- */

test('classifyError returns stable non-empty classes', () => {
  assert.equal(classifyError(new SyntaxError('unexpected token <')), ERROR_CLASSES.SYNTAX);
  assert.equal(classifyError(new Error('foo is not defined')), ERROR_CLASSES.NAME);
  assert.equal(classifyError(new TypeError('cannot read properties of undefined')), ERROR_CLASSES.TYPE);
  assert.equal(classifyError(new Error('token budget exceeded')), ERROR_CLASSES.BUDGET);
  assert.equal(classifyError(new Error('something odd')), ERROR_CLASSES.UNKNOWN);
  for (const value of Object.values(ERROR_CLASSES)) assert.ok(value.length > 0);
});

test('shouldRetry stops at the bound and never retries budget failures', () => {
  assert.equal(shouldRetry({ attempt: 0, maxAttempts: 2, errorClass: ERROR_CLASSES.SYNTAX }), true);
  assert.equal(shouldRetry({ attempt: 1, maxAttempts: 2, errorClass: ERROR_CLASSES.SYNTAX }), true);
  assert.equal(shouldRetry({ attempt: 2, maxAttempts: 2, errorClass: ERROR_CLASSES.SYNTAX }), false);
  assert.equal(shouldRetry({ attempt: 0, maxAttempts: 2, errorClass: ERROR_CLASSES.BUDGET }), false);
});

/* ------------------------- 检索通道 ------------------------- */

test('chooseRetrievalChannel prefers cypher within budget and falls back to vector', () => {
  const base = { cypherAvailable: true, vectorAvailable: true, estimatedTokens: 0, tokenBudget: 100 };
  assert.equal(chooseRetrievalChannel(base), CHANNEL.CYPHER);
  assert.equal(
    chooseRetrievalChannel({ ...base, estimatedTokens: 101 }),
    CHANNEL.VECTOR,
    'over-budget cypher must fall back to vector, not fail',
  );
  assert.equal(chooseRetrievalChannel({ ...base, cypherAvailable: false }), CHANNEL.VECTOR);
  assert.equal(
    chooseRetrievalChannel({ ...base, cypherAvailable: false, vectorAvailable: false }),
    CHANNEL.NONE,
  );
  assert.equal(
    chooseRetrievalChannel({ ...base, estimatedTokens: 101, vectorAvailable: false }),
    CHANNEL.NONE,
  );
  assert.throws(() => chooseRetrievalChannel({ ...base, cypherAvailable: 'yes' }), TypeError);
  assert.throws(() => chooseRetrievalChannel({ ...base, estimatedTokens: -1 }), RangeError);
});

/* ------------------------- 服务：规划与执行 ------------------------- */

async function planWith(orchestrator, query, strategies, plan) {
  return orchestrator.plan(query, {
    generateStrategies: async ({ count }) =>
      Array.from({ length: count }, (_, index) => strategies[index % strategies.length]),
    generatePlan: async () => plan.map((node) => ({ ...node, inputs: (node.inputs ?? []).slice() })),
  });
}

test('plan requests config.strategyCount candidates, selects the weighted winner and publishes its index', async () => {
  const orch = createOrchestrator();
  assert.equal(orch.config.strategyCount, 3);
  let requested;
  let plannedStrategy;
  const planned = await orch.plan('query', {
    generateStrategies: async ({ count }) => {
      requested = count;
      return [
        { clarity: 0.2, comprehensiveness: 0.4, schemaAlignment: 0.3 },
        { clarity: 0.4, comprehensiveness: 0.5, schemaAlignment: 0.4 },
        { clarity: 0.9, comprehensiveness: 0.9, schemaAlignment: 0.9 },
      ];
    },
    generatePlan: async ({ strategy }) => {
      plannedStrategy = strategy;
      return [{ id: 'n1', code: 'return 1', inputs: [], kind: 'compute' }];
    },
  });
  assert.equal(requested, orch.config.strategyCount);
  assert.deepEqual(plannedStrategy, { clarity: 0.9, comprehensiveness: 0.9, schemaAlignment: 0.9 });
  assert.equal(planned.strategyIndex, 2);
  assert.ok(Math.abs(planned.score - 0.9) < 1e-9);
  assert.deepEqual(planned.order, ['n1']);
  assert.deepEqual(orch.getRun(planned.runId).order, ['n1']);
  assert.equal(orch.getRun(planned.runId).status, 'planned');
});

test('plan rejects an uncompilable plan with the defect and bounded regeneration', async () => {
  const orch = createOrchestrator();
  let attempts = 0;
  let strategyRuns = 0;
  await assert.rejects(
    () => orch.plan('bad', {
      generateStrategies: async ({ count }) => {
        strategyRuns += 1;
        return Array.from({ length: count }, () => ({ clarity: 0.5, comprehensiveness: 0.5, schemaAlignment: 0.5 }));
      },
      generatePlan: async () => {
        attempts += 1;
        return [{ id: 'solo', code: 'return 1', inputs: ['ghost'], kind: 'compute' }];
      },
    }),
    (err) => {
      assert.match(String(err.message), /ghost/);
      assert.equal(err.code, 'ESCARGOT_COMPILE_FAILED');
      return true;
    },
  );
  assert.equal(attempts, orch.config.maxStrategyRegenerations + 1);
  assert.equal(strategyRuns, orch.config.maxStrategyRegenerations + 1);
});

test('execute runs nodes in dependency order and passes predecessor outputs', async () => {
  const orch = createOrchestrator();
  const planned = await planWith(orch, 'order', [{ clarity: 0.7, comprehensiveness: 0.7, schemaAlignment: 0.7 }], [
    { id: 'c', code: 'z = y + 1', inputs: ['b'], kind: 'synthesis' },
    { id: 'a', code: 'x = 2', inputs: [], kind: 'compute' },
    { id: 'b', code: 'y = x * 3', inputs: ['a'], kind: 'compute' },
  ]);
  assert.deepEqual(planned.order, ['a', 'b', 'c']);
  const seen = [];
  const executed = await orch.execute(planned.runId, {
    runNode: async ({ node, inputs }) => {
      seen.push(node.id);
      if (node.id === 'a') return 2;
      if (node.id === 'b') {
        assert.equal(inputs.a, 2);
        return inputs.a * 3;
      }
      assert.equal(inputs.b, 6);
      return inputs.b + 1;
    },
  });
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.deepEqual(executed.results, { a: 2, b: 6, c: 7 });
  const run = orch.getRun(planned.runId);
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.order, ['a', 'b', 'c']);
  assert.equal(run.trace.filter((entry) => entry.phase === 'node-ok').length, 3);
});

test('execute bounds self-debug attempts, classifies errors and keeps the failed attempt', async () => {
  const orch = createOrchestrator();
  const dead = await planWith(orch, 'fail', [{ clarity: 0.6, comprehensiveness: 0.6, schemaAlignment: 0.6 }], [
    { id: 'n', code: 'bad()', inputs: [], kind: 'compute' },
  ]);
  let attempts = 0;
  let revisions = 0;
  const classes = [];
  await assert.rejects(
    () => orch.execute(dead.runId, {
      runNode: async () => {
        attempts += 1;
        throw new SyntaxError('unexpected token <');
      },
      reviseCode: async ({ errorClass }) => {
        revisions += 1;
        classes.push(errorClass);
        return 'bad()';
      },
    }),
    (err) => {
      assert.match(String(err.message), /node n failed/);
      return true;
    },
  );
  assert.equal(attempts, orch.config.maxDebugAttempts + 1);
  assert.equal(revisions, orch.config.maxDebugAttempts);
  assert.equal(classes.length, orch.config.maxDebugAttempts);
  assert.ok(classes.every((value) => typeof value === 'string' && value.length > 0));
  assert.equal(new Set(classes).size, 1);
  assert.equal(orch.getRun(dead.runId).status, 'failed');

  const fixed = await planWith(orch, 'fixed', [{ clarity: 0.6, comprehensiveness: 0.6, schemaAlignment: 0.6 }], [
    { id: 'n', code: 'bad()', inputs: [], kind: 'compute' },
  ]);
  const repaired = await orch.execute(fixed.runId, {
    runNode: async ({ code }) => {
      if (code === 'bad()') throw new SyntaxError('unexpected token <');
      return 42;
    },
    reviseCode: async () => 'return 42',
  });
  assert.deepEqual(repaired.results, { n: 42 });
  assert.equal(orch.getRun(fixed.runId).trace.filter((entry) => entry.phase === 'node-failed').length, 1);
});

test('execute prefers cypher, falls back to vector over budget and fails only with no channel', async () => {
  const orch = createOrchestrator({ tokenBudget: 100 });
  const retrievalPlan = async () => planWith(orch, 'retrieve', [{ clarity: 0.7, comprehensiveness: 0.7, schemaAlignment: 0.7 }], [
    { id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' },
    { id: 's', code: 'summarise rows', inputs: ['r'], kind: 'synthesis' },
  ]);

  async function runWith(adapters) {
    const plan = await retrievalPlan();
    const channels = [];
    const executed = await orch.execute(plan.runId, {
      ...adapters,
      retrieve: async ({ channel, inputs }) => {
        assert.deepEqual(inputs, {});
        channels.push(channel);
        return { rows: [1, 2, 3] };
      },
      runNode: async ({ node, inputs }) => {
        assert.equal(node.id, 's');
        assert.deepEqual(inputs.r, { rows: [1, 2, 3] });
        return 'three rows';
      },
    });
    return { channels, executed };
  }

  const cypher = await runWith({ cypherAvailable: true, vectorAvailable: true, estimatedTokens: 0 });
  assert.deepEqual(cypher.channels, ['cypher']);
  assert.deepEqual(cypher.executed.results, { r: { rows: [1, 2, 3] }, s: 'three rows' });

  const overBudget = await runWith({ cypherAvailable: true, vectorAvailable: true, estimatedTokens: 101 });
  assert.deepEqual(overBudget.channels, ['vector'], 'over-budget cypher must fall back to vector');
  assert.deepEqual(overBudget.executed.results, { r: { rows: [1, 2, 3] }, s: 'three rows' });

  const noCypher = await runWith({ cypherAvailable: false, vectorAvailable: true, estimatedTokens: 0 });
  assert.deepEqual(noCypher.channels, ['vector']);

  const noChannelPlan = await retrievalPlan();
  let retrieveCalls = 0;
  await assert.rejects(
    () => orch.execute(noChannelPlan.runId, {
      cypherAvailable: true,
      vectorAvailable: false,
      estimatedTokens: 101,
      runNode: async () => {
        throw new Error('no node must run');
      },
      retrieve: async () => {
        retrieveCalls += 1;
        return { rows: [] };
      },
    }),
    /budget|token|retriev|channel|available/i,
  );
  assert.equal(retrieveCalls, 0, 'no knowledge adapter may be called when no channel is usable');

  const neitherPlan = await retrievalPlan();
  await assert.rejects(
    () => orch.execute(neitherPlan.runId, {
      cypherAvailable: false,
      vectorAvailable: false,
      estimatedTokens: 0,
      runNode: async () => 1,
      retrieve: async () => {
        retrieveCalls += 1;
        return { rows: [] };
      },
    }),
    /budget|token|retriev|channel|available/i,
  );
  assert.equal(retrieveCalls, 0);
});

test('unknown runs are rejected, not silently executed', async () => {
  const orch = createOrchestrator();
  assert.equal(orch.getRun('missing-run-id'), null);
  await assert.rejects(() => orch.execute('missing-run-id', { runNode: async () => 1 }), /unknown run/i);
});

/* ------------------------- 模型可见工具 ------------------------- */

function ctxWithTools() {
  const registered = new Map();
  const ctx = {
    provide: () => {},
    effect: (fn) => {
      fn();
    },
    tools: {
      register: (definition) => {
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
  };
  return { ctx, registered };
}

const toolStrategies = [
  { clarity: 0.2, comprehensiveness: 0.4, schemaAlignment: 0.3 },
  { clarity: 0.4, comprehensiveness: 0.5, schemaAlignment: 0.4 },
  { clarity: 0.9, comprehensiveness: 0.9, schemaAlignment: 0.9 },
];
const toolNodes = [
  { id: 'b', code: 'return inputs.a * 3', inputs: ['a'] },
  { id: 'a', code: 'return 2', inputs: [] },
  { id: 'c', code: 'return inputs.b + 1', inputs: ['b'], kind: 'synthesis' },
];

test('apply registers the service and exactly one escargot-prefixed tool', () => {
  const { ctx, registered } = ctxWithTools();
  const orchestrator = apply(ctx, {});
  assert.equal(typeof orchestrator.plan, 'function');
  assert.deepEqual([...registered.keys()], [TOOL_NAME]);
  const definition = registered.get(TOOL_NAME);
  assert.match(definition.name, /^escargot/i);
  assert.equal(definition.parameters.type, 'object');
  assert.ok(definition.parameters.required.includes('query'));
  assert.ok(definition.parameters.properties.strategies);
  assert.ok(definition.parameters.properties.nodes);
  assert.equal(typeof definition.execute, 'function');
});

test('tool rejects a compile-invalid plan before running any node', async () => {
  const { ctx } = ctxWithTools();
  const orchestrator = apply(ctx, {});
  const tool = createEscargotTool(orchestrator);
  globalThis.__escargotNodeRuns = 0;
  await assert.rejects(
    () => tool.execute({
      query: 'bad plan',
      strategies: toolStrategies,
      nodes: [{ id: 'a', code: 'globalThis.__escargotNodeRuns += 1; return 1', inputs: ['ghost'] }],
    }),
    (err) => {
      assert.match(String(err.message), /ghost/);
      assert.match(String(err.message), /regenerat/i);
      return true;
    },
  );
  assert.equal(globalThis.__escargotNodeRuns, 0, 'an uncompilable plan must execute no node');
  delete globalThis.__escargotNodeRuns;
});

test('tool executes supplied node code in dependency order and its runId resolves in the same service', async () => {
  const { ctx } = ctxWithTools();
  const orchestrator = apply(ctx, {});
  const tool = createEscargotTool(orchestrator);
  const value = await tool.execute({ query: 'first plan', strategies: toolStrategies, nodes: toolNodes });
  assert.deepEqual(value.order, ['a', 'b', 'c']);
  assert.deepEqual(value.results, { a: 2, b: 6, c: 7 });
  assert.equal(value.strategy.index, 2);
  assert.ok(Math.abs(value.strategy.score - 0.9) < 1e-9);
  const run = orchestrator.getRun(value.runId);
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.order, ['a', 'b', 'c']);
  assert.equal(run.trace.filter((entry) => entry.phase === 'node-ok').length, 3);

  const changed = toolNodes.map((node) => (node.id === 'a' ? { ...node, code: 'return 5' } : node));
  const second = await tool.execute({ query: 'second plan', strategies: toolStrategies, nodes: changed });
  assert.deepEqual(second.results, { a: 5, b: 15, c: 16 });
});

test('tool validates its inputs', async () => {
  const { ctx } = ctxWithTools();
  const orchestrator = apply(ctx, {});
  const tool = createEscargotTool(orchestrator);
  await assert.rejects(() => tool.execute({ query: '', strategies: toolStrategies, nodes: toolNodes }), /query/);
  await assert.rejects(() => tool.execute({ query: 'q', strategies: [], nodes: toolNodes }), /strategies/);
  await assert.rejects(() => tool.execute({ query: 'q', strategies: toolStrategies, nodes: [] }), /nodes/);
  await assert.rejects(
    () => tool.execute({
      query: 'q',
      strategies: [{ clarity: 'high', comprehensiveness: 1, schemaAlignment: 1 }],
      nodes: toolNodes,
    }),
    /clarity/,
  );
  await assert.rejects(
    () => tool.execute({ query: 'q', strategies: toolStrategies, nodes: [{ id: 'a', code: 'return 1', inputs: ['a'] }] }),
    /itself/,
  );
  await assert.rejects(
    () => tool.execute({ query: 'q', strategies: toolStrategies, nodes: [{ id: 'a', code: 'return 1', kind: 'magic' }] }),
    /kind/,
  );
  assert.ok(NODE_KINDS.includes('compute'));
  assert.deepEqual(STRATEGY_DIMENSIONS, ['clarity', 'comprehensiveness', 'schemaAlignment']);
});

/* ------------------------- 原生宿主 runtimeCheck ------------------------- */

function resolveService(ctx) {
  const lookup = (name) => {
    if (ctx && ctx.reflect && typeof ctx.reflect.get === 'function') {
      const found = ctx.reflect.get(name);
      if (found !== undefined && found !== null) return found;
    }
    if (ctx && typeof ctx.get === 'function') {
      try {
        const found = ctx.get(name, false);
        if (found !== undefined && found !== null) return found;
      } catch {
        // fall through to the plain property lookup
      }
    }
    return ctx ? ctx[name] : undefined;
  };
  return lookup(SERVICE_NAME);
}

async function dispatch(ctx, toolName, args, callId) {
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  });
  if (!batch || !Array.isArray(batch.results) || batch.results.length !== 1) {
    throw new Error(`tool dispatch for ${toolName} did not return exactly one result`);
  }
  return batch.results[0].result;
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  const { entryId, role } = meta ?? {};
  // The native profile self-check calls runtimeCheck(ctx, assert) without entry
  // metadata; assert identity only when the runner supplies it.
  if (role !== undefined) assert.equal(role, 'orchestration', 'this Entry is an orchestration-role plugin');
  if (entryId !== undefined) {
    assert.ok(
      typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
      'runtimeCheck requires the installed Entry identity when it is supplied',
    );
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');

  // The native loop must remain intact: this plugin extends it, never replaces it.
  if (ctx.agents !== undefined && ctx.agents !== null) {
    assert.equal(typeof ctx.agents.create, 'function', 'native agents.create must remain available');
    assert.equal(typeof ctx.agents.resume, 'function', 'native agents.resume must remain available');
  }

  const orchestrator = resolveService(ctx);
  assert.ok(
    orchestrator && typeof orchestrator === 'object',
    `installed Profile must expose ${SERVICE_NAME} through the plugin's provide() call`,
  );
  for (const method of ['plan', 'execute', 'getRun']) {
    assert.equal(typeof orchestrator[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }
  const config = orchestrator.config;
  assert.ok(config && typeof config === 'object', `${SERVICE_NAME} must publish its resolved configuration`);
  assert.ok(Number.isInteger(config.strategyCount) && config.strategyCount >= 1, 'strategyCount must be a positive integer');
  assert.ok(config.weights && typeof config.weights === 'object', 'weights must be published');
  let weightSum = 0;
  for (const dim of STRATEGY_DIMENSIONS) {
    assert.ok(Number.isFinite(config.weights[dim]) && config.weights[dim] >= 0, `weights.${dim} must be finite and non-negative`);
    weightSum += config.weights[dim];
  }
  assert.ok(Math.abs(weightSum - 1) <= 1e-9, `weights must be normalised (got ${weightSum})`);
  assert.ok(Number.isInteger(config.maxDebugAttempts) && config.maxDebugAttempts >= 0, 'maxDebugAttempts must be a non-negative integer');
  assert.ok(
    Number.isInteger(config.maxStrategyRegenerations) && config.maxStrategyRegenerations >= 0,
    'maxStrategyRegenerations must be a non-negative integer',
  );
  assert.ok(Number.isFinite(config.tokenBudget) && config.tokenBudget > 0, 'tokenBudget must be positive');

  // Strategy selection is computed from the supplied candidates.
  const candidates = [
    { clarity: 0.2, comprehensiveness: 0.4, schemaAlignment: 0.3 },
    { clarity: 0.9, comprehensiveness: 0.9, schemaAlignment: 0.9 },
  ];
  let requestedCount;
  let plannedStrategy;
  const planned = await orchestrator.plan('which body parts over-express METTL5?', {
    generateStrategies: async ({ count }) => {
      requestedCount = count;
      return candidates.slice();
    },
    generatePlan: async ({ strategy }) => {
      plannedStrategy = strategy;
      return [
        { id: 'n1', code: 'cypher: MATCH (g:Gene) RETURN g', inputs: [], kind: 'retrieval' },
        { id: 'n2', code: 'answer = <b>n1 & "quoted"</b>', inputs: ['n1'], kind: 'synthesis' },
      ];
    },
  });
  assert.equal(requestedCount, config.strategyCount, 'the planner must request config.strategyCount candidates');
  assert.deepEqual(plannedStrategy, candidates[1], 'the highest-scoring candidate must be planned');
  assert.equal(planned.strategyIndex, 1, 'plan() must publish the selected candidate index');
  const expectedScore =
    candidates[1].clarity * config.weights.clarity +
    candidates[1].comprehensiveness * config.weights.comprehensiveness +
    candidates[1].schemaAlignment * config.weights.schemaAlignment;
  assert.ok(Math.abs(planned.score - expectedScore) <= 1e-9, 'the score must be the weighted winner score');
  assert.deepEqual(planned.plan.map((node) => node.id), ['n1', 'n2']);
  assert.deepEqual(planned.order, ['n1', 'n2']);
  assert.match(planned.xml, /<got>[\s\S]*<\/got>/);
  assert.ok(planned.xml.includes('&lt;b&gt;n1 &amp; &quot;quoted&quot;&lt;/b&gt;'), 'GoT XML must escape node code');
  assert.equal(orchestrator.getRun(planned.runId).status, 'planned');

  // Execution is dependency ordered and publishes the executed order.
  const executed = await orchestrator.execute(planned.runId, {
    runNode: async ({ node, inputs }) => {
      if (node.id === 'n1') return 'rows';
      assert.equal(inputs.n1, 'rows', 'predecessor output must be passed as a named input');
      return `final: ${inputs.n1}`;
    },
  });
  assert.deepEqual(executed.results, { n1: 'rows', n2: 'final: rows' });
  const completed = orchestrator.getRun(planned.runId);
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.order, ['n1', 'n2']);
  assert.equal(completed.trace.filter((entry) => entry.phase === 'node-ok').length, 2);

  // Compile failures are rejected, never executed, and name the defect.
  await assert.rejects(
    () => orchestrator.plan('bad plan', {
      generateStrategies: async ({ count }) =>
        Array.from({ length: count }, () => ({ clarity: 0.5, comprehensiveness: 0.5, schemaAlignment: 0.5 })),
      generatePlan: async () => [{ id: 'solo', code: 'return 1', inputs: ['ghost'], kind: 'compute' }],
    }),
    (err) => {
      assert.match(String(err && err.message), /ghost/);
      return true;
    },
  );

  // Retrieval arbitration: cypher within budget, vector over budget or when
  // cypher is unavailable, and failure only when neither channel serves it.
  async function retrievalRun(adapters, retrieveCalls) {
    const retrievalPlan = await orchestrator.plan('retrieve rows', {
      generateStrategies: async ({ count }) =>
        Array.from({ length: count }, () => ({ clarity: 0.7, comprehensiveness: 0.7, schemaAlignment: 0.7 })),
      generatePlan: async () => [
        { id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' },
        { id: 's', code: 'summarise rows', inputs: ['r'], kind: 'synthesis' },
      ],
    });
    return orchestrator.execute(retrievalPlan.runId, {
      ...adapters,
      retrieve: async ({ channel }) => {
        retrieveCalls.push(channel);
        return { rows: [1, 2, 3] };
      },
      runNode: async ({ inputs }) => {
        assert.deepEqual(inputs.r, { rows: [1, 2, 3] }, 'retrieval output must feed synthesis');
        return 'three rows';
      },
    });
  }
  const cypherCalls = [];
  const cypherRun = await retrievalRun({ cypherAvailable: true, vectorAvailable: true, estimatedTokens: 0 }, cypherCalls);
  assert.deepEqual(cypherCalls, ['cypher']);
  assert.deepEqual(cypherRun.results, { r: { rows: [1, 2, 3] }, s: 'three rows' });
  const overBudgetCalls = [];
  await retrievalRun(
    { cypherAvailable: true, vectorAvailable: true, estimatedTokens: config.tokenBudget + 1 },
    overBudgetCalls,
  );
  assert.deepEqual(overBudgetCalls, ['vector'], 'over-budget cypher must fall back to vector');
  const noCypherCalls = [];
  await retrievalRun({ cypherAvailable: false, vectorAvailable: true, estimatedTokens: 0 }, noCypherCalls);
  assert.deepEqual(noCypherCalls, ['vector']);

  const noChannelPlan = await orchestrator.plan('no channel', {
    generateStrategies: async ({ count }) =>
      Array.from({ length: count }, () => ({ clarity: 0.7, comprehensiveness: 0.7, schemaAlignment: 0.7 })),
    generatePlan: async () => [{ id: 'r', code: 'retrieve rows', inputs: [], kind: 'retrieval' }],
  });
  let noChannelCalls = 0;
  await assert.rejects(
    () => orchestrator.execute(noChannelPlan.runId, {
      cypherAvailable: false,
      vectorAvailable: false,
      estimatedTokens: 0,
      runNode: async () => 1,
      retrieve: async () => {
        noChannelCalls += 1;
        return { rows: [] };
      },
    }),
    /budget|token|retriev|channel|available/i,
  );
  assert.equal(noChannelCalls, 0, 'no knowledge adapter may be called when no channel is usable');

  // Unknown runs are rejected rather than silently created.
  assert.equal(orchestrator.getRun('missing-run-id'), null);
  await assert.rejects(() => orchestrator.execute('missing-run-id', { runNode: async () => 1 }), /unknown run/i);

  // The model-visible driving path must be registered on the real host.
  assert.ok(ctx.tools && typeof ctx.tools.schemas === 'function', 'the host must expose ctx.tools.schemas()');
  const schemas = ctx.tools.schemas();
  const matching = schemas.filter((schema) => /^escargot/i.test(schema.name));
  assert.equal(matching.length, 1, `exactly one escargot* tool must be registered, saw ${matching.map((s) => s.name).join(', ')}`);
  const toolSchema = matching[0];
  assert.equal(toolSchema.name, TOOL_NAME);
  assert.equal(toolSchema.parameters.type, 'object');
  assert.ok(Array.isArray(toolSchema.parameters.required) && toolSchema.parameters.required.includes('query'));
  assert.ok(toolSchema.parameters.properties.strategies && toolSchema.parameters.properties.nodes);

  // Dispatch through the real tool executor (present in an agent-capable
  // profile) to prove the tool reaches the installed service and rejects an
  // invalid plan with a model-visible defect.
  if (typeof ctx.tools.execute === 'function') {
    const validValue = await dispatch(ctx, TOOL_NAME, {
      query: 'runtime check plan',
      strategies: candidates,
      nodes: [
        { id: 'b', code: 'return inputs.a * 3', inputs: ['a'] },
        { id: 'a', code: 'return 2', inputs: [] },
      ],
    }, 'runtime-check-valid');
    const parsed = validValue && validValue.value !== undefined ? validValue.value : validValue;
    const value = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    const result = value && value.isError === true ? undefined : value;
    assert.ok(result && typeof result === 'object', 'a valid plan must return a result object');
    assert.deepEqual(result.order, ['a', 'b'], 'tool must publish the executed dependency order');
    assert.deepEqual(result.results, { a: 2, b: 6 }, 'tool must execute the supplied node code');
    const run = orchestrator.getRun(result.runId);
    assert.ok(run, 'the tool runId must resolve in the installed service');
    assert.equal(run.status, 'completed');

    const bad = await dispatch(ctx, TOOL_NAME, {
      query: 'runtime check bad plan',
      strategies: candidates,
      nodes: [{ id: 'a', code: 'return 1', inputs: ['ghost'] }],
    }, 'runtime-check-invalid');
    assert.equal(bad && bad.isError, true, 'a compile-invalid plan must fail the tool call');
  }
}

export default { runtimeCheck };