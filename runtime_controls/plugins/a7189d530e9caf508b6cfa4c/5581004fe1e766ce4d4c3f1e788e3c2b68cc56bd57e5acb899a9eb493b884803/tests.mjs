// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRecord,
  poolRecords,
  withFitness,
  topMu,
  lineageOf,
  calibrateFitness,
  applyCalibration,
  summarizePopulation,
  createLineageStore,
  apply,
} from './index.mjs';

const SERVICE_NAME = 'hypoevolveLineageStore';
const CONTEXT_NAME = 'hypoevolveLineagePopulation';
const HEADER_RE = /Hypothesis lineage memory \((\d+) records\)/;

/** 读取真实 systemPrompt 装配中本插件上下文渲染后的文本。 */
async function lineageContext(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  const found = contexts.filter((item) => item && item.name === CONTEXT_NAME);
  assert.equal(found.length, 1, `真实装配必须注册一个 ${CONTEXT_NAME} 上下文，实际 ${found.length} 个`);
  assert.equal(typeof found[0].text, 'string', `${CONTEXT_NAME} 装配后的 text 必须是字符串`);
  return found[0].text;
}

test('createRecord produces frozen record with defaults', () => {
  const r = createRecord({ text: { title: 'T', hypothesis: 'H' } });
  assert.ok(Object.isFrozen(r));
  assert.equal(r.operator, 'initial');
  assert.equal(r.generation, 0);
  assert.deepEqual(r.parents, []);
  assert.equal(r.fitness, null);
  assert.ok(typeof r.id === 'string' && r.id.length > 0);
});

test('createRecord freezes structured text and parent list', () => {
  const r = createRecord({ id: 'f', text: { title: 'T' }, parents: ['p1', 'p1'] });
  assert.ok(Object.isFrozen(r.text), '结构化文本必须冻结');
  assert.ok(Object.isFrozen(r.parents), '父代列表必须冻结');
  assert.deepEqual([...r.parents], ['p1'], '父代 id 必须去重');
  assert.throws(() => {
    r.text.title = 'mutated';
  }, TypeError);
});

test('createRecord rejects invalid operator', () => {
  assert.throws(() => createRecord({ operator: 'bogus' }), /unknown operator/);
});

test('createRecord rejects negative generation', () => {
  assert.throws(() => createRecord({ generation: -1 }), /non-negative integer/);
});

test('createRecord rejects non-string text field', () => {
  assert.throws(() => createRecord({ text: { title: 5 } }), /text.title must be a string/);
});

test('poolRecords dedupes by id not text', () => {
  const a = createRecord({ id: 'a', text: { title: 'same' } });
  const b = createRecord({ id: 'b', text: { title: 'same' } });
  const c = createRecord({ id: 'a', text: { title: 'same' } });
  const pooled = poolRecords([a], [b, c]);
  assert.equal(pooled.length, 2);
  assert.deepEqual(pooled.map((r) => r.id), ['a', 'b']);
});

test('poolRecords rejects non-array group', () => {
  assert.throws(() => poolRecords('x'), /expects arrays/);
});

test('withFitness returns new frozen record', () => {
  const r = createRecord({ id: 'x' });
  const r2 = withFitness(r, 12.5);
  assert.equal(r.fitness, null);
  assert.equal(r2.fitness, 12.5);
  assert.ok(Object.isFrozen(r2));
});

test('withFitness rejects non-finite', () => {
  const r = createRecord({ id: 'x' });
  assert.throws(() => withFitness(r, NaN), /finite number/);
});

test('topMu selects by fitness descending with id tiebreak', () => {
  const a = withFitness(createRecord({ id: 'a' }), 10);
  const b = withFitness(createRecord({ id: 'b' }), 20);
  const c = withFitness(createRecord({ id: 'c' }), 20);
  const top = topMu([a, b, c], 2);
  assert.deepEqual(top.map((r) => r.id), ['b', 'c']);
});

test('topMu rejects negative mu', () => {
  assert.throws(() => topMu([], -1), /non-negative integer/);
});

test('lineageOf traces ancestors', () => {
  const p1 = createRecord({ id: 'p1' });
  const p2 = createRecord({ id: 'p2' });
  const child = createRecord({ id: 'c', parents: ['p1', 'p2'] });
  const map = new Map([['p1', p1], ['p2', p2], ['c', child]]);
  const lin = lineageOf(map, 'c');
  assert.deepEqual(new Set(lin), new Set(['c', 'p1', 'p2']));
});

