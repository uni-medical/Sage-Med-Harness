// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize, embed, cosine, createIndex, classifyFeedback,
  createFeedbackLog, assemblePrompt, apply, name, inject,
} from './index.mjs';

test('tokenize produces 3-grams, short words kept verbatim', () => {
  const t = tokenize('SEIR model');
  // 4 字母词按 3-gram 切分，不保留完整词：与「3-gram + 短词」机制一致。
  assert.ok(t.includes('sei'));
  assert.ok(t.includes('eir'));
  assert.ok(!t.includes('seir'));
  assert.ok(t.includes('mod'));
  assert.ok(t.includes('del'));
  assert.ok(tokenize('SIR it').includes('sir'));
  assert.ok(tokenize('SIR it').includes('it'));
  assert.throws(() => tokenize(42), TypeError);
});

test('embed normalizes vector', () => {
  const v = embed('abc abc');
  let norm = 0;
  for (const x of v.values()) norm += x * x;
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-9);
});

test('cosine of identical vectors is 1', () => {
  const a = embed('waning immunity');
  const b = embed('waning immunity');
  assert.ok(Math.abs(cosine(a, b) - 1) < 1e-9);
  assert.equal(cosine(new Map(), a), 0);
});

test('index search ranks relevant doc first', () => {
  const idx = createIndex();
  idx.add('d1', 'waning immunity and reinfection pathways');
  idx.add('d2', 'numerical stability of euler solver');
  const res = idx.search('waning immunity', 2);
  assert.equal(res[0].id, 'd1');
  assert.ok(res[0].score > res[1].score);
  assert.equal(idx.search('waning immunity', 0).length, 0);
  assert.throws(() => idx.add('', 'x'), TypeError);
  assert.throws(() => idx.add('x', '   '), TypeError);
  assert.throws(() => idx.search('x', -1), TypeError);
  assert.equal(idx.remove('d1'), true);
  assert.equal(idx.remove('d1'), false);
});

test('feedback log dedupes and caps', () => {
  const log = createFeedbackLog({ maxEntries: 2 });
  assert.equal(log.append('missing waning flow').added, true);
  assert.equal(log.append('missing waning flow').added, false);
  log.append('nan in solver');
  log.append('scenario ordering wrong');
  assert.equal(log.size(), 2);
  assert.equal(log.list()[0].text, 'nan in solver');
  assert.throws(() => log.append(''), TypeError);
});

test('feedback seq stays unique and increasing after capacity overflow', () => {
  const log = createFeedbackLog({ maxEntries: 3 });
  for (let i = 1; i <= 10; i += 1) log.append('audit feedback ' + i);
  const seqs = log.list().map((entry) => entry.seq);
  assert.deepEqual(seqs, [8, 9, 10]);
  assert.equal(new Set(seqs).size, seqs.length);
  log.clear();
  assert.equal(log.append('after clear').entry.seq, 1);
});

test('classifyFeedback categories', () => {
  assert.equal(classifyFeedback('invalid transition S->R'), 'structural');
  assert.equal(classifyFeedback('NaN in tensor shape'), 'execution');
  assert.equal(classifyFeedback('scenario ordering violated'), 'validation');
  assert.equal(classifyFeedback('scenario ordering of projected infections is inverted'), 'validation');
  assert.equal(classifyFeedback('inf detected in solver output'), 'execution');
  assert.equal(classifyFeedback('misc note'), 'other');
});

test('assemblePrompt includes sections and truncates', () => {
  const out = assemblePrompt({
    scenario: 'COVID booster scenario',
    constraints: ['non-negative states'],
    retrieved: [{ id: 'k1', text: 'waning immunity', score: 0.9 }],
    feedback: [{ seq: 1, kind: 'structural', text: 'add waning flow' }],
    maxChars: 10000,
  });
  assert.ok(out.includes('## Scenario'));
  assert.ok(out.includes('## Constraints'));
  assert.ok(out.includes('## Retrieved Domain Knowledge'));
  assert.ok(out.includes('## Accumulated Verification Feedback'));
  assert.ok(out.includes('- [k1 score=0.900] waning immunity'));
  assert.ok(out.includes('- (#1 structural) add waning flow'));
  const short = assemblePrompt({ scenario: 'x'.repeat(500), maxChars: 100 });
  assert.ok(short.length <= 100);
  assert.ok(short.endsWith('[truncated]'));
  assert.ok(short.startsWith('## Scenario'));
  assert.throws(() => assemblePrompt({}), TypeError);
});

