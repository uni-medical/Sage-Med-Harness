// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  tokenize,
  embedText,
  cosine,
  createOntology,
  createVectorIndex,
  resolveLabels,
  pruneGraph,
  buildWeightedAdjacency,
  spectralCluster,
  createRecordStore,
  apply,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'scbasecount-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('tokenize splits and lowercases', () => {
  assert.deepEqual(tokenize('Brain-Cortex  tissue'), ['brain', 'cortex', 'tissue']);
  assert.deepEqual(tokenize(''), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('embedText is deterministic and normalized', () => {
  const a = embedText('brain cortex', 64);
  const b = embedText('brain cortex', 64);
  assert.equal(a.length, 64);
  assert.deepEqual([...a], [...b]);
  let norm = 0;
  for (const x of a) norm += x * x;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-9);
  assert.throws(() => embedText('x', 0), RangeError);
});

test('cosine basic properties', () => {
  const a = embedText('brain', 32);
  const b = embedText('brain', 32);
  const c = embedText('liver', 32);
  assert.ok(Math.abs(cosine(a, b) - 1) < 1e-9);
  assert.ok(cosine(a, c) < 1);
  assert.throws(() => cosine(a, new Float64Array(8)), RangeError);
});

test('createOntology builds hierarchy and neighbors', () => {
  const onto = createOntology([
    { id: 'root', label: 'root' },
    { id: 'brain', label: 'brain', parents: ['root'] },
    { id: 'cortex', label: 'cortex', parents: ['brain'] },
  ]);
  assert.equal(onto.size(), 3);
  assert.deepEqual(onto.childrenOf('root'), ['brain']);
  assert.deepEqual(onto.parentsOf('cortex'), ['brain']);
  assert.deepEqual(onto.neighborsOf('brain', 1).sort(), ['cortex', 'root']);
  assert.deepEqual(onto.neighborsOf('brain', 2).sort(), ['cortex', 'root']);
  assert.throws(() => createOntology([{ id: 'a', parents: ['missing'] }]), Error);
  assert.throws(() => createOntology([{ id: 'a' }, { id: 'a' }]), Error);
});

test('vector index search ranks exact match first', () => {
  const idx = createVectorIndex({ dim: 128 });
  idx.add('brain', 'brain cortex neuron');
  idx.add('liver', 'liver hepatocyte');
  const hits = idx.search('brain cortex', { topK: 2 });
  assert.equal(hits[0].id, 'brain');
  assert.ok(hits[0].score > hits[1].score);
  assert.throws(() => idx.search('x', { topK: 0 }), RangeError);
});

test('resolveLabels keeps multiple values when ambiguous', async () => {
  const onto = createOntology([
    { id: 'brain', label: 'brain' },
    { id: 'cortex', label: 'cortex', parents: ['brain'] },
    { id: 'liver', label: 'liver' },
  ]);
  const idx = createVectorIndex({ dim: 128 });
  idx.add('brain', 'brain');
  idx.add('cortex', 'brain');
  idx.add('liver', 'liver');
  const res = await resolveLabels({ query: 'brain', index: idx, ontology: onto, topK: 3, minScore: 0.1, ambiguityMargin: 0.5 });
  assert.ok(res.selected.includes('brain'));
  assert.ok(res.selected.length >= 1);
  assert.equal(res.ambiguous, res.selected.length > 1);
});

test('resolveLabels returns empty for no match', async () => {
  const onto = createOntology([{ id: 'brain', label: 'brain' }]);
  const idx = createVectorIndex({ dim: 64 });
  idx.add('brain', 'brain');
  const res = await resolveLabels({ query: 'zzzz', index: idx, ontology: onto, minScore: 0.9 });
  assert.deepEqual(res.selected, []);
  assert.equal(res.ambiguous, false);
});

test('resolveLabels validator filters candidates', async () => {
  const onto = createOntology([{ id: 'brain', label: 'brain' }, { id: 'liver', label: 'liver' }]);
  const idx = createVectorIndex({ dim: 64 });
  idx.add('brain', 'brain');
  idx.add('liver', 'liver');
  const res = await resolveLabels({
    query: 'brain',
    index: idx,
    ontology: onto,
    minScore: 0.1,
    validator: async (id) => id === 'brain',
  });
  assert.deepEqual(res.selected, ['brain']);
});

