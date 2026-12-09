// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createStateMemory,
  buildUserProxyPrompt,
  mergeSourceAnswers,
  apply,
} from './index.mjs';

const PREFIX = 'crisprGptStateMemory';
const SERVICE_METHODS = [
  'setCurrentState',
  'getCurrentState',
  'enqueueTask',
  'dequeueTask',
  'completeTask',
  'getQueue',
  'recordStateOutput',
  'addMemory',
  'getMemory',
  'getHistory',
  'summarize',
  'buildUserProxyPrompt',
  'mergeSourceAnswers',
];

test('exports name and inject', () => {
  assert.equal(name, 'crispr-gpt-state-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('state memory tracks current state and queue', () => {
  const m = createStateMemory();
  assert.equal(m.getCurrentState(), null);
  m.setCurrentState('knockout.StateStep1');
  assert.equal(m.getCurrentState(), 'knockout.StateStep1');
  const t = m.enqueueTask('Cas selection');
  assert.equal(t.name, 'Cas selection');
  assert.equal(m.getQueue().length, 1);
  const d = m.dequeueTask();
  assert.equal(d.name, 'Cas selection');
  assert.equal(m.getQueue().length, 0);
  assert.equal(m.dequeueTask(), null);
});

test('completeTask marks done and rejects unknown id', () => {
  const m = createStateMemory();
  const t = m.enqueueTask('sgRNA design');
  assert.equal(m.completeTask(t.id), true);
  assert.equal(m.getQueue()[0].done, true);
  assert.equal(m.completeTask('missing-id'), false);
});

test('recordStateOutput requires status and stores fields', () => {
  const m = createStateMemory();
  m.setCurrentState('s1');
  const out = m.recordStateOutput({ status: 'ok', reasoning: 'r', response: 'resp' });
  assert.deepEqual(out, { status: 'ok', reasoning: 'r', response: 'resp' });
  assert.throws(() => m.recordStateOutput({ reasoning: 'x' }), TypeError);
  assert.throws(() => m.recordStateOutput(null), TypeError);
  assert.throws(() => m.recordStateOutput({ status: 'ok', reasoning: 5 }), TypeError);
});

test('history is bounded by maxHistory', () => {
  const m = createStateMemory({ maxHistory: 3 });
  for (let i = 0; i < 10; i++) m.setCurrentState('s' + i);
  assert.equal(m.getHistory().length, 3);
  assert.equal(m.getHistory()[2].state, 's9');
});

test('queue capacity enforced', () => {
  const m = createStateMemory({ maxQueue: 2 });
  m.enqueueTask('a');
  m.enqueueTask('b');
  assert.throws(() => m.enqueueTask('c'), RangeError);
});

test('memory entries accumulate with source', () => {
  const m = createStateMemory();
  m.addMemory('answer from llama', 'CRISPR-Llama');
  m.addMemory('answer from rag', 'RAG');
  const mem = m.getMemory();
  assert.equal(mem.length, 2);
  assert.equal(mem[0].source, 'CRISPR-Llama');
  assert.throws(() => m.addMemory(''), TypeError);
});

test('summarize reflects state', () => {
  const m = createStateMemory();
  m.setCurrentState('s');
  m.enqueueTask('a');
  const t = m.enqueueTask('b');
  m.completeTask(t.id);
  m.recordStateOutput({ status: 'done' });
  const s = m.summarize();
  assert.equal(s.currentState, 's');
  assert.deepEqual(s.pendingTasks, ['a']);
  assert.deepEqual(s.completedTasks, ['b']);
  assert.equal(s.lastStatus, 'done');
});

test('buildUserProxyPrompt merges four sources', () => {
  const text = buildUserProxyPrompt({
    stateInstruction: 'select Cas enzyme',
    userRequest: 'knockout TGFBR1',
    sessionHistory: ['turn1', 'turn2'],
    toolResults: ['web search ok'],
  });
  assert.match(text, /select Cas enzyme/);
  assert.match(text, /knockout TGFBR1/);
  assert.match(text, /- turn1/);
  assert.match(text, /- web search ok/);
  assert.throws(() => buildUserProxyPrompt(null), TypeError);
});

test('buildUserProxyPrompt handles empty inputs', () => {
  const text = buildUserProxyPrompt({});
  assert.match(text, /\(none\)/);
  assert.match(text, /\(empty\)/);
});

test('mergeSourceAnswers requires at least one source', () => {
  assert.throws(() => mergeSourceAnswers([]), RangeError);
  assert.throws(() => mergeSourceAnswers('x'), TypeError);
  assert.throws(() => mergeSourceAnswers([{ name: 'a' }]), TypeError);
  const out = mergeSourceAnswers([
    { name: 'CRISPR-Llama', answer: 'A' },
    { name: 'RAG', answer: 'B' },
  ]);
  assert.match(out, /Synthesized from 2 source\(s\)/);
  assert.match(out, /\[CRISPR-Llama\] A/);
  assert.match(out, /\[RAG\] B/);
});

test('apply registers prefixed prompt sections and service', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    provide: (n, s) => { provided[n] = s; },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, {});
  assert.ok(provided[PREFIX]);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, PREFIX + '.state');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, PREFIX + '.memory');
  svc.setCurrentState('knockout.StateStep2');
  svc.addMemory('rag answer', 'RAG');
  const stateText = sections[0].text();
  assert.match(stateText, /knockout\.StateStep2/);
  const memText = contexts[0].text();
  assert.match(memText, /rag answer/);
});

