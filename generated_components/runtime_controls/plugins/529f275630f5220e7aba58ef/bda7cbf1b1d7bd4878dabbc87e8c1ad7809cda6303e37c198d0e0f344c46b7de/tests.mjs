// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, computeEmbedding, vectorSim, resolveEvaluation, reflectExperience, writeExperience, retrieveExperience, buildInjection, processPayload, extractEventPayload, recordToolEvent } from './index.mjs';

const CFG = { evolving: true, topK: 1 };

function emptyState() {
  return { active: null, tools: [] };
}

test('positive', () => {
  const ctxText = 'synthetic patient positive alpha unique';
  const step = {
    patientContext: ctxText,
    HK: [{ tool: 'search_notes', isError: false }],
    Sfinal: 'synthetic retrospective summary',
    Y: ['synthetic answer'],
    Ystar: ['synthetic answer'],
    isCorrect: true
  };
  const out = processPayload([], emptyState(), step, CFG);
  assert.equal(out.result.wrote, true);
  assert.equal(out.memory.length, 1);
  assert.ok(out.memory[0].Eact.includes('成功'), out.memory[0].Eact);
  assert.ok(out.memory[0].Eact.includes('search_notes'), out.memory[0].Eact);
  assert.ok(out.memory[0].Esum.includes('Summarizer程序性经验'), out.memory[0].Esum);
  assert.equal(out.session.active, null);
  const ret = processPayload(out.memory, out.session, { patientContext: ctxText }, CFG);
  assert.equal(ret.result.injected, true);
  assert.equal(ret.memory.length, 1);
  assert.ok(ret.session.active !== null);
  const inj = buildInjection(ret.session.active);
  assert.ok(inj.includes('Actor下一步条件'), inj);
  assert.ok(inj.includes('Summarizer调用条件'), inj);
  assert.ok(inj.includes('search_notes'), inj);
  assert.equal(buildInjection(null), '');
});

test('negative', () => {
  const ctxText = 'synthetic patient negative alpha unique';
  const step = {
    patientContext: ctxText,
    HK: [{ tool: 'search_notes', isError: false }],
    Sfinal: 'synthetic retrospective summary',
    Y: ['synthetic answer']
  };
  const out = processPayload([], emptyState(), step, CFG);
  assert.equal(out.result.wrote, false);
  assert.equal(out.memory.length, 0);
  const ret = processPayload(out.memory, out.session, { patientContext: ctxText }, CFG);
  assert.equal(ret.result.injected, false);
  assert.equal(ret.session.active, null);
  assert.equal(buildInjection(ret.session.active), '');
});

test('disabled evolving writes nothing and injects nothing', () => {
  const mem = writeExperience([], { embedding: computeEmbedding('patient one'), Eact: 'actor note', Esum: 'sum note' });
  const out = processPayload(mem, emptyState(), { patientContext: 'patient one', Y: ['a'], Ystar: ['a'] }, { evolving: false, topK: 1 });
  assert.equal(out.result.disabled, true);
  assert.equal(out.result.wrote, false);
  assert.equal(out.memory.length, 1);
  assert.equal(out.session.active, null);
  const ret = processPayload(out.memory, out.session, { patientContext: 'patient one' }, { evolving: false, topK: 1 });
  assert.equal(ret.result.injected, false);
  assert.equal(ret.session.active, null);
});

test('reference signal resolution counts zero score and false correctness', () => {
  assert.equal(resolveEvaluation({ Y: ['a'], score: 0 }).hasReference, true);
  assert.equal(resolveEvaluation({ Y: ['a'], isCorrect: false }).hasReference, true);
  assert.equal(resolveEvaluation({ Y: ['a'], isCorrect: false }).matched, false);
  assert.equal(resolveEvaluation({ Y: ['a'] }).hasReference, false);
  const match = resolveEvaluation({ Y: ['a', 'b'], Ystar: ['b', 'a'] });
  assert.equal(match.hasReference, true);
  assert.equal(match.matched, true);
});

test('reflection derives failure and does not leak raw answers or unsafe tool names', () => {
  const exp = reflectExperience({
    Y: ['CAND_SECRET'],
    Ystar: ['REF_SECRET'],
    isCorrect: false,
    HK: [{ tool: 'lookup', ok: false }, { tool: 'bad tool space', isError: true }],
    Sfinal: 'summary'
  });
  assert.ok(exp.Eact.includes('失败'), exp.Eact);
  assert.ok(exp.Eact.includes('2 个错误/失败步骤'), exp.Eact);
  assert.ok(exp.Eact.includes('lookup'), exp.Eact);
  assert.equal(exp.Eact.includes('REF_SECRET'), false);
  assert.equal(exp.Eact.includes('CAND_SECRET'), false);
  assert.equal(exp.Esum.includes('CAND_SECRET'), false);
  assert.equal(exp.Eact.includes('bad tool'), false);
});

test('memory update replaces same embedding and retrieval orders by similarity', () => {
  const e1 = computeEmbedding('patient one alpha');
  const e2 = computeEmbedding('patient two beta');
  let mem = writeExperience([], { embedding: e1, Eact: 'old actor', Esum: 'old sum' });
  mem = writeExperience(mem, { embedding: e1, Eact: 'new actor', Esum: 'new sum' });
  assert.equal(mem.length, 1);
  assert.equal(mem[0].Eact, 'new actor');
  mem = writeExperience(mem, { embedding: e2, Eact: 'second actor', Esum: 'second sum' });
  assert.equal(mem.length, 2);
  const hits = retrieveExperience(mem, e1, 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].Eact, 'new actor');
  assert.ok(hits[0].similarity > hits[1].similarity);
});