test('apply registers service and live context on a stub ctx', async () => {
  assert.equal(name, 'esm-rag-context');
  assert.deepEqual(inject, ['systemPrompt']);
  const provided = new Map();
  const contexts = [];
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: { context: (entry) => contexts.push(entry) },
  };
  const svc = apply(ctx, { topK: 2, maxFeedback: 4, maxChars: 1000 });
  assert.equal(provided.get('esmRagContext'), svc);
  assert.deepEqual(contexts.map((entry) => entry.name), ['esmRagContext:prompt']);
  svc.setScenario('waning immunity scenario');
  svc.addFeedback('missing waning flow');
  assert.ok(contexts[0].text().includes('missing waning flow'));
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 宿主已安装并 apply 本插件，因此这里通过 ctx.reflect.get 使用已安装实例，
// 不得再次调用 apply（否则 cordis 重复注册同名服务）。
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.systemPrompt, 'ctx.systemPrompt required');
  let svc;
  try {
    svc = ctx.reflect.get('esmRagContext');
  } catch (error) {
    assert.fail('插件服务 esmRagContext 未注册：' + (error && error.message ? error.message : error));
  }
  assert.ok(svc && typeof svc === 'object', 'ctx.reflect.get 必须返回已安装服务实例');
  for (const method of ['setScenario', 'setConstraints', 'addKnowledge', 'removeKnowledge', 'searchKnowledge', 'addFeedback', 'listFeedback', 'clearFeedback', 'buildPrompt', 'stats']) {
    assert.equal(typeof svc[method], 'function', '服务必须提供 ' + method + '()');
  }

  const contextText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const contexts = (assembled && assembled.contexts) || [];
    const mine = contexts.filter((entry) => entry && entry.name === 'esmRagContext:prompt');
    assert.equal(mine.length, 1, '真实 assemble 结果中必须恰好有一个 esmRagContext:prompt 上下文');
    return mine[0].text;
  };

  try {
    // 干净起点，使用真实服务方法
    svc.setScenario('');
    svc.setConstraints([]);
    svc.clearFeedback();
    for (const id of ['self-k1', 'self-k2', 'self-big']) svc.removeKnowledge(id);

    // 1) 空状态：context 真实进入 assemble，不虚构情景
    const emptyText = await contextText();
    assert.ok(emptyText.includes('## Scenario'));
    assert.ok(emptyText.includes('(no scenario set)'));
    assert.equal(svc.stats().knowledge, 0);
    assert.equal(svc.stats().feedback, 0);

    // 2) 向量索引检索：top-k、分数、排序、增删与拒绝路径
    svc.setScenario('SELF-AUDIT high immune escape with waning immunity and booster vaccination');
    svc.setConstraints(['non-negative compartments', 'population mass conservation']);
    svc.addKnowledge('self-k1', 'waning immunity permits reinfection through an R to S transition');
    svc.addKnowledge('self-k2', 'explicit euler solver numerical stability requires a small time step');
    const hits = svc.searchKnowledge('waning immunity reinfection', 1);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'self-k1');
    assert.ok(hits[0].score > 0 && hits[0].score <= 1 + 1e-9);
    assert.equal(svc.searchKnowledge('waning immunity', 0).length, 0);
    assert.throws(() => svc.searchKnowledge('waning', -1), TypeError);
    assert.throws(() => svc.addKnowledge('', 'text'), TypeError);
    assert.throws(() => svc.addKnowledge('self-x', '   '), TypeError);
    assert.throws(() => svc.setConstraints('not-an-array'), TypeError);
    assert.throws(() => svc.addFeedback(''), TypeError);

    // 3) 四段组装 + 按分数排序的检索片段
    const retrievedText = await contextText();
    assert.ok(retrievedText.includes('## Constraints'));
    assert.ok(retrievedText.includes('- non-negative compartments'));
    assert.ok(retrievedText.includes('## Retrieved Domain Knowledge'));
    assert.ok(retrievedText.includes('waning immunity permits reinfection'));
    assert.match(retrievedText, /\[self-k1 score=\d\.\d{3}\]/);
    assert.ok(
      retrievedText.indexOf('waning immunity permits reinfection') <
        retrievedText.indexOf('explicit euler solver numerical stability'),
    );

    // 4) 知识移除后立即从下一次组装消失
    assert.equal(svc.removeKnowledge('self-k2'), true);
    assert.equal(svc.removeKnowledge('self-k2'), false);
    assert.ok(!(await contextText()).includes('explicit euler solver numerical stability'));

    // 5) 反馈 append/去重/分类/顺序
    const first = svc.addFeedback('invalid transition S->R without infection');
    assert.equal(first.added, true);
    assert.equal(first.entry.kind, 'structural');
    const duplicate = svc.addFeedback('invalid transition S->R without infection');
    assert.equal(duplicate.added, false);
    assert.equal(svc.listFeedback().length, 1);
    svc.addFeedback('NaN detected in solver tensor shape');
    svc.addFeedback('scenario ordering of projected infections is inverted');
    svc.addFeedback('misc note for the audit');
    const feedbackText = await contextText();
    assert.ok(feedbackText.includes('## Accumulated Verification Feedback'));
    assert.match(feedbackText, /\(#1 structural\)/);
    assert.match(feedbackText, /\(#2 execution\)/);
    assert.match(feedbackText, /\(#3 validation\)/);
    assert.match(feedbackText, /\(#4 other\)/);
    assert.equal(feedbackText.split('invalid transition S->R without infection').length - 1, 1);
    assert.ok(
      feedbackText.indexOf('invalid transition S->R without infection') <
        feedbackText.indexOf('NaN detected in solver tensor shape'),
    );

    // 6) text 回调实时刷新：新反馈立即出现在下一次真实 assemble
    svc.addFeedback('missing waning immunity flow for the immune escape scenario');
    const liveText = await contextText();
    assert.ok(liveText.includes('missing waning immunity flow for the immune escape scenario'));
    assert.match(liveText, /\(#5 structural\)/);

    // 7) 容量上限：溢出丢弃最旧、保留最新；seq 仍唯一递增
    svc.clearFeedback();
    assert.ok(!(await contextText()).includes('missing waning immunity flow for the immune escape scenario'));
    for (let index = 1; index <= 70; index += 1) {
      svc.addFeedback('self feedback entry ' + index + ' scenario ordering');
    }
    const kept = svc.listFeedback();
    assert.ok(kept.length > 0 && kept.length < 70);
    assert.equal(kept[kept.length - 1].text, 'self feedback entry 70 scenario ordering');
    assert.ok(!kept.some((entry) => entry.text === 'self feedback entry 1 scenario ordering'));
    const seqs = kept.map((entry) => entry.seq);
    assert.equal(new Set(seqs).size, seqs.length, 'seq 必须唯一：' + JSON.stringify(seqs));
    for (let index = 1; index < seqs.length; index += 1) {
      assert.ok(seqs[index] > seqs[index - 1], 'seq 必须递增：' + JSON.stringify(seqs));
    }
    const cappedText = await contextText();
    assert.ok(cappedText.includes('self feedback entry 70 scenario ordering'));
    assert.ok(!cappedText.includes('self feedback entry 1 scenario ordering'));

    // 8) 长度控制：超长检索片段被显式截断，移除后恢复
    svc.addKnowledge('self-big', 'waning immunity immune escape booster vaccination '.repeat(4000));
    const truncatedText = await contextText();
    assert.ok(truncatedText.length < 200000);
    assert.ok(truncatedText.endsWith('[truncated]'));
    assert.ok(truncatedText.startsWith('## Scenario'));
    svc.removeKnowledge('self-big');
    const restoredText = await contextText();
    assert.ok(!restoredText.endsWith('[truncated]'));
    assert.ok(restoredText.includes('self feedback entry 70 scenario ordering'));
  } finally {
    // 收尾：恢复无状态，避免影响同一 Profile 的后续检查
    svc.setScenario('');
    svc.setConstraints([]);
    svc.clearFeedback();
    for (const id of ['self-k1', 'self-k2', 'self-big']) svc.removeKnowledge(id);
  }
}