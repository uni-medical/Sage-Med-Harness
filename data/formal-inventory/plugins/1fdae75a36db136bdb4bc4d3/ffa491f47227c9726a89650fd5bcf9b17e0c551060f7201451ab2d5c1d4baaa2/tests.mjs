// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  classifyEntity,
  createEntity,
  extractAtomicTuples,
  createMemoryStore,
  integrate,
  retrieve,
  reciprocalRankFusion,
  crossEncoderRerank,
  proofCountBoost,
  forgettingDecay,
  searchMemory,
  SERVICE_NAME,
  CONTEXT_NAME,
  MEMORY_HEADER,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'echo-temporal-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('classifyEntity accepts template types and rejects unknown', () => {
  assert.equal(classifyEntity('medication'), 'medication');
  assert.equal(classifyEntity('Drug'), 'medication');
  assert.equal(classifyEntity('symptom'), 'symptom');
  assert.equal(classifyEntity('spaceship'), null);
  assert.equal(classifyEntity(42), null);
});

test('createEntity rejects empty label and unknown type', () => {
  assert.equal(createEntity('medication', '  ').ok, false);
  assert.equal(createEntity('unknown', 'x').ok, false);
  const r = createEntity('medication', 'Aspirin');
  assert.equal(r.ok, true);
  assert.equal(r.entity.key, 'medication:aspirin');
});

test('extractAtomicTuples returns tuples with subject from template', () => {
  const tuples = extractAtomicTuples({ text: 'patient has tremor. medication dose missed.', timestamp: 1000, kind: 'experience' });
  assert.ok(tuples.length >= 1);
  for (const t of tuples) {
    assert.ok(['medication', 'symptom', 'condition', 'person', 'event', 'preference'].includes(t.subject.type));
    assert.equal(t.timestamp, 1000);
  }
});

test('extractAtomicTuples rejects non-string text', () => {
  assert.deepEqual(extractAtomicTuples({ text: 5 }), []);
  assert.deepEqual(extractAtomicTuples(null), []);
});

test('integrate accumulates proof count for corroborating facts', () => {
  const store = createMemoryStore();
  const t1 = extractAtomicTuples({ text: 'patient has tremor', timestamp: 1, kind: 'experience' });
  const t2 = extractAtomicTuples({ text: 'patient has tremor', timestamp: 2, kind: 'experience' });
  integrate(store, t1, 1);
  integrate(store, t2, 2);
  const active = store.observations.filter((o) => o.active);
  assert.equal(active.length, 1);
  assert.equal(active[0].proofCount, 2);
});

test('integrate supersedes contradictory observation with timestamped revision', () => {
  const store = createMemoryStore();
  const a = extractAtomicTuples({ text: 'patient has tremor', timestamp: 1, kind: 'experience' });
  const b = extractAtomicTuples({ text: 'patient has nausea', timestamp: 2, kind: 'experience' });
  integrate(store, a, 1);
  const res = integrate(store, b, 2);
  assert.equal(res.superseded, 1);
  assert.equal(store.revisions.length, 1);
  assert.equal(store.revisions[0].at, 2);
  assert.equal(store.observations.filter((o) => o.active).length, 1);
});

test('reciprocalRankFusion merges lists deterministically', () => {
  const fused = reciprocalRankFusion([[1, 2], [2, 3]]);
  assert.equal(fused[0].id, 2);
  assert.ok(fused[0].score > fused[1].score);
});

test('proofCountBoost caps at 5 percent', () => {
  assert.equal(proofCountBoost(1), 1);
  assert.ok(proofCountBoost(149) <= 1.05 + 1e-9);
  assert.ok(proofCountBoost(10000) <= 1.05 + 1e-9);
  assert.ok(proofCountBoost(10) > 1);
});

test('forgettingDecay decreases with age and floors at zero', () => {
  const half = 7 * 86400000;
  assert.equal(forgettingDecay(0, 0, half), 1);
  assert.ok(forgettingDecay(0, half, half) < 1);
  assert.equal(forgettingDecay(0, 10 * half, half), 0);
});

test('searchMemory returns ranked hits and rejects empty store', () => {
  const store = createMemoryStore();
  assert.deepEqual(searchMemory(store, 'tremor', { now: 0 }), []);
  integrate(store, extractAtomicTuples({ text: 'patient has tremor', timestamp: 10, kind: 'experience' }), 10);
  const hits = searchMemory(store, 'tremor', { now: 10 });
  assert.ok(hits.length >= 1);
  assert.ok(hits[0].score > 0);
});