test('calibrateFitness initial sets mean 50 spread 60', () => {
  const { a, b, initialSd } = calibrateFitness({ strengths: [1, 2, 3] });
  const scores = applyCalibration([1, 2, 3], { a, b });
  const mean = scores.reduce((x, y) => x + y, 0) / scores.length;
  assert.ok(Math.abs(mean - 50) < 1e-9);
  const sd = Math.sqrt(scores.reduce((x, y) => x + (y - mean) ** 2, 0) / scores.length);
  assert.ok(Math.abs(sd - 60) < 1e-9);
  assert.ok(initialSd > 0, '初始标定必须返回初始 sd 供后续代复用');
});

test('calibrateFitness later retains initial multiplier with a different pool', () => {
  const first = calibrateFitness({ strengths: [1, 2, 3] });
  // 后续代的强度分布与初始代不同：若重新用当前 sd 近似 a，a 会漂移。
  const second = calibrateFitness({
    strengths: [10, 20, 30],
    previousScores: [100, 101, 99],
    initialSd: first.initialSd,
  });
  assert.ok(Math.abs(first.a - second.a) < 1e-9, '后续标定必须保留初始乘数 a');
  assert.notEqual(first.b, second.b, '后续标定必须只调整偏移 b');
  const before = applyCalibration([1, 2, 3], first);
  const after = applyCalibration([1, 2, 3], second);
  for (let i = 0; i < before.length; i += 1) {
    assert.ok(Math.abs(after[i] - before[i] - (second.b - first.b)) < 1e-9, '同一强度的差异必须仅为偏移差');
  }
});

test('calibrateFitness later derives the scale from initialStrengths', () => {
  const initialSd = calibrateFitness({ strengths: [1, 2, 3] }).initialSd;
  const viaStrengths = calibrateFitness({ strengths: [10, 20, 30], previousScores: [100], initialStrengths: [1, 2, 3] });
  const viaSd = calibrateFitness({ strengths: [10, 20, 30], previousScores: [100], initialSd });
  assert.ok(Math.abs(viaStrengths.a - viaSd.a) < 1e-9);
  assert.equal(viaStrengths.initialSd, initialSd);
});

test('calibrateFitness later refuses to guess the initial scale', () => {
  assert.throws(
    () => calibrateFitness({ strengths: [1, 2, 3], previousScores: [50, 51] }),
    /initialSd or initialStrengths/,
    '缺少初始标度时必须显式报错，而不是用当前 sd 重新近似 a',
  );
});

test('calibrateFitness rejects empty strengths', () => {
  assert.throws(() => calibrateFitness({ strengths: [] }), /non-empty array/);
});

test('summarizePopulation orders by fitness', () => {
  const a = withFitness(createRecord({ id: 'a', text: { title: 'A' } }), 5);
  const b = withFitness(createRecord({ id: 'b', text: { title: 'B' } }), 9);
  const s = summarizePopulation([a, b]);
  const lines = s.split('\n');
  assert.ok(lines[0].includes('[b]'));
  assert.ok(lines[1].includes('[a]'));
});

test('summarizePopulation exposes lineage fields and n/a fitness', () => {
  const parent = withFitness(createRecord({ id: 'p', text: { title: 'P' } }), 12);
  const child = createRecord({
    id: 'c',
    text: { title: 'C' },
    parents: ['p', 'other'],
    generation: 2,
    operator: 'mutation:out-of-box',
  });
  const lines = summarizePopulation([child, parent]).split('\n');
  const childLine = lines.find((line) => line.includes(`[${child.id}]`)) || '';
  const parentLine = lines.find((line) => line.includes(`[${parent.id}]`)) || '';
  assert.ok(childLine.includes('gen=2 op=mutation:out-of-box fit=n/a parents=p,other :: C'), childLine);
  assert.ok(parentLine.includes('gen=0 op=initial fit=12.00 parents=none :: P'), parentLine);
  assert.ok(lines.indexOf(parentLine) < lines.indexOf(childLine), '已评分记录必须排在无适应度记录之前');
});

