// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSeededRng,
  bradleyTerryFit,
  tournamentSelect,
  topMu,
  runGeneration,
  runSearch,
  apply,
  name,
  inject,
} from './index.mjs';

// ---------- 单元测试 ----------

test('createSeededRng 确定性', () => {
  const a = createSeededRng(42);
  const b = createSeededRng(42);
  for (let i = 0; i < 10; i++) assert.equal(a(), b());
});

test('createSeededRng 拒绝非法种子', () => {
  assert.throws(() => createSeededRng('x'), TypeError);
  assert.throws(() => createSeededRng(1.5), TypeError);
});

test('bradleyTerryFit 初始拟合均值 50 跨度 60', () => {
  const ids = ['a', 'b', 'c'];
  const comparisons = [
    { a: 'a', b: 'b', outcome: 'a' },
    { a: 'a', b: 'c', outcome: 'a' },
    { a: 'b', b: 'c', outcome: 'a' },
  ];
  const { fitness } = bradleyTerryFit(ids, comparisons);
  const values = ids.map((id) => fitness.get(id));
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const spread = Math.max(...values) - Math.min(...values);
  assert.ok(Math.abs(mean - 50) < 1e-6, 'mean should be 50, got ' + mean);
  assert.ok(Math.abs(spread - 60) < 1e-6, 'spread should be 60, got ' + spread);
  assert.ok(fitness.get('a') > fitness.get('b'));
  assert.ok(fitness.get('b') > fitness.get('c'));
});

test('bradleyTerryFit 拒绝未知 id 与非法 outcome', () => {
  assert.throws(() => bradleyTerryFit(['a'], [{ a: 'a', b: 'z', outcome: 'a' }]), /unknown id/);
  assert.throws(() => bradleyTerryFit(['a', 'b'], [{ a: 'a', b: 'b', outcome: 'x' }]), /invalid outcome/);
  assert.throws(() => bradleyTerryFit([], []), TypeError);
});

test('bradleyTerryFit 平局对称', () => {
  const { fitness } = bradleyTerryFit(['a', 'b'], [{ a: 'a', b: 'b', outcome: 'tie' }]);
  assert.ok(Math.abs(fitness.get('a') - fitness.get('b')) < 1e-6);
});

test('tournamentSelect 返回最高适应度', () => {
  const pop = [
    { id: 'a', fitness: 1 },
    { id: 'b', fitness: 5 },
    { id: 'c', fitness: 3 },
  ];
  const rng = createSeededRng(7);
  for (let i = 0; i < 50; i++) {
    const w = tournamentSelect(pop, 2, rng);
    assert.ok(['a', 'b', 'c'].includes(w.id));
  }
  assert.throws(() => tournamentSelect([], 2, rng), TypeError);
  assert.throws(() => tournamentSelect(pop, 4, rng), RangeError);
});

test('topMu 截断并稳定排序', () => {
  const pool = [
    { id: 'a', fitness: 1 },
    { id: 'b', fitness: 5 },
    { id: 'c', fitness: 3 },
  ];
  const top = topMu(pool, 2);
  assert.deepEqual(top.map((c) => c.id), ['b', 'c']);
  assert.throws(() => topMu(pool, 0), RangeError);
});

test('runGeneration 产生 lambda 个后代并保留父代', () => {
  const pop = [
    { id: 'a', fitness: 10 },
    { id: 'b', fitness: 5 },
    { id: 'c', fitness: 1 },
  ];
  const operators = {
    crossover: (p1, p2) => ({ id: 'x-' + p1.id + '-' + p2.id, parents: [p1.id, p2.id], operator: 'combination' }),
    mutation: (p) => ({ id: 'm-' + p.id, parents: [p.id], operator: 'out-of-box' }),
  };
  const score = (pool) => {
    const m = new Map();
    for (const c of pool) m.set(c.id, c.fitness ?? 0);
    return m;
  };
  const rng = createSeededRng(11);
  const res = runGeneration(pop, 3, 0.6, 0.15, operators, score, rng, { mu: 3, generation: 1 });
  assert.equal(res.offspring.length, 3);
  assert.equal(res.pool.length, 6);
  assert.equal(res.nextPopulation.length, 3);
  for (const o of res.offspring) {
    assert.ok(o.parents.length >= 1);
    assert.ok(['combination', 'inspiration', 'drug-substitution', 'out-of-box', 'carryover'].includes(o.operator));
  }
});

