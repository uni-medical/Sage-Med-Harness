// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { name, inject, evaluatePostRetrieval } from './index.mjs';

const BASE = {
  D: '合成蒸馏摘要D',
  Q: '合成原始查询Q',
  chunks: ['合成片段甲', '合成片段乙']
};

test('plugin metadata', () => {
  assert.equal(name, 'post-retrieval-fallback');
  assert.deepEqual(inject, ['tools']);
});

test('positive', () => {
  const out = evaluatePostRetrieval({ ...BASE, judgment: false, enbled: true });
  assert.equal(out.action, 'fallback');
  assert.deepEqual(out.acceptedChunks, []);
  assert.ok(out.fallbackPrompt.includes('CoT-based prompt'));
  assert.ok(out.fallbackPrompt.includes(BASE.D));
  assert.ok(out.fallbackPrompt.includes(BASE.Q));
  assert.equal(out.answerContext, null);
});

test('negative', () => {
  const out = evaluatePostRetrieval({ ...BASE, judgment: false, enbled: false });
  assert.equal(out.action, 'accept');
  assert.deepEqual(out.acceptedChunks, ['合成片段甲', '合成片段乙']);
  assert.ok(out.answerContext.includes('合成片段甲'));
  assert.ok(out.answerContext.includes('合成片段乙'));
  assert.equal(out.fallbackPrompt, null);
});

test('non-negative accepts in both switch states', () => {
  const on = evaluatePostRetrieval({ ...BASE, judgment: true, enbled: true });
  const off = evaluatePostRetrieval({ ...BASE, judgment: true, enbled: false });
  assert.equal(on.action, 'accept');
  assert.equal(off.action, 'accept');
  assert.equal(on.answerContext, off.answerContext);
});

test('rejects invalid inputs', () => {
  assert.throws(() => evaluatePostRetrieval({ ...BASE, judgment: 'false', enbled: true }), /judgment/);
  assert.throws(() => evaluatePostRetrieval({ ...BASE, judgment: false, enbled: 'true' }), /enbled/);
  assert.throws(() => evaluatePostRetrieval({ ...BASE, D: '   ', judgment: false, enbled: true }), /D/);
  assert.throws(() => evaluatePostRetrieval({ ...BASE, chunks: [], judgment: false, enbled: true }), /chunks/);
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('postRetrievalFallbackOrch');
  assert.ok(service && typeof service.flush === 'function', '编排服务 postRetrievalFallbackOrch 未注册');
  const cfg = service.getConfig();
  assert.equal(typeof cfg.enbled, 'boolean', '配置 enbled 必须为布尔');

  const disabledEval = service.evaluate({
    D: '合成摘要D',
    Q: '合成查询Q',
    chunks: ['合成片段甲'],
    judgment: false,
    enbled: false
  });
  assert.equal(disabledEval.action, 'accept');
  assert.ok(disabledEval.answerContext.includes('合成片段甲'), '停用时否定判断也必须接受片段');

  const enabledEval = service.evaluate({
    D: '合成摘要D',
    Q: '合成查询Q',
    chunks: ['合成片段甲'],
    judgment: false,
    enbled: true
  });
  assert.equal(enabledEval.action, 'fallback');
  assert.ok(enabledEval.fallbackPrompt.includes('CoT-based prompt'));

  const bundles = [];
  try {
    const sessionId1 = globalThis.crypto.randomUUID();
    const bundle1 = await ctx.agents.create({ sessionId: sessionId1 });
    bundles.push(bundle1);
    assert.ok(bundle1 && bundle1.agent, '无法创建首个测试 Agent');
    const defs = ctx.tools.definitions(bundle1.agent);
    assert.ok(Array.isArray(defs), 'tools.definitions 应返回数组');
    assert.ok(defs.some((d) => d.name === 'post_retrieval_fallback_record'), '判断记录工具未注册');

    const sessionId2 = globalThis.crypto.randomUUID();
    const bundle2 = await ctx.agents.create({ sessionId: sessionId2 });
    bundles.push(bundle2);
    assert.ok(bundle2 && bundle2.agent, '无法创建第二个测试 Agent');

    const agent1 = bundle1.agent;
    const agent2 = bundle2.agent;
    const sid1 = agent1.id ?? agent1.session?.id ?? sessionId1;
    const sid2 = agent2.id ?? agent2.session?.id ?? sessionId2;

    const callId1 = globalThis.crypto.randomUUID();
    const batch1 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId1,
        name: 'post_retrieval_fallback_record',
        arguments: JSON.stringify({ D: '合成摘要D1', Q: '合成查询Q1', chunks: ['合成片段A', '合成片段B'], judgment: false })
      }],
      signal: new AbortController().signal,
      agent: agent1
    });
    const hit1 = batch1.results.find((r) => r.callId === callId1);
    assert.ok(hit1, '首个工具调用缺少结果');
    assert.equal(hit1.result.isError, false, hit1.result.error?.message);
    assert.equal(hit1.result.value.held, true, '否定判断必须入队');
    assert.equal(hit1.result.value.nextAction, cfg.enbled ? 'fallback' : 'accept');

    const callId2 = globalThis.crypto.randomUUID();
    const batch2 = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId2,
        name: 'post_retrieval_fallback_record',
        arguments: JSON.stringify({ D: '合成摘要D2', Q: '合成查询Q2', chunks: ['合成片段C'], judgment: true })
      }],
      signal: new AbortController().signal,
      agent: agent2
    });
    const hit2 = batch2.results.find((r) => r.callId === callId2);
    assert.ok(hit2, '第二个工具调用缺少结果');
    assert.equal(hit2.result.isError, false, hit2.result.error?.message);
    assert.equal(hit2.result.value.held, true, '非否定判断必须入队');

    const effect1 = service.flush(sid1, agent1);
    assert.equal(effect1.taken, true);
    assert.equal(effect1.triggered, true);
    assert.equal(effect1.action, cfg.enbled ? 'fallback' : 'accept');
    if (cfg.enbled) {
      assert.ok(effect1.fallbackPrompt.includes('CoT-based prompt'), '回退提示缺少CoT标记');
      assert.equal(effect1.acceptedChunks.length, 0, '回退分支不得接受片段');
    } else {
      assert.equal(effect1.acceptedChunks.length, 2, '停用分支必须接受片段');
      assert.ok(effect1.answerContext.includes('合成片段A'), '停用分支答案上下文缺少片段');
    }
    assert.equal(typeof effect1.followupId, 'string', '否定判断应真实调用followup');

    const effect2 = service.flush(sid2, agent2);
    assert.equal(effect2.taken, true);
    assert.equal(effect2.triggered, true);
    assert.equal(effect2.action, 'accept');
    assert.equal(effect2.acceptedChunks.length, 1);
    assert.ok(effect2.answerContext.includes('合成片段C'), '非否定分支答案上下文缺少片段');
    assert.equal(typeof effect2.followupId, 'string');

    service.flush(sid1, agent1);
    service.flush(sid2, agent2);
  } finally {
    for (const bundle of bundles) {
      if (bundle && typeof bundle.dispose === 'function') await bundle.dispose();
    }
  }
}
