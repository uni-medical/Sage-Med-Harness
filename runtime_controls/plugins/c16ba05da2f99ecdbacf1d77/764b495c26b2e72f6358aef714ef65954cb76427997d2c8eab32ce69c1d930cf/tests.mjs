// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeText,
  tokenize,
  bleu,
  rougeL,
  lcsLength,
  meteor,
  clinicalEfficacy,
  makeKeywordExtractor,
  evaluateReport,
  parseStance,
  shouldContinue,
  buildFeedbackReport,
  evaluateAblation,
  evaluateFellowCountSweep,
  toolCallSignature,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'march-evaluation-feedback');
  assert.deepEqual(inject, []);
});

test('normalizeText lowercases and strips punctuation', () => {
  assert.equal(normalizeText('Hello, World!'), 'hello world');
  assert.equal(normalizeText('  A  B  '), 'a b');
  assert.throws(() => normalizeText(42), TypeError);
});

test('tokenize splits on whitespace', () => {
  assert.deepEqual(tokenize('the lung is clear'), ['the', 'lung', 'is', 'clear']);
  assert.deepEqual(tokenize(''), []);
});

test('bleu identical strings gives 1', () => {
  const r = bleu('the lung is clear', 'the lung is clear');
  assert.ok(Math.abs(r.bleu - 1) < 1e-9);
  assert.equal(r.brevityPenalty, 1);
});

test('bleu disjoint strings is smoothed above zero', () => {
  // Chen & Cherry 平滑：没有任何 n-gram 命中时 BLEU 仍留极小正值（log 平滑），
  // 因此这里断言「大于 0 且显著小于 1」，而不是错误地期望恰好 0。
  const r = bleu('alpha beta gamma delta', 'one two three four');
  assert.ok(r.bleu > 0);
  assert.ok(r.bleu < 0.5);
  assert.equal(r.brevityPenalty, 1);
});

test('bleu4 requires four tokens to reach 1', () => {
  // 只有 3 个词时 4-gram 不存在，平滑会压低分数；同一 4 词句给出精确 1。
  const three = bleu('a b c', 'a b c');
  assert.ok(three.bleu < 1);
  const four = bleu('a lung nodule is present', 'a lung nodule is present');
  assert.ok(Math.abs(four.bleu - 1) < 1e-9);
});

test('bleu brevity penalty applies for short candidate', () => {
  const r = bleu('a b c d e f', 'a b');
  assert.ok(r.brevityPenalty < 1);
  assert.ok(r.bleu < 1);
});

test('bleu rejects invalid maxN', () => {
  assert.throws(() => bleu('a', 'a', 0), RangeError);
  assert.throws(() => bleu('a', 'a', 1.5), RangeError);
});

test('lcsLength basic', () => {
  assert.equal(lcsLength(['a', 'b', 'c'], ['a', 'c']), 2);
  assert.equal(lcsLength([], ['a']), 0);
});

test('rougeL identical gives f=1', () => {
  const r = rougeL('a b c d', 'a b c d');
  assert.ok(Math.abs(r.f - 1) < 1e-9);
});

test('rougeL partial overlap', () => {
  const r = rougeL('a b c d', 'a b x y');
  // lcs = 2, precision = 2/4, recall = 2/4, f = 0.5
  assert.ok(Math.abs(r.precision - 0.5) < 1e-9);
  assert.ok(Math.abs(r.recall - 0.5) < 1e-9);
  assert.ok(Math.abs(r.f - 0.5) < 1e-9);
});

test('rougeL rejects invalid beta', () => {
  assert.throws(() => rougeL('a', 'a', 0), RangeError);
});

test('meteor identical is near 1 (chunk penalty only)', () => {
  // alpha=0.9 的 F-mean：完全一致时只保留分块惩罚，分数接近但不等于 1。
  const r = meteor('a b c', 'a b c');
  assert.ok(r.score > 0.95);
  assert.ok(r.score <= 1);
  assert.ok(Math.abs(r.precision - 1) < 1e-9);
  assert.ok(Math.abs(r.recall - 1) < 1e-9);
});

test('meteor disjoint gives 0', () => {
  const r = meteor('a b c', 'x y z');
  assert.equal(r.score, 0);
});

test('clinicalEfficacy perfect match', () => {
  const extractor = (t) => (t.includes('effusion') ? ['pleural effusion'] : []);
  const r = clinicalEfficacy('pleural effusion present', 'pleural effusion seen', extractor);
  assert.equal(r.precision, 1);
  assert.equal(r.recall, 1);
  assert.equal(r.f1, 1);
});