test('retrieve returns four strategy lists', () => {
  const store = createMemoryStore();
  integrate(store, extractAtomicTuples({ text: 'patient has tremor', timestamp: 5, kind: 'experience' }), 5);
  const r = retrieve(store, 'tremor', { from: 0, to: 10 });
  assert.ok(Array.isArray(r.semantic));
  assert.ok(Array.isArray(r.keyword));
  assert.ok(Array.isArray(r.graph));
  assert.ok(Array.isArray(r.temporal));
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 原生契约探测以 runtimeCheck(ctx, assert, {}) 调用本函数（无 entry 元数据），
// 因此只在调用方提供 role/entryId 时核对身份。检查始终使用宿主已安装的插件实例，
// 绝不在真实 ctx 上再次 apply（那会重复注册 provide/context）。
export async function runtimeCheck(ctx, assert, meta = {}) {
  const { entryId, role } = meta ?? {};
  if (role !== undefined) assert.equal(role, 'contextMemory');
  if (entryId !== undefined) {
    assert.ok(
      typeof entryId === 'string' && entryId.startsWith('dsh-plugin:'),
      'entryId must be the installed Entry identity when supplied',
    );
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must be available');
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `installed Profile must expose ${SERVICE_NAME} through the plugin's provide()`);
  for (const method of ['integrateTurn', 'search', 'snapshot']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} must be callable`);
  }

  const base = Date.now();
  const before = service.snapshot();

  // 真实服务：原子事实整合进入 experience 网络，并生成一条观察。
  const turn = service.integrateTurn(
    { text: 'caregiver routine eveningwalk', timestamp: base, kind: 'experience' },
    base,
  );
  assert.equal(turn.added, 1, '模板内实体的轮次必须抽取出一个原子事实');
  const snap = service.snapshot();
  assert.equal(snap.experienceFacts, before.experienceFacts + 1);
  assert.equal(snap.observations, before.observations + 1);

  // 拒绝路径：模板外实体不创建事实，也不改变记忆状态。
  const rejected = service.integrateTurn(
    { text: 'the spaceship orbits mars rapidly', timestamp: base + 1, kind: 'experience' },
    base + 1,
  );
  assert.equal(rejected.added, 0, '模板外实体不得创建任何事实');
  assert.deepEqual(service.snapshot(), snap, '被拒绝的轮次不得改变记忆状态');

  // 真实检索驱动动态上下文：assemble 必须渲染当前命中的事实正文。
  const hits = service.search('routine', { now: base + 2 });
  assert.ok(
    hits.some((hit) => hit.fact.text.includes('caregiver routine eveningwalk')),
    '真实服务检索必须返回刚整合的事实',
  );
  const assembled = await ctx.systemPrompt.assemble({});
  const recallContexts = (assembled.contexts || []).filter((entry) => entry.name === CONTEXT_NAME);
  assert.equal(recallContexts.length, 1, '召回上下文必须在真实提示中恰好注册一次');
  assert.equal(typeof recallContexts[0].text, 'string');
  assert.ok(recallContexts[0].text.includes(MEMORY_HEADER), '动态上下文必须包含召回标题');
  assert.ok(
    recallContexts[0].text.includes('caregiver routine eveningwalk'),
    '动态上下文必须包含当前检索到的事实正文',
  );

  // 矛盾取代路径：旧观察被时间戳修订取代，原始事实保留。
  service.integrateTurn({ text: 'patient has tremor', timestamp: base + 3, kind: 'experience' }, base + 3);
  const contradiction = service.integrateTurn(
    { text: 'patient has nausea', timestamp: base + 4, kind: 'experience' },
    base + 4,
  );
  assert.equal(contradiction.superseded, 1, '矛盾对象必须触发取代路径');
  const after = service.snapshot();
  assert.equal(after.revisions, snap.revisions + 1, '取代必须留下一条修订记录');
  assert.equal(after.experienceFacts, snap.experienceFacts + 2, '被取代的原始事实必须保留');
  assert.equal(after.observations, snap.observations + 1, '同一 subject+predicate 只保留一条 active 观察');
}
