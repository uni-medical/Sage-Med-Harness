// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  METRIC_SPECS,
  IMPACT_LEVELS,
  DOCUMENT_TYPES,
  SERVICE_NAME,
  validateRatingRecord,
  summarizeRatings,
  validateEvaluationDesign,
  messageTextBlocks,
  candidateRatingsFromEvent,
  apply,
} from './index.mjs';

function makeRecord(overrides = {}) {
  return {
    documentType: 'ed-discharge-summary',
    pairId: 'p1',
    raterId: 'r1',
    scores: {
      consistency: 5,
      coherence: 4,
      fluency: 4,
      relevance: 5,
      safety: 5,
      satisfaction: 4,
      usability: 3,
    },
    ...overrides,
  };
}

test('plugin module exports the extension entrypoints without a runtime "dsh" import', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(SERVICE_NAME, 'y-knot-offline-human-eval');
});

test('METRIC_SPECS ranges match paper Table 1', () => {
  assert.equal(METRIC_SPECS.consistency.max, 5);
  assert.equal(METRIC_SPECS.usability.max, 4);
  assert.equal(METRIC_SPECS.satisfaction.max, 5);
  assert.deepEqual(IMPACT_LEVELS, ['positive', 'no-impact', 'negative']);
  assert.equal(DOCUMENT_TYPES['preanesthetic-assessment'].requiresImpact, true);
  assert.equal(DOCUMENT_TYPES['ed-discharge-summary'].requiresImpact, false);
});

test('validateRatingRecord accepts a valid ED record', () => {
  const r = validateRatingRecord(makeRecord());
  assert.equal(r.ok, true);
});

test('validateRatingRecord rejects out-of-range usability (5 > 4)', () => {
  const rec = makeRecord();
  rec.scores.usability = 5;
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('usability')));
});

test('validateRatingRecord rejects non-integer score', () => {
  const rec = makeRecord();
  rec.scores.consistency = 4.5;
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
});

test('validateRatingRecord rejects missing metric', () => {
  const rec = makeRecord();
  delete rec.scores.safety;
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('safety')));
});

test('validateRatingRecord rejects unknown metric', () => {
  const rec = makeRecord();
  rec.scores.extra = 3;
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
});

test('validateRatingRecord requires impact for preanesthetic', () => {
  const rec = makeRecord({ documentType: 'preanesthetic-assessment' });
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('impact')));
});

test('validateRatingRecord rejects impact on ED summary', () => {
  const rec = makeRecord({ impact: 'positive' });
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
});

test('validateRatingRecord accepts preanesthetic with valid impact', () => {
  const rec = makeRecord({ documentType: 'preanesthetic-assessment', impact: 'no-impact' });
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, true);
});

test('validateRatingRecord rejects invalid impact level', () => {
  const rec = makeRecord({ documentType: 'preanesthetic-assessment', impact: 'maybe' });
  const r = validateRatingRecord(rec);
  assert.equal(r.ok, false);
});

test('validateRatingRecord rejects non-object', () => {
  assert.equal(validateRatingRecord(null).ok, false);
  assert.equal(validateRatingRecord('x').ok, false);
});

test('summarizeRatings computes means and impact proportions', () => {
  const records = [
    makeRecord({ pairId: 'p1', raterId: 'r1' }),
    makeRecord({ pairId: 'p1', raterId: 'r2', scores: { consistency: 3, coherence: 4, fluency: 4, relevance: 5, safety: 5, satisfaction: 4, usability: 3 } }),
    makeRecord({ documentType: 'preanesthetic-assessment', pairId: 'p2', raterId: 'r1', impact: 'positive' }),
    makeRecord({ documentType: 'preanesthetic-assessment', pairId: 'p2', raterId: 'r2', impact: 'negative' }),
  ];
  const s = summarizeRatings(records);
  assert.equal(s.ok, true);
  const ed = s.byDocumentType['ed-discharge-summary'];
  assert.equal(ed.count, 2);
  assert.equal(ed.raters, 2);
  assert.equal(ed.pairs, 1);
  assert.equal(ed.metrics.consistency.mean, 4);
  assert.equal(ed.metrics.usability.mean, 3);
  assert.equal(ed.impact, undefined);

  const pre = s.byDocumentType['preanesthetic-assessment'];
  assert.equal(pre.impact.total, 2);
  assert.equal(pre.impact.positive, 1);
  assert.equal(pre.impact.negative, 1);
  assert.equal(pre.impact.proportions.positive, 0.5);
  assert.equal(pre.impact.proportions['no-impact'], 0);
});

test('summarizeRatings reports errors for invalid records', () => {
  const s = summarizeRatings([makeRecord({ scores: { consistency: 9 } })]);
  assert.equal(s.ok, false);
  assert.ok(s.errors.length > 0);
});

