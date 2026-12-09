// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  levenshtein,
  similarity,
  normalizeQuestion,
  selectTopK,
  buildKnowledgePrompt,
  buildFewShotBlock,
  MemoryStore,
  QuestionTracker,
  directQuestion,
  userMessageText,
  DEFAULT_METADATA,
  apply,
  name,
  inject,
} from './index.mjs';

const PREFIX = 'ehragent-context-memory';
const SERVICE = `${PREFIX}:memory`;

// ---------- 单元测试 ----------
test('levenshtein: identical strings', () => {
  assert.equal(levenshtein('abc', 'abc'), 0);
});

test('levenshtein: empty vs non-empty', () => {
  assert.equal(levenshtein('', 'abc'), 3);
  assert.equal(levenshtein('abc', ''), 3);
  assert.equal(levenshtein('', ''), 0);
});

test('levenshtein: classic kitten/sitting', () => {
  assert.equal(levenshtein('kitten', 'sitting'), 3);
});

test('levenshtein: rejects non-string', () => {
  assert.throws(() => levenshtein(1, 'a'), TypeError);
  assert.throws(() => levenshtein('a', null), TypeError);
});

test('similarity: negative distance ordering', () => {
  assert.equal(similarity('abc', 'abc'), 0);
  assert.ok(Object.is(similarity('abc', 'abc'), 0), 'identical questions must yield +0, not -0');
  assert.ok(similarity('abc', 'abd') > similarity('abc', 'xyz'));
});

test('normalizeQuestion: lowercases and collapses whitespace', () => {
  assert.equal(normalizeQuestion('  Count   Patients  '), 'count patients');
  assert.throws(() => normalizeQuestion(42), TypeError);
});

test('selectTopK: picks most similar and respects k', () => {
  const entries = [
    { question: 'count patients with aspirin', code: 'a' },
    { question: 'count patients with insulin', code: 'b' },
    { question: 'list all admissions', code: 'c' },
  ];
  const picked = selectTopK('count patients with aspirin', entries, 2);
  assert.equal(picked.length, 2);
  assert.equal(picked[0].code, 'a');
});

test('selectTopK: k=0 returns empty and k above size returns all', () => {
  const entries = [{ question: 'x', code: 'y' }];
  assert.deepEqual(selectTopK('x', entries, 0), []);
  assert.equal(selectTopK('x', entries, 9).length, 1);
});

test('selectTopK: rejects invalid inputs', () => {
  assert.throws(() => selectTopK(1, [], 1), TypeError);
  assert.throws(() => selectTopK('q', 'not-array', 1), TypeError);
  assert.throws(() => selectTopK('q', [], -1), TypeError);
  assert.throws(() => selectTopK('q', [{ code: 'x' }], 1), TypeError);
});

test('buildKnowledgePrompt: includes metadata and question', () => {
  const out = buildKnowledgePrompt({ metadata: 'META', question: 'Q1' });
  assert.ok(out.includes('META'));
  assert.ok(out.includes('Question: Q1'));
  assert.ok(out.endsWith('Knowledge:'));
});

test('buildKnowledgePrompt: includes column descriptions when provided', () => {
  const out = buildKnowledgePrompt({ metadata: 'M', question: 'Q', columnDescriptions: ['c1', 'c2'] });
  assert.ok(out.includes('c1'));
  assert.ok(out.includes('c2'));
});

test('buildKnowledgePrompt: rejects missing metadata or question', () => {
  assert.throws(() => buildKnowledgePrompt({ question: 'Q' }), TypeError);
  assert.throws(() => buildKnowledgePrompt({ metadata: 'M' }), TypeError);
});

test('buildFewShotBlock: empty array yields empty string', () => {
  assert.equal(buildFewShotBlock([]), '');
});

test('buildFewShotBlock: renders question/knowledge/solution', () => {
  const out = buildFewShotBlock([{ question: 'Q', knowledge: 'K', code: 'C' }]);
  assert.ok(out.includes('Question: Q'));
  assert.ok(out.includes('Knowledge:'));
  assert.ok(out.includes('K'));
  assert.ok(out.includes('Solution: C'));
});