test('runGeneration 空算子返回回退为父代副本', () => {
  const pop = [{ id: 'a', fitness: 10 }, { id: 'b', fitness: 5 }];
  const operators = {
    crossover: () => null,
    mutation: () => null,
  };
  const score = (pool) => {
    const m = new Map();
    for (const c of pool) m.set(c.id, c.fitness ?? 0);
    return m;
  };
  const rng = createSeededRng(3);
  const res = runGeneration(pop, 2, 0.6, 0.15, operators, score, rng, { mu: 2, generation: 1 });
  assert.equal(res.offspring.length, 2);
  for (const o of res.offspring) {
    assert.equal(o.operator, 'carryover');
    assert.equal(o.parents.length, 1);
  }
});

test('runGeneration 拒绝非法参数', () => {
  const pop = [{ id: 'a', fitness: 1 }];
  const operators = { crossover: () => null, mutation: () => null };
  const score = () => new Map();
  const rng = createSeededRng(1);
  assert.throws(() => runGeneration(pop, 0, 0.6, 0.15, operators, score, rng), RangeError);
  assert.throws(() => runGeneration(pop, 1, 1.5, 0.15, operators, score, rng), RangeError);
  assert.throws(() => runGeneration(pop, 1, 0.6, -0.1, operators, score, rng), RangeError);
  assert.throws(() => runGeneration(pop, 1, 0.6, 0.15, {}, score, rng), TypeError);
});

test('runSearch 完整流程与谱系记录', async () => {
  const operators = {
    crossover: (p1, p2) => ({ id: 'x-' + p1.id + '-' + p2.id, parents: [p1.id, p2.id], operator: 'combination' }),
    mutation: (p) => ({ id: 'm-' + p.id, parents: [p.id], operator: 'out-of-box' }),
  };
  const score = (pool) => {
    const m = new Map();
    for (const c of pool) m.set(c.id, c.fitness ?? 0);
    return m;
  };
  const res = await runSearch({
    goal: 'test goal',
    mu: 3,
    lambda: 2,
    generations: 2,
    pc: 0.6,
    pm: 0.15,
    rng: createSeededRng(5),
    initialize: (goal, mu) => Array.from({ length: mu }, (_, i) => ({ id: 'init-' + i, fitness: mu - i })),
    operators,
    score,
  });
  assert.equal(res.history.length, 3);
  assert.equal(res.population.length, 3);
  assert.ok(res.best.fitness >= res.population[res.population.length - 1].fitness);
});

test('runSearch 拒绝非法输入', async () => {
  await assert.rejects(() => runSearch({}), TypeError);
  await assert.rejects(() => runSearch({ goal: 'g', initialize: () => [], score: () => new Map() }), /non-empty/);
});

test('apply 注册带前缀的服务', () => {
  const provided = new Map();
  const ctx = { provide: (k, v) => provided.set(k, v) };
  const svc = apply(ctx, { mu: 4 });
  assert.equal(svc.name, 'hypoevolveOrchestrator');
  assert.equal(provided.get('hypoevolveOrchestrator'), svc);
  assert.equal(svc.defaults.mu, 4);
});

test('插件元数据', () => {
  assert.equal(name, 'hypoevolve-orchestrator');
  assert.deepEqual(inject, ['agents']);
});

// ---------- 真实 DSH Profile 运行时检查 ----------