test('pruneGraph drops low weight and unknown edges', () => {
  const out = pruneGraph(['a', 'b'], [
    { from: 'a', to: 'b', weight: 5 },
    { from: 'a', to: 'c', weight: 5 },
    { from: 'a', to: 'b', weight: 0 },
  ], { minWeight: 1 });
  assert.deepEqual(out.nodes.sort(), ['a', 'b']);
  assert.equal(out.edges.length, 1);
  assert.throws(() => pruneGraph(['a'], [{ from: 'a' }]), TypeError);
});

test('buildWeightedAdjacency is symmetric', () => {
  const W = buildWeightedAdjacency(['a', 'b'], [{ from: 'a', to: 'b', weight: 3 }]);
  assert.equal(W[0][1], 3);
  assert.equal(W[1][0], 3);
});

test('spectralCluster separates two disconnected groups', () => {
  const nodes = ['a', 'b', 'c', 'd'];
  const edges = [
    { from: 'a', to: 'b', weight: 10 },
    { from: 'c', to: 'd', weight: 10 },
  ];
  const labels = spectralCluster(nodes, edges, { k: 2, iterations: 50 });
  assert.equal(labels.length, 4);
  assert.equal(labels[0], labels[1]);
  assert.equal(labels[2], labels[3]);
  assert.notEqual(labels[0], labels[2]);
  assert.throws(() => spectralCluster([], [], { k: 2 }), TypeError);
});

test('record store keeps insertion order and latest', () => {
  const s = createRecordStore();
  s.put({ key: 'srx', value: 'SRX1' });
  s.put({ key: 'srx', value: 'SRX2' });
  assert.equal(s.size(), 2);
  assert.equal(s.latest('srx').value, 'SRX2');
  assert.equal(s.byKey('srx').length, 2);
  assert.throws(() => s.put({}), TypeError);
});

test('resolveLabels degrades when an external validator throws', async () => {
  const onto = createOntology([{ id: 'UBERON:0000955', label: 'brain' }]);
  const idx = createVectorIndex({ dim: 256 });
  idx.add('UBERON:0000955', 'brain nervous system');
  const res = await resolveLabels({
    query: 'brain nervous system',
    index: idx,
    ontology: onto,
    validator: () => {
      throw new Error('OLS unavailable');
    },
  });
  assert.deepEqual(res.selected, ['UBERON:0000955']);
  assert.equal(res.ambiguous, false);
});

/* ------------------------------------------------------------------ */
/* Native 契约自检：宿主 native-profile 以真实 ctx 调用                 */
/* runtimeCheck(ctx, assert, {})，因此不得依赖 role/entryId 等外部参数。*/
/* ------------------------------------------------------------------ */

const SERVICE_NAME = 'scbasecount-memory.service';
const CONTEXT_PREFIX = 'scbasecount-memory';

const CHECK_ONTOLOGY = [
  { id: 'UBERON:0000465', label: 'anatomical entity' },
  { id: 'UBERON:0000955', label: 'brain', parents: ['UBERON:0000465'] },
  { id: 'UBERON:0001870', label: 'cortex', parents: ['UBERON:0000955'] },
  { id: 'UBERON:0002037', label: 'cerebellum', parents: ['UBERON:0000955'] },
  { id: 'UBERON:0002107', label: 'liver' },
];

const CHECK_NODE_TEXT = {
  'UBERON:0000465': 'anatomical entity',
  'UBERON:0000955': 'brain nervous system',
  'UBERON:0001870': 'cortex neuron',
  'UBERON:0002037': 'brain nervous system',
  'UBERON:0002107': 'liver hepatocyte',
};

function readService(ctx) {
  if (ctx.reflect && typeof ctx.reflect.get === 'function') return ctx.reflect.get(SERVICE_NAME, false);
  if (typeof ctx.get === 'function') return ctx.get(SERVICE_NAME);
  return undefined;
}

