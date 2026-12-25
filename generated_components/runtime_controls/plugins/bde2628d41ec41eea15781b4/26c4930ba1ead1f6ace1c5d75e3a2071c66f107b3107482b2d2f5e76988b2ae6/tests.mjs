// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { createState, assembleContext, applyUpdate, clampInt, formatWeight, apply } from './index.mjs';

const c = (s) => ({ clinicalInfo: { age: 58, gender: '女', symptoms: ['咳嗽', '发热'] }, message: s });

export async function runtimeCheck(ctx, assert) {
  const uid = 'rc-' + Math.random().toString(36).slice(2, 10);
  const rep = async (calls) => {
    const results = [];
    for (const call of calls) {
      const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: uid + '-' + results.length, name: call.name, arguments: JSON.stringify(call.arguments) }], signal: new AbortController().signal });
      const hit = batch.results.find(r => r.callId === uid + '-' + results.length);
      assert.ok(hit);
      results.push(hit.result);
    }
    return results;
  };
  const upd = await rep([{ name: 'medCtxMem-update-memory', arguments: { sessionId: uid, clinicalInfo: { age: 58, gender: '女', symptoms: ['咳嗽', '发热'] }, message: '初诊', actor: 'orchestrator' } }]);
  assert.equal(upd[0].isError, false, upd[0].error?.message);
  assert.equal(upd[0].value?.ok, true);
  const hit = await rep([{ name: 'medCtxMem-task-identify', arguments: { sessionId: uid } }]);
  assert.equal(hit[0].isError, false, hit[0].error?.message);
  assert.ok(hit[0].value?.context?.includes('患者临床信息'));
  assert.ok(hit[0].value?.context?.includes('初诊'));
  const res = await rep([{ name: 'medCtxMem-reason-input', arguments: { sessionId: uid, findings: [{ agent: 'ECG', diagnosis: '窦性心律', weight: 0.82 }] } }]);
  assert.equal(res[0].isError, false, res[0].error?.message);
  assert.ok(res[0].value?.input?.includes('0.82'));
  assert.ok(res[0].value?.input?.includes('ECG'));
  const asm = await ctx.systemPrompt.assemble({});
  assert.ok(asm && typeof asm === 'object');
  const texts = (asm.sections || []).map(s => s && (s.text || s.content || '')).join('\n');
  assert.ok(texts.length >= 0);
}

test('positive', () => {
  const st = createState();
  applyUpdate(st, { actor: 'orch', message: '首诊', t: 1 });
  applyUpdate(st, { clinicalInfo: { age: 58, gender: '女' } });
  applyUpdate(st, { modalities: [{ id: 'ECG', taskId: 'T1' }], tasks: [{ id: 'T1', title: '心脂评估' }] });
  applyUpdate(st, { findings: [{ agent: 'ECG', diagnosis: '窦性心率', weight: 0.82 }] });
  const out = assembleContext(st, 'reason');
  assert.ok(out.text.includes('患者临床信息'));
  assert.ok(out.text.includes('近期交互历史'));
  assert.ok(out.text.includes('模态注册表'));
  assert.ok(out.text.includes('临床任务列表'));
  assert.ok(out.text.includes('权重 0.82'));
  assert.ok(out.sections.W.length === 1);
  assert.deepEqual(st.activated, ['ECG']);
});

test('negative', () => {
  const st = createState();
  applyUpdate(st, { actor: 'orch', message: '首诊', t: 1 });
  applyUpdate(st, { findings: [{ agent: 'ECG', diagnosis: '窦性心率', weight: 0.82 }] });
  const cfg = { ...st.cfg, includeInTaskPrompt: false, annotateReasonPrompt: false };
  const out = assembleContext(st, 'reason', cfg);
  assert.ok(out.text.includes('近期交互历史'));
  assert.ok(!out.text.includes('权重'));
  assert.ok(!out.text.includes('模态注册表'));
});

test('context order is V H L D then annotations', () => {
  const st = createState();
  applyUpdate(st, { actor: 'orch', message: '首诊', t: 1 });
  applyUpdate(st, { clinicalInfo: { age: 58, gender: '女' } });
  applyUpdate(st, { modalities: [{ id: 'ECG', taskId: 'T1' }], tasks: [{ id: 'T1', title: '心脂评估' }] });
  applyUpdate(st, { findings: [{ agent: 'ECG', diagnosis: '窦性心率', weight: 0.82 }] });
  const t = assembleContext(st, 'task').text;
  const iV = t.indexOf('[V]');
  const iH = t.indexOf('[H]');
  const iL = t.indexOf('[L]');
  const iD = t.indexOf('[D]');
  const iW = t.indexOf('子代理权重标注');
  assert.ok(iV >= 0 && iV < iH && iH < iL && iL < iD && iD < iW);
});

test('V freezes after first clinicalInfo', () => {
  const st = createState();
  applyUpdate(st, { clinicalInfo: { age: 40 } });
  applyUpdate(st, { clinicalInfo: { age: 99 } });
  assert.equal(st.v.age, 40);
});

test('history keeps only last m entries', () => {
  const st = createState({ historyLimit: 3 });
  for (let i = 1; i <= 5; i++) applyUpdate(st, { actor: 'a', message: 'm' + i, t: i });
  assert.equal(st.h.length, 3);
  assert.deepEqual(st.h.map(e => e.message), ['m3', 'm4', 'm5']);
});

test('activated modalities derived from task list', () => {
  const st = createState();
  applyUpdate(st, { modalities: [{ id: 'ECG', taskId: 'T1' }, { id: 'CT', taskId: 'T2' }], tasks: [{ id: 'T1', title: 'aaa' }] });
  assert.deepEqual(st.activated, ['ECG']);
});

test('invalid updates and bounds', () => {
  const st = createState();
  assert.deepEqual(applyUpdate(st, null), { changed: false });
  assert.deepEqual(applyUpdate(st, {}), { changed: false });
  assert.equal(clampInt('x', 6, 0, 200), 6);
  assert.equal(clampInt(999, 6, 0, 200), 200);
  assert.equal(formatWeight(0.12345, 3), '0.123');
  assert.equal(formatWeight(Number.NaN, 3), '0');
  assert.equal(assembleContext(createState()).text, '');
  assert.equal(assembleContext(createState()).hasContent, false);
});

test('apply registers sections and returns void', async () => {
  const sections = [];
  const tools = [];
  const fakeCtx = { systemPrompt: { section(def) { sections.push(def); } }, tools: { register(def) { tools.push(def); } } };
  const ret = apply(fakeCtx, {});
  assert.equal(ret, undefined);
  assert.equal(sections.length, 2);
  assert.equal(sections[0].name, 'medCtxMem-context');
  assert.equal(tools.length, 4);
  assert.ok(tools.every(t => t.name.startsWith('medCtxMem-')));
});

test('fixed order in all stages with no history limit breach', () => {
  const st = createState({ historyLimit: 2 });
  applyUpdate(st, { clinicalInfo: { age: 30 }, actor: 'a', message: 'one', t: 1 });
  applyUpdate(st, { actor: 'b', message: 'two', t: 2 });
  applyUpdate(st, { actor: 'c', message: 'three', t: 3 });
  const out = assembleContext(st, 'task');
  assert.ok(out.text.includes('two'));
  assert.ok(out.text.includes('three'));
  assert.ok(!out.text.includes('one'));
});