test('DEFAULT_METADATA: carries MIMIC-III table/column semantics', () => {
  for (const token of ['SUBJECT_ID', 'HADM_ID', 'ICUSTAY_ID', 'chartevents', 'labevents', 'prescriptions', 'admissions', 'procedures_icd', 'd_icd_diagnoses']) {
    assert.ok(DEFAULT_METADATA.includes(token), `default metadata must describe ${token}`);
  }
});

test('MemoryStore: add/size/retrieve/clear', () => {
  const store = new MemoryStore({ maxEntries: 2 });
  store.add({ question: 'q1', code: 'c1' });
  store.add({ question: 'q2', code: 'c2' });
  assert.equal(store.size(), 2);
  store.add({ question: 'q3', code: 'c3' });
  assert.equal(store.size(), 2);
  assert.equal(store.snapshot()[0].question, 'q2');
  store.clear();
  assert.equal(store.size(), 0);
});

test('MemoryStore: rejects invalid entries', () => {
  const store = new MemoryStore();
  assert.throws(() => store.add({ code: 'c' }), TypeError);
  assert.throws(() => store.add({ question: 'q' }), TypeError);
  assert.throws(() => new MemoryStore({ maxEntries: 0 }), TypeError);
});

test('MemoryStore: remove out of range throws', () => {
  const store = new MemoryStore();
  assert.throws(() => store.remove(0), RangeError);
});

test('QuestionTracker: tracks claimed user input per agent', () => {
  const tracker = new QuestionTracker();
  const agent = { id: 'session-a' };
  const other = { id: 'session-b' };
  assert.equal(tracker.current({ agent }), '');
  tracker.claim(agent, { content: [{ type: 'text', text: 'count patients with aspirin' }], source: { kind: 'user' } });
  assert.equal(tracker.current({ agent }), 'count patients with aspirin');
  assert.equal(tracker.current({ agent: other }), '');
  // 注入的上下文消息不是用户问题，不能覆盖当前问题
  tracker.claim(agent, { content: [{ type: 'text', text: 'context snapshot' }], source: { kind: 'context' } });
  assert.equal(tracker.current({ agent }), 'count patients with aspirin');
  tracker.forget(agent);
  assert.equal(tracker.current({ agent }), '');
});