test('createLineageStore rejects duplicate id', () => {
  const store = createLineageStore();
  store.add(createRecord({ id: 'x' }));
  assert.throws(() => store.add(createRecord({ id: 'x' })), /duplicate record id/);
});

test('createLineageStore groups by generation', () => {
  const store = createLineageStore();
  store.add(createRecord({ id: 'a', generation: 0 }));
  store.add(createRecord({ id: 'b', generation: 1 }));
  assert.equal(store.byGeneration(0).length, 1);
  assert.equal(store.byGeneration(1).length, 1);
  assert.equal(store.size(), 2);
});

test('createLineageStore keeps an immutable snapshot and returns the caller record', () => {
  const store = createLineageStore();
  const plain = {
    id: 'snap',
    text: { title: '原始标题' },
    parents: [],
    operator: 'initial',
    generation: 0,
    fitness: null,
  };
  assert.equal(store.add(plain), plain, 'add 必须返回调用方传入的记录对象');
  plain.text.title = '被外部改写';
  plain.generation = 5;
  const stored = store.get('snap');
  assert.ok(Object.isFrozen(stored), 'store 必须保存冻结快照');
  assert.ok(Object.isFrozen(stored.text), '快照的结构化文本必须冻结');
  assert.equal(stored.text.title, '原始标题', '外部改写不得污染已保存的谱系记录');
  assert.equal(stored.generation, 0, '外部改写不得改变记录代际');
  assert.equal(store.byGeneration(0).length, 1);
  assert.equal(store.byGeneration(5).length, 0);
});

test('createLineageStore rejects malformed records', () => {
  const store = createLineageStore();
  assert.throws(() => store.add(null), /record with id required/);
  assert.throws(() => store.add({ text: { title: 'no id' } }), /record with id required/);
  assert.throws(() => store.add({ id: 'bad-gen', generation: -1 }), /non-negative integer/);
  assert.throws(() => store.add({ id: 'bad-op', operator: 'nope' }), /unknown operator/);
  assert.throws(() => store.add({ id: 'bad-parents', parents: 'p' }), /parents must be an array/);
  assert.throws(() => store.add({ id: 'bad-fit', fitness: Number.NaN }), /fitness must be a finite number/);
  assert.equal(store.size(), 0, '非法记录不得进入 store');
});

test('apply registers service and prompt context', () => {
  const provided = {};
  const contexts = [];
  const ctx = {
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: {
      context: (c) => { contexts.push(c); },
    },
  };
  const svc = apply(ctx, { maxItems: 5 });
  assert.ok(provided[SERVICE_NAME]);
  assert.equal(provided[SERVICE_NAME], svc);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(contexts[0].order, 40);
  assert.equal(contexts[0].interpolate, false, '注入的假设文本不得当作模板插值');
  assert.equal(svc.size(), 0);
  assert.equal(contexts[0].text(), 'Hypothesis lineage memory: empty population.');
  svc.add(createRecord({ id: 'z', text: { title: 'Z' } }));
  const text = contexts[0].text();
  assert.ok(text.includes('[z]'));
  assert.ok(HEADER_RE.test(text));
});

test('apply reuses its own published service instead of registering twice', () => {
  const provided = {};
  const first = apply({
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: { context: () => {} },
  });
  const contexts = [];
  let provideCalls = 0;
  const second = apply({
    reflect: { get: (name) => (name === SERVICE_NAME ? provided[SERVICE_NAME] : undefined) },
    provide: () => { provideCalls += 1; },
    systemPrompt: { context: (c) => { contexts.push(c); } },
  });
  assert.equal(second, first, '重复 apply 必须复用已发布的服务');
  assert.equal(provideCalls, 0, '重复 apply 不得再次 provide');
  assert.equal(contexts.length, 0, '重复 apply 不得重复注册上下文');
});

test('apply refuses to adopt a foreign service with the same name', () => {
  const foreign = { add: () => undefined, size: () => 0 };
  assert.throws(
    () => apply({
      reflect: { get: () => foreign },
      provide: () => {},
      systemPrompt: { context: () => {} },
    }),
    /already published by another plugin/,
  );
});

