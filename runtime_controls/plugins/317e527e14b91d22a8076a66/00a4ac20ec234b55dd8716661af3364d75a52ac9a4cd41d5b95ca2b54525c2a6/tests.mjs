// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  tokenize,
  termFrequency,
  cosineSimilarity,
  retrieveTopK,
  formatEvidenceBlock,
  formatRoundContext,
  normalizeConfig,
  normalizeCorpus,
  apply,
  name,
  inject,
} from './index.mjs';

/* ---------------- 单元测试（纯函数，保留原语义） ---------------- */

test('tokenize 小写化并按非字母数字切分', () => {
  assert.deepEqual(tokenize('Lung Nodule, 4mm!'), ['lung', 'nodule', '4mm']);
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
});

test('termFrequency 统计词频', () => {
  const tf = termFrequency(['a', 'a', 'b']);
  assert.equal(tf.get('a'), 2);
  assert.equal(tf.get('b'), 1);
  assert.equal(tf.get('c'), undefined);
});

test('cosineSimilarity 相同文本为 1，无交集为 0', () => {
  // 浮点归一化会残留 1e-16 级误差，用容差比较而不是把 0.9999999999999998 当成 1。
  assert.ok(Math.abs(cosineSimilarity(['a', 'b'], ['a', 'b']) - 1) < 1e-9);
  assert.equal(cosineSimilarity(['a'], ['b']), 0);
  assert.equal(cosineSimilarity([], ['a']), 0);
});

test('retrieveTopK 返回 top-k 且按分数降序', () => {
  const corpus = [
    { id: 'c1', text: 'lung nodule present' },
    { id: 'c2', text: 'pleural effusion present' },
    { id: 'c3', text: 'lung nodule and pleural effusion' },
    { id: 'c4', text: 'normal study' },
  ];
  const hits = retrieveTopK('lung nodule', corpus, { topK: 2 });
  assert.equal(hits.length, 2);
  // c1 = 2/sqrt(2*3) ≈ 0.816 > c3 = 2/sqrt(2*5) ≈ 0.632（文档长度惩罚），故 c1 排第一。
  assert.deepEqual(hits.map((h) => h.id), ['c1', 'c3']);
  assert.ok(hits[0].score > hits[1].score);
  assert.ok(!hits.some((h) => h.id === 'c4'), '零相似病例不得进入结果');
});

test('retrieveTopK 默认 topK=3', () => {
  const corpus = [
    { id: 'a', text: 'x y' },
    { id: 'b', text: 'x y' },
    { id: 'c', text: 'x y' },
    { id: 'd', text: 'x y' },
  ];
  assert.equal(retrieveTopK('x', corpus).length, 3);
});

test('retrieveTopK 非法输入抛错', () => {
  assert.throws(() => retrieveTopK(123, []), TypeError);
  assert.throws(() => retrieveTopK('x', 'not-array'), TypeError);
});

test('retrieveTopK 空语料返回空数组', () => {
  assert.deepEqual(retrieveTopK('lung', []), []);
});

test('formatEvidenceBlock 空输入返回空串', () => {
  assert.equal(formatEvidenceBlock([]), '');
});

test('formatEvidenceBlock 生成结构化块并截断', () => {
  const block = formatEvidenceBlock(
    [{ id: 'c1', text: 'a'.repeat(200), score: 0.9 }],
    { maxChars: 100 },
  );
  assert.ok(block.startsWith('[RETRIEVED EVIDENCE]'));
  assert.ok(block.endsWith('[/RETRIEVED EVIDENCE]'));
  assert.ok(block.includes('id=c1'));
  assert.ok(block.includes('score=0.900'));
  assert.ok(block.length < 200 + 60);
});

test('formatEvidenceBlock 非法输入抛错', () => {
  assert.throws(() => formatEvidenceBlock('x'), TypeError);
});

