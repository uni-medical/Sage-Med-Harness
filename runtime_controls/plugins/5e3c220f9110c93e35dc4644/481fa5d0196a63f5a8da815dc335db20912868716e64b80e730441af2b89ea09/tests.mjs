// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  levenshtein,
  levenshteinSimilarity,
  ngramFingerprint,
  tanimotoSimilarity,
  retrieveBest,
  renderMemoryContext,
  name,
  inject,
} from './index.mjs';

test('levenshtein basic distances', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('a', 'b'), 1);
  // 删除式编辑：c1ccccc1NCC -> c1ccccc1N 需要删除末尾两个字符。
  assert.equal(levenshtein('c1ccccc1NCC', 'c1ccccc1N'), 2);
});

test('levenshtein rejects empty and non-string input', () => {
  // 机制只处理非空药物字符串，空串按契约被拒绝（而不是当作长度 0 的合法序列）。
  assert.throws(() => levenshtein('', 'abc'), TypeError);
  assert.throws(() => levenshtein('abc', ''), TypeError);
  assert.throws(() => levenshtein(1, 'a'), TypeError);
  assert.throws(() => levenshtein('a', null), TypeError);
  assert.throws(() => levenshteinSimilarity('', 'abc'), TypeError);
});

test('levenshteinSimilarity normalized range', () => {
  assert.equal(levenshteinSimilarity('abc', 'abc'), 1);
  assert.equal(levenshteinSimilarity('abc', 'abd'), 1 - 1 / 3);
  assert.equal(levenshteinSimilarity('a', 'b'), 0);
});

test('ngramFingerprint counts', () => {
  const fp = ngramFingerprint('aaaa', 2);
  assert.equal(fp.get('aa'), 3);
  assert.equal(fp.size, 1);
  assert.throws(() => ngramFingerprint('abc', 0), RangeError);
});

test('tanimotoSimilarity identity, disjoint and shared n-grams', () => {
  assert.equal(tanimotoSimilarity('CCO', 'CCO'), 1);
  assert.equal(tanimotoSimilarity('abc', 'xyz'), 0);
  // 默认 n=3 时 {"CCO"} 与 {"CCN"} 不相交，sum(min)/sum(max) 定义给出 0。
  assert.equal(tanimotoSimilarity('CCO', 'CCN'), 0);
  // n=2 时两串共享 bigram "CC"，相似度落在 (0,1)。
  const partial = tanimotoSimilarity('CCO', 'CCN', 2);
  assert.ok(partial > 0 && partial < 1, `shared bigram similarity must be in (0,1), got ${partial}`);
  // 删除式候选的 3-gram Tanimoto 高于单点替换候选。
  assert.ok(
    tanimotoSimilarity('c1ccccc1NCC', 'c1ccccc1N', 3) >
      tanimotoSimilarity('c1ccccc1NCC', 'c1cXccc1NCC', 3),
  );
});

test('retrieveBest picks highest similarity passing feedback', () => {
  const candidates = ['CCN', 'CCC', 'CCO'];
  const result = retrieveBest({
    xIn: 'CCN',
    xCurrent: 'CCN',
    candidates,
    similarityFn: (a, b) => tanimotoSimilarity(a, b, 2),
    feedbackFn: (xIn, cand) => cand !== 'CCC',
    task: 'more soluble',
  });
  assert.ok(result);
  assert.equal(result.candidate, 'CCO');
  assert.ok(result.similarity > 0);
});

test('retrieveBest returns null when feedback rejects all', () => {
  const result = retrieveBest({
    xIn: 'CCN',
    xCurrent: 'CCN',
    candidates: ['CCC', 'CCCl'],
    similarityFn: (a, b) => tanimotoSimilarity(a, b, 2),
    feedbackFn: () => false,
  });
  assert.equal(result, null);
});

test('retrieveBest applies feedback before similarity', () => {
  // 相似度偏好 CCO（0.95），但 D 只放行 CCCl（0.20）：D 必须先过滤并决定 x_R。
  const result = retrieveBest({
    xIn: 'CCN',
    xCurrent: 'CCN',
    candidates: ['CCO', 'CCCl'],
    similarityFn: (a, b) => (b === 'CCO' ? 0.95 : 0.2),
    feedbackFn: (xIn, cand) => cand === 'CCCl',
    task: 'more soluble',
  });
  assert.ok(result);
  assert.equal(result.candidate, 'CCCl');
  assert.equal(result.similarity, 0.2);
});

test('retrieveBest never returns the rejected current candidate', () => {
  const result = retrieveBest({
    xIn: 'CCN',
    xCurrent: 'CCN',
    candidates: ['CCN', 'CCCl'],
    similarityFn: (a, b) => levenshteinSimilarity(a, b),
    feedbackFn: () => true,
    task: 'more soluble',
  });
  assert.ok(result);
  assert.equal(result.candidate, 'CCCl');
  assert.notEqual(result.candidate, 'CCN');
});

