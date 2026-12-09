// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryState,
  setPatientContext,
  setModalities,
  setTasks,
  appendInteraction,
  renderContext,
  resolveAssemblySession,
  apply,
} from './index.mjs';

test('createMemoryState defaults', () => {
  const s = createMemoryState();
  assert.equal(s.maxHistory, 20);
  assert.deepEqual(s.history, []);
  assert.deepEqual(s.modalities, []);
  assert.deepEqual(s.tasks, []);
  assert.equal(s.patientContext, '');
});

test('createMemoryState rejects negative maxHistory', () => {
  assert.throws(() => createMemoryState({ maxHistory: -1 }), RangeError);
  assert.throws(() => createMemoryState({ maxHistory: 1.5 }), RangeError);
});

test('setPatientContext trims and rejects non-string', () => {
  const s = createMemoryState();
  setPatientContext(s, '  75y female  ');
  assert.equal(s.patientContext, '75y female');
  assert.throws(() => setPatientContext(s, 42), TypeError);
});

test('setModalities dedupes and preserves order', () => {
  const s = createMemoryState();
  setModalities(s, ['ECHO', 'ECG', 'ECHO']);
  assert.deepEqual(s.modalities, ['ECHO', 'ECG']);
  assert.throws(() => setModalities(s, ['']), TypeError);
  assert.throws(() => setModalities(s, 'ECHO'), TypeError);
});

test('setTasks dedupes and rejects empty', () => {
  const s = createMemoryState();
  setTasks(s, ['risk', 'etiology', 'risk']);
  assert.deepEqual(s.tasks, ['risk', 'etiology']);
  assert.throws(() => setTasks(s, [null]), TypeError);
});

test('appendInteraction keeps most recent m entries', () => {
  const s = createMemoryState({ maxHistory: 2 });
  appendInteraction(s, { agent: 'orchestrator', message: 'a' });
  appendInteraction(s, { agent: 'echo', message: 'b' });
  appendInteraction(s, { agent: 'ecg', message: 'c' });
  assert.equal(s.history.length, 2);
  assert.deepEqual(s.history.map((h) => h.message), ['b', 'c']);
  assert.deepEqual(s.history.map((h) => h.timestamp), [1, 2]);
});

test('appendInteraction with maxHistory 0 drops everything', () => {
  const s = createMemoryState({ maxHistory: 0 });
  appendInteraction(s, { agent: 'x', message: 'y' });
  assert.equal(s.history.length, 0);
});

test('appendInteraction rejects invalid entries', () => {
  const s = createMemoryState();
  assert.throws(() => appendInteraction(s, null), TypeError);
  assert.throws(() => appendInteraction(s, { agent: '', message: 'm' }), TypeError);
  assert.throws(() => appendInteraction(s, { agent: 'a', message: '' }), TypeError);
  assert.throws(() => appendInteraction(s, { agent: 'a', message: 'm', timestamp: 'x' }), TypeError);
});

test('appendInteraction honors explicit timestamp', () => {
  const s = createMemoryState();
  const rec = appendInteraction(s, { agent: 'a', message: 'm', timestamp: 1234 });
  assert.equal(rec.timestamp, 1234);
});

test('renderContext includes all four sections', () => {
  const s = createMemoryState({ maxHistory: 5 });
  setPatientContext(s, '75y female');
  setModalities(s, ['ECHO', 'ECG']);
  setTasks(s, ['risk']);
  appendInteraction(s, { agent: 'orchestrator', message: 'dispatch' });
  const text = renderContext(s);
  assert.match(text, /V\(C\) Patient clinical information:/);
  assert.match(text, /75y female/);
  assert.match(text, /L\(C\) Modality registry:/);
  assert.match(text, /ECHO, ECG/);
  assert.match(text, /D\(C\) Clinical decision tasks:/);
  assert.match(text, /1\. risk/);
  assert.match(text, /H\(C\) Interaction history/);
  assert.match(text, /\[t=0\] orchestrator: dispatch/);
});

test('renderContext placeholders when empty', () => {
  const s = createMemoryState();
  const text = renderContext(s);
  assert.match(text, /\(not provided\)/);
  assert.match(text, /\(none registered\)/);
  assert.match(text, /\(no active tasks\)/);
  assert.match(text, /\(no interactions recorded\)/);
});