/**
 * 原生运行检查：在真实 DSH Profile 上读取已安装插件发布的服务与提示词上下文。
 * 不复用 apply（插件已由宿主装载），不伪造 ctx，也不重复注册任何能力。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, '运行时检查需要真实宿主 ctx');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '运行时检查需要真实 ctx.reflect');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '运行时检查需要真实 systemPrompt 服务');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service && typeof service === 'object', `插件必须已向宿主发布 ${SERVICE_NAME} 服务`);
  for (const member of ['add', 'get', 'all', 'byGeneration', 'lineage', 'size', 'summarize']) {
    assert.equal(typeof service[member], 'function', `谱系记忆服务必须提供 ${member}()`);
  }

  const baseline = service.size();
  assert.equal(service.all().length, baseline, 'all() 与 size() 必须一致');
  if (baseline === 0) {
    const empty = await lineageContext(ctx);
    assert.ok(empty.includes('empty population'), '空种群必须在上下文中说明 empty population');
    assert.equal(HEADER_RE.test(empty), false, '空种群不得伪造记录计数头');
  }

  const tag = `rt${Date.now().toString(36)}`;
  const parent = createRecord({
    id: `${tag}-a`,
    text: { title: `EGFR 依赖 ${tag}`, hypothesis: 'H0', rationale: 'R0' },
    operator: 'initial',
    generation: 0,
    fitness: 12,
  });
  const child = createRecord({
    id: `${tag}-b`,
    text: { title: `组合假设 ${tag}`, hypothesis: 'H1', rationale: 'R1' },
    parents: [parent.id],
    operator: 'crossover:combination',
    generation: 1,
    fitness: 41,
  });

  assert.equal(service.add(parent), parent, 'add 必须返回传入的记录对象');
  assert.equal(service.add(child), child, 'add 必须返回传入的记录对象');
  assert.equal(service.size(), baseline + 2, '跨代记录必须全部保留');

  const stored = service.get(child.id);
  assert.ok(stored, 'get(id) 必须能取回已加入的记录');
  assert.equal(stored.text.title, child.text.title, '记录必须保留结构化文本');
  assert.deepEqual([...stored.parents], [parent.id], '记录必须保留父代 id');
  assert.equal(stored.operator, 'crossover:combination', '记录必须保留生成算子与变体');
  assert.equal(stored.generation, 1, '记录必须保留创建代际');
  assert.equal(stored.fitness, 41, '记录必须保留当代适应度');
  assert.deepEqual(service.lineage(child.id), [child.id, parent.id], '谱系必须可回溯到父代');
  assert.deepEqual(service.lineage('missing-id').length, 0, '未加入的记录不得虚构谱系');
  assert.ok(service.byGeneration(1).some((r) => r.id === child.id), '记录必须可按创建代际回查');
  assert.ok(service.byGeneration(0).some((r) => r.id === parent.id), '初始代记录必须可按代际回查');

  assert.throws(() => service.add(createRecord({ id: parent.id, text: { title: '重复身份' } })), /duplicate/i, '重复 id 必须被拒绝');
  assert.throws(() => service.add(null), /record with id required/i, '缺少记录对象必须被拒绝');

  const text = await lineageContext(ctx);
  const header = text.match(HEADER_RE);
  assert.ok(header, `上下文必须包含种群计数头，实际片段：${text.slice(0, 200)}`);
  assert.equal(Number(header[1]), service.size(), '上下文记录数必须等于服务当前记录数');
  assert.ok(text.includes(`[${parent.id}]`), '上下文必须注入记录 id');
  assert.ok(text.includes(`[${child.id}]`), '上下文必须注入记录 id');
  assert.ok(text.includes(`parents=${parent.id}`), '上下文必须暴露父代 id');
  assert.ok(text.includes('op=crossover:combination'), '上下文必须暴露生成算子与变体');
  assert.ok(text.includes('fit=41.00'), '上下文必须暴露当代适应度');
  assert.ok(text.includes('gen=1'), '上下文必须暴露创建代际');
  const parentLines = text.split('\n').filter((line) => line.includes(`[${parent.id}]`));
  assert.equal(parentLines.length, 1, '同一记录在单次装配中只能出现一行');
  const childIdx = text.indexOf(`[${child.id}]`);
  const parentIdx = text.indexOf(`[${parent.id}]`);
  assert.ok(childIdx >= 0 && parentIdx >= 0 && childIdx < parentIdx, '上下文必须按适应度降序排列（41 > 12）');
  assert.equal(text.includes(`${tag}-not-added`), false, '未加入的记录不得出现在上下文中');
}