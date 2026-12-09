// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGraph,
  leafSatisfaction,
  enumerateFrontiers,
  deficiency,
  citationViolations,
  roundFeedback,
  ablationDelta,
  name,
  inject,
  apply,
} from './index.mjs';

const PREFIX = 'agvfDeficiencyFeedback';
const RECORD_TYPE = 'plugin:agvf-deficiency-feedback/audit';
const SERVICE = `${PREFIX}Service`;

const simpleGraph = {
  root: 'r',
  nodes: {
    r: { type: 'and', children: ['a', 'b'] },
    a: { type: 'leaf', weight: 2 },
    b: { type: 'leaf', weight: 3 },
  },
};

const orGraph = {
  root: 'r',
  nodes: { r: { type: 'or', children: ['a', 'b'] }, a: { type: 'leaf', weight: 5 }, b: { type: 'leaf', weight: 1 } },
};

// r = a AND (c OR d)：前沿 {a,c} 成本 5，{a,d} 成本 8。
const weightedGraph = {
  root: 'r',
  nodes: {
    r: { type: 'and', children: ['a', 'b'] },
    a: { type: 'leaf', weight: 3 },
    b: { type: 'or', children: ['c', 'd'] },
    c: { type: 'leaf', weight: 2 },
    d: { type: 'leaf', weight: 5 },
  },
};

// (a AND b) OR c：b 满足时最便宜未满足前沿是 {a,b}，成本 2。
const branchGraph = {
  root: 'r',
  nodes: {
    r: { type: 'or', children: ['ab', 'c'] },
    ab: { type: 'and', children: ['a', 'b'] },
    a: { type: 'leaf', weight: 2 },
    b: { type: 'leaf', weight: 2 },
    c: { type: 'leaf', weight: 10 },
  },
};

// 12 个单位权重叶子串联的 AND 图，用于预算出口边界。
const chainGraph = {
  root: 'root',
  nodes: {
    root: { type: 'and', children: Array.from({ length: 12 }, (_, i) => `l${i + 1}`) },
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`l${i + 1}`, { type: 'leaf', weight: 1 }])),
  },
};

test('normalizeGraph rejects missing root', () => {
  assert.throws(() => normalizeGraph({ nodes: {} }), /root/);
});

test('normalizeGraph rejects cycle', () => {
  assert.throws(() => normalizeGraph({ root: 'a', nodes: { a: { type: 'not', child: 'a' } } }), /cycle/);
});

test('normalizeGraph rejects bad weight', () => {
  assert.throws(() => normalizeGraph({ root: 'a', nodes: { a: { type: 'leaf', weight: 0 } } }), /weight/);
});

test('leafSatisfaction and-node', () => {
  assert.equal(leafSatisfaction(simpleGraph, ['a']).rootSatisfied, false);
  assert.equal(leafSatisfaction(simpleGraph, ['a', 'b']).rootSatisfied, true);
});

test('enumerateFrontiers and-node yields single frontier', () => {
  const fs = enumerateFrontiers(simpleGraph);
  assert.equal(fs.length, 1);
  assert.deepEqual(fs[0].slice().sort(), ['a', 'b']);
});

test('enumerateFrontiers or-node yields two frontiers', () => {
  assert.equal(enumerateFrontiers(orGraph).length, 2);
});

test('deficiency picks cheapest unmet frontier', () => {
  const { D, openLeaves } = deficiency(orGraph, []);
  assert.equal(D, 1);
  assert.deepEqual(openLeaves, ['b']);
});

test('deficiency zero when satisfied', () => {
  assert.equal(deficiency(orGraph, ['b']).D, 0);
});

test('deficiency and-node sums weights', () => {
  assert.equal(deficiency(simpleGraph, ['a']).D, 3);
});

test('deficiency uses only unmet leaves of the cheapest frontier', () => {
  const partial = deficiency(weightedGraph, ['c']);
  assert.equal(partial.D, 3);
  assert.deepEqual(partial.openLeaves.slice().sort(), ['a']);
  assert.equal(deficiency(weightedGraph, ['a', 'c']).D, 0);
});

test('deficiency on the unit chain decreases by one per satisfied leaf', () => {
  for (let k = 0; k <= 12; k += 1) {
    const satisfied = Array.from({ length: k }, (_, i) => `l${i + 1}`);
    assert.equal(deficiency(chainGraph, satisfied).D, 12 - k);
  }
});

test('citationViolations counts missing and unverified citations', () => {
  const r = citationViolations(
    [{ id: 'x', citations: [] }, { id: 'y', citations: ['f1'] }, { id: 'z', citations: ['f-missing'] }],
    ['f1'],
  );
  assert.equal(r.violations, 2);
  assert.deepEqual(r.offending, ['x', 'z']);
});