test('formatRoundContext 同时包含共识与上一轮报告', () => {
  const out = formatRoundContext({ consensus: 'C', previousReport: 'P', round: 2 });
  assert.ok(out.includes('[ROUND 2]'));
  assert.ok(out.includes('[CURRENT CONSENSUS T(t)]'));
  assert.ok(out.includes('C'));
  assert.ok(out.includes("[YOUR PREVIOUS REPORT Ti']"));
  assert.ok(out.includes('P'));
});

test('formatRoundContext 空输入返回空串', () => {
  assert.equal(formatRoundContext({}), '');
});

test('normalizeConfig 默认值', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.topK, 3);
  assert.equal(cfg.maxEvidenceChars, 1200);
  assert.deepEqual(cfg.corpus, []);
});

test('normalizeConfig 拒绝非法 topK', () => {
  assert.throws(() => normalizeConfig({ topK: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ topK: 51 }), RangeError);
  assert.throws(() => normalizeConfig({ topK: 1.5 }), RangeError);
});

test('normalizeConfig 拒绝非法 corpus', () => {
  assert.throws(() => normalizeConfig({ corpus: 'x' }), TypeError);
  assert.throws(() => normalizeConfig({ corpus: [{ id: 'a' }] }), TypeError);
});

test('normalizeConfig 拒绝非对象', () => {
  assert.throws(() => normalizeConfig(null), TypeError);
  assert.throws(() => normalizeConfig([]), TypeError);
});

test('normalizeCorpus 与 config.corpus 规则一致', () => {
  assert.deepEqual(normalizeCorpus([{ text: 'a' }], 'cases'), [{ id: 'case-0', text: 'a' }]);
  assert.throws(() => normalizeCorpus({}, 'cases'), TypeError);
  assert.throws(() => normalizeCorpus([null], 'cases'), TypeError);
  assert.throws(() => normalizeCorpus([{ id: 'a' }], 'cases'), TypeError);
});

test('插件导出 name 与 inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

/* ---------------- 真实 DSH Profile 运行时检查 ---------------- */

const SERVICE_NAME = 'marchRetrievalContext';
const SELF_CORPUS = [
  { id: 'self-alpha', text: 'self-alpha pleural effusion atelectasis right base' },
  { id: 'self-beta', text: 'self-beta large pleural effusion' },
  { id: 'self-gamma', text: 'self-gamma mild atelectasis' },
  { id: 'self-delta', text: 'self-delta pleural effusion right atelectasis' },
  { id: 'self-epsilon', text: 'self-epsilon cardiomegaly pulmonary edema' },
];
const SELF_QUERY = 'pleural effusion atelectasis';
const SELF_ALT_QUERY = 'cardiomegaly pulmonary edema';
const SELF_CONSENSUS = 'SELF-CONSENSUS-TEXT 双侧胸腔积液伴肺不张。';
const SELF_PREVIOUS = 'SELF-PREVIOUS-TEXT 仅见少量胸腔积液。';
const EVIDENCE_OPEN = '[RETRIEVED EVIDENCE]';
const EVIDENCE_CLOSE = '[/RETRIEVED EVIDENCE]';

function installedService(ctx) {
  const reflected = ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get(SERVICE_NAME)
    : undefined;
  // apply 是幂等的：同一真实 ctx 上重复调用只会返回已注册实例，不会重复注册。
  const service = reflected ?? apply(ctx);
  assert.ok(service && typeof service === 'object', `真实 Profile 中未注册服务 ${SERVICE_NAME}`);
  return service;
}

function assemblyText(assembly) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [];
  return contexts.map((entry) => (entry && typeof entry.text === 'string' ? entry.text : '')).join('\n');
}

function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || !needle) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

