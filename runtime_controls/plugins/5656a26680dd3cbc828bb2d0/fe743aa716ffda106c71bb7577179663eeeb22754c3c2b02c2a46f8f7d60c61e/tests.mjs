// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeRequirement,
  aggregateField,
  computeResidual,
  auditPool,
  rankPoolSummaries,
  rankCorrectiveEntries,
  truncateToBudget,
  buildAgentState,
  createMemoryStore,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'cacm-bounded-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeRequirement accepts valid input', () => {
  const r = normalizeRequirement({ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 });
  assert.deepEqual(r, { field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 });
});

test('normalizeRequirement rejects bad aggregator', () => {
  assert.throws(
    () => normalizeRequirement({ field: 'qed', aggregator: 'median', comparator: '>=', threshold: 0.43 }),
    /aggregator/,
  );
});

test('normalizeRequirement rejects non-finite threshold', () => {
  assert.throws(
    () => normalizeRequirement({ field: 'qed', aggregator: 'min', comparator: '>=', threshold: NaN }),
    /threshold/,
  );
});

test('aggregateField cardinality returns pool length', () => {
  assert.equal(aggregateField([{ a: 1 }, { a: 2 }, { a: 3 }], 'a', 'cardinality'), 3);
});

test('aggregateField min and max', () => {
  const mols = [{ q: 0.5 }, { q: 0.2 }, { q: 0.9 }];
  assert.equal(aggregateField(mols, 'q', 'min'), 0.2);
  assert.equal(aggregateField(mols, 'q', 'max'), 0.9);
});

test('aggregateField rejects empty pool for min', () => {
  assert.throws(() => aggregateField([], 'q', 'min'), /empty pool/);
});

test('aggregateField rejects non-numeric field', () => {
  assert.throws(() => aggregateField([{ q: 'x' }], 'q', 'min'), /finite number/);
});

test('computeResidual sign convention', () => {
  assert.equal(computeResidual(0.5, '>=', 0.43), 0.5 - 0.43);
  assert.equal(computeResidual(0.4, '>=', 0.43), 0.4 - 0.43);
  assert.equal(computeResidual(2.5, '<=', 2.77), 2.77 - 2.5);
  assert.equal(computeResidual(3.0, '<=', 2.77), 2.77 - 3.0);
});

test('auditPool passes when all constraints satisfied', () => {
  const mols = [{ qed: 0.5 }, { qed: 0.6 }];
  const reqs = [{ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 }];
  const res = auditPool(mols, reqs);
  assert.equal(res.pass, true);
  assert.equal(res.residuals.length, 1);
  assert.equal(res.residuals[0].violated, false);
});

test('auditPool fails when a constraint is violated', () => {
  const mols = [{ qed: 0.5 }, { qed: 0.2 }];
  const reqs = [{ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 }];
  const res = auditPool(mols, reqs);
  assert.equal(res.pass, false);
  assert.equal(res.residuals[0].violated, true);
  assert.ok(res.residuals[0].residual < 0);
});

test('auditPool handles cardinality requirement', () => {
  const mols = [{}, {}, {}];
  const reqs = [{ field: 'size', aggregator: 'cardinality', comparator: '>=', threshold: 5 }];
  const res = auditPool(mols, reqs);
  assert.equal(res.pass, false);
  assert.equal(res.residuals[0].observation, 3);
});

test('rankPoolSummaries orders by heuristic and breaks ties by id', () => {
  const a = { id: 'A', size: 100, diversity: 0.5, novelty: 0.5, qed: 0.5, lipinski: 4, docking: -5, sas: 2 };
  const b = { id: 'B', size: 100, diversity: 0.9, novelty: 0.9, qed: 0.9, lipinski: 4, docking: -5, sas: 2 };
  const ranked = rankPoolSummaries([a, b]);
  assert.equal(ranked[0].id, 'B');
  assert.equal(ranked[1].id, 'A');
});