test('citationViolations rejects non-array', () => {
  assert.throws(() => citationViolations(null, []), /array/);
});

test('roundFeedback detects strict reduction', () => {
  const r = roundFeedback(10, 7, 1);
  assert.equal(r.monotone, true);
  assert.equal(r.strictlyReduced, true);
  assert.equal(r.quantumOk, true);
  assert.equal(r.delta, 3);
});

test('roundFeedback flags non-monotone and flat rounds', () => {
  assert.equal(roundFeedback(5, 6, 1).monotone, false);
  const flat = roundFeedback(5, 5, 1);
  assert.equal(flat.monotone, true);
  assert.equal(flat.strictlyReduced, false);
});

test('roundFeedback rejects bad wmin', () => {
  assert.throws(() => roundFeedback(1, 0, 0), /wmin/);
});

test('ablationDelta computes differences', () => {
  const d = ablationDelta(
    { groundingViolations: 0, fabricatedAssertions: 0 },
    { groundingViolations: 2, fabricatedAssertions: 2 },
  );
  assert.equal(d.groundingViolations, 2);
  assert.equal(d.fabricatedAssertions, 2);
});

test('plugin identity does not require an external framework package', () => {
  assert.equal(name, 'agvf-deficiency-feedback');
  assert.ok(Array.isArray(inject));
  assert.equal(typeof apply, 'function');
});

// ---------- runtimeCheck（真实宿主上下文，不伪造 ctx） ----------

