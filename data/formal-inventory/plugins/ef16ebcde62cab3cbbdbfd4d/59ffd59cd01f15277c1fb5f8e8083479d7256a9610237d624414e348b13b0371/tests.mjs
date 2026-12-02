// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  validatePolicyGraph,
  leafIds,
  satisfyingFrontiers,
  deficiency,
  openObligations,
  isCitationGrounded,
  gateAssertions,
  mergeFacts,
  decideRound,
} from './index.mjs';

const GRAPH = {
  root: 'r',
  nodes: {
    r: { op: 'and', children: ['a', 'b'] },
    a: { weight: 2 },
    b: { weight: 3 },
  },
};

const OR_GRAPH = {
  root: 'r',
  nodes: {
    r: { op: 'or', children: ['a', 'b'] },
    a: { weight: 5 },
    b: { weight: 1 },
  },
};

const passThroughRetrieve = async ({ openObligations: open, evidencePool }) =>
  (evidencePool || []).filter((f) => open.includes(f.key));

// 最小假 ctx：只记录 provide 与 prompt 贡献，用于单元测试插件装配与决策物化。
function fakeCtx() {
  const contributions = [];
  const ctx = {
    contributions,
    provide(serviceName, service) {
      ctx[serviceName] = service;
      return service;
    },
  };
  ctx.systemPrompt = {
    context(spec) {
      contributions.push({ kind: 'context', spec });
      return () => {};
    },
    section(spec) {
      contributions.push({ kind: 'section', spec });
      return () => {};
    },
  };
  return ctx;
}

