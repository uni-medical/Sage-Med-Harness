// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createIdeaSpace,
  selectNextIdea,
  applyReport,
  pickBestIdeaId,
  summarize,
  runIdeaSpace,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createIdeaSpace caps ideas at k and normalizes strings', () => {
  const s = createIdeaSpace({
    taskDescription: 'predict ADMET',
    ideas: ['a', 'b', 'c', 'd'],
    k: 2,
    maxIterations: 3,
  });
  assert.equal(s.ideas.length, 2);
  assert.equal(s.ideas[0].id, 'idea-0');
  assert.equal(s.ideas[0].status, 'pending');
  assert.equal(s.iteration, 0);
  assert.equal(s.finished, false);
});

test('createIdeaSpace rejects empty ideas and bad k', () => {
  assert.throws(() => createIdeaSpace({ taskDescription: 't', ideas: [] }), TypeError);
  assert.throws(() => createIdeaSpace({ taskDescription: 't', ideas: ['a'], k: 0 }), RangeError);
  assert.throws(() => createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 0 }), RangeError);
  assert.throws(() => createIdeaSpace({ taskDescription: 't', ideas: ['a'], strategy: 'nope' }), RangeError);
  assert.throws(() => createIdeaSpace({ taskDescription: '', ideas: ['a'] }), TypeError);
});

test('createIdeaSpace rejects duplicate ids', () => {
  assert.throws(
    () => createIdeaSpace({ taskDescription: 't', ideas: [{ id: 'x', text: 'a' }, { id: 'x', text: 'b' }] }),
    RangeError,
  );
});

test('selectNextIdea sequential picks first pending', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b'], strategy: 'sequential', maxIterations: 5 });
  const n = selectNextIdea(s);
  assert.equal(n.done, false);
  assert.equal(n.idea.id, 'idea-0');
});

test('selectNextIdea reports max-iterations', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 1 });
  const s2 = applyReport(s, { ideaId: 'idea-0', success: true, score: 0.9 });
  const n = selectNextIdea(s2);
  assert.equal(n.done, true);
  assert.equal(n.reason, 'finished');
});

test('applyReport marks success with score and increments iteration', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b'], maxIterations: 5 });
  const s2 = applyReport(s, { ideaId: 'idea-0', success: true, score: 0.8 });
  assert.equal(s2.iteration, 1);
  assert.equal(s2.ideas[0].status, 'succeeded');
  assert.equal(s2.ideas[0].score, 0.8);
  assert.equal(s.ideas[0].status, 'pending', 'original state must not be mutated');
});

test('applyReport marks failure with reason', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 5 });
  const s2 = applyReport(s, { ideaId: 'idea-0', success: false, failureReason: 'protein graph impossible' });
  assert.equal(s2.ideas[0].status, 'failed');
  assert.equal(s2.ideas[0].failureReason, 'protein graph impossible');
  assert.equal(s2.ideas[0].score, null);
});

test('applyReport rejects unknown id and non-pending idea', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 5 });
  assert.throws(() => applyReport(s, { ideaId: 'nope', success: true }), RangeError);
  const s2 = applyReport(s, { ideaId: 'idea-0', success: true });
  assert.throws(() => applyReport(s2, { ideaId: 'idea-0', success: true }), Error);
});

test('applyReport rejects invalid report shapes', () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 5 });
  assert.throws(() => applyReport(s, null), TypeError);
  assert.throws(() => applyReport(s, { ideaId: 'idea-0' }), TypeError);
  assert.throws(() => applyReport(s, { ideaId: 'idea-0', success: true, score: NaN }), TypeError);
});

test('pickBestIdeaId prefers highest score among succeeded', () => {
  let s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b', 'c'], maxIterations: 5 });
  s = applyReport(s, { ideaId: 'idea-0', success: true, score: 0.7 });
  s = applyReport(s, { ideaId: 'idea-1', success: true, score: 0.9 });
  s = applyReport(s, { ideaId: 'idea-2', success: false, failureReason: 'x' });
  assert.equal(pickBestIdeaId(s), 'idea-1');
});

test('pickBestIdeaId returns null when nothing succeeded', () => {
  let s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 5 });
  s = applyReport(s, { ideaId: 'idea-0', success: false, failureReason: 'x' });
  assert.equal(pickBestIdeaId(s), null);
});

test('untried-first strategy prefers fewer attempts', () => {
  let s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b'], strategy: 'untried-first', maxIterations: 5 });
  s = applyReport(s, { ideaId: 'idea-0', success: false, failureReason: 'x' });
  const n = selectNextIdea(s);
  assert.equal(n.idea.id, 'idea-1');
});

test('best-first strategy prefers highest scored pending idea', () => {
  let s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b', 'c'], strategy: 'best-first', maxIterations: 5 });
  s = applyReport(s, { ideaId: 'idea-0', success: true, score: 0.5 });
  // idea-0 已成功不再是 pending；剩余 pending 无分数，取第一个
  const n = selectNextIdea(s);
  assert.equal(n.idea.id, 'idea-1');
});

test('runIdeaSpace drives loop to completion and picks best', async () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b', 'c'], maxIterations: 3 });
  const scores = { 'idea-0': 0.6, 'idea-1': 0.95, 'idea-2': 0.4 };
  const final = await runIdeaSpace(s, async (idea) => ({
    ideaId: idea.id,
    success: true,
    score: scores[idea.id],
  }));
  assert.equal(final.finished, true);
  assert.equal(final.iteration, 3);
  assert.equal(final.finalIdeaId, 'idea-1');
});