test('rankPoolSummaries tie-break is deterministic', () => {
  const a = { id: 'A', size: 1, diversity: 0.5, novelty: 0.5, qed: 0.5, lipinski: 4, docking: -5, sas: 2 };
  const b = { id: 'B', size: 1, diversity: 0.5, novelty: 0.5, qed: 0.5, lipinski: 4, docking: -5, sas: 2 };
  const r1 = rankPoolSummaries([a, b]).map((x) => x.id);
  const r2 = rankPoolSummaries([b, a]).map((x) => x.id);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, ['A', 'B']);
});

test('rankCorrectiveEntries orders by severity then recency', () => {
  const e1 = { id: 'e1', iteration: 1, residuals: [{ residual: -0.1 }] };
  const e2 = { id: 'e2', iteration: 2, residuals: [{ residual: -0.5 }] };
  const e3 = { id: 'e3', iteration: 3, residuals: [{ residual: -0.5 }] };
  const ranked = rankCorrectiveEntries([e1, e2, e3]);
  assert.equal(ranked[0].id, 'e3');
  assert.equal(ranked[1].id, 'e2');
  assert.equal(ranked[2].id, 'e1');
});

test('rankCorrectiveEntries rejects negative iteration', () => {
  assert.throws(
    () => rankCorrectiveEntries([{ id: 'x', iteration: -1, residuals: [] }]),
    /iteration/,
  );
});

test('truncateToBudget leaves short text intact', () => {
  assert.equal(truncateToBudget('abc', 10), 'abc');
});

test('truncateToBudget cuts long text and appends marker', () => {
  const out = truncateToBudget('abcdefghij', 5);
  assert.equal(out.length, 5);
  assert.ok(out.endsWith('…'));
});

test('truncateToBudget with zero budget returns empty string', () => {
  assert.equal(truncateToBudget('abc', 0), '');
});

test('buildAgentState renders all three channels', () => {
  const state = {
    static: {
      target: 'KIT',
      pocketFile: 'kit.pdb',
      pocketSummary: 'atoms=277',
      requirements: [{ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 }],
    },
    pools: [{ id: 'MOL001', size: 100, diversity: 0.85, novelty: 0.7, qed: 0.5, lipinski: 4, docking: -7.3, sas: 2.7 }],
    actions: [{ iteration: 1, action: 'Generate', outcome: 'MOL001' }],
    corrective: [
      {
        id: 'c1',
        iteration: 2,
        residuals: [{ field: 'qed', residual: -0.1 }],
        repairHint: 'filter by qed',
        actionBias: 'Code',
      },
    ],
  };
  const out = buildAgentState(state);
  assert.ok(out.includes('## Static memory'));
  assert.ok(out.includes('## Dynamic descriptive memory'));
  assert.ok(out.includes('## Corrective memory'));
  assert.ok(out.includes('KIT'));
  assert.ok(out.includes('MOL001'));
  assert.ok(out.includes('filter by qed'));
});

test('buildAgentState respects Kd/Wd/Kc limits', () => {
  const pools = [];
  for (let i = 0; i < 10; i++) {
    pools.push({ id: `P${i}`, size: 1, diversity: i / 10, novelty: 0.5, qed: 0.5, lipinski: 4, docking: -5, sas: 2 });
  }
  const actions = [];
  for (let i = 0; i < 10; i++) {
    actions.push({ iteration: i, action: 'Generate', outcome: `P${i}` });
  }
  const corrective = [];
  for (let i = 0; i < 10; i++) {
    corrective.push({ id: `c${i}`, iteration: i, residuals: [{ residual: -0.1 * (i + 1) }] });
  }
  const out = buildAgentState(
    {
      static: { target: 'T', requirements: [] },
      pools,
      actions,
      corrective,
    },
    { Kd: 2, Wd: 2, Kc: 2, Bs: 1400, Bd: 1800, Bc: 1200 },
  );
  const poolLines = out.split('\n').filter((l) => l.startsWith('- P'));
  assert.equal(poolLines.length, 2);
  const actionLines = out.split('\n').filter((l) => l.startsWith('- iter') && l.includes('->'));
  assert.equal(actionLines.length, 2);
  const correctiveLines = out.split('\n').filter((l) => l.startsWith('- iter') && l.includes('failed:'));
  assert.equal(correctiveLines.length, 2);
});