test('retrieveBest rejects invalid arguments', () => {
  assert.throws(
    () => retrieveBest({ xIn: '', xCurrent: 'a', candidates: [], similarityFn: () => 1, feedbackFn: () => true }),
    TypeError,
  );
  assert.throws(
    () => retrieveBest({ xIn: 'a', xCurrent: 'a', candidates: 'x', similarityFn: () => 1, feedbackFn: () => true }),
    TypeError,
  );
});

test('renderMemoryContext empty and populated', () => {
  assert.equal(renderMemoryContext({ rounds: [] }), '');
  const text = renderMemoryContext({
    rounds: [{ round: 1, xCurrent: 'CCN', xRetrieved: 'CCO', similarity: 0.5 }],
    maxRounds: 2,
  });
  assert.ok(text.includes('CCN'));
  assert.ok(text.includes('CCO'));
  assert.ok(text.includes('0.500'));
});

test('renderMemoryContext respects maxRounds', () => {
  const rounds = [
    { round: 1, xCurrent: 'A', xRetrieved: 'B', similarity: 0.1 },
    { round: 2, xCurrent: 'C', xRetrieved: 'D', similarity: 0.2 },
    { round: 3, xCurrent: 'E', xRetrieved: 'F', similarity: 0.3 },
  ];
  const text = renderMemoryContext({ rounds, maxRounds: 1 });
  assert.ok(text.includes('E'));
  assert.ok(!text.includes('Round 1'));
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

// ---------- runtimeCheck: real DSH Profile ----------
//
// 自检运行在“插件已安装并加载”的真实 Profile ctx 上：这里只能读取宿主注册的服务，
// 不能再次 apply 同一插件（重复注册会被 cordis 拒绝），也不能伪造 ctx。

const MEMORY_SERVICE = 'chatdrugRedfMemory';
const MEMORY_CONTEXT = 'chatdrugRedf:memory';
const POLICY_SECTION = 'chatdrugRedf:instructions';
const TASK = 'more soluble in water';

/** 上一轮被拒绝的输出 x_c（同时作为 x_in）。 */
const X_C = 'c1ccccc1NCC';
/** 删除式候选：n-gram Tanimoto 更高，归一化 Levenshtein 更低。 */
const X_R_MOL = 'c1ccccc1N';
/** 单点替换候选：归一化 Levenshtein 更高，n-gram Tanimoto 更低。 */
const X_R_SEQ = 'c1cXccc1NCC';
/** 不满足领域反馈谓词 D 的反例候选。 */
const X_DECOY = 'CCCCCCCC';

function findMemoryContext(assembly) {
  const contexts = assembly && Array.isArray(assembly.contexts) ? assembly.contexts : [];
  return contexts.find((c) => c && c.name === MEMORY_CONTEXT);
}

export async function runtimeCheck(ctx, assertFn) {
  const check = assertFn || assert;
  let service;
  try {
    service = ctx.reflect.get(MEMORY_SERVICE);
  } catch {
    service = undefined;
  }
  check.ok(
    service && typeof service === 'object',
    `真实 Profile 必须暴露已注册的 ${MEMORY_SERVICE} 服务（运行时不得再次 apply 本插件）`,
  );
  for (const method of [
    'setCandidates',
    'addCandidates',
    'candidateCount',
    'retrieve',
    'recordRound',
    'rounds',
    'clearRounds',
    'renderContext',
  ]) {
    check.equal(typeof service[method], 'function', `上下文记忆服务必须提供 ${method}()`);
  }
  check.ok(
    service.dataType === 'molecule' || service.dataType === 'sequence',
    `数据类型必须是 molecule 或 sequence，实际为 ${String(service.dataType)}`,
  );

  // ---- 外部记忆库：整体替换 / 追加 ----
  service.clearRounds();
  check.equal(service.setCandidates([X_C, X_R_MOL]), 2, 'setCandidates 必须替换外部记忆库');
  check.equal(service.candidateCount(), 2);
  check.equal(service.addCandidates([X_R_SEQ, X_DECOY]), 4, 'addCandidates 必须扩展外部记忆库');
  check.equal(service.candidateCount(), 4);

  // ---- 领域反馈 D 先过滤；x_c 不得被检索命中；全拒绝返回 null ----
  const feedbackCalls = [];
  const filtered = service.retrieve({
    xIn: X_C,
    xCurrent: X_C,
    task: TASK,
    feedbackFn: (xIn, cand, task) => {
      feedbackCalls.push([xIn, cand, task]);
      return cand === X_R_SEQ;
    },
  });
  check.ok(filtered, '存在满足 D 的候选时检索必须返回结果');
  check.equal(filtered.candidate, X_R_SEQ, 'D 只接受 X_R_SEQ 时必须返回它');
  check.notEqual(filtered.candidate, X_C, '被拒绝的当前候选自身不得作为检索结果');
  check.notEqual(filtered.candidate, X_DECOY, '不满足 D 的候选必须被过滤');
  const acceptedCall = feedbackCalls.find(([, cand]) => cand === X_R_SEQ);
  check.ok(acceptedCall, 'D 必须对候选逐个求值');
  check.equal(acceptedCall[0], X_C, 'D 的第一个参数必须是 x_in');
  check.equal(acceptedCall[2], TASK, 'D 必须收到本轮任务描述');

  check.equal(
    service.retrieve({ xIn: X_C, xCurrent: X_C, task: TASK, feedbackFn: () => false }),
    null,
    '没有候选满足 D 时必须返回 null，不能退回最高相似度候选',
  );

  // ---- 相似度由 dataType 配置的度量给出，排序结果必须来自真实服务状态 ----
  const accepted = service.retrieve({ xIn: X_C, xCurrent: X_C, task: TASK, feedbackFn: () => true });
  check.ok(accepted, 'D 通过多个候选时必须返回相似度最高的候选');
  check.notEqual(accepted.candidate, X_C, '即使 D 接受 x_c，检索也不得返回 x_c 自身');
  check.ok(
    typeof accepted.similarity === 'number' && accepted.similarity > 0 && accepted.similarity <= 1,
    `相似度必须是 (0,1] 内的数值，实际为 ${String(accepted.similarity)}`,
  );

  // ---- 短期对话记忆 + 函数式 prompt 上下文 ----
  service.clearRounds();
  check.equal(service.rounds().length, 0, 'clearRounds 必须清空短期记忆');
  const emptyAssembly = await ctx.systemPrompt.assemble({});
  const emptyMemory = findMemoryContext(emptyAssembly);
  check.ok(
    !emptyMemory || String(emptyMemory.text).trim() === '',
    '未记录轮次时不得注入陈旧记忆',
  );

  service.recordRound({ xCurrent: X_C, xRetrieved: X_R_SEQ, similarity: 0.9 });
  const rounds1 = service.rounds();
  check.equal(rounds1.length, 1, '每轮必须保存一条 (x_c, x_R) 记录');
  check.equal(rounds1[0].xCurrent, X_C);
  check.equal(rounds1[0].xRetrieved, X_R_SEQ);

  const assembled1 = await ctx.systemPrompt.assemble({});
  const memory1 = findMemoryContext(assembled1);
  check.ok(memory1, '记录轮次后必须注册真实 prompt 上下文条目');
  const text1 = String(memory1.text);
  check.ok(text1.includes(X_C), '注入上下文必须包含上一轮被拒绝的 x_c');
  check.ok(text1.includes(X_R_SEQ), '注入上下文必须包含检索到的 x_R');
  check.ok(!text1.includes(X_DECOY), '不满足 D 的候选不得进入注入上下文');
  const sections = assembled1 && Array.isArray(assembled1.sections) ? assembled1.sections : [];
  check.ok(
    sections.some((s) => s && s.name === POLICY_SECTION && String(s.text).trim().length > 0),
    '必须存在非空的插件策略 section',
  );

  // 第二轮追加后 assemble 文本立即变化（函数式动态文本，而非静态快照）。
  service.recordRound({ xCurrent: X_C, xRetrieved: X_R_MOL, similarity: 0.8 });
  check.equal(service.rounds().length, 2, '第二轮必须追加而不是替换');
  const assembled2 = await ctx.systemPrompt.assemble({});
  const memory2 = findMemoryContext(assembled2);
  check.ok(memory2, '第二轮后记忆上下文条目仍必须存在');
  const text2 = String(memory2.text);
  check.notEqual(text2, text1, '记录新轮次后 assemble 结果必须立即变化');
  check.ok(text2.includes(X_R_MOL), '最新一轮的 x_R 必须出现在注入上下文中');
  check.ok(
    service.renderContext().includes(X_R_MOL),
    '服务自身渲染必须与注入 prompt 的上下文同源',
  );

  service.clearRounds();
  const assembled3 = await ctx.systemPrompt.assemble({});
  const memory3 = findMemoryContext(assembled3);
  check.ok(
    !memory3 || String(memory3.text).trim() === '',
    '清空轮次后不得继续注入旧的 (x_c, x_R) 对',
  );

  // ---- 契约校验 ----
  check.throws(() => service.setCandidates('not-an-array'), TypeError);
  check.throws(() => service.recordRound({ xCurrent: '', xRetrieved: X_R_SEQ, similarity: 0.5 }), TypeError);

  // 复位状态，避免影响后续独立检查阶段。
  service.clearRounds();
  service.setCandidates([]);
  check.equal(service.candidateCount(), 0);
}