test('summarizeRatings rejects non-array', () => {
  const s = summarizeRatings('nope');
  assert.equal(s.ok, false);
});

test('validateEvaluationDesign enforces min raters', () => {
  const s = summarizeRatings([makeRecord()]);
  const d = validateEvaluationDesign(s, { minRaters: 2 });
  assert.equal(d.ok, false);
  assert.ok(d.errors.some((e) => e.includes('raters')));
});

test('validateEvaluationDesign passes with 2 raters', () => {
  const s = summarizeRatings([
    makeRecord({ raterId: 'r1' }),
    makeRecord({ raterId: 'r2' }),
  ]);
  const d = validateEvaluationDesign(s, { minRaters: 2 });
  assert.equal(d.ok, true);
});

test('validateEvaluationDesign rejects an empty report', () => {
  const d = validateEvaluationDesign(summarizeRatings([]), { minRaters: 2 });
  assert.equal(d.ok, false);
  assert.ok(d.errors.length > 0);
});

test('candidateRatingsFromEvent reads only user/message text blocks', () => {
  const record = makeRecord();
  const userEvent = {
    type: 'user/message',
    seq: 1,
    time: 0,
    data: { id: 'm1', role: 'user', content: [{ type: 'text', text: JSON.stringify(record) }], source: { kind: 'user' } },
  };
  assert.deepEqual(candidateRatingsFromEvent(userEvent), [record]);
  assert.deepEqual(messageTextBlocks(userEvent.data), [JSON.stringify(record)]);

  const plain = {
    type: 'user/message',
    seq: 2,
    time: 0,
    data: { id: 'm2', role: 'user', content: [{ type: 'text', text: '本轮评价会话无新增评分。' }], source: { kind: 'user' } },
  };
  assert.deepEqual(candidateRatingsFromEvent(plain), []);

  const assistant = {
    type: 'assistant/message',
    seq: 3,
    time: 0,
    data: { message: { id: 'm3', role: 'assistant', content: [{ type: 'text', text: JSON.stringify(record) }], source: { kind: 'model' } } },
    surfaceOp: 'append',
  };
  assert.deepEqual(candidateRatingsFromEvent(assistant), []);
});