test('apply is idempotent per ctx: no duplicate provide/section/context', () => {
  const sections = [];
  const contexts = [];
  const provided = [];
  const fakeCtx = {
    provide: (n, s) => { provided.push([n, s]); },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
  };
  const first = apply(fakeCtx, {});
  first.setCurrentState('knockout.StateStep2');
  const second = apply(fakeCtx, {});
  assert.equal(provided.length, 1);
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.equal(typeof second.setCurrentState, 'function');
  // 复用同一个状态容器：第二次拿到的是同一个宿主可见服务。
  assert.equal(second.getCurrentState(), 'knockout.StateStep2');
  second.addMemory('shared memory', 'RAG');
  assert.equal(first.getMemory().length, 1);
});

/**
 * 真实宿主自检（不创建假 ctx，不重复 apply 已加载插件）。
 * 只读取 Profile 中已安装的服务实例，并通过真实 systemPrompt.assemble 验证注入。
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx is required');
  assert.ok(
    ctx.reflect && typeof ctx.reflect.get === 'function',
    '真实 cordis 反射层 ctx.reflect.get 不可用',
  );
  assert.ok(
    ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function',
    '真实 systemPrompt.assemble 不可用',
  );

  const svc = ctx.reflect.get(PREFIX);
  assert.ok(svc && typeof svc === 'object', '宿主未注册 ' + PREFIX + ' 服务');
  for (const method of SERVICE_METHODS) {
    assert.equal(typeof svc[method], 'function', '服务缺少声明的入口：' + method);
  }

  const ownSections = (assembly) =>
    (Array.isArray(assembly && assembly.sections) ? assembly.sections : [])
      .filter((s) => s && typeof s.name === 'string' && s.name.startsWith(PREFIX));
  const ownContexts = (assembly) =>
    (Array.isArray(assembly && assembly.contexts) ? assembly.contexts : [])
      .filter((c) => c && typeof c.name === 'string' && c.name.startsWith(PREFIX));
  const textOf = (entries) =>
    entries.map((e) => (typeof e.text === 'string' ? e.text : '')).join('\n');

  const baseline = await ctx.systemPrompt.assemble({});
  assert.equal(ownSections(baseline).length, 1, '状态摘要 section 必须恰好注册一次（实际 ' + ownSections(baseline).length + '）');
  assert.equal(ownContexts(baseline).length, 1, '记忆摘要 context 必须恰好注册一次（实际 ' + ownContexts(baseline).length + '）');

  const tag = 'self' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const state = 'knockout.StateStep3.' + tag;
  const status = 'awaiting_user.' + tag;
  const task = 'sgRNA design ' + tag;
  const note = 'CRISPR-Llama suggests exon 3-4 ' + tag;
  const memoryBefore = svc.getMemory().length;

  // 再次 apply 必须复用已安装实例，而不是重新 provide（重复注册会被 cordis 拒绝）。
  const again = apply(ctx, {});
  again.setCurrentState(state);
  assert.equal(svc.getCurrentState(), state, '再次 apply 必须复用宿主已注册的服务实例');
  const afterReapply = await ctx.systemPrompt.assemble({});
  assert.equal(ownSections(afterReapply).length, 1, '重复 apply 不能注册第二个状态 section');
  assert.equal(ownContexts(afterReapply).length, 1, '重复 apply 不能注册第二个记忆 context');

  svc.enqueueTask(task);
  svc.recordStateOutput({ status, reasoning: 'need target exon', response: 'which exon?' });
  svc.addMemory(note, 'CRISPR-Llama');

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = ownSections(assembled);
  const contexts = ownContexts(assembled);
  assert.equal(sections.length, 1, '真实 assemble 里状态 section 必须唯一');
  assert.equal(contexts.length, 1, '真实 assemble 里记忆 context 必须唯一');
  const sectionText = textOf(sections);
  const contextText = textOf(contexts);

  assert.ok(sectionText.includes(state), '当前状态必须进入真实系统提示');
  assert.ok(sectionText.includes(task), '待办任务必须进入真实系统提示');
  assert.ok(sectionText.includes(status), '最近结构化输出状态必须进入真实系统提示');
  assert.ok(contextText.includes(note), '记忆正文必须进入真实 prompt context');
  assert.ok(contextText.includes('CRISPR-Llama'), '记忆摘要必须保留来源标签');

  const summary = svc.summarize();
  assert.equal(summary.currentState, state, '摘要必须反映刚写入的当前状态');
  assert.equal(summary.lastStatus, status, '摘要必须反映最近一次结构化输出状态');
  assert.equal(summary.memoryCount, memoryBefore + 1, '记忆计数必须按真实写入递增');

  const historyText = JSON.stringify(svc.getHistory());
  assert.ok(historyText.includes(state), '执行历史缺少当前状态');
  assert.ok(historyText.includes(status), '执行历史缺少结构化输出 status');
  assert.ok(historyText.includes(task), '执行历史缺少任务入队记录');

  assert.throws(() => svc.recordStateOutput({ reasoning: 'no status' }), TypeError);
  assert.throws(() => svc.recordStateOutput({ status: '' }), TypeError);
  assert.throws(() => svc.recordStateOutput(null), TypeError);
  assert.throws(() => svc.setCurrentState(''), TypeError);
  assert.throws(() => svc.enqueueTask(''), TypeError);
  assert.throws(() => svc.addMemory(''), TypeError);

  const proxy = svc.buildUserProxyPrompt({
    stateInstruction: 'current state: ' + state,
    userRequest: 'design sgRNA for TGFBR1',
    sessionHistory: ['user asked about exon 3'],
    toolResults: ['CRISPRitz returned 2 sites'],
  });
  assert.ok(proxy.includes(state), 'User-proxy 提示未合并状态指令');
  assert.ok(proxy.includes('design sgRNA for TGFBR1'), 'User-proxy 提示未合并用户请求');
  assert.ok(proxy.includes('user asked about exon 3'), 'User-proxy 提示未合并会话历史');
  assert.ok(proxy.includes('CRISPRitz returned 2 sites'), 'User-proxy 提示未合并工具结果');

  const merged = svc.mergeSourceAnswers([
    { name: 'CRISPR-Llama', answer: note },
    { name: 'RAG', answer: 'RNP delivery preferred' },
  ]);
  assert.ok(merged.indexOf('CRISPR-Llama') < merged.indexOf('RAG'), '多源汇总必须保持来源顺序');
  assert.throws(() => svc.mergeSourceAnswers([]), RangeError);
}