test('directQuestion: reads explicit assembly fields only', () => {
  assert.equal(directQuestion({ question: ' Q ' }), ' Q ');
  assert.equal(directQuestion({ variables: { question: 'V' } }), 'V');
  assert.equal(directQuestion({}), '');
  assert.equal(userMessageText({ content: [{ type: 'text', text: 'a' }, { type: 'tool-call' }] }), 'a');
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

// 装配层纯逻辑：用最小宿主桩验证 section 注册与服务语义，不替代真实 Profile 检查
test('apply: registers prefixed sections and keeps case data out of an empty assembly', async () => {
  const sections = [];
  const provided = new Map();
  const fake = {
    systemPrompt: { section: (s) => { sections.push(s); return () => {}; } },
    provide: (key, value) => provided.set(key, value),
  };
  const service = apply(fake, {});
  assert.equal(provided.get(SERVICE), service);
  assert.deepEqual(sections.map((s) => s.name), [`${PREFIX}:medical-knowledge`, `${PREFIX}:long-term-memory`]);
  service.add({ question: 'count patients with aspirin', knowledge: 'k', code: 'answer = 1' });
  const text = (assembleContext) => sections.map((s) => s.text(assembleContext)).join('\n');
  assert.deepEqual(sections.map((s) => s.text({})), ['', ''], 'no current question must not inject memory cases');
  const withQuestion = text({ question: 'count patients with aspirin' });
  assert.ok(withQuestion.includes('Question: count patients with aspirin'));
  assert.ok(withQuestion.includes('answer = 1'));
  service.setMetadata('HOST-METADATA');
  assert.ok(text({ question: 'q' }).includes('HOST-METADATA'));
  assert.throws(() => service.setMetadata(''), TypeError);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
export async function runtimeCheck(ctx, assert, { entryId } = {}) {
  assert.ok(ctx && typeof ctx === 'object');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function');
  assert.ok(typeof ctx.systemPrompt.assemble === 'function');

  // 通过真实宿主服务写入记忆（插件已 apply 并 provide 服务）
  const service = ctx.get ? ctx.get(SERVICE) : undefined;
  assert.ok(service, 'memory service must be provided by plugin');
  for (const method of ['add', 'remove', 'clear', 'size', 'snapshot', 'retrieve']) {
    assert.equal(typeof service[method], 'function', `memory service must expose ${method}()`);
  }

  const pick = (assembly, suffix) => {
    const entries = [...(Array.isArray(assembly.sections) ? assembly.sections : []), ...(Array.isArray(assembly.contexts) ? assembly.contexts : [])];
    return entries.find((entry) => typeof entry.name === 'string' && entry.name === `${PREFIX}:${suffix}`);
  };

  service.clear();

  // 空记忆 + 显式问题：医学知识段必须带上当前问题与内置 MIMIC-III 元数据
  const question = 'count patients with aspirin';
  const knowledgeOnly = await ctx.systemPrompt.assemble({ question });
  const knowledge = pick(knowledgeOnly, 'medical-knowledge');
  assert.ok(knowledge, 'medical-knowledge section must be registered');
  assert.equal(typeof knowledge.text, 'string');
  assert.ok(knowledge.text.includes(`Question: ${question}`), 'medical-knowledge must carry the current question');
  assert.ok(knowledge.text.includes('Knowledge:'), 'medical-knowledge must close with the Knowledge: marker');
  const tokens = ['SUBJECT_ID', 'HADM_ID', 'ICUSTAY_ID', 'chartevents', 'labevents', 'prescriptions', 'admissions', 'procedures_icd', 'd_icd_diagnoses'];
  assert.ok(tokens.filter((token) => knowledge.text.includes(token)).length >= 2, 'medical-knowledge must carry EHR (MIMIC-III) metadata by default');

  // 空记忆时，长期记忆段不产生内容
  assert.ok(!pick(knowledgeOnly, 'long-term-memory') || pick(knowledgeOnly, 'long-term-memory').text === '', 'empty memory must not inject few-shot text');

  // 无当前问题的装配（真实回合之外的对照）：不得把记忆库整体倒进提示
  service.add({ question, knowledge: 'aspirin is a drug in prescriptions', code: 'answer = 1' });
  const noQuestion = await ctx.systemPrompt.assemble({});
  const prefixed = [...(Array.isArray(noQuestion.sections) ? noQuestion.sections : []), ...(Array.isArray(noQuestion.contexts) ? noQuestion.contexts : [])]
    .filter((entry) => typeof entry.name === 'string' && entry.name.startsWith(PREFIX));
  assert.ok(prefixed.length >= 2, 'both prefixed prompt entries must be registered');
  assert.equal(new Set(prefixed.map((entry) => entry.name)).size, prefixed.length, 'prompt entry names must be unique');
  for (const entry of prefixed) assert.equal(typeof entry.text, 'string');
  assert.ok(!prefixed.map((entry) => entry.text).join('\n').includes('answer = 1'), 'no current question must not leak memory cases');

  // 写入一条成功案例后，组装结果必须实时出现该内容
  const withCase = await ctx.systemPrompt.assemble({ question });
  const ltm = pick(withCase, 'long-term-memory');
  assert.ok(ltm, 'long-term-memory section must exist after memory write');
  assert.equal(typeof ltm.text, 'string');
  assert.ok(ltm.text.includes('Solution: answer = 1'), 'assembled prompt must contain stored code');

  // 宿主注入元数据后，知识段必须跟随注入内容
  if (typeof service.setMetadata === 'function') {
    service.setMetadata('HOST-INJECTED-METADATA: SUBJECT_ID identifies a patient.');
    const injected = pick(await ctx.systemPrompt.assemble({ question }), 'medical-knowledge');
    assert.ok(injected.text.includes('HOST-INJECTED-METADATA'), 'host-injected metadata must reach the model-visible prompt');
    service.setMetadata(DEFAULT_METADATA);
  }

  // 清空后再次组装，内容消失
  service.clear();
  const cleared = await ctx.systemPrompt.assemble({ question });
  const ltmCleared = pick(cleared, 'long-term-memory');
  assert.ok(!ltmCleared || ltmCleared.text === '', 'cleared memory must not inject few-shot text');

  // 非法输入路径：服务拒绝空问题
  assert.throws(() => service.add({ question: '', code: 'x' }), TypeError);
}