test('clinicalEfficacy partial', () => {
  const extractor = (t) => {
    const out = [];
    if (t.includes('effusion')) out.push('pleural effusion');
    if (t.includes('nodule')) out.push('lung nodule');
    return out;
  };
  const r = clinicalEfficacy('pleural effusion and lung nodule', 'pleural effusion', extractor);
  assert.equal(r.precision, 1);
  assert.equal(r.recall, 0.5);
  assert.ok(Math.abs(r.f1 - 2 / 3) < 1e-9);
});

test('clinicalEfficacy rejects missing extractor', () => {
  assert.throws(() => clinicalEfficacy('a', 'b', null), TypeError);
});

test('makeKeywordExtractor finds labels', () => {
  const ex = makeKeywordExtractor({
    'pleural effusion': ['pleural effusion'],
    'lung nodule': ['nodule'],
  });
  assert.deepEqual(ex('There is a pleural effusion and a nodule').sort(), [
    'lung nodule',
    'pleural effusion',
  ]);
  assert.deepEqual(ex('normal study'), []);
});

test('makeKeywordExtractor rejects bad map', () => {
  assert.throws(() => makeKeywordExtractor(null), TypeError);
  assert.throws(() => makeKeywordExtractor({ x: [] }), TypeError);
});

test('evaluateReport combines metrics', () => {
  const ex = makeKeywordExtractor({ 'lung nodule': ['nodule'] });
  const sentence = 'a lung nodule is present';
  const m = evaluateReport(sentence, sentence, { extractor: ex });
  assert.ok(Math.abs(m.bleu4 - 1) < 1e-9);
  assert.ok(Math.abs(m.rougeL - 1) < 1e-9);
  assert.ok(Math.abs(m.ceF1 - 1) < 1e-9);
  assert.ok(m.meteor > 0.95);
});

test('parseStance validates', () => {
  const s = parseStance({ answer: 'agree', confidence: 2, reason: 'ok', evidences: ['e'] });
  assert.equal(s.answer, 'agree');
  assert.equal(s.confidence, 2);
  assert.throws(() => parseStance({ answer: 'maybe', confidence: 1 }), RangeError);
  assert.throws(() => parseStance({ answer: 'agree', confidence: 4 }), RangeError);
  assert.throws(() => parseStance(null), TypeError);
});

test('shouldContinue all agree stops', () => {
  const r = shouldContinue([
    { answer: 'agree', confidence: 3 },
    { answer: 'agree', confidence: 2 },
  ]);
  assert.equal(r.continue, false);
  assert.equal(r.rule, 'all-agree');
});