test('exports name and inject declares the prompt registry it uses', () => {
  assert.equal(name, 'agvf-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('validatePolicyGraph accepts a well-formed graph', () => {
  assert.equal(validatePolicyGraph(GRAPH), true);
});

test('validatePolicyGraph rejects a cycle', () => {
  const cyclic = { root: 'r', nodes: { r: { op: 'and', children: ['r'] } } };
  assert.throws(() => validatePolicyGraph(cyclic), /cycle/);
});

test('validatePolicyGraph rejects non-positive weight', () => {
  const bad = { root: 'r', nodes: { r: { weight: 0 } } };
  assert.throws(() => validatePolicyGraph(bad), /positive/);
});

test('leafIds returns sorted leaves', () => {
  assert.deepEqual(leafIds(GRAPH), ['a', 'b']);
});

test('satisfyingFrontiers for AND graph is a single frontier', () => {
  assert.deepEqual(satisfyingFrontiers(GRAPH), [['a', 'b']]);
});

test('satisfyingFrontiers for OR graph yields two frontiers', () => {
  const f = satisfyingFrontiers(OR_GRAPH);
  assert.equal(f.length, 2);
  assert.deepEqual(f.map((x) => x.join(',')).sort(), ['a', 'b']);
});

test('deficiency is zero when all leaves satisfied', () => {
  assert.equal(deficiency(GRAPH, { a: true, b: true }), 0);
});

test('deficiency sums unmet weights on the only frontier', () => {
  assert.equal(deficiency(GRAPH, { a: true, b: false }), 3);
  assert.equal(deficiency(GRAPH, { a: false, b: false }), 5);
});

test('deficiency picks the cheapest frontier', () => {
  assert.equal(deficiency(OR_GRAPH, { a: false, b: false }), 1);
  assert.equal(deficiency(OR_GRAPH, { a: false, b: true }), 0);
});

test('openObligations returns unmet leaves on cheapest frontier', () => {
  assert.deepEqual(openObligations(GRAPH, { a: true, b: false }), ['b']);
  assert.deepEqual(openObligations(OR_GRAPH, { a: false, b: false }), ['b']);
});

test('isCitationGrounded rejects empty citations', () => {
  assert.equal(isCitationGrounded({ id: 'x', citations: [] }, new Set(['f1'])), false);
});

test('isCitationGrounded rejects unknown fact ids', () => {
  const a = { id: 'x', citations: [{ factId: 'f9', sourceLocator: 'doc#1' }] };
  assert.equal(isCitationGrounded(a, new Set(['f1'])), false);
});

test('isCitationGrounded rejects missing source locator', () => {
  const a = { id: 'x', citations: [{ factId: 'f1' }] };
  assert.equal(isCitationGrounded(a, new Set(['f1'])), false);
});

test('isCitationGrounded accepts a fully anchored assertion', () => {
  const a = { id: 'x', citations: [{ factId: 'f1', sourceLocator: 'doc#1' }] };
  assert.equal(isCitationGrounded(a, new Set(['f1'])), true);
});

test('gateAssertions splits kept and dropped', () => {
  const good = { id: 'g', citations: [{ factId: 'f1', sourceLocator: 'doc#1' }] };
  const bad = { id: 'b', citations: [] };
  const { kept, dropped } = gateAssertions([good, bad], new Set(['f1']));
  assert.deepEqual(kept.map((x) => x.id), ['g']);
  assert.deepEqual(dropped.map((x) => x.id), ['b']);
});

test('mergeFacts is append-only and rejects duplicates', () => {
  const existing = [{ id: 'f1', key: 'a', sourceLocator: 'doc#1' }];
  const incoming = [
    { id: 'f2', key: 'b', sourceLocator: 'doc#2' },
    { id: 'f1', key: 'a', sourceLocator: 'doc#1' },
  ];
  const r = mergeFacts(existing, incoming);
  assert.equal(r.facts.length, 2);
  assert.deepEqual(r.added.map((f) => f.id), ['f2']);
  assert.equal(r.rejected[0].reason, 'duplicate-id');
});

test('mergeFacts rejects facts without source locator', () => {
  const r = mergeFacts([], [{ id: 'f1', key: 'a' }]);
  assert.equal(r.facts.length, 0);
  assert.equal(r.rejected[0].reason, 'missing-source-locator');
});

test('decideRound halts on complete frontier', () => {
  const d = decideRound({ round: 0, maxRounds: 8, weaknessSet: ['a'], newFactCount: 1, deficiencyBefore: 5, deficiencyAfter: 0 });
  assert.equal(d.action, 'halt');
  assert.equal(d.reason, 'complete-frontier');
});

test('decideRound halts on empty weakness set', () => {
  const d = decideRound({ round: 0, maxRounds: 8, weaknessSet: [], newFactCount: 1, deficiencyBefore: 5, deficiencyAfter: 2 });
  assert.equal(d.reason, 'empty-weakness-set');
});

test('decideRound halts when no new facts', () => {
  const d = decideRound({ round: 0, maxRounds: 8, weaknessSet: ['a'], newFactCount: 0, deficiencyBefore: 5, deficiencyAfter: 5 });
  assert.equal(d.reason, 'no-new-admissible-facts');
});

test('decideRound halts on budget exhaustion', () => {
  const d = decideRound({ round: 7, maxRounds: 8, weaknessSet: ['a'], newFactCount: 1, deficiencyBefore: 5, deficiencyAfter: 2 });
  assert.equal(d.reason, 'budget-exhausted');
});

test('decideRound continues on progress', () => {
  const d = decideRound({ round: 0, maxRounds: 8, weaknessSet: ['a'], newFactCount: 1, deficiencyBefore: 5, deficiencyAfter: 2 });
  assert.equal(d.action, 'continue');
});

test('decideRound throws when deficiency increases', () => {
  assert.throws(
    () => decideRound({ round: 0, maxRounds: 8, weaknessSet: ['a'], newFactCount: 1, deficiencyBefore: 2, deficiencyAfter: 5 }),
    /monotone/,
  );
});

test('decideRound rejects invalid round', () => {
  assert.throws(() => decideRound({ round: -1, maxRounds: 8, weaknessSet: [], newFactCount: 0, deficiencyBefore: 0, deficiencyAfter: 0 }), /round/);
});

test('createEpisode runs a full loop and halts with complete frontier', async () => {
  const service = apply(fakeCtx(), { maxRounds: 4 });
  const episode = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [
      { id: 'f1', key: 'a', sourceLocator: 'doc#1' },
      { id: 'f2', key: 'b', sourceLocator: 'doc#2' },
    ],
    agents: {
      retrieve: passThroughRetrieve,
      synthesize: async ({ facts }) =>
        facts.map((f) => ({ id: `c-${f.id}`, citations: [{ factId: f.id, sourceLocator: f.sourceLocator }] })),
      critique: async () => [],
    },
  });
  const r1 = await episode.runRound();
  assert.equal(r1.halted, true);
  assert.equal(r1.reason, 'complete-frontier');
  const snap = episode.snapshot();
  assert.equal(snap.deficiency, 0);
  assert.equal(snap.facts.length, 2);
  assert.equal(snap.draft.length, 2);
});

