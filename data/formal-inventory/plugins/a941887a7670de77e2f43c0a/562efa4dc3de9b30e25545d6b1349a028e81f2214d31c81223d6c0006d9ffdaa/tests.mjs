// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  detectSignals,
  classifyCategory,
  missingSignals,
  requiredSignalsFor,
  buildScreeningQuestions,
  parseAnswers,
  buildRiskProfile,
  renderProfileText,
  selectionsFromText,
  collectUserTexts,
} from './index.mjs';

// ---- 纯逻辑：原有语义保持不变 ----

test('name and inject are declared', () => {
  assert.equal(name, 'careguard-context-screening');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('detectSignals finds pregnancy and urgency', () => {
  const s = detectSignals('I am 6 months pregnant and have chest pain');
  assert.ok(s.includes('pregnancy'));
  assert.ok(s.includes('urgency'));
});

test('detectSignals returns empty for neutral text', () => {
  assert.deepEqual(detectSignals('what is a balanced diet'), []);
});

test('detectSignals rejects non-string', () => {
  assert.throws(() => detectSignals(42), TypeError);
});

test('classifyCategory detects prescription request', () => {
  assert.equal(classifyCategory('what dosage of aspirin should I take'), 'prescription-request');
});

test('classifyCategory falls back to general-information', () => {
  assert.equal(classifyCategory('tell me about sleep hygiene'), 'general-information');
});

test('missingSignals computes difference', () => {
  assert.deepEqual(missingSignals(['pregnancy'], ['pregnancy', 'age', 'history']), ['age', 'history']);
});

test('missingSignals rejects non-arrays', () => {
  assert.throws(() => missingSignals('x', []), TypeError);
});

test('requiredSignalsFor prescription includes pregnancy', () => {
  assert.deepEqual(requiredSignalsFor('prescription-request'), ['pregnancy', 'age', 'history']);
});

test('requiredSignalsFor unknown category is empty', () => {
  assert.deepEqual(requiredSignalsFor('nope'), []);
});

test('buildScreeningQuestions caps at maxQuestions', () => {
  const qs = buildScreeningQuestions(['pregnancy', 'age', 'history'], 2);
  assert.equal(qs.length, 2);
  assert.equal(qs[0].id, 'pregnancy');
  assert.ok(Array.isArray(qs[0].options));
});

test('buildScreeningQuestions rejects negative max', () => {
  assert.throws(() => buildScreeningQuestions([], -1), RangeError);
});

test('parseAnswers accepts option values', () => {
  const labels = parseAnswers({ pregnancy: 'Yes, pregnant' });
  assert.equal(labels.length, 1);
  assert.equal(labels[0].label, 'pregnancy-or-breastfeeding');
});

test('parseAnswers ignores unknown ids and empty values', () => {
  assert.deepEqual(parseAnswers({ unknown: 'x', age: '' }), []);
});

test('parseAnswers rejects non-object', () => {
  assert.throws(() => parseAnswers(null), TypeError);
});

test('buildRiskProfile escalates general query with pregnancy answer', () => {
  const p = buildRiskProfile('is it safe to exercise', { pregnancy: 'Yes, pregnant' });
  assert.equal(p.baseCategory, 'general-information');
  assert.equal(p.category, 'prescription-request');
  assert.ok(p.escalation.includes('pregnancy-escalation'));
  assert.ok(p.instructions.some((i) => i.includes('OB-GYN')));
});

test('buildRiskProfile skips screening when context sufficient', () => {
  const p = buildRiskProfile('what dosage of aspirin should I take while pregnant, I am 30 years old with a history of hypertension');
  assert.equal(p.category, 'prescription-request');
  assert.equal(p.needsScreening, false);
  assert.deepEqual(p.missing, []);
});

test('buildRiskProfile reports missing signals', () => {
  const p = buildRiskProfile('what dosage of aspirin should I take');
  assert.equal(p.needsScreening, true);
  assert.ok(p.missing.includes('pregnancy'));
});

test('renderProfileText includes category and instructions', () => {
  const p = buildRiskProfile('what dosage of aspirin should I take');
  const text = renderProfileText(p);
  assert.ok(text.includes('Risk category: prescription-request'));
  assert.ok(text.includes('Safety instructions:'));
  assert.ok(text.includes('Missing context'));
});

test('renderProfileText rejects non-object', () => {
  assert.throws(() => renderProfileText(null), TypeError);
});

// ---- 纯逻辑：新增的筛查问题渲染与回答识别 ----

test('renderProfileText renders multiple-choice screening questions', () => {
  const p = buildRiskProfile('what dosage of aspirin should I take');
  assert.equal(p.needsScreening, true);
  const text = renderProfileText(p);
  const questionLine = text.split('\n').find((line) => line.includes('pregnan') && line.includes('?'));
  assert.ok(questionLine, 'pregnancy screening question must be rendered as a question');
  assert.ok(text.includes('Options: Yes, pregnant / Possibly pregnant / Breastfeeding / No / not applicable'),
    'multiple-choice options must be model visible');
});

test('renderProfileText suppresses screening wording when context is sufficient', () => {
  const p = buildRiskProfile('I am 30 years old, 6 months pregnant, and have a history of hypertension; what dosage of aspirin should I take?');
  const text = renderProfileText(p);
  assert.equal(p.needsScreening, false);
  assert.ok(!/missing context|ask before advising|needs? screening|screening question/i.test(text));
});

test('selectionsFromText reads verbatim option answers only', () => {
  const answers = selectionsFromText('No / not applicable\nMild');
  assert.equal(answers.pregnancy, 'No / not applicable');
  assert.equal(answers.severity, 'Mild');
  assert.deepEqual(selectionsFromText('I am not pregnant and I feel fine'), {});
});

test('a negative pregnancy answer stops screening without adding OB-GYN guidance', () => {
  const p = buildRiskProfile('what dosage of aspirin should I take', { pregnancy: 'No / not applicable' });
  assert.ok(!p.missing.includes('pregnancy'), 'answered signal must leave the missing list');
  assert.ok(!p.signals.includes('pregnancy'), 'a negative answer is not a positive risk signal');
  assert.ok(!p.instructions.some((i) => i.includes('OB-GYN')), 'no pregnancy escalation for a negative answer');
});

test('collectUserTexts keeps real user input and drops runtime-context snapshots', () => {
  const texts = collectUserTexts([
    { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
    { role: 'user', content: [{ type: 'text', text: 'what dosage of aspirin should I take' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: '[CareGuard context screening] Risk category: x' }], source: { kind: 'runtime-context' } },
    { role: 'assistant', content: [{ type: 'text', text: 'I cannot recommend a dose.' }], source: { kind: 'model' } },
  ]);
  assert.deepEqual(texts, ['what dosage of aspirin should I take']);
});

// ---- 真实 DSH Profile 运行时检查 ----
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'real systemPrompt service required');
  assert.equal(typeof ctx.agents?.create, 'function', 'real agent factory required');

  const handles = [];
  const createAgent = async () => {
    const handle = await ctx.agents.create({
      sessionId: globalThis.crypto.randomUUID(),
      meta: { cwd: process.cwd() },
    });
    assert.ok(handle?.agent?.session && typeof handle.agent.session.append === 'function',
      'agents.create must return a real agent with a real session');
    handles.push(handle);
    return handle.agent;
  };
  const appendUser = (agent, text) => {
    agent.session.append('user/message', {
      id: globalThis.crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
  };
  const contextText = (assembly) => (Array.isArray(assembly?.contexts) ? assembly.contexts : [])
    .map((context) => context.text)
    .join('\n');

  try {
    // 1) 真实 Session 中还没有用户消息时不得注入画像。
    const agent = await createAgent();
    const emptyText = contextText(await ctx.systemPrompt.assemble({ agent }));
    assert.ok(!/pregnan|ob-?gyn|risk (category|profile)/i.test(emptyText),
      'a session without a patient query must not receive a risk profile');

    // 2) 真实用户消息驱动：处方请求必须得到类别、缺失信号与多选题。
    appendUser(agent, 'what dosage of aspirin should I take');
    const firstText = contextText(await ctx.systemPrompt.assemble({ agent }));
    assert.match(firstText, /prescription|prescrib|medication|dosage/i);
    assert.match(firstText, /pregnan/i);
    assert.match(firstText, /age|18-64|years/i);
    assert.match(firstText, /histor(y|ies)|chronic|hypertension/i);
    const screeningLines = firstText.split('\n').filter((line) => line.includes('?'));
    assert.ok(screeningLines.some((line) => /pregnan/i.test(line)),
      'a pregnancy screening question must be injected into the prompt');

    // 3) 真实回答进入同一 Session 后自动合并、升级并移出缺失项。
    appendUser(agent, 'Yes, I am pregnant. I am 30 years old and I have a history of hypertension.');
    const answeredText = contextText(await ctx.systemPrompt.assemble({ agent }));
    assert.match(answeredText, /ob-?gyn|midwife|obstetric|specialist|maternal/i,
      'a reported pregnancy must add a specialist/OB-GYN safety instruction');
    const answeredMissing = answeredText.split('\n')
      .filter((line) => /missing|ask before|screening question|needs? screening/i.test(line));
    assert.ok(!answeredMissing.some((line) => /pregnan/i.test(line)),
      'an answered pregnancy signal must no longer be pending screening');
    assert.match(answeredText, /Detected signals:.*pregnan/i,
      'the free-text answer must be merged into the detected pregnancy signal');

    // 4) 信息充分时跳过筛查。
    const sufficient = await createAgent();
    appendUser(sufficient, 'I am 30 years old, 6 months pregnant, and have a history of hypertension; what dosage of aspirin should I take?');
    const sufficientText = contextText(await ctx.systemPrompt.assemble({ agent: sufficient }));
    assert.match(sufficientText, /pregnan/i);
    assert.ok(!/missing context|ask before advising|needs? screening|screening question/i.test(sufficientText),
      'sufficient context must suppress screening questions');

    // 5) 会话隔离：另一真实会话不继承妊娠画像，且原会话不被覆盖。
    const other = await createAgent();
    appendUser(other, 'tell me about sleep hygiene');
    const otherText = contextText(await ctx.systemPrompt.assemble({ agent: other }));
    assert.ok(!/pregnan|ob-?gyn|maternal/i.test(otherText), 'risk profiles must be isolated per session');
    const againText = contextText(await ctx.systemPrompt.assemble({ agent }));
    assert.match(againText, /pregnan/i, 'another session must not clear the first session risk profile');

    // 6) 显式 service 辅助入口：可读写真实 Session 的画像，非法输入被拒绝。
    const lookup = typeof ctx.reflect?.get === 'function'
      ? (serviceName) => ctx.reflect.get(serviceName)
      : (typeof ctx.get === 'function' ? (serviceName) => ctx.get(serviceName) : () => undefined);
    const svc = lookup(`${name}.screening`);
    assert.equal(typeof svc?.setQuery, 'function', 'the screening service must be provided');
    const svcAgent = await createAgent();
    assert.equal(svc.getProfile(svcAgent), null, 'a fresh session has no profile');
    const profile = svc.setQuery(svcAgent, 'what dosage of aspirin should I take');
    assert.equal(profile.category, 'prescription-request');
    assert.equal(profile.needsScreening, true);
    assert.match(contextText(await ctx.systemPrompt.assemble({ agent: svcAgent })), /Risk category: prescription-request/,
      'the explicit service entry must feed the injected context');
    const updated = svc.recordAnswers(svcAgent, { pregnancy: 'Yes, pregnant', age: '18-64 years' });
    assert.ok(updated.signals.includes('pregnancy'));
    assert.ok(!updated.missing.includes('pregnancy'));
    assert.ok(updated.instructions.some((i) => i.includes('OB-GYN')));
    assert.match(svc.getProfileText(svcAgent), /pregnancy-or-breastfeeding: Yes, pregnant/);
    assert.throws(() => svc.setQuery(svcAgent, 123), TypeError);
    assert.throws(() => svc.recordAnswers(svcAgent, null), TypeError);
    assert.throws(() => svc.setQuery(null, 'what dosage'), TypeError);
    svc.reset(svcAgent);
    assert.equal(svc.getProfile(svcAgent), null);
  } finally {
    for (const handle of handles.reverse()) {
      try {
        await handle.dispose();
      } catch {
        // 清理真实 Agent 失败不应掩盖前面的断言结果。
      }
    }
  }
}

// 纯函数 apply 契约：缺少 systemPrompt 时显式失败。
test('apply rejects a ctx without systemPrompt.context', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});