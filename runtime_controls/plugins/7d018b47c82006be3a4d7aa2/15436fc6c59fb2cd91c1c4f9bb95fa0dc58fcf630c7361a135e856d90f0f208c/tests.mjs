// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  priorityScore,
  validateFingerprint,
  curationLoop,
  normalizeVector,
  cosineSimilarity,
  semanticSearch,
  pairKey,
  buildInteractionGraph,
  getInteractionFor,
  findQuantitativeEvidence,
  shortestInteractionPath,
  apply,
} from './index.mjs';

const DIM = 768;
function vec(seed) {
  const out = new Array(DIM).fill(0);
  out[seed % DIM] = 1;
  return out;
}

function goodFingerprint(overrides = {}) {
  return {
    doi: '10.1000/example',
    title: 'Example paper',
    keyFindings: [{ finding: 'A binds B', evidence: ['SPR'] }],
    proteinPairs: [{ a: 'CALCRL', b: 'RAMP1', affinities: [{ kind: 'Kd', value: 72, unit: 'nM' }] }],
    pdbIds: ['3N7S'],
    contextHook: 'CALCRL and RAMP1 form a heterodimer.',
    ...overrides,
  };
}

// ---- priorityScore ----

test('priorityScore matches the documented formula', () => {
  assert.equal(priorityScore({ journalTier: 1, pubType: 1, recency: 1, citationBoost: 1 }), 1);
  const v = priorityScore({ journalTier: 0.5, pubType: 0.5, recency: 0.5, citationBoost: 0.5 });
  assert.ok(Math.abs(v - 0.54) < 1e-9);
});

test('priorityScore clamps at 1.0', () => {
  assert.equal(priorityScore({ journalTier: 2, pubType: 2, recency: 2, citationBoost: 2 }), 1);
});

test('priorityScore rejects negative and non-numeric inputs', () => {
  assert.throws(() => priorityScore({ journalTier: -1 }), TypeError);
  assert.throws(() => priorityScore({ pubType: 'x' }), TypeError);
});

// ---- validateFingerprint ----

test('validateFingerprint accepts a well-formed fingerprint', () => {
  assert.deepEqual(validateFingerprint(goodFingerprint()), []);
});

test('validateFingerprint reports missing fields', () => {
  const errors = validateFingerprint({});
  assert.ok(errors.length >= 5);
  assert.ok(errors.some((e) => e.path === 'doi'));
});

test('validateFingerprint rejects non-object input', () => {
  assert.equal(validateFingerprint(null).length, 1);
  assert.equal(validateFingerprint([]).length, 1);
});

test('validateFingerprint rejects bad affinity kind and value', () => {
  const fp = goodFingerprint({ proteinPairs: [{ a: 'X', b: 'Y', affinities: [{ kind: 'IC50', value: -1, unit: 'nM' }] }] });
  const errors = validateFingerprint(fp);
  assert.ok(errors.some((e) => e.path.endsWith('.kind')));
  assert.ok(errors.some((e) => e.path.endsWith('.value')));
});

test('validateFingerprint rejects malformed PDB ids', () => {
  const errors = validateFingerprint(goodFingerprint({ pdbIds: ['3N7S', 'bad'] }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].path, 'pdbIds[1]');
});

// ---- curationLoop ----

test('curationLoop returns immediately when valid', async () => {
  let calls = 0;
  const res = await curationLoop(goodFingerprint(), async () => { calls += 1; return goodFingerprint(); });
  assert.equal(res.ok, true);
  assert.equal(res.rounds, 0);
  assert.equal(calls, 0);
});