test('runIdeaSpace converts executor throw into failure report', async () => {
  const s = createIdeaSpace({ taskDescription: 't', ideas: ['a'], maxIterations: 1 });
  const final = await runIdeaSpace(s, async () => {
    throw new Error('boom');
  });
  assert.equal(final.ideas[0].status, 'failed');
  assert.equal(final.ideas[0].failureReason, 'boom');
  assert.equal(final.finalIdeaId, null);
});

test('summarize reports counts and final idea', () => {
  let s = createIdeaSpace({ taskDescription: 't', ideas: ['a', 'b'], maxIterations: 2 });
  s = applyReport(s, { ideaId: 'idea-0', success: true, score: 0.8 });
  s = applyReport(s, { ideaId: 'idea-1', success: false, failureReason: 'x' });
  const sum = summarize(s);
  assert.equal(sum.finished, true);
  assert.equal(sum.counts.succeeded, 1);
  assert.equal(sum.counts.failed, 1);
  assert.equal(sum.finalIdea.id, 'idea-0');
});

test('apply registers service and prompt context on a fake ctx', () => {
  const provided = {};
  const contexts = [];
  const fakeCtx = {
    provide: (k, v) => {
      provided[k] = v;
    },
    systemPrompt: {
      context: (c) => contexts.push(c),
    },
  };
  const svc = apply(fakeCtx, { k: 2, maxIterations: 2 });
  assert.ok(provided.drugagentIdeaSpace);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'drugagent-idea-space');
  const created = svc.create({ taskDescription: 't', ideas: ['a', 'b', 'c'] });
  assert.equal(created.counts.pending, 2);
  const text = contexts[0].text();
  assert.ok(text.includes('predict') === false);
  assert.ok(text.includes('idea-0'));
});

test('apply rejects invalid config', () => {
  const fakeCtx = { provide: () => {}, systemPrompt: { context: () => {} } };
  assert.throws(() => apply(fakeCtx, { k: 0 }), RangeError);
  assert.throws(() => apply(fakeCtx, { maxIterations: -1 }), TypeError);
  assert.throws(() => apply(fakeCtx, { strategy: 'bogus' }), RangeError);
});

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主在未绑定独立检查时以空 helpers 调用本函数（原生契约探测），因此 helpers 只在提供时校验。
  // 这只放宽可选 helper，不放宽任何机制行为断言。
  if (role !== undefined) {
    assert.equal(role, 'orchestration', 'this plugin declares harness.role=orchestration');
  }
  if (entryId !== undefined) {
    assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be a non-empty string when provided');
  }

  // 已注册的插件前缀服务通过宿主 reflect 读取，不新建实例、不重新 apply。
  const service = (ctx.reflect && typeof ctx.reflect.get === 'function'
    ? ctx.reflect.get('drugagentIdeaSpace')
    : undefined) ?? ctx.drugagentIdeaSpace;
  assert.ok(service, 'drugagentIdeaSpace service must be provided by the installed plugin');
  for (const method of ['create', 'get', 'next', 'report', 'run', 'promptSection', 'dispose']) {
    assert.equal(typeof service[method], 'function', 'installed service is missing ' + method + '()');
  }

  // 1) 真实服务创建会话，验证默认行为与拒绝路径
  const created = service.create({
    taskDescription: 'runtime check: rank two candidate ideas',
    ideas: ['idea alpha', 'idea beta'],
    k: 2,
    maxIterations: 2,
    strategy: 'sequential',
  });
  assert.ok(created.sessionId, 'session id must be returned');
  assert.equal(created.counts.pending, 2);
  assert.equal(created.finished, false);

  assert.throws(() => service.create({ taskDescription: 'x', ideas: [] }), TypeError);
  assert.throws(() => service.next('missing-session-id'), RangeError);

  // 2) 通过服务驱动一轮真实循环，验证状态转移与最终选择
  const next = service.next(created.sessionId);
  assert.equal(next.done, false);
  assert.equal(next.idea.id, 'idea-0');

  const afterFirst = service.report(created.sessionId, {
    ideaId: 'idea-0',
    success: true,
    score: 0.42,
  });
  assert.equal(afterFirst.counts.succeeded, 1);
  assert.equal(afterFirst.iterations, 1);

  // 3) 未完成会话的真实状态必须进入宿主 systemPrompt 装配结果（前缀名唯一、文本非空）。
  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = Array.isArray(assembled.contexts) ? assembled.contexts : [];
    const hits = contexts.filter((c) => c && c.name === 'drugagent-idea-space');
    assert.equal(hits.length, 1, 'exactly one drugagent-idea-space context must be registered');
    assert.equal(typeof hits[0].text, 'string');
    assert.ok(hits[0].text.includes('runtime check: rank two candidate ideas'), 'context must carry the live task description');
    assert.ok(hits[0].text.includes('Next idea to evaluate: idea-1'), 'context must advertise the pending selection');
    assert.equal(
      contexts.filter((c) => c && typeof c.text === 'string' && c.text.includes('Idea-space orchestration is active')).length,
      1,
      'the marker must contribute exactly one context entry',
    );
  }

  const final = await service.run(created.sessionId, async (idea) => ({
    ideaId: idea.id,
    success: true,
    score: 0.91,
  }));
  assert.equal(final.finished, true);
  assert.equal(final.finalIdea.id, 'idea-1');
  assert.equal(final.finalIdea.score, 0.91);

  // 4) prompt 段落保留插件前缀
  const sectionText = service.promptSection(created.sessionId);
  assert.ok(sectionText.includes('Idea-space orchestration is active'), 'prompt section must carry plugin prefix');
  assert.ok(sectionText.includes('Search complete'), 'a finished search must report completion');

  // 5) 清理
  assert.equal(service.dispose(created.sessionId), true);
  assert.equal(service.get(created.sessionId), null);
  assert.equal(service.dispose(created.sessionId), false);
}
