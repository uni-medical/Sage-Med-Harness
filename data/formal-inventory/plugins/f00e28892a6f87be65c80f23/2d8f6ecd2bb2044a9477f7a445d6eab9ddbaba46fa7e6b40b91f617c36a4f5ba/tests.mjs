// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  name,
  inject,
  apply,
  normalizeTaskName,
  tokenize,
  termFrequency,
  l2Norm,
  cosineSimilarity,
  validateKnowledgeBlocks,
  retrieveTopK,
  validateChain,
  createChainStore,
} from './index.mjs';

test('name and inject are declared', () => {
  assert.equal(name, 'ed-chain-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeTaskName collapses whitespace and lowercases', () => {
  assert.equal(normalizeTaskName('  Emergency   Triage '), 'emergency triage');
});

test('normalizeTaskName rejects non-string and empty input', () => {
  assert.throws(() => normalizeTaskName(42), TypeError);
  assert.throws(() => normalizeTaskName('   '), RangeError);
});

test('tokenize splits latin words, digits and CJK characters', () => {
  assert.deepEqual(tokenize('Chest pain 2x 胸痛'), ['chest', 'pain', '2', 'x', '胸', '痛']);
  assert.deepEqual(tokenize('   '), []);
});

test('termFrequency counts repeated tokens', () => {
  const tf = termFrequency('pain pain fever');
  assert.equal(tf.get('pain'), 2);
  assert.equal(tf.get('fever'), 1);
  assert.equal(tf.get('absent'), undefined);
});

test('l2Norm computes euclidean norm of a vector', () => {
  assert.equal(l2Norm(new Map([['a', 3], ['b', 4]])), 5);
  assert.equal(l2Norm(new Map()), 0);
});

test('cosineSimilarity is 1 for identical vectors and 0 for disjoint', () => {
  const a = new Map([['x', 1], ['y', 2]]);
  const b = new Map([['x', 1], ['y', 2]]);
  assert.equal(cosineSimilarity(a, b), 1);
  assert.equal(cosineSimilarity(a, new Map([['z', 1]])), 0);
  assert.equal(cosineSimilarity(new Map(), a), 0);
});

test('cosineSimilarity rejects non-Map input', () => {
  assert.throws(() => cosineSimilarity({}, new Map()), TypeError);
});

test('validateKnowledgeBlocks rejects malformed blocks', () => {
  assert.throws(() => validateKnowledgeBlocks('nope'), TypeError);
  assert.throws(() => validateKnowledgeBlocks([{ id: '', text: 'x' }]), TypeError);
  assert.throws(() => validateKnowledgeBlocks([{ id: 'a', text: 5 }]), TypeError);
});

test('retrieveTopK ranks by cosine similarity and honours k', () => {
  const blocks = [
    { id: 'b1', text: 'triage level assignment' },
    { id: 'b2', text: 'drug interaction detection' },
    { id: 'b3', text: 'triage triage triage' },
  ];
  const hits = retrieveTopK('triage', blocks, 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'b3');
  assert.equal(hits[1].id, 'b1');
  assert.ok(hits[0].score > hits[1].score);
});

test('retrieveTopK breaks ties by original order', () => {
  const blocks = [
    { id: 'first', text: 'alpha' },
    { id: 'second', text: 'alpha' },
  ];
  const hits = retrieveTopK('alpha', blocks, 2);
  assert.deepEqual(hits.map((h) => h.id), ['first', 'second']);
});

test('retrieveTopK with k=0 returns empty list', () => {
  const blocks = [{ id: 'b1', text: 'triage' }];
  assert.deepEqual(retrieveTopK('triage', blocks, 0), []);
});

test('retrieveTopK rejects negative k', () => {
  assert.throws(() => retrieveTopK('triage', [], -1), RangeError);
});

test('validateChain rejects missing graph or tool', () => {
  assert.throws(() => validateChain({ tool: 't', steps: [] }), TypeError);
  assert.throws(() => validateChain({ graph: 'HG', steps: [] }), TypeError);
  assert.throws(() => validateChain({ graph: 'HG', tool: 't', steps: [{}] }), TypeError);
});

test('createChainStore stores, reuses and reports misses', () => {
  const store = createChainStore({ maxChains: 2 });
  const chain = { graph: 'HG', tool: 'lightgbm', steps: [{ tool: 'map' }] };
  const first = store.put('Emergency Triage', chain, 10);
  assert.equal(first.reused, false);
  assert.equal(first.taskName, 'emergency triage');
  const hit = store.get('emergency triage');
  assert.equal(hit.reused, true);
  assert.equal(hit.storedAt, 10);
  assert.equal(hit.chain.graph, 'HG');
  assert.equal(store.get('unknown task'), null);
});

test('createChainStore evicts oldest entry beyond maxChains', () => {
  const store = createChainStore({ maxChains: 2 });
  const chain = { graph: 'HG', tool: 't', steps: [] };
  store.put('a', chain, 1);
  store.put('b', chain, 2);
  store.put('c', chain, 3);
  assert.deepEqual(store.keys(), ['b', 'c']);
});

test('createChainStore rejects invalid maxChains', () => {
  assert.throws(() => createChainStore({ maxChains: 0 }), RangeError);
});

/* ---------------- 真实 DSH Profile 运行时检查 ---------------- */

const CONTEXT_SIGNATURE = 'ED chain memory (deterministic, no model call):';

/** 读取宿主已注册的插件服务；独立探针可能以 Proxy 包装 ctx。 */
function readService(ctx) {
  try {
    const viaReflect = ctx.reflect?.get?.(`edChainMemoryService`);
    if (viaReflect) return viaReflect;
  } catch {
    /* 回退到直接属性访问 */
  }
  return ctx.edChainMemoryService ?? null;
}

/** 只把真实 assemble 结果中已解析的 text 视为模型可见上下文。 */
function assembledText(assembly) {
  const parts = [];
  for (const key of ['contexts', 'sections']) {
    const list = assembly?.[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry && typeof entry === 'object' && typeof entry.text === 'string') parts.push(entry.text);
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 原生自检以空 helpers 调用本函数；独立准入才注入 entryId/role。
  // 仅当宿主显式传入角色时校验角色，不因此削弱任何机制断言。
  if (role !== undefined) assert.equal(role, 'contextMemory');
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real host ctx');

  const service = readService(ctx);
  assert.ok(service, 'edChainMemoryService must be provided on the real host');
  assert.equal(typeof service.rememberChain, 'function');
  assert.equal(typeof service.recallChain, 'function');
  assert.equal(typeof service.retrieve, 'function');
  assert.equal(typeof service.snapshot, 'function');
  assert.ok(Number.isInteger(service.topK) && service.topK >= 0, 'topK must be a non-negative integer');
  assert.ok(Number.isInteger(service.knowledgeBlockCount) && service.knowledgeBlockCount >= 0);

  // 1) 初始状态：注册的上下文出现在真实组装结果中，且尚未观察任何任务。
  const initialText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(initialText.includes(CONTEXT_SIGNATURE), 'the plugin context must be part of the real system prompt');
  assert.ok(initialText.includes('no task observed yet'), 'initial context should report no task');
  const baseChainCount = service.snapshot().chainCount;

  // 2) 登记新执行链：未命中即登记，并立即改变真实组装文本。
  const stored = service.rememberChain('Native Self-Check Triage', {
    graph: 'HG',
    tool: 'lightgbm',
    steps: [{ tool: 'data-mapping' }, { tool: 'graph-embedding' }],
  }, 1234);
  assert.equal(stored.reused, false, 'first registration must be a miss');
  assert.equal(stored.taskName, 'native self-check triage');
  assert.equal(stored.storedAt, 1234);
  assert.deepEqual(stored.chain.steps, [
    { tool: 'data-mapping', input: null, output: null },
    { tool: 'graph-embedding', input: null, output: null },
  ]);

  const afterStoreText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterStoreText.includes('- task: native self-check triage'));
  assert.ok(afterStoreText.includes('cached chain: graph=HG tool=lightgbm steps=2'));
  assert.notEqual(afterStoreText, initialText, 'memory update must change the assembled prompt');
  assert.equal(service.snapshot().chainCount, baseChainCount + 1);

  // 3) 复用路径：空白/大小写变体命中同一条执行链并标记 reused。
  const recalled = service.recallChain('  NATIVE   SELF-CHECK TRIAGE ');
  assert.ok(recalled !== null);
  assert.equal(recalled.reused, true);
  assert.equal(recalled.taskName, 'native self-check triage');
  assert.equal(recalled.storedAt, 1234);
  assert.equal(recalled.chain.tool, 'lightgbm');

  // 4) 未命中路径：未知任务返回 null 且不新增缓存条目。
  const countBeforeMiss = service.snapshot().chainCount;
  assert.equal(service.recallChain('never seen readmission task'), null);
  assert.equal(service.snapshot().chainCount, countBeforeMiss);

  // 5) 检索路径：受 top-k 约束、确定性、降序，并写入真实组装文本。
  const hits = service.retrieve('Native Self-Check Triage');
  assert.ok(Array.isArray(hits));
  assert.ok(hits.length <= service.topK, 'retrieval must honour topK');
  if (service.knowledgeBlockCount === 0) assert.equal(hits.length, 0, 'no fabricated hits without knowledge blocks');
  assert.deepEqual(service.retrieve('  native   SELF-CHECK triage '), hits);
  for (let index = 1; index < hits.length; index += 1) {
    assert.ok(hits[index - 1].score >= hits[index].score, 'hits must be sorted by descending score');
  }
  const afterRetrieveText = assembledText(await ctx.systemPrompt.assemble({}));
  if (hits.length > 0) {
    assert.ok(afterRetrieveText.includes(`retrieved knowledge (top ${hits.length})`));
    for (const hit of hits) {
      assert.ok(afterRetrieveText.includes(`[${hit.id}]`), `block ${hit.id} must be injected`);
      assert.ok(afterRetrieveText.includes(hit.text), 'block text must be injected verbatim');
    }
  } else {
    assert.ok(afterRetrieveText.includes('retrieved knowledge: none'));
  }

  // 6) 覆盖路径：同一规范任务替换执行链，不新增键，旧链不再出现在提示中。
  const countBeforeOverwrite = service.snapshot().chainCount;
  const replaced = service.rememberChain('native self-check triage', { graph: 'EMKG', tool: 'mlp', steps: [] }, 5678);
  assert.equal(replaced.reused, false);
  assert.equal(service.snapshot().chainCount, countBeforeOverwrite, 'same canonical task must not add a key');
  const afterOverwriteText = assembledText(await ctx.systemPrompt.assemble({}));
  assert.ok(afterOverwriteText.includes('cached chain: graph=EMKG tool=mlp steps=0'));
  assert.ok(!afterOverwriteText.includes('graph=HG tool=lightgbm'), 'stale chain must not linger');

  // 7) 拒绝路径：非法输入抛错且完整保留既有状态。
  assert.throws(() => service.rememberChain('bad task', { graph: 'HG', steps: [] }), TypeError);
  assert.throws(() => service.rememberChain('bad graph', { graph: '', tool: 't', steps: [] }), TypeError);
  assert.throws(() => service.retrieve('   '), RangeError);
  assert.throws(() => service.recallChain(''), RangeError);
  const finalSnap = service.snapshot();
  assert.equal(finalSnap.chainCount, countBeforeOverwrite, 'rejected input must not mutate the cache');
  assert.equal(finalSnap.lastTaskName, 'native self-check triage');
  assert.equal(finalSnap.lastChain.tool, 'mlp');

  if (entryId !== undefined) assert.ok(entryId, 'entryId must be a non-empty string');
}