async function assembledMemoryText(ctx) {
  const assembly = await ctx.systemPrompt.assemble({});
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  const entry = contexts.find((c) => typeof c.name === 'string' && c.name.startsWith(CONTEXT_PREFIX)) ?? null;
  return { assembly, entry, text: entry && typeof entry.text === 'string' ? entry.text : '' };
}

async function expectReject(fn, label, assertion) {
  let threw = false;
  try {
    await fn();
  } catch {
    threw = true;
  }
  assertion.ok(threw, label + ': 必须拒绝');
}

export async function runtimeCheck(ctx, assert, options = {}) {
  assert.ok(ctx, 'runtimeCheck 需要真实宿主 ctx');
  assert.ok(options !== null && typeof options === 'object', 'runtimeCheck 第三参数必须是宿主传入的对象（{}）');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实 ctx.systemPrompt.assemble 必需');

  const service = readService(ctx);
  assert.ok(service, `真实服务 ${SERVICE_NAME} 必须已由插件注册`);

  // ---- 1) 结构化记录库 + 动态 prompt context（写前/写后对比） ----
  const before = await assembledMemoryText(ctx);
  assert.ok(before.entry, `真实 assemble 结果必须包含 ${CONTEXT_PREFIX} 动态 context`);
  assert.ok(before.text.length > 0, '动态 context 正文非空');
  assert.ok(!before.text.includes('SRX_NATIVE_A1'), '写入前的 assemble 不得包含尚未写入的记录');

  const baseRecords = service.recordCount();
  const recordA = service.putRecord({ key: 'srx', value: 'SRX_NATIVE_A1', tissue: 'brain', tags: ['cortex', 'semantic'] });
  assert.equal(service.recordCount(), baseRecords + 1, '写入后记录数 +1');
  assert.deepEqual(recordA.tags, ['cortex', 'semantic'], '自由文本标签随记录保存');
  assert.equal(service.latestRecord('srx').value, 'SRX_NATIVE_A1', 'latestRecord 返回最新写入');

  const afterWrite = await assembledMemoryText(ctx);
  assert.ok(afterWrite.text.includes('SRX_NATIVE_A1'), '写入后真实 assemble 立即反映记录');
  assert.ok(!afterWrite.text.includes('SRX_NATIVE_B2'), '未写入的记录不得提前出现');

  // ---- 2) 本体索引 + 哈希词袋余弦检索 + 层级扩展 ----
  assert.equal(service.setOntology(CHECK_ONTOLOGY.map((n) => ({ ...n, parents: n.parents ? [...n.parents] : [] }))), 5, '本体节点数应为 5');
  const baseIndex = service.indexSize();
  for (const [id, text] of Object.entries(CHECK_NODE_TEXT)) service.indexNode(id, text);
  assert.equal(service.indexSize(), baseIndex + 5, '索引节点数应增加 5');

  const q2 = await service.resolve('brain cortex');
  assert.deepEqual(q2.selected, ['UBERON:0001870'], '余弦检索应选中 cortex');

  const q1 = await service.resolve('cortex neuron', { expandDepth: 1 });
  assert.deepEqual(q1.selected, ['UBERON:0001870'], '层级邻居不得越过 ambiguityMargin 被选中');
  const brainNeighbor = q1.candidates.find((c) => c.id === 'UBERON:0000955');
  assert.ok(brainNeighbor, 'depth=1 必须沿父子层级扩展到 brain');
  assert.equal(brainNeighbor.source, 'neighbor', '扩展命中来源标记为 neighbor');
  assert.ok(Math.abs(brainNeighbor.score - 0.5) < 1e-9, '扩展候选得分应为直接命中一半');

  const q1Flat = await service.resolve('cortex neuron', { expandDepth: 0 });
  assert.equal(q1Flat.candidates.length, 1, 'expandDepth=0 时不得加入层级邻居');

  const q4 = await service.resolve('zzzz qqqq');
  assert.deepEqual(q4.selected, [], '无匹配查询返回空');
  assert.equal(q4.ambiguous, false, '空结果非歧义');

  // ---- 3) 外部校验回调与多值消歧 ----
  const validatorCalls = [];
  service.setValidator(async (id, query) => {
    validatorCalls.push({ id, query });
    return id === 'UBERON:0000955';
  });
  const validated = await service.resolve('brain nervous system');
  assert.deepEqual(validated.selected, ['UBERON:0000955'], '外部校验确认 brain 后 selected 随之改变');
  assert.equal(validated.ambiguous, false, '校验收缩为单值后不再歧义');
  assert.ok(validatorCalls.some((c) => c.id === 'UBERON:0002037'), '校验回调必须收到同分候选 cerebellum');
  assert.equal(validatorCalls.every((c) => c.query === 'brain nervous system'), true, '校验回调收到原查询');

  service.setValidator(null);
  const multi = await service.resolve('brain nervous system');
  assert.equal(multi.selected.length, 2, '等分候选保留两个值');
  assert.equal(multi.ambiguous, true, 'selected.length>1 时 ambiguous=true');
  const truncated = await service.resolve('brain nervous system', { maxSelected: 1 });
  assert.equal(truncated.selected.length, 1, '受控 maxSelected 限制多值上限');

  service.setValidator(() => {
    throw new Error('OLS unavailable');
  });
  const degraded = await service.resolve('brain nervous system');
  assert.ok(degraded && Array.isArray(degraded.selected), '校验回调抛错时降级返回结构化结果');
  service.setValidator(null);

  // ---- 4) 图剪枝 + 确定性谱式聚类 ----
  const clustered = service.pruneAndCluster(
    ['n1', 'n2', 'n3'],
    [
      { from: 'n1', to: 'n2', weight: 5 },
      { from: 'n2', to: 'n3', weight: 0 },
      { from: 'n1', to: 'n3', weight: 1 },
      { from: 'n1', to: 'n9', weight: 5 },
    ],
    { minWeight: 1, k: 2, iterations: 50 },
  );
  assert.deepEqual(clustered.pruned.nodes, ['n1', 'n2', 'n3'], '剪枝保留目标节点');
  assert.equal(clustered.pruned.edges.length, 2, '低权与未知节点边被剪掉');
  assert.equal(clustered.labels.length, 3, '每个节点都有簇标签');

  const nodes4 = ['a', 'b', 'c', 'd'];
  const edges4 = [
    { from: 'a', to: 'b', weight: 10 },
    { from: 'c', to: 'd', weight: 10 },
    { from: 'a', to: 'c', weight: 0.5 },
  ];
  const c1 = service.pruneAndCluster(nodes4, edges4, { minWeight: 2, k: 2, iterations: 50 });
  const c2 = service.pruneAndCluster(nodes4, edges4, { minWeight: 2, k: 2, iterations: 50 });
  assert.deepEqual(c1.labels, c2.labels, '谱式聚类必须确定性复现');
  assert.equal(new Set(c1.labels).size, 2, 'k=2 仅产生 2 个受控簇');

  // ---- 5) 记忆更新后 assemble 同时反映新旧记录与最近解析 ----
  service.putRecord({ key: 'srx', value: 'SRX_NATIVE_B2', tissue: 'cortex', tags: ['resolved'] });
  const afterSecond = await assembledMemoryText(ctx);
  assert.ok(afterSecond.text.includes('SRX_NATIVE_A1'), '旧记录仍在长期记忆中');
  assert.ok(afterSecond.text.includes('SRX_NATIVE_B2'), '新记录立即出现在真实 assemble 结果');
  assert.equal(service.latestRecord('srx').value, 'SRX_NATIVE_B2', '最新记录状态同步');
  assert.ok(afterSecond.text.includes('brain nervous system'), '最近解析查询反映在 prompt 中');
  assert.ok(afterSecond.text.includes('ambiguous=true'), '多值歧义状态反映在 prompt 中');

  // ---- 6) 非法输入拒绝后服务仍可用 ----
  await expectReject(() => service.indexNode('UBERON:9999999', 'unknown'), '未知本体节点索引', assert);
  await expectReject(() => service.putRecord({ value: 'no-key' }), '缺少 key 的记录', assert);
  await expectReject(() => service.resolve(''), '空查询', assert);
  await expectReject(() => service.setOntology([{ id: 'orphan', parents: ['missing'] }]), '未知父节点本体', assert);
  assert.equal(readService(ctx), service, '服务仍可用且未被破坏');
}