test('buildAgentState rejects missing static target', () => {
  assert.throws(
    () => buildAgentState({ static: { target: '', requirements: [] } }),
    /target/,
  );
});

test('buildAgentState rejects invalid budgets', () => {
  assert.throws(
    () => buildAgentState({ static: { target: 'T', requirements: [] } }, { Kd: 0 }),
    /Kd/,
  );
});

test('createMemoryStore accumulates and resets', () => {
  const store = createMemoryStore();
  store.setStatic({ target: 'T', requirements: [] });
  store.addPool({ id: 'P1' });
  store.addAction({ iteration: 1, action: 'Generate', outcome: 'P1' });
  store.addCorrective({ id: 'c1', iteration: 1, residuals: [] });
  const s = store.getState();
  assert.equal(s.pools.length, 1);
  assert.equal(s.actions.length, 1);
  assert.equal(s.corrective.length, 1);
  store.reset();
  const s2 = store.getState();
  assert.equal(s2.pools.length, 0);
  assert.equal(s2.actions.length, 0);
  assert.equal(s2.corrective.length, 0);
});

test('apply registers a dynamic context and reflects updates', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      context(spec) {
        contexts.push(spec);
      },
    },
    provide(k, v) {
      provided[k] = v;
    },
  };
  const svc = apply(fakeCtx, {});
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'cacmBoundedMemoryState');
  assert.equal(typeof contexts[0].text, 'function');
  assert.equal(contexts[0].text(), '');
  svc.setStatic({
    target: 'KIT',
    requirements: [{ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 }],
  });
  svc.addPool({ id: 'MOL001', size: 100, diversity: 0.85, novelty: 0.7, qed: 0.5, lipinski: 4, docking: -7.3, sas: 2.7 });
  const rendered = contexts[0].text();
  assert.ok(rendered.includes('KIT'));
  assert.ok(rendered.includes('MOL001'));
  assert.ok(provided['cacmBoundedMemoryService']);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