test('createEpisode drops ungrounded assertions', async () => {
  const service = apply(fakeCtx(), { maxRounds: 4 });
  const episode = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [{ id: 'f1', key: 'a', sourceLocator: 'doc#1' }],
    agents: {
      retrieve: passThroughRetrieve,
      synthesize: async () => [
        { id: 'good', citations: [{ factId: 'f1', sourceLocator: 'doc#1' }] },
        { id: 'bad', citations: [] },
      ],
      critique: async () => ['b'],
    },
  });
  await episode.runRound();
  const snap = episode.snapshot();
  assert.deepEqual(snap.draft.map((a) => a.id), ['good']);
});

test('createEpisode halts when no new facts arrive', async () => {
  const service = apply(fakeCtx(), { maxRounds: 4 });
  const episode = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [],
    agents: {
      retrieve: async () => [],
      synthesize: async () => [],
      critique: async () => ['a', 'b'],
    },
  });
  const r = await episode.runRound();
  assert.equal(r.halted, true);
  assert.equal(r.reason, 'no-new-admissible-facts');
  assert.deepEqual(r.open, ['a', 'b']);
});

test('createEpisode rejects an invalid policy graph', () => {
  const service = apply(fakeCtx(), {});
  assert.throws(() => service.createEpisode({ policyGraph: { root: 'x', nodes: {} } }), /root node/);
});

test('apply registers one required prompt context provider', () => {
  const ctx = fakeCtx();
  apply(ctx, {});
  assert.equal(ctx.contributions.length, 1);
  const [entry] = ctx.contributions;
  assert.equal(entry.kind, 'context');
  assert.equal(entry.spec.name, 'agvf-orchestrator:decision');
  assert.equal(entry.spec.required, true);
  assert.equal(typeof entry.spec.text, 'function');
  assert.equal(entry.spec.text(), '', 'no episode yet contributes no prompt text');
});

test('prompt context materializes the controller decision for the active dossier', async () => {
  const ctx = fakeCtx();
  const service = apply(ctx, { maxRounds: 4 });
  assert.ok(service);
  const [entry] = ctx.contributions;

  // 继续态：仍缺 b，下一目标义务必须出现在模型可见文本中。
  const continuing = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [{ id: 'f1', key: 'a', sourceLocator: 'doc#1' }],
    agents: {
      retrieve: passThroughRetrieve,
      synthesize: async () => [],
      critique: async () => ['b'],
    },
  });
  await continuing.runRound();
  const continueText = entry.spec.text();
  assert.match(continueText, /continue/);
  assert.match(continueText, /Next target obligation: b/);
  assert.match(continueText, /D\(s\)=3/);

  // 固定点态：无新增事实后必须暴露残差义务与 HITL 终止理由。
  const stuck = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [],
    agents: {
      retrieve: async () => [],
      synthesize: async () => [],
      critique: async () => ['a', 'b'],
    },
  });
  await stuck.runRound();
  const haltText = entry.spec.text();
  assert.match(haltText, /halt/);
  assert.match(haltText, /no-new-admissible-facts/);
  assert.match(haltText, /a, b/);
  assert.match(haltText, /human review/i);
  assert.notEqual(haltText, continueText, 'prompt text must follow the active dossier state');
});

/* ------------------------------------------------------------------ *
 * 真实 DSH Profile 运行时检查
 * ------------------------------------------------------------------ */