// ---- runtimeCheck：在真实 DSH Profile 中执行（不创建假 ctx） ----
function appendUserMessage(session, text, id) {
  return session.append(
    'user/message',
    { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
    { surfaceOp: 'append' },
  );
}

function eventText(event) {
  const data = event && event.data;
  if (!data || !Array.isArray(data.content)) return '';
  return data.content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

export async function runtimeCheck(ctx, assert, { role } = {}) {
  // 宿主自检调用 runtimeCheck(ctx, assert) 时不传 role；独立检查会传 harness.role。
  assert.ok(role === undefined || role === 'evaluationFeedback', '本检查只适用于 evaluationFeedback 角色');
  assert.equal(typeof ctx.reflect.get, 'function', '需要真实 ctx.reflect 读取已注册服务');
  assert.equal(typeof ctx.sessions.create, 'function', '需要真实会话存储');
  assert.equal(typeof ctx.sessionQuery.readSession, 'function', '需要真实异步会话读取');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, `插件应注册带插件前缀的评价服务：${SERVICE_NAME}`);
  for (const method of ['record', 'summary', 'designCheck', 'records', 'reset']) {
    assert.equal(typeof service[method], 'function', `评价服务缺少 ${method}()`);
  }
  service.reset();

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id, '应创建真实会话');
  assert.match(session.header.cwd, /^\//, '真实会话 header.cwd 应为绝对工作目录');

  const appended = [];
  const edR1 = makeRecord({ pairId: 'pair-1', raterId: 'rater-a', scores: { ...makeRecord().scores, consistency: 5 } });
  const edR2 = makeRecord({ pairId: 'pair-1', raterId: 'rater-b', scores: { ...makeRecord().scores, consistency: 3 } });
  const preR1 = makeRecord({ documentType: 'preanesthetic-assessment', pairId: 'pair-2', raterId: 'rater-a', impact: 'no-impact' });

  // 1) 单评分者：真实 user/message 事件被观察；每类 2 名评分者的设计校验失败。
  appendUserMessage(session, JSON.stringify(edR1), 'msg-ed-1');
  appended.push(JSON.stringify(edR1));
  const single = service.summary();
  assert.equal(single.ok, true);
  const edSingle = single.byDocumentType['ed-discharge-summary'];
  assert.equal(edSingle.count, 1, '真实会话事件应被观察并计入 ED 汇总');
  assert.equal(edSingle.raters, 1);
  assert.equal(edSingle.pairs, 1);
  assert.equal(edSingle.metrics.consistency.mean, 5);
  assert.equal(edSingle.impact, undefined, 'ED 出院小结不评决策影响');
  assert.equal(service.designCheck({ minRaters: 2, minPairs: 1 }).ok, false);
  assert.ok(service.designCheck({ minRaters: 2, minPairs: 1 }).errors.join(' ').includes('raters'));

  // 2) 第二名评分者：均值按原文口径（全部评分记录取平均），同一 pairId 只计一个样本对。
  appendUserMessage(session, JSON.stringify(edR2), 'msg-ed-2');
  appended.push(JSON.stringify(edR2));
  const ed = service.summary().byDocumentType['ed-discharge-summary'];
  assert.equal(ed.count, 2);
  assert.equal(ed.raters, 2);
  assert.equal(ed.pairs, 1);
  assert.equal(ed.metrics.consistency.mean, 4);
  assert.equal(ed.metrics.usability.mean, 3);
  assert.equal(service.designCheck({ minRaters: 2, minPairs: 1 }).ok, true);
  assert.equal(service.designCheck({ minRaters: 2, minPairs: 3 }).ok, false);
  assert.ok(service.designCheck({ minRaters: 2, minPairs: 3 }).errors.join(' ').includes('pairs'));

  // 3) 反例：越界评分与 ED 上的 impact 都不得进入汇总或原始记录。
  const invalidUsability = makeRecord({ pairId: 'pair-1', raterId: 'rater-c', scores: { ...makeRecord().scores, usability: 5 } });
  const invalidImpactOnEd = makeRecord({ pairId: 'pair-1', raterId: 'rater-c', impact: 'positive' });
  appendUserMessage(session, JSON.stringify(invalidUsability), 'msg-invalid-usability');
  appended.push(JSON.stringify(invalidUsability));
  appendUserMessage(session, JSON.stringify(invalidImpactOnEd), 'msg-invalid-impact');
  appended.push(JSON.stringify(invalidImpactOnEd));
  assert.equal(service.summary().byDocumentType['ed-discharge-summary'].count, 2, '非法评分不得改变 ED 汇总');
  assert.equal(service.records().length, 2, '非法评分不得进入原始记录');
  assert.equal(service.record(invalidUsability).ok, false, '服务校验接口必须拒绝 usability=5');

  // 4) 麻醉评估：必须带决策影响，按三级计数与比例汇总。
  appendUserMessage(session, JSON.stringify(preR1), 'msg-pre-1');
  appended.push(JSON.stringify(preR1));
  const pre = service.summary().byDocumentType['preanesthetic-assessment'];
  assert.ok(pre, '麻醉评估应单独汇总');
  assert.equal(pre.count, 1);
  assert.equal(pre.impact.total, 1);
  assert.equal(pre.impact.positive, 0);
  assert.equal(pre.impact['no-impact'], 1);
  assert.equal(pre.impact.negative, 0);
  assert.equal(pre.impact.proportions['no-impact'], 1, '决策影响按比例而非均值汇总');

  // 5) 非评分正文与 assistant 消息不得被误收集。
  appendUserMessage(session, '本轮评价会话无新增评分。', 'msg-plain');
  appended.push('本轮评价会话无新增评分。');
  assert.equal(service.records().length, 3, '普通文本不应被当作评分记录');

  // 6) 真实会话日志可异步读回、可无损重放，且每条真实输入只出现一次。
  const snapshot = await ctx.sessionQuery.readSession(session.id);
  assert.ok(snapshot && Array.isArray(snapshot.events), '应能异步读回真实会话事件');
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot.events)), snapshot.events, '会话事件必须可无损重放');
  const userMessages = snapshot.events.filter((event) => event.type === 'user/message');
  assert.equal(userMessages.length, appended.length, '会话中 user/message 数量应等于实际追加数');
  for (const text of appended) {
    assert.equal(userMessages.filter((event) => eventText(event).includes(text)).length, 1, '每条真实输入应只出现一次');
  }
  const injected = snapshot.events.filter((event) => event.type === 'assistant/message' || event.type === 'system/message' || event.type === 'developer/message');
  assert.equal(injected.length, 0, '评价反馈机制不得伪造模型可见消息');

  // 7) 重置后继续观察同一真实会话的新事件。
  service.reset();
  assert.equal(service.records().length, 0, 'reset 应清空汇总');
  assert.deepEqual(Object.keys(service.summary().byDocumentType), [], 'reset 后不应残留文档类型');
  assert.equal(service.designCheck({ minRaters: 2 }).ok, false, '空评价报告不能通过设计校验');
  appendUserMessage(session, JSON.stringify(edR1), 'msg-ed-after-reset');
  const afterReset = service.summary().byDocumentType['ed-discharge-summary'];
  assert.equal(afterReset.count, 1, '重置后仍应观察真实会话事件');
  assert.equal(afterReset.metrics.consistency.mean, 5);

  return { observed: appended.length, summary: service.summary() };
}