const SERVICE_NAME = 'cacmBoundedMemoryService';

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.ok(ctx.systemPrompt, 'ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'ctx.systemPrompt.assemble must be a function');

  // The host profile already loads this plugin through its own manifest, so a real
  // runtime check must read the live service instead of applying the plugin a second
  // time on the same ctx (which would re-register the service and the context).
  assert.equal(typeof ctx.reflect?.get, 'function', 'ctx.reflect.get is required to read the live service');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `${SERVICE_NAME} must be published by apply()`);
  for (const method of ['getState', 'setStatic', 'addPool', 'addAction', 'addCorrective', 'buildState', 'reset']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method}() must be available on the live service`);
  }
  assert.deepEqual(
    Object.keys(service.budgets).sort(),
    ['Bc', 'Bd', 'Bs', 'Kc', 'Kd', 'Wd'],
    'the live service must expose the six character/count budgets',
  );
  const budgets = { ...service.budgets };

  // Read the rendered memory state out of a real system prompt assembly.
  const memoryText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const texts = (assembled.contexts || [])
      .map((c) => (typeof c.text === 'string' ? c.text : ''))
      .filter((t) => t.includes('## Static memory'));
    assert.ok(texts.length <= 1, `memory state must be registered at most once per assemble (got ${texts.length})`);
    return texts[0] ?? '';
  };

  service.reset();
  service.setStatic({ target: '', requirements: [] });
  const beforeTexts = await memoryText();
  assert.equal(beforeTexts, '', 'empty state must not inject a memory context');
  assert.ok(!beforeTexts.includes('cacm-runtime-target'), 'empty state must not inject target text');

  service.setStatic({
    target: 'cacm-runtime-target',
    pocketFile: 'pocket.pdb',
    pocketSummary: 'atoms=10',
    requirements: [{ field: 'qed', aggregator: 'min', comparator: '>=', threshold: 0.43 }],
  });
  service.addPool({
    id: 'POOL_A',
    size: 100,
    diversity: 0.85,
    novelty: 0.7,
    qed: 0.5,
    lipinski: 4,
    docking: -7.3,
    sas: 2.7,
  });
  service.addAction({ iteration: 1, action: 'Generate', outcome: 'POOL_A' });
  service.addCorrective({
    id: 'CORR_1',
    iteration: 2,
    residuals: [{ field: 'qed', residual: -0.1 }],
    repairHint: 'filter by qed',
    actionBias: 'Code',
  });

  const after = await ctx.systemPrompt.assemble({});
  const afterTexts = (after.contexts || []).map((c) => (typeof c.text === 'string' ? c.text : '')).join('\n');
  assert.ok(afterTexts.includes('cacm-runtime-target'), 'assembled contexts must include the target');
  assert.ok(afterTexts.includes('pocket.pdb'), 'assembled contexts must include the pocket file');
  assert.ok(afterTexts.includes('qed min >= 0.43'), 'assembled contexts must include the normalized requirement');
  assert.ok(afterTexts.includes('POOL_A'), 'assembled contexts must include the pool');
  assert.ok(afterTexts.includes('filter by qed'), 'assembled contexts must include the corrective hint');
  assert.ok(afterTexts.includes('bias: Code'), 'assembled contexts must include the action bias');
  assert.ok(afterTexts.includes('## Static memory'), 'assembled contexts must include channel headers');
  assert.ok(afterTexts.includes('## Dynamic descriptive memory'), 'assembled contexts must include the dynamic channel');
  assert.ok(afterTexts.includes('## Corrective memory'), 'assembled contexts must include the corrective channel');

  const built = service.buildState();
  assert.ok(built.includes('cacm-runtime-target'));
  // The memory context is one of several host contexts; compare it with the state
  // built from the same live store instead of the concatenation of all contexts.
  const liveMemory = await memoryText();
  assert.equal(built, liveMemory, 'the live memory context must match buildState() of the current store');

  // The context must re-render live state on every assemble (not a snapshot taken by apply).
  service.setStatic({ target: 'cacm-runtime-beta', requirements: [] });
  const rerendered = await memoryText();
  assert.ok(rerendered.includes('cacm-runtime-beta'), 'a new target must appear on the next assemble');
  assert.ok(!rerendered.includes('cacm-runtime-target'), 'the previous target must not survive a rewrite');
  assert.ok(rerendered.includes('POOL_A'), 'rewriting static memory must not drop dynamic memory');

  // The store stays reachable through the live service and rejects malformed writes.
  const snapshot = service.getState();
  assert.equal(snapshot.pools.length, 1, 'the live service must keep the written pool summary');
  assert.throws(() => service.setStatic(null), /object|TypeError/i, 'invalid static write must be rejected');
  assert.throws(() => service.addPool('POOLKIT_NOT_A_POOL'), /object|TypeError/i, 'invalid pool write must be rejected');
  assert.throws(() => service.addCorrective(null), /object|TypeError/i, 'invalid corrective write must be rejected');

  let threw = false;
  try {
    service.setStatic({ target: '', requirements: [] });
    service.buildState();
  } catch (err) {
    threw = true;
  }
  assert.ok(threw, 'buildState must reject empty target');

  // Leave the shared live service clean so the host profile is unaffected by the check.
  service.reset();
  service.setStatic({ target: '', requirements: [] });
  assert.equal(await memoryText(), '', 'a cleared store must stop rendering the memory context');
  assert.ok(budgets.Bs > 0 && budgets.Bd > 0 && budgets.Bc > 0, 'character budgets must stay positive');
}