test('shouldContinue majority disagree continues', () => {
  const r = shouldContinue([
    { answer: 'disagree', confidence: 1 },
    { answer: 'disagree', confidence: 1 },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(r.continue, true);
  assert.equal(r.rule, 'majority-disagree');
});

test('shouldContinue strong opposition with evidence continues', () => {
  const r = shouldContinue([
    { answer: 'disagree', confidence: 3, evidences: ['x'] },
    { answer: 'agree', confidence: 3 },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(r.continue, true);
  assert.equal(r.rule, 'strong-opposition-with-evidence');
});

test('shouldContinue weak opposition without evidence stops', () => {
  const r = shouldContinue([
    { answer: 'disagree', confidence: 1, evidences: [] },
    { answer: 'agree', confidence: 3 },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(r.continue, false);
  assert.equal(r.rule, 'weak-opposition-without-evidence');
});

test('shouldContinue rejects empty', () => {
  assert.throws(() => shouldContinue([]), TypeError);
});

test('buildFeedbackReport attributes introduced terms', () => {
  const report = buildFeedbackReport({
    attendingReport: 'the lung shows a nodule and effusion',
    previousReport: 'the lung is clear',
    fellows: [
      { id: 'f1', report: 'the lung shows a nodule', stance: { answer: 'agree', confidence: 3 } },
      { id: 'f2', report: 'the lung shows effusion', stance: { answer: 'disagree', confidence: 3, evidences: ['e'] } },
    ],
  });
  assert.ok(report.keyFindings.includes('nodule'));
  assert.ok(report.keyFindings.includes('effusion'));
  assert.ok(!report.keyFindings.includes('clear'));
  assert.equal(report.attributions.length, 2);
  assert.equal(report.instructions.length, 2);
  assert.ok(report.instructions[1].includes('高置信度反对'));
});

test('buildFeedbackReport rejects bad input', () => {
  assert.throws(() => buildFeedbackReport({ attendingReport: 1, fellows: [] }), TypeError);
  assert.throws(() => buildFeedbackReport({ attendingReport: 'x', fellows: [] }), TypeError);
});

test('evaluateAblation averages per config', () => {
  const ex = makeKeywordExtractor({ 'lung nodule': ['nodule'] });
  const sentence = 'a lung nodule is present';
  const res = evaluateAblation(
    [
      {
        reference: sentence,
        candidates: { 'resident-only': sentence, 'mr-ma': sentence },
      },
    ],
    { extractor: ex },
  );
  assert.ok(Math.abs(res['resident-only'].ceF1 - 1) < 1e-9);
  assert.ok(Math.abs(res['mr-ma'].bleu4 - 1) < 1e-9);
});

test('evaluateAblation rejects empty', () => {
  assert.throws(() => evaluateAblation([]), TypeError);
});

test('evaluateFellowCountSweep sorts counts', () => {
  const res = evaluateFellowCountSweep([
    { reference: 'a lung nodule is present', byFellowCount: { 3: 'a lung nodule is present', 1: 'a lung' } },
  ]);
  assert.equal(res.length, 2);
  assert.equal(res[0].fellowCount, 1);
  assert.equal(res[1].fellowCount, 3);
  assert.ok(Math.abs(res[1].bleu4 - 1) < 1e-9);
});

test('evaluateFellowCountSweep rejects bad count', () => {
  assert.throws(
    () => evaluateFellowCountSweep([{ reference: 'a', byFellowCount: { 0: 'a' } }]),
    RangeError,
  );
});

test('toolCallSignature keys on tool name and raw arguments', () => {
  const a = toolCallSignature({ name: 'bash', arguments: '{"command":"a"}' });
  const b = toolCallSignature({ name: 'bash', arguments: '{"command":"a"}' });
  const otherArgs = toolCallSignature({ name: 'bash', arguments: '{"command":"b"}' });
  const otherName = toolCallSignature({ name: 'read', arguments: '{"command":"a"}' });
  assert.equal(a, b);
  assert.ok(a !== otherArgs);
  assert.ok(a !== otherName);
});

test('session/event mapping follows the real host event contract', () => {
  // 真实宿主：tool/call.data.arguments 是原始 JSON 字符串；usage 在 assistant/message.data；
  // 压缩失败是带 error 的 compaction/end。
  const handlers = new Map();
  const provided = new Map();
  const ctx = {
    on(type, fn) {
      handlers.set(type, fn);
    },
    provide(serviceName, value) {
      provided.set(serviceName, value);
    },
  };
  const service = apply(ctx);
  assert.equal(provided.get('marchEvalService'), service);

  const session = { id: 'session-unit-1' };
  const emit = (type, data) => {
    const handler = handlers.get('session/event');
    assert.equal(typeof handler, 'function');
    handler(session, { type, data });
  };

  const sameArgs = JSON.stringify({ command: 'printf alpha', description: 'alpha probe' });
  emit('turn/start', { turn: 0 });
  emit('step/start', { turn: 0, step: 0 });
  for (let i = 0; i < 3; i += 1) {
    emit('tool/call', { turn: 0, step: 0, callId: `call-same-${i}`, name: 'bash', arguments: sameArgs });
  }
  emit('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-other',
    name: 'bash',
    arguments: JSON.stringify({ command: 'printf beta', description: 'beta probe' }),
  });
  emit('assistant/message', { turn: 0, step: 0, usage: { inputTokens: 7, outputTokens: 3 } });
  emit('compaction/end', { compactionId: 'compaction-bad', turn: null, error: 'summarizer failed' });
  emit('compaction/end', { compactionId: 'compaction-ok', turn: 0 });
  emit('turn/end', { turn: 0, reason: 'completed' });

  const m = service.metrics('session-unit-1');
  assert.equal(m.turns, 1);
  assert.equal(m.steps, 1);
  assert.equal(m.toolCalls, 4);
  assert.equal(m.repeatedToolCalls, 1);
  assert.equal(m.failedCompactions, 1);
  assert.equal(m.events, 10);
  assert.equal(m.inputTokens, 7);
  assert.equal(m.outputTokens, 3);
  assert.equal(m.totalTokens, 10);
  assert.equal(service.metrics('unknown-session'), null);
});

test('recordStances validates before mutating state', () => {
  const provided = new Map();
  const ctx = { on() {}, provide(serviceName, value) { provided.set(serviceName, value); } };
  const service = apply(ctx);
  assert.throws(() => service.recordStances('session-unit-2', []), TypeError);
  assert.throws(
    () => service.recordStances('session-unit-2', [{ answer: 'maybe', confidence: 1 }]),
    RangeError,
  );
  // 非法输入没有副作用：该会话仍未被跟踪。
  assert.equal(service.latestFeedback('session-unit-2'), null);
});

/* ------------------------------------------------------------------ *
 * 真实 DSH Profile 运行检查
 * ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, info = {}) {
  // 角色一致性由独立检查（--checks）自己断言；某些原生契约包装器不传 role 元信息，
  // 因此这里只在调用方显式给出时核对，避免把「未传参」误判为角色不符。
  if (info && info.role !== undefined) assert.equal(info.role, 'evaluationFeedback');

  // 1. 服务已注册且可读（真实宿主用 ctx.reflect.get 读取服务）
  const service = ctx.reflect.get('marchEvalService');
  assert.ok(service, 'marchEvalService must be provided');
  assert.equal(typeof service.metrics, 'function');
  assert.equal(typeof service.recordStances, 'function');
  assert.equal(typeof service.recordFeedback, 'function');
  assert.equal(typeof service.latestFeedback, 'function');
  assert.equal(typeof service.evaluateReport, 'function');

  // 2. 创建真实 session 并发布原生事件（字段形状按真实宿主契约）
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string', 'real session id required');
  assert.equal(service.latestFeedback(session.id), null);

  const sameArgs = JSON.stringify({ command: 'printf alpha', description: 'alpha probe' });
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  for (let i = 0; i < 3; i += 1) {
    session.append('tool/call', {
      turn: 0,
      step: 0,
      callId: `call-same-${i}`,
      name: 'bash',
      arguments: sameArgs,
    });
  }
  session.append('tool/call', {
    turn: 0,
    step: 0,
    callId: 'call-other',
    name: 'bash',
    arguments: JSON.stringify({ command: 'printf beta', description: 'beta probe' }),
  });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: 'completed' });
  session.append('compaction/end', { compactionId: 'compaction-probe', turn: null, error: 'summarizer failed' });

  // 3. 指标来自真实事件流
  const m = service.metrics(session.id);
  assert.ok(m, 'metrics must exist for observed session');
  assert.equal(m.turns, 1);
  assert.equal(m.steps, 1);
  assert.equal(m.toolCalls, 4);
  assert.equal(m.repeatedToolCalls, 1);
  assert.equal(m.failedCompactions, 1);
  assert.equal(m.events, session.snapshotEvents().length);
  assert.equal(m.inputTokens + m.outputTokens, m.totalTokens);
  assert.equal(service.metrics('no-such-session'), null);

  // 4. 记录 stance 并判定是否继续
  const cont = service.recordStances(session.id, [
    { answer: 'disagree', confidence: 3, evidences: ['right lower lobe opacity'] },
    { answer: 'agree', confidence: 3 },
    { answer: 'agree', confidence: 3 },
  ]);
  assert.equal(cont.continue, true);
  assert.equal(cont.rule, 'strong-opposition-with-evidence');
  assert.throws(() => service.recordStances(session.id, [{ answer: 'maybe', confidence: 1 }]), RangeError);

  // 5. 生成反馈报告并可读取
  const feedback = service.recordFeedback(session.id, {
    attendingReport: 'the lung shows a nodule and effusion',
    previousReport: 'the lung is clear',
    fellows: [
      { id: 'f1', report: 'the lung shows a nodule', stance: { answer: 'agree', confidence: 3 } },
      { id: 'f2', report: 'the lung shows effusion', stance: { answer: 'disagree', confidence: 3, evidences: ['e'] } },
    ],
  });
  assert.ok(feedback.keyFindings.includes('nodule'));
  assert.ok(feedback.keyFindings.includes('effusion'));
  assert.equal(feedback.attributions.length, 2);
  assert.equal(feedback.instructions.length, 2);
  assert.ok(service.latestFeedback(session.id) === feedback);
  assert.throws(() => service.recordFeedback(session.id, { attendingReport: 'x', fellows: [] }), TypeError);

  // 6. 离线评价能力
  const ex = makeKeywordExtractor({ 'lung nodule': ['nodule'], 'pleural effusion': ['effusion'] });
  const perfect = service.evaluateReport('lung nodule is present', 'lung nodule is present', { extractor: ex });
  assert.equal(perfect.bleu4, 1);
  assert.equal(perfect.rougeL, 1);
  assert.equal(perfect.ceF1, 1);
  assert.ok(perfect.meteor > 0.95);

  const ablation = service.evaluateAblation(
    [
      {
        reference: 'lung nodule is present',
        candidates: {
          'resident-only': 'normal study',
          'sr-sa': 'lung nodule is present',
          'sr-ma': 'lung nodule is present',
          'mr-ma': 'lung nodule is present',
        },
      },
    ],
    { extractor: ex },
  );
  assert.equal(ablation['resident-only'].ceF1, 0);
  assert.equal(ablation['sr-ma'].ceF1, 1);

  const sweep = service.evaluateFellowCountSweep(
    [{ reference: 'lung nodule is present', byFellowCount: { 1: 'normal study', 3: 'lung nodule is present' } }],
    { extractor: ex },
  );
  assert.equal(sweep[0].fellowCount, 1);
  assert.equal(sweep[0].ceF1, 0);
  assert.equal(sweep[1].ceF1, 1);

  return { sessionId: session.id, events: m.events, toolCalls: m.toolCalls };
}