function resolveService(ctx) {
  const names = ['agvfOrchestrator', 'agvf-orchestrator', 'agvf', 'orchestrator', 'appealOrchestrator'];
  for (const serviceName of names) {
    try {
      const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(serviceName) : null;
      if (svc && typeof svc.createEpisode === 'function') return svc;
    } catch {
      /* 未注册则继续尝试下一个声明名 */
    }
  }
  try {
    const svc = ctx.agvfOrchestrator;
    if (svc && typeof svc.createEpisode === 'function') return svc;
  } catch {
    /* ignore */
  }
  return null;
}

export async function runtimeCheck(ctx, assert, options = {}) {
  // 宿主包装器可能只传 ctx/assert；role 若提供则必须与声明一致。
  const role = options && options.role;
  if (role !== undefined) assert.equal(role, 'orchestration', '本 Entry 角色必须是 orchestration');
  assert.ok(ctx, 'ctx is required');

  const service = resolveService(ctx);
  assert.ok(service, 'agvfOrchestrator service must be provided by apply() into the real ctx');
  assert.equal(typeof service.createEpisode, 'function');
  assert.equal(service.maxRounds, 8, 'default round budget must remain bounded at N=8');

  // 1. 真实 ctx 中跑完整回合：两叶 AND 全满足 → complete-frontier。
  const episode = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [
      { id: 'f1', key: 'a', sourceLocator: 'doc#1' },
      { id: 'f2', key: 'b', sourceLocator: 'doc#2' },
    ],
    agents: {
      retrieve: passThroughRetrieve,
      synthesize: async ({ facts }) =>
        facts.map((f) => ({ id: `c-${f.id}`, citations: [{ factId: f.id, sourceLocator: f.sourceLocator }] })),
      critique: async () => [],
    },
  });
  const result = await episode.runRound();
  assert.equal(result.halted, true);
  assert.equal(result.reason, 'complete-frontier');
  const snap = episode.snapshot();
  assert.equal(snap.deficiency, 0);
  assert.equal(snap.facts.length, 2);
  assert.equal(snap.draft.length, 2);
  assert.ok(snap.trace.some((t) => t.agent === 'controller'), 'trace must record controller decisions');

  // 2. 控制器决策进入真实 prompt 装配（模型可见上下文），而非仅被动服务对象。
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt registry is required');
  const haltText = (await ctx.systemPrompt.assemble({})).contexts.map((c) => c.text || '').join('\n\n');
  assert.ok(haltText.includes('complete-frontier'), 'fixed-point decision must be visible to the model');
  assert.ok(/halt/i.test(haltText), 'halt marker must be visible to the model');

  // 3. 换一份证据后决策必须随状态改变：仍缺 b → continue + 下一目标义务 b。
  const continuing = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [{ id: 'f1', key: 'a', sourceLocator: 'doc#1' }],
    agents: {
      retrieve: passThroughRetrieve,
      synthesize: async () => [],
      critique: async () => ['b'],
    },
  });
  const cont = await continuing.runRound();
  assert.equal(cont.halted, false);
  assert.equal(continuing.snapshot().deficiency, 3);
  const continueText = (await ctx.systemPrompt.assemble({})).contexts.map((c) => c.text || '').join('\n\n');
  assert.ok(continueText.includes('b'), 'target obligation must be visible to the model');
  assert.ok(/continue/i.test(continueText), 'continue decision must be visible to the model');

  // 4. 拒绝路径：非法图在建立状态前被拒绝。
  assert.throws(() => service.createEpisode({ policyGraph: { root: 'x', nodes: {} } }), /root node/);
  assert.throws(
    () => service.createEpisode({ policyGraph: { root: 'r', nodes: { r: { op: 'and', children: ['r'] } } } }),
    /cycle/,
  );

  // 5. 拒绝路径：无来源定位的事实不得进入黑板，且不得改写既有事实。
  const ep2 = service.createEpisode({
    policyGraph: GRAPH,
    evidencePool: [{ id: 'f1', key: 'a' }],
    agents: {
      retrieve: async () => [{ id: 'f1', key: 'a' }],
      synthesize: async () => [],
      critique: async () => ['a', 'b'],
    },
  });
  const r2 = await ep2.runRound();
  assert.equal(r2.halted, true);
  assert.equal(ep2.snapshot().facts.length, 0);

  return { ok: true };
}