test('resolveAssemblySession reads the real agent-bearing assembly shape', () => {
  const session = { id: 's-real' };
  // 真实宿主形状：assembleContextFor(agent, signal) => {agent, scope: agent}
  const agent = { session };
  assert.equal(resolveAssemblySession({ agent, scope: agent }), session);
  // scope 就是 agent（作用域载体），只能经受控的 .session 读取
  assert.equal(resolveAssemblySession({ scope: agent }), session);
  // 无 Agent 的诊断组装：没有会话可渲染
  assert.equal(resolveAssemblySession({}), null);
  assert.equal(resolveAssemblySession(undefined), null);
  // 组装上下文本身没有 session 字段；把组装对象当会话是旧缺陷，不得复活
  assert.equal(resolveAssemblySession({ session }), null);
  assert.equal(resolveAssemblySession({ session, agent: {} }), null);
});

test('apply registers service and dynamic context keyed on the agent session', () => {
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    provide(n, v) { provided[n] = v; },
    systemPrompt: {
      context(spec) { contexts.push(spec); },
    },
  };
  const svc = apply(fakeCtx, { maxHistory: 3 });
  assert.ok(provided.hetmedSharedMemoryService);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'hetmedSharedMemory.context');

  const sessionA = { id: 's1' };
  const sessionB = { id: 's2' };
  svc.setPatientContext(sessionA, 'patient-A-75y');
  svc.appendInteraction(sessionA, { agent: 'a', message: 'm' });

  // 真实组装：Agent 携带会话
  const textA = contexts[0].text({ agent: { session: sessionA }, scope: { session: sessionA } });
  assert.match(textA, /patient-A-75y/);
  assert.match(textA, /\[t=0\] a: m/);

  // 另一个会话不继承 A 的记忆
  svc.setPatientContext(sessionB, 'patient-B-61y');
  const textB = contexts[0].text({ agent: { session: sessionB }, scope: { session: sessionB } });
  assert.match(textB, /patient-B-61y/);
  assert.doesNotMatch(textB, /patient-A-75y/);

  // 更新后立即可见
  svc.appendInteraction(sessionA, { agent: 'echo', message: 'LV diastolic dysfunction' });
  const updated = contexts[0].text({ agent: { session: sessionA } });
  assert.match(updated, /\[t=1\] echo: LV diastolic dysfunction/);

  // 无 Agent 的全局组装不得渲染会话记忆（也不得回退到默认存储）
  assert.equal(contexts[0].text({}), '');
  assert.equal(contexts[0].text({ session: sessionA }), '');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'real systemPrompt service required');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'real DSH session store required');
  const cwd = process.cwd();

  const svc = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('hetmedSharedMemoryService')
    : ctx.hetmedSharedMemoryService;
  assert.ok(svc, 'hetmedSharedMemoryService must be provided');
  for (const method of ['getState', 'setPatientContext', 'setModalities', 'setTasks', 'appendInteraction', 'render']) {
    assert.equal(typeof svc[method], 'function', 'hetmedSharedMemoryService.' + method + ' must be callable');
  }

  const sessionA = ctx.sessions.create(undefined, { meta: { cwd } });
  const sessionB = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.notEqual(sessionA.id, sessionB.id, 'two real sessions must be distinct');

  svc.setPatientContext(sessionA, 'runtime-check patient 75y female');
  svc.setModalities(sessionA, ['ECHO', 'ECG']);
  svc.setTasks(sessionA, ['risk stratification']);
  svc.appendInteraction(sessionA, { agent: 'orchestrator', message: 'dispatch to specialists' });
  svc.setPatientContext(sessionB, 'runtime-check other patient');

  const textA = svc.render(sessionA);
  assert.match(textA, /runtime-check patient 75y female/);
  assert.match(textA, /ECHO, ECG/);
  assert.match(textA, /1\. risk stratification/);
  assert.match(textA, /\[t=0\] orchestrator: dispatch to specialists/);
  const textB = svc.render(sessionB);
  assert.doesNotMatch(textB, /runtime-check patient 75y female/);

  // 历史按 m=20 淘汰
  for (let i = 0; i < 22; i += 1) svc.appendInteraction(sessionA, { agent: 'echo', message: 'hist-' + String(i).padStart(2, '0') });
  const kept = svc.render(sessionA).match(/hist-\d\d/g) || [];
  assert.equal(kept.length, 20);
  assert.ok(!svc.render(sessionA).includes('hist-00'));

  // 真实全局组装：无 Agent 时不得泄漏任何会话记忆
  const assembled = await ctx.systemPrompt.assemble({});
  assert.ok(Array.isArray(assembled.contexts));
  const globalText = assembled.contexts.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n');
  assert.ok(!globalText.includes('runtime-check patient 75y female'));

  // 拒绝路径：非法输入必须抛错，不得静默存储
  assert.throws(() => svc.setModalities(sessionA, 'not-an-array'), TypeError);
  assert.throws(() => svc.setPatientContext(sessionA, 42), TypeError);
  assert.throws(() => svc.appendInteraction(sessionA, { agent: '', message: 'x' }), TypeError);
}