test('embedding deterministic and similarity boundary', () => {
  const a = computeEmbedding('alpha patient events');
  const b = computeEmbedding('alpha patient events');
  const c = computeEmbedding('beta other text');
  assert.ok(a.length > 0);
  assert.ok(Math.abs(vectorSim(a, b) - 1) < 1e-9);
  assert.ok(vectorSim(a, c) < 0.999999);
  assert.equal(vectorSim([], [1]), 0);
  assert.equal(vectorSim([1, 0], [0, 1]), 0);
  assert.equal(vectorSim([1, 0], [1, 0, 0]), 0);
  assert.equal(computeEmbedding('').length, 0);
});

test('event payload extraction avoids message content parsing', () => {
  const p = extractEventPayload({
    type: 'tool/result',
    data: {
      message: { content: 'Ystar JSON text', isError: true },
      evaluation: { isCorrect: false },
      patientContext: 'synthetic context'
    }
  });
  assert.equal(p.patientContext, 'synthetic context');
  assert.equal(p.isCorrect, false);
  assert.equal(p.Ystar, undefined);
});

test('tool call association provides trace fallback for reflection', () => {
  let st = emptyState();
  st = recordToolEvent(st, { type: 'tool/call', data: { callId: 'c1', toolName: 'med_tool_a' } });
  st = recordToolEvent(st, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true } } });
  const out = processPayload([], st, { patientContext: 'patient trace', Y: ['a'], Ystar: ['b'] }, CFG);
  assert.equal(out.result.wrote, true);
  assert.ok(out.memory[0].Eact.includes('med_tool_a'), out.memory[0].Eact);
  assert.ok(out.memory[0].Eact.includes('失败'), out.memory[0].Eact);
  assert.ok(out.memory[0].Eact.includes('错误/失败步骤'), out.memory[0].Eact);
});

test('missing patient context cannot write', () => {
  const out = processPayload([], emptyState(), { Y: ['a'], Ystar: ['a'], isCorrect: true }, CFG);
  assert.equal(out.result.ok, false);
  assert.equal(out.result.wrote, false);
  assert.equal(out.memory.length, 0);
});

test('module name and inject declaration', () => {
  assert.equal(name, 'med-eval-feedback');
  assert.ok(inject.includes('tools'));
  assert.ok(inject.includes('systemPrompt'));
});

export async function runtimeCheck(ctx, assert) {
  const uuid = globalThis.crypto.randomUUID();
  const mkId = () => 'medEvalFeedback-' + globalThis.crypto.randomUUID();
  const callTool = async (input) => {
    const cid = mkId();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: cid, name: 'med_eval_feedback', arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === cid);
    assert.ok(hit, '未找到工具返回项');
    return hit.result;
  };
  const asText = (v) => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      if (typeof v.text === 'string') return v.text;
      if (typeof v.prompt === 'string') return v.prompt;
      return JSON.stringify(v);
    }
    return v === null || v === undefined ? '' : String(v);
  };
  const before = asText(await ctx.systemPrompt.assemble({}));
  const posCtx = 'medEvalFeedback runtime synthetic patient ' + uuid;
  const posTool = 'tool_' + uuid;
  let item = await callTool({
    action: 'evaluate',
    patientContext: posCtx,
    HK: [{ tool: posTool, isError: false }],
    Sfinal: 'synthetic summary',
    Y: ['synthetic answer'],
    Ystar: ['synthetic answer'],
    isCorrect: true
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.wrote, true, '评价信号应写入经验库');
  item = await callTool({ action: 'retrieve', patientContext: posCtx });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.injected, true, '同一患者上下文应检索到刚写入经验');
  assert.ok(item.value.active !== null, '应返回注入经验');
  assert.ok(item.value.active.Eact.includes(posTool), '经验应包含本次轨迹工具名');
  const after = asText(await ctx.systemPrompt.assemble({}));
  assert.ok(after !== before, '评价反馈应改变后续系统提示');
  assert.ok(after.includes(posTool), '注入后的提示应包含 Actor 经验');
  assert.ok(after.includes('Summarizer调用条件'), '注入后的提示应包含 Summarizer 条件');
  const inspect1 = await callTool({ action: 'inspect' });
  assert.equal(inspect1.isError, false, inspect1.error?.message);
  const bankBefore = inspect1.value.bankSize;
  const negCtx = 'medEvalFeedback runtime synthetic negative ' + uuid;
  const negTool = 'neg_tool_' + uuid;
  item = await callTool({
    action: 'evaluate',
    patientContext: negCtx,
    HK: [{ tool: negTool, isError: true }],
    Sfinal: 'synthetic summary negative',
    Y: ['synthetic answer negative']
  });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.wrote, false, '无参考评价信号时不得写入');
  const inspect2 = await callTool({ action: 'inspect' });
  assert.equal(inspect2.isError, false, inspect2.error?.message);
  assert.equal(inspect2.value.bankSize, bankBefore, '无评价信号时经验库不应增长');
  item = await callTool({ action: 'retrieve', patientContext: negCtx });
  assert.equal(item.isError, false, item.error?.message);
  const afterNeg = asText(await ctx.systemPrompt.assemble({}));
  assert.equal(afterNeg.includes(negTool), false, '未写入的负例工具名不应出现在注入提示');
  item = await callTool({ action: 'evaluate', Y: ['no patient context'], Ystar: ['no patient context'] });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.ok, false, '缺少患者上下文时应业务拒绝写入');
  assert.equal(item.value.wrote, false, '缺少患者上下文时不得写入');
}