/**
 * 宿主 native-profile-self-check 在插件已加载的真实 ctx 上运行本函数。
 *
 * 本函数不创建假 ctx、不重新安装插件、不依赖 role/entryId 等外部参数：
 * 直接对真实服务、真实 Agent（ctx.agents.create 返回的完整句柄）和真实
 * systemPrompt.assemble({agent, scope: agent}) 做行为断言——即原生 agent-loop
 * 实际使用的组装路径，而不是插件自定义的 {session} 便捷字段。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  if (meta && typeof meta === 'object' && meta.role !== undefined) {
    // 仅在调用方显式提供 role 时校验；独立检查的 role 断言留在 independent.mjs。
    assert.equal(meta.role, 'contextMemory');
  }
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH ctx');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '需要真实 ctx.systemPrompt.assemble');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', '需要真实 ctx.agents.create');

  const service = installedService(ctx);
  for (const method of ['setCorpus', 'setQuery', 'setRound', 'snapshot', 'reset']) {
    assert.equal(typeof service[method], 'function', `服务必须暴露 ${method}()`);
  }

  // 幂等性：重复 apply 必须复用同一实例（否则宿主自检会重复注册服务/同名 context）。
  const reapplied = apply(ctx);
  assert.equal(typeof reapplied.setQuery, 'function', '重复 apply 必须返回可用服务');

  const cwd = process.cwd();
  const handleA = await ctx.agents.create({ sessionId: `self-check-a-${randomUUID()}`, meta: { cwd } });
  const handleB = await ctx.agents.create({ sessionId: `self-check-b-${randomUUID()}`, meta: { cwd } });
  const agentA = handleA.agent;
  const agentB = handleB.agent;

  try {
    assert.ok(agentA && agentA.session && agentA.id, 'agents.create 必须返回带真实 session 的 Agent');
    assert.ok(agentB && agentB.session && agentB.id, 'agents.create 必须返回带真实 session 的 Agent');

    const baselineA = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.ok(!baselineA.includes(EVIDENCE_OPEN), '设置检索状态前，真实组装不得含检索证据');
    assert.deepEqual(
      { ...service.snapshot(agentA.session) },
      { query: '', evidence: '', consensus: '', previousReport: '', round: 0, retrievedIds: [] },
      '新会话状态必须为空',
    );

    // 运行时语料入口：已安装条目没有 config，必须能在真实服务上注入证据库。
    service.setCorpus(SELF_CORPUS);
    const hitsA = service.setQuery(agentA.session, SELF_QUERY);
    assert.equal(hitsA.retrievedIds.length, 3, '默认 top-k 必须为 3');
    assert.equal(new Set(hitsA.retrievedIds).size, 3, 'top-k 结果不得重复');
    assert.ok(!hitsA.retrievedIds.includes('self-epsilon'), '零相似病例不得进入 top-k');
    assert.ok(hitsA.evidence.includes(EVIDENCE_OPEN) && hitsA.evidence.includes(EVIDENCE_CLOSE),
      '证据块必须带起止标记');
    for (const id of hitsA.retrievedIds) assert.ok(hitsA.evidence.includes(`id=${id}`), `证据块缺少 ${id}`);

    // 真实组装路径：{agent, scope: agent}（agent-loop 实际传入的 AssembleContext）。
    const assembledA = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.equal(countOf(assembledA, EVIDENCE_OPEN), 1, '单次组装中证据块必须恰好出现一次');
    assert.equal(countOf(assembledA, EVIDENCE_CLOSE), 1, '证据块结束标记必须恰好出现一次');
    for (const id of hitsA.retrievedIds) {
      assert.ok(assembledA.includes(id), `真实组装上下文缺少检索病例 ${id}`);
    }
    assert.ok(!assembledA.includes('self-epsilon'), '未检索病例不得注入');
    const snapshotA = service.snapshot(agentA.session);
    assert.equal(snapshotA.query, SELF_QUERY, '会话检索状态必须记录查询');
    assert.deepEqual(snapshotA.retrievedIds, hitsA.retrievedIds, '会话状态必须与返回的 top-k 一致');

    // 多轮讨论状态：T(t)、Ti' 与轮次进入真实组装。
    service.setRound(agentA.session, {
      consensus: SELF_CONSENSUS,
      previousReport: SELF_PREVIOUS,
      round: 2,
    });
    const roundAssembled = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.ok(roundAssembled.includes(SELF_CONSENSUS), '组装上下文缺少当前共识 T(t)');
    assert.ok(roundAssembled.includes(SELF_PREVIOUS), "组装上下文缺少该 agent 上一轮报告 Ti'");
    assert.ok(roundAssembled.includes('[ROUND 2]'), '组装上下文缺少轮次标记');
    assert.equal(countOf(roundAssembled, SELF_CONSENSUS), 1, '共识在单次组装中必须只出现一次');

    // 会话隔离：B 与无 Agent 的全局组装都不得看到 A 的证据/轮次。
    const assembledB = assemblyText(await ctx.systemPrompt.assemble({ agent: agentB, scope: agentB }));
    assert.ok(!assembledB.includes(EVIDENCE_OPEN), '未设置查询的会话不得出现证据块');
    assert.ok(!assembledB.includes(SELF_CONSENSUS), '共识不得跨会话泄漏');
    assert.ok(!assembledB.includes(hitsA.retrievedIds[0]), '检索病例不得跨会话泄漏');
    const globalText = assemblyText(await ctx.systemPrompt.assemble({}));
    assert.ok(!globalText.includes(EVIDENCE_OPEN), '无 Agent 的组装不得出现会话证据');
    assert.ok(!globalText.includes(SELF_CONSENSUS), '无 Agent 的组装不得出现会话轮次状态');

    // 不同查询返回不同结果，且不污染其他会话。
    const hitsB = service.setQuery(agentB.session, SELF_ALT_QUERY);
    assert.deepEqual(hitsB.retrievedIds, ['self-epsilon'], `另一查询必须只命中 self-epsilon，实际 ${JSON.stringify(hitsB.retrievedIds)}`);
    const assembledBAlt = assemblyText(await ctx.systemPrompt.assemble({ agent: agentB, scope: agentB }));
    assert.ok(assembledBAlt.includes('self-epsilon'), '新查询证据必须注入该会话');
    if (hitsA.retrievedIds[0] !== 'self-epsilon') {
      assert.ok(!assembledBAlt.includes(hitsA.retrievedIds[0]), 'B 不得含 A 的病例');
    }
    const assembledAAfter = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.ok(!assembledAAfter.includes('self-epsilon'), 'A 的证据不得被 B 的查询污染');

    // reset 只清本会话。
    service.reset(agentA.session);
    const resetSnapshot = service.snapshot(agentA.session);
    assert.equal(resetSnapshot.query, '', 'reset 必须清空查询');
    assert.deepEqual(resetSnapshot.retrievedIds, [], 'reset 必须清空检索结果');
    assert.deepEqual(resetSnapshot.consensus, '', 'reset 必须清空共识');
    assert.deepEqual(resetSnapshot.previousReport, '', 'reset 必须清空上一轮报告');
    assert.equal(resetSnapshot.round, 0, 'reset 必须清空轮次');
    const resetText = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.ok(!resetText.includes(EVIDENCE_OPEN), 'reset 后不得注入证据');
    assert.ok(!resetText.includes(SELF_CONSENSUS), 'reset 后不得注入共识');
    const keptB = assemblyText(await ctx.systemPrompt.assemble({ agent: agentB, scope: agentB }));
    assert.ok(keptB.includes('self-epsilon'), 'reset 其他会话不得影响本会话证据');

    // 反例：空查询与非法输入。
    const empty = service.setQuery(agentA.session, '');
    assert.deepEqual(empty.retrievedIds, [], '空查询不得检索出病例');
    assert.equal(empty.evidence, '', '空查询不得生成证据块');
    assert.throws(() => service.setQuery(agentA.session, 42), TypeError);
    assert.throws(() => service.setQuery(agentA.session, 'x', 'not-array'), TypeError);
    assert.throws(() => service.setRound(agentA.session, { round: -1 }), RangeError);
    assert.throws(() => service.setRound(agentA.session, { consensus: 1 }), TypeError);
    assert.throws(() => service.setCorpus('not-array'), TypeError);
    assert.throws(() => apply(ctx, { topK: 0 }), RangeError);
  } finally {
    if (handleA) await Promise.resolve(handleA.dispose()).catch(() => {});
    if (handleB) await Promise.resolve(handleB.dispose()).catch(() => {});
  }
}