/** 会话日志中的审计记录（SDK appendPluginRecord 写入的 plugin: 记录）。 */
function auditRecords(session) {
  const log = session && Array.isArray(session.log) ? session.log : [];
  return log.filter((e) => e && e.type === RECORD_TYPE);
}

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 必须在真实宿主上下文中运行');

  // 0) 真实 SDK 契约：只有 appendPluginRecord 能写入可重放的 plugin: 记录。
  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session');
  assert.equal(typeof sdk.appendPluginRecord, 'function', '真实 SDK 必须导出 appendPluginRecord');
  assert.equal(sdk.SESSION_FORMAT_VERSION, 4, '本检查冻结在 DSH session format v4');

  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object', `真实宿主必须注册服务 ${SERVICE}`);
  assert.equal(typeof service.getEpisode, 'function', '服务必须提供 getEpisode(sessionId)');
  assert.equal(typeof service.summary, 'function', '服务必须提供 summary(sessionId)');
  assert.equal(typeof ctx.sessions.create, 'function', 'runtimeCheck 依赖真实 ctx.sessions.create');

  const created = [];
  const newSession = () => {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    created.push(session);
    return session;
  };
  const append = (session, payload) => sdk.appendPluginRecord(session, RECORD_TYPE, payload);
  const seedRound = (session, { graph, satisfiedLeaves, verifiedFacts, assertions } = {}) => {
    if (graph !== undefined) append(session, { kind: 'graph', graph });
    const evidence = {};
    if (satisfiedLeaves !== undefined) evidence.satisfiedLeaves = satisfiedLeaves;
    if (verifiedFacts !== undefined) evidence.verifiedFacts = verifiedFacts;
    if (Object.keys(evidence).length > 0) append(session, { kind: 'evidence', ...evidence });
    if (assertions !== undefined) append(session, { kind: 'draft', assertions });
    append(session, { kind: 'round' });
  };

  // 1) SDK 夹具自证：4 条记录可重放（ignorable）且种类顺序正确。
  const probe = newSession();
  append(probe, { kind: 'graph', graph: weightedGraph });
  append(probe, { kind: 'evidence', satisfiedLeaves: ['c'], verifiedFacts: ['f1'] });
  append(probe, { kind: 'draft', assertions: [{ id: 'probe-ok', citations: ['f1'] }] });
  append(probe, { kind: 'round' });
  const probeRecords = auditRecords(probe);
  assert.equal(probeRecords.length, 4, 'SDK 夹具探针必须恰好包含 4 条审计记录');
  assert.equal(probeRecords.every((e) => e.ignorable === true), true, '审计记录必须标记 ignorable 才能重放');
  assert.deepEqual(probeRecords.map((e) => e.data.kind), ['graph', 'evidence', 'draft', 'round'], '审计记录顺序必须与追加顺序一致');
  const probeEp = service.getEpisode(probe.id);
  assert.ok(probeEp && probeEp.rounds.length === 1, 'plugin: 审计记录必须驱动评价 episode');
  assert.equal(auditRecords(probe).length, 4, '读取评价服务不得追加审计记录（观察者只读）');

  // 2) 加权最便宜未满足前沿 + 引用接地计数。
  const main = newSession();
  seedRound(main, {
    graph: weightedGraph,
    satisfiedLeaves: ['c'],
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'a1', citations: ['f1'] },
      { id: 'agvf-uncited-1', citations: [] },
    ],
  });
  const mainSeqAfterAppend = main.seq;
  let ep = service.getEpisode(main.id);
  assert.ok(ep, '真实会话事件必须生成评价 episode');
  assert.equal(ep.rounds.length, 1);
  assert.equal(ep.rounds[0].D, 3, '仅 c 满足时前沿 {a,c} 的成本为 3');
  assert.deepEqual(ep.rounds[0].openLeaves.slice().sort(), ['a']);
  assert.equal(ep.rounds[0].citationViolations, 1);
  assert.deepEqual(ep.rounds[0].offendingAssertions, ['agvf-uncited-1']);
  assert.equal(ep.rounds[0].feedback, null, '首轮无前值，反馈必须为空');
  assert.equal(ep.terminated, false, 'D>0 且未耗尽预算不得终止');
  assert.equal(ep.terminationReason, null);
  const sum1 = service.summary(main.id);
  assert.equal(sum1.rounds, 1);
  assert.equal(sum1.finalDeficiency, 3);
  assert.equal(sum1.totalCitationViolations, 1);
  assert.equal(sum1.monotone, true);
  assert.equal(main.seq, mainSeqAfterAppend, '读取评价服务不得写入真实会话');

  // 3) 证据补齐 -> D=0 的 satisfied-frontier 出口。
  seedRound(main, {
    satisfiedLeaves: ['a'],
    assertions: [{ id: 'a1', citations: ['f1'] }],
  });
  ep = service.getEpisode(main.id);
  assert.equal(ep.rounds.length, 2);
  assert.equal(ep.rounds[1].D, 0);
  assert.deepEqual(ep.rounds[1].openLeaves, []);
  assert.equal(ep.rounds[1].citationViolations, 0);
  assert.equal(ep.rounds[1].feedback.strictlyReduced, true);
  assert.equal(ep.rounds[1].feedback.monotone, true);
  assert.equal(ep.rounds[1].feedback.quantumOk, true);
  assert.equal(ep.rounds[1].feedback.delta, 3);
  assert.equal(ep.terminated, true);
  assert.equal(ep.terminationReason, 'satisfied-frontier');
  assert.equal(service.summary(main.id).totalCitationViolations, 1);
  assert.equal(service.summary(main.id).rounds, 2);
  assert.equal(service.summary(main.id).finalDeficiency, 0);

  // 4) 无新证据的第二轮 -> 有限证据缺口出口。
  const residual = newSession();
  seedRound(residual, {
    graph: weightedGraph,
    verifiedFacts: ['f1'],
    assertions: [{ id: 'r1', citations: ['f1'] }],
  });
  let rep = service.getEpisode(residual.id);
  assert.equal(rep.rounds[0].D, 5, '无证据时前沿 {a,c} 成本为 5');
  assert.deepEqual(rep.rounds[0].openLeaves.slice().sort(), ['a', 'c']);
  seedRound(residual, { assertions: [{ id: 'r1', citations: ['f1'] }] });
  rep = service.getEpisode(residual.id);
  assert.equal(rep.rounds.length, 2);
  assert.equal(rep.rounds[1].D, 5);
  assert.equal(rep.rounds[1].feedback.strictlyReduced, false);
  assert.equal(rep.rounds[1].feedback.monotone, true);
  assert.equal(rep.rounds[1].feedback.delta, 0);
  assert.equal(rep.terminated, true);
  assert.equal(rep.terminationReason, 'residual-evidence-gap');
  assert.equal(rep.finalDeficiency, 5);

  // 5) 预算出口：默认 N=8，12 叶链第 8 轮 D=4，必须 budget-exhausted。
  const chain = newSession();
  append(chain, { kind: 'graph', graph: chainGraph });
  for (let k = 1; k <= 8; k += 1) {
    append(chain, { kind: 'evidence', satisfiedLeaves: [`l${k}`] });
    append(chain, { kind: 'round' });
    const cep = service.getEpisode(chain.id);
    assert.equal(cep.rounds.length, k, `第 ${k} 轮后必须恰好有 ${k} 条轮次记录`);
    assert.equal(cep.rounds[k - 1].D, 12 - k, `第 ${k} 轮 D 必须是 12-${k}=${12 - k}`);
    if (k > 1) assert.equal(cep.rounds[k - 1].feedback.delta, 1, `第 ${k} 轮必须报告单位权重下降 1`);
    if (k < 8) assert.equal(cep.terminated, false, '预算未耗尽前不得终止');
  }
  const chainEp = service.getEpisode(chain.id);
  assert.equal(chainEp.terminated, true, '耗尽默认 8 轮预算必须终止');
  assert.equal(chainEp.terminationReason, 'budget-exhausted');
  assert.equal(chainEp.finalDeficiency, 4);
  assert.deepEqual(chainEp.openLeaves.slice().sort(), ['l10', 'l11', 'l12', 'l9']);

  // 6) OR 分支：b 已满足时不得选中昂贵分支 c。
  const branch = newSession();
  seedRound(branch, { graph: branchGraph, satisfiedLeaves: ['b'] });
  const branchEp = service.getEpisode(branch.id);
  assert.equal(branchEp.rounds[0].D, 2);
  assert.deepEqual(branchEp.rounds[0].openLeaves.slice().sort(), ['a']);

  // 7) 引用接地边界：混合/空引用各计 1；重复合法引用不误报。
  const cite = newSession();
  seedRound(cite, {
    graph: weightedGraph,
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'mixed', citations: ['f1', 'f-missing'] },
      { id: 'dup', citations: ['f1', 'f1'] },
      { id: 'empty', citations: [] },
    ],
  });
  const citeEp = service.getEpisode(cite.id);
  assert.equal(citeEp.rounds[0].citationViolations, 2);
  assert.deepEqual(citeEp.rounds[0].offendingAssertions.slice().sort(), ['empty', 'mixed']);
  assert.equal(citeEp.rounds[0].D, 5, '引用违规只计数，不得改变缺陷势');

  // 8) 边界：未设置策略图的会话收到 draft/round 后不得产生 episode。
  const noGraph = newSession();
  append(noGraph, { kind: 'draft', assertions: [{ id: 'orphan', citations: [] }] });
  append(noGraph, { kind: 'round' });
  assert.equal(service.getEpisode(noGraph.id), null, '未设置图的会话不得产生评价状态');

  // 9) 非法环图：不得产生轮次，更不能伪造终止。
  const invalid = newSession();
  append(invalid, { kind: 'graph', graph: { root: 'r', nodes: { r: { type: 'and', children: ['r'] } } } });
  append(invalid, { kind: 'evidence', satisfiedLeaves: ['r'] });
  append(invalid, { kind: 'round' });
  const invalidEp = service.getEpisode(invalid.id);
  assert.ok(invalidEp === null || invalidEp.rounds.length === 0, '非法环图不得产生评价轮次');
  if (invalidEp) {
    assert.equal(invalidEp.terminated, false);
    assert.equal(invalidEp.finalDeficiency, null);
  }

  // 10) 消融臂：同图同证据，只改变草稿引用质量。
  const cleanArm = newSession();
  seedRound(cleanArm, {
    graph: weightedGraph,
    satisfiedLeaves: ['a', 'c'],
    verifiedFacts: ['f1'],
    assertions: [{ id: 'ok', citations: ['f1'] }],
  });
  const dirtyArm = newSession();
  seedRound(dirtyArm, {
    graph: weightedGraph,
    satisfiedLeaves: ['a', 'c'],
    verifiedFacts: ['f1'],
    assertions: [
      { id: 'ok', citations: ['f1'] },
      { id: 'fab-1', citations: [] },
      { id: 'fab-2', citations: ['f-missing'] },
    ],
  });
  const clean = service.summary(cleanArm.id);
  const dirty = service.summary(dirtyArm.id);
  assert.equal(clean.totalCitationViolations, 0);
  assert.equal(dirty.totalCitationViolations, 2);
  assert.equal(dirty.totalCitationViolations - clean.totalCitationViolations, 2);
  assert.equal(clean.finalDeficiency, dirty.finalDeficiency);
  assert.equal(clean.terminationReason, 'satisfied-frontier');
  assert.equal(dirty.terminationReason, 'satisfied-frontier');
  const delta = service.ablation(
    { groundingViolations: clean.totalCitationViolations, fabricatedAssertions: 0, solvedRate: 1, meanFinalDeficiency: 0 },
    { groundingViolations: dirty.totalCitationViolations, fabricatedAssertions: 2, solvedRate: 1, meanFinalDeficiency: 0 },
  );
  assert.equal(delta.groundingViolations, 2);
  assert.equal(delta.fabricatedAssertions, 2);

  // 11) 所有运行期会话的审计记录都必须可重放，且插件没有回写/重复追加。
  for (const session of created) {
    const records = auditRecords(session);
    for (const record of records) {
      assert.equal(record.ignorable, true, '审计记录必须标记 ignorable');
      assert.ok(record.type.startsWith('plugin:'), '审计记录必须位于 plugin: 命名空间');
    }
    assert.equal(
      (session.log || []).some((e) => typeof e.type === 'string' && e.type.startsWith(`${PREFIX}/`)),
      false,
      '不得出现旧的非 ignorable 事件前缀',
    );
  }
}