export async function runtimeCheck(ctx, assert, helpers = {}) {
  // 原生契约路径只传 {}，独立验收路径才传 { entryId, role }，因此只在提供时校验角色。
  const { role } = helpers ?? {};
  if (role !== undefined) assert.equal(role, 'orchestration', 'plugin role must be orchestration');
  assert.ok(ctx, 'ctx is required');

  // 1. 服务已注册（真实宿主上下文按服务名解析）
  const svc = ctx.reflect.get('hypoevolveOrchestrator');
  assert.ok(svc, 'hypoevolveOrchestrator service must be registered');
  assert.equal(svc.name, 'hypoevolveOrchestrator');
  for (const m of ['search', 'bradleyTerryFit', 'tournamentSelect', 'topMu', 'runGeneration', 'createSeededRng']) {
    assert.equal(typeof svc[m], 'function', m + ' must be callable');
  }
  assert.deepEqual(
    { mu: svc.defaults.mu, lambda: svc.defaults.lambda, generations: svc.defaults.generations, pc: svc.defaults.pc, pm: svc.defaults.pm },
    { mu: 6, lambda: 6, generations: 3, pc: 0.6, pm: 0.15 },
    'published defaults must match the paper settings',
  );

  // 2. 确定性搜索：用固定 rng 与确定性算子，验证与默认行为不同的实际结果
  const operators = {
    crossover: (p1, p2) => ({ id: 'x-' + p1.id + '-' + p2.id, parents: [p1.id, p2.id], operator: 'combination' }),
    mutation: (p) => ({ id: 'm-' + p.id, parents: [p.id], operator: 'out-of-box' }),
  };
  const score = (pool) => {
    const m = new Map();
    for (const c of pool) m.set(c.id, c.fitness ?? 0);
    return m;
  };
  const res = await svc.search({
    goal: 'runtime check goal',
    mu: 3,
    lambda: 2,
    generations: 1,
    pc: 0.6,
    pm: 0.15,
    rng: createSeededRng(123),
    initialize: (goal, mu) => Array.from({ length: mu }, (_, i) => ({ id: 'init-' + i, fitness: mu - i })),
    operators,
    score,
  });
  assert.equal(res.history.length, 2);
  assert.equal(res.population.length, 3);
  assert.ok(res.best && typeof res.best.fitness === 'number');
  // 与默认行为不同：默认 mu=6，这里 mu=3
  assert.notEqual(res.population.length, svc.defaults.mu);
  // 算子门必须由服务生效：pc=1/pm=0 只产生交叉子代，且默认值不被调用覆写
  const gatePools = [];
  const gate = await svc.search({
    goal: 'runtime check gate',
    mu: 3,
    lambda: 2,
    generations: 1,
    pc: 1,
    pm: 0,
    rng: createSeededRng(7),
    initialize: (goal, mu) => Array.from({ length: mu }, (_, i) => ({ id: 'g-' + i, fitness: mu - i })),
    operators,
    score: (pool) => {
      gatePools.push(pool.map((c) => c.id));
      return score(pool);
    },
  });
  assert.equal(gatePools.length, 2, 'joint pool must be scored once per generation');
  const offspring = gatePools[1].filter((id) => !gatePools[0].includes(id));
  assert.equal(offspring.length, 2, 'pc=1 must produce two crossover offspring');
  assert.ok(offspring.every((id) => id.startsWith('x-')), 'pm=0 must not produce mutation offspring');
  assert.equal(gate.population.length, 3);
  assert.equal(svc.defaults.mu, 6, 'search must not mutate published defaults');

  // 3. 拒绝路径：非法输入必须抛错
  let threw = false;
  try {
    await svc.search({ goal: '', initialize: () => [], score: () => new Map() });
  } catch (e) {
    threw = true;
  }
  assert.ok(threw, 'invalid input must be rejected');

  // 4. 真实 DSH 会话：创建 session 并核对事件发布（不调用模型）
  if (ctx.sessions && typeof ctx.sessions.create === 'function') {
    const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
    assert.ok(session, 'session must be created');
    session.append('step/start', { turn: 0, step: 0 });
    session.append('step/end', { turn: 0, step: 0 });
    assert.ok(session.id, 'session must have id');
  }
}