test('curationLoop repairs within the round budget', async () => {
  const bad = goodFingerprint({ doi: '' });
  const res = await curationLoop(bad, async () => goodFingerprint(), { maxRounds: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.rounds, 1);
});

test('curationLoop gives up after maxRounds', async () => {
  const bad = goodFingerprint({ doi: '' });
  const res = await curationLoop(bad, async (cur) => cur, { maxRounds: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.rounds, 2);
  assert.ok(res.errors.length > 0);
});

test('curationLoop rejects invalid arguments', async () => {
  await assert.rejects(() => curationLoop(goodFingerprint(), null), TypeError);
  await assert.rejects(() => curationLoop(goodFingerprint(), async () => goodFingerprint(), { maxRounds: -1 }), TypeError);
});

// ---- vectors ----

test('normalizeVector produces unit length', () => {
  const v = new Array(DIM).fill(1);
  const n = normalizeVector(v);
  const len = Math.sqrt(n.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(len - 1) < 1e-9);
});

test('normalizeVector rejects wrong dimension and zero vector', () => {
  assert.throws(() => normalizeVector([1, 2, 3]), RangeError);
  assert.throws(() => normalizeVector(new Array(DIM).fill(0)), RangeError);
  assert.throws(() => normalizeVector(new Array(DIM).fill(NaN)), TypeError);
});

test('cosineSimilarity is 1 for identical and 0 for orthogonal', () => {
  assert.ok(Math.abs(cosineSimilarity(vec(0), vec(0)) - 1) < 1e-12);
  assert.equal(cosineSimilarity(vec(0), vec(1)), 0);
});

test('semanticSearch ranks by similarity and honours topK', () => {
  const entries = [
    { doi: 'a', vector: vec(0) },
    { doi: 'b', vector: vec(1) },
    { doi: 'c', vector: vec(0) },
  ];
  const hits = semanticSearch(vec(0), entries, { topK: 2 });
  assert.equal(hits.length, 2);
  assert.equal(hits[0].score, 1);
  assert.ok(['a', 'c'].includes(hits[0].entry.doi));
});

test('semanticSearch rejects bad topK', () => {
  assert.throws(() => semanticSearch(vec(0), [], { topK: 0 }), TypeError);
});

// ---- graph ----

test('pairKey is order independent', () => {
  assert.equal(pairKey('A', 'B'), pairKey('B', 'A'));
  assert.throws(() => pairKey('', 'B'), TypeError);
});

test('buildInteractionGraph aggregates mentions and affinities', () => {
  const fps = [
    goodFingerprint({ doi: '10.1/a' }),
    goodFingerprint({ doi: '10.1/b' }),
  ];
  const g = buildInteractionGraph(fps);
  assert.equal(g.size, 1);
  const edge = g.get(pairKey('CALCRL', 'RAMP1'));
  assert.equal(edge.mentionCount, 2);
  assert.equal(edge.dois.size, 2);
  assert.equal(edge.affinities.length, 2);
});

test('getInteractionFor returns partners sorted by mention count', () => {
  const g = buildInteractionGraph([
    goodFingerprint({ doi: '10.1/a' }),
    goodFingerprint({ doi: '10.1/b' }),
    goodFingerprint({ doi: '10.1/c', proteinPairs: [{ a: 'CALCRL', b: 'PDL1' }] }),
  ]);
  const partners = getInteractionFor(g, 'CALCRL');
  assert.equal(partners[0].partner, 'RAMP1');
  assert.equal(partners[0].mentionCount, 2);
  assert.equal(partners[1].partner, 'PDL1');
});

test('findQuantitativeEvidence returns empty for unknown pair', () => {
  const g = buildInteractionGraph([goodFingerprint()]);
  assert.deepEqual(findQuantitativeEvidence(g, 'X', 'Y'), []);
  assert.equal(findQuantitativeEvidence(g, 'RAMP1', 'CALCRL').length, 1);
});

test('shortestInteractionPath finds a two-hop path', () => {
  const g = buildInteractionGraph([
    goodFingerprint({ doi: '10.1/a', proteinPairs: [{ a: 'A', b: 'B' }] }),
    goodFingerprint({ doi: '10.1/b', proteinPairs: [{ a: 'B', b: 'C' }] }),
  ]);
  const path = shortestInteractionPath(g, 'A', 'C');
  assert.deepEqual(path.nodes, ['A', 'B', 'C']);
  assert.equal(path.edges.length, 2);
});

test('shortestInteractionPath returns null when disconnected', () => {
  const g = buildInteractionGraph([goodFingerprint({ proteinPairs: [{ a: 'A', b: 'B' }] })]);
  assert.equal(shortestInteractionPath(g, 'A', 'Z'), null);
});

test('shortestInteractionPath rejects bad depth', () => {
  const g = buildInteractionGraph([]);
  assert.throws(() => shortestInteractionPath(g, 'A', 'B', { maxDepth: 0 }), TypeError);
});

// ---- runtimeCheck：在真实 DSH Profile 中执行 ----
// 宿主对 Entry 自带测试的 native contract 调用是 runtimeCheck(ctx, assert)，只有独立检查阶段
// 才会额外传入 {entryId, role}。因此这两个字段只能在“确实提供时”才断言，不能作为前置条件；
// 服务必须通过 ctx.reflect.get 读取（插件在自身 fiber 上 ctx.provide 的实例）。

const LPT_METHODS = [
  'addFingerprint',
  'curate',
  'search',
  'getFingerprint',
  'getInteractionFor',
  'findQuantitativeEvidence',
  'shortestInteractionPath',
  'stats',
];

function contextTextOf(assembly) {
  return (assembly.contexts || [])
    .filter((c) => typeof c.name === 'string' && c.name.startsWith('lptMemory'))
    .map((c) => (typeof c.text === 'string' ? c.text : ''))
    .join('\n');
}

export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options || {};
  if (role !== undefined) assert.equal(role, 'contextMemory');
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');

  const service = ctx.reflect.get('lptMemoryService');
  assert.ok(service, 'lptMemoryService must be provided by the plugin');
  for (const method of LPT_METHODS) {
    assert.equal(typeof service[method], 'function', `lptMemoryService.${method} must be callable`);
  }

  // 1) 拒绝路径：非法 fingerprint 不被接纳，也不改变记忆库
  const before = service.stats().entries;
  const rejected = service.addFingerprint({ doi: '' }, vec(0));
  assert.equal(rejected.ok, false);
  assert.ok(rejected.errors.length > 0);
  assert.equal(service.stats().entries, before);

  // 2) 真实写入并检索
  const fp = goodFingerprint({ doi: '10.9999/runtime', title: 'Runtime check paper' });
  const added = service.addFingerprint(fp, vec(3));
  assert.equal(added.ok, true);

  const hits = service.search(vec(3), { topK: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].doi, '10.9999/runtime');
  assert.ok(hits[0].score > 0.99);

  // 3) 图查询
  const partners = service.getInteractionFor('CALCRL');
  assert.ok(partners.some((p) => p.partner === 'RAMP1'));
  const aff = service.findQuantitativeEvidence('RAMP1', 'CALCRL');
  assert.equal(aff.length, 1);
  assert.equal(aff[0].value, 72);

  // 4) 真实 prompt 组装：section 立即反映条目数与最近检索命中
  const assembled = await ctx.systemPrompt.assemble({});
  const sectionText = (assembled.sections || [])
    .map((s) => (typeof s.text === 'string' ? s.text : ''))
    .join('\n');
  assert.ok(sectionText.includes(`${service.stats().entries} curated fingerprints`));
  assert.ok(sectionText.includes('10.9999/runtime'));
  assert.ok(!sectionText.includes('No retrieval has been performed'));

  // 5) 动态 context 是延迟一位的 durable 投影：检索刚发生时先保持空字符串，
  //    下一次解析才把已被 section 宣布的命中作为 contextHook 快照注入。
  assert.equal(contextTextOf(assembled), '');
  const assembledAgain = await ctx.systemPrompt.assemble({});
  const contextText = contextTextOf(assembledAgain);
  assert.ok(contextText.includes('10.9999/runtime'));
  assert.ok(contextText.includes('Runtime check paper'));
  assert.ok(contextText.includes('CALCRL and RAMP1 form a heterodimer.'));
  for (const c of assembledAgain.contexts || []) {
    assert.equal(typeof c.text, 'string');
  }
  for (const s of assembledAgain.sections || []) {
    assert.equal(typeof s.text, 'string');
  }
}
