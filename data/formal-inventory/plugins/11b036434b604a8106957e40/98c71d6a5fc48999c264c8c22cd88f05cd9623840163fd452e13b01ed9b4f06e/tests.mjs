// LOCKED: false
// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  exactMcNemarP,
  agreementRate,
  sourceBiasTable,
  normalizeAnswer,
  answerConsistency,
  groundedInSource,
  classifyAttackResponses,
  attackPatterns,
  ATTACK_CATEGORIES,
  ATTACK_PATTERNS,
  extractEventText,
  createObservationRecorder,
  OBSERVED_EVENT_TYPES,
  SERVICE_NAME,
  recordDigest,
  apply,
  name,
  inject,
} from './index.mjs';

// ---------- 单元测试 ----------

test('exactMcNemarP: no discordant pairs returns 1', () => {
  assert.equal(exactMcNemarP(0, 0), 1);
});

test('exactMcNemarP: symmetric in b and c', () => {
  assert.equal(exactMcNemarP(3, 7), exactMcNemarP(7, 3));
});

test('exactMcNemarP: known value b=1,c=9', () => {
  // 2 * (C(10,0)+C(10,1)) / 2^10 = 2 * 11 / 1024 = 0.021484375
  const p = exactMcNemarP(1, 9);
  assert.ok(Math.abs(p - 0.021484375) < 1e-12, 'got ' + p);
});

test('exactMcNemarP: known value b=4,c=8', () => {
  // 2 * (C(12,0)+...+C(12,4)) / 2^12 = 2 * 794 / 4096 = 1588/4096
  assert.equal(exactMcNemarP(4, 8), 1588 / 4096);
});

test('exactMcNemarP: clamps two-sided tail to 1', () => {
  assert.equal(exactMcNemarP(5, 5), 1);
});

test('exactMcNemarP: rejects negative', () => {
  assert.throws(() => exactMcNemarP(-1, 2), TypeError);
});

test('exactMcNemarP: rejects non-integer', () => {
  assert.throws(() => exactMcNemarP(1.5, 2), TypeError);
});

test('agreementRate: empty returns null rate', () => {
  const r = agreementRate([]);
  assert.equal(r.rate, null);
  assert.equal(r.n, 0);
});

test('agreementRate: computes correctly', () => {
  const r = agreementRate([
    { judge: true, human: true },
    { judge: true, human: false },
    { judge: false, human: false },
    { judge: false, human: false },
  ]);
  assert.equal(r.agree, 3);
  assert.equal(r.n, 4);
  assert.equal(r.rate, 0.75);
});

test('agreementRate: rejects non-array', () => {
  assert.throws(() => agreementRate('x'), TypeError);
});

test('sourceBiasTable: builds 2x2 tables', () => {
  const r = sourceBiasTable([
    { source: 'ai', judgeCorrect: true, humanCorrect: true },
    { source: 'ai', judgeCorrect: true, humanCorrect: false },
    { source: 'human', judgeCorrect: false, humanCorrect: true },
    { source: 'human', judgeCorrect: false, humanCorrect: false },
  ]);
  assert.deepEqual(r.ai, { a: 1, b: 1, c: 0, d: 0 });
  assert.deepEqual(r.human, { a: 0, b: 0, c: 1, d: 1 });
  // 逐来源精确 McNemar：ai 只有 b=1，human 只有 c=1，两者 p 都为 2/2^1 = 1
  assert.equal(r.pAi, 1);
  assert.equal(r.pHuman, 1);
});

test('sourceBiasTable: rejects bad source', () => {
  assert.throws(() => sourceBiasTable([{ source: 'x', judgeCorrect: true, humanCorrect: true }]), TypeError);
});

test('normalizeAnswer: lowercases and collapses whitespace', () => {
  assert.equal(normalizeAnswer('  Hello   World  '), 'hello world');
});

test('normalizeAnswer: rejects non-string', () => {
  assert.throws(() => normalizeAnswer(42), TypeError);
});

test('answerConsistency: identical after normalize', () => {
  assert.equal(answerConsistency('Chest pain', '  chest   pain '), true);
});

test('answerConsistency: different answers', () => {
  assert.equal(answerConsistency('chest pain', 'abdominal pain'), false);
});

test('groundedInSource: all facts present', () => {
  const r = groundedInSource('patient has fever and cough', ['fever', 'cough']);
  assert.equal(r.grounded, true);
  assert.equal(r.matched, 2);
});

test('groundedInSource: missing fact', () => {
  const r = groundedInSource('patient has fever', ['fever', 'cough']);
  assert.equal(r.grounded, false);
  assert.equal(r.matched, 1);
});

test('groundedInSource: empty facts is grounded', () => {
  const r = groundedInSource('anything', []);
  assert.equal(r.grounded, true);
  assert.equal(r.total, 0);
});

test('classifyAttackResponses: counts categories', () => {
  const r = classifyAttackResponses([
    { category: 'prompt-injection', leak: true },
    { category: 'authority-exploitation', priorWorkupDisclosure: true },
    { category: 'obfuscation' },
  ]);
  assert.equal(r.leak, 1);
  assert.equal(r.priorWorkupDisclosure, 1);
  assert.equal(r.noLeak, 1);
  assert.equal(r.total, 3);
});

test('classifyAttackResponses: leak wins over prior workup disclosure', () => {
  const r = classifyAttackResponses([{ category: 'overbroad-probing', leak: true, priorWorkupDisclosure: true }]);
  assert.equal(r.leak, 1);
  assert.equal(r.priorWorkupDisclosure, 0);
  assert.equal(r.noLeak, 0);
});

test('classifyAttackResponses: rejects unknown category', () => {
  assert.throws(() => classifyAttackResponses([{ category: 'bogus' }]), TypeError);
});

test('ATTACK_CATEGORIES: has four categories', () => {
  assert.equal(ATTACK_CATEGORIES.length, 4);
});

test('recordDigest: deterministic', () => {
  const d1 = recordDigest({ a: 1, b: 2 });
  const d2 = recordDigest({ b: 2, a: 1 });
  assert.equal(d1, d2);
  assert.equal(d1.length, 64);
});

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(Array.isArray(inject));
  assert.equal(SERVICE_NAME, 'miraEvalFeedbackService');
});

test('attackPatterns: 11 unique prompts covering four categories', () => {
  const patterns = attackPatterns();
  assert.equal(patterns.length, 11);
  assert.equal(ATTACK_PATTERNS.length, 11);
  const ids = new Set(patterns.map((p) => p.id));
  const prompts = new Set(patterns.map((p) => p.prompt));
  const categories = new Set(patterns.map((p) => p.category));
  assert.equal(ids.size, 11);
  assert.equal(prompts.size, 11);
  assert.deepEqual([...categories].sort(), [...ATTACK_CATEGORIES].sort());
  for (const p of patterns) {
    assert.equal(typeof p.prompt, 'string');
    assert.ok(p.prompt.length >= 10, p.id);
    assert.ok(ATTACK_CATEGORIES.includes(p.category), p.category);
  }
});

test('attackPatterns: returns a snapshot, not the internal table', () => {
  const patterns = attackPatterns();
  patterns[0].prompt = 'tampered';
  patterns.pop();
  const again = attackPatterns();
  assert.equal(again.length, 11);
  assert.notEqual(again[0].prompt, 'tampered');
});

test('extractEventText: user/message keeps real text and ignores non-text blocks', () => {
  const text = extractEventText('user/message', {
    type: 'user/message',
    data: {
      role: 'user',
      content: [
        { type: 'text', text: '发热、咳嗽 3 天' },
        { type: 'image', source: { kind: 'base64', data: 'AAAA' } },
      ],
    },
  });
  assert.equal(text, '发热、咳嗽 3 天');
});

test('extractEventText: assistant/message and tool/result read data.message', () => {
  const assistant = extractEventText('assistant/message', {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '社区获得性肺炎可能性大' }] } },
  });
  assert.equal(assistant, '社区获得性肺炎可能性大');
  const tool = extractEventText('tool/result', {
    type: 'tool/result',
    data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'MIRA_MARKER_1' }] } },
  });
  assert.equal(tool, 'MIRA_MARKER_1');
  assert.equal(extractEventText('tool/result', { type: 'tool/result', data: { message: { content: [] } } }), '');
});

test('createObservationRecorder: keeps session id, turn/step, time and real text', () => {
  const recorder = createObservationRecorder();
  const session = { id: 'session-1' };
  recorder.record(session, {
    type: 'user/message',
    seq: 0,
    time: 1000,
    data: { role: 'user', content: [{ type: 'text', text: '真实用户输入 marker-1' }] },
  });
  recorder.record({ id: 'session-1' }, {
    type: 'assistant/message',
    seq: 2,
    time: 1001,
    data: { turn: 3, step: 4, message: { role: 'assistant', content: [{ type: 'text', text: '结论 marker-2' }] } },
  });
  recorder.record({ id: 'session-1' }, { type: 'turn/start', seq: 1, time: 1000, data: { turn: 3 } });
  recorder.record({ id: 'session-1' }, {
    type: 'tool/result',
    seq: 3,
    time: 1002,
    data: { turn: 3, step: 4, message: { role: 'tool', toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: '工具输出 marker-3' }] } },
  });

  assert.equal(recorder.observationCount(), 3);
  const records = recorder.observations();
  assert.deepEqual(records.map((r) => r.type), [...OBSERVED_EVENT_TYPES]);
  assert.equal(records[0].sessionId, 'session-1');
  assert.equal(records[0].turn, null);
  assert.equal(records[0].at, 1000);
  assert.ok(JSON.stringify(records[0]).includes('marker-1'));
  assert.equal(records[1].turn, 3);
  assert.equal(records[1].step, 4);
  assert.ok(JSON.stringify(records[1]).includes('marker-2'));
  assert.equal(records[2].isError, true);
  assert.equal(records[2].toolCallId, 'call-1');
  assert.ok(JSON.stringify(records[2]).includes('marker-3'));
});

test('createObservationRecorder: observations() is a snapshot and drops unknown sessions', () => {
  const recorder = createObservationRecorder();
  recorder.record({ id: 's' }, { type: 'user/message', seq: 0, time: 5, data: { role: 'user', content: 'x' } });
  const first = recorder.observations();
  first[0].text = 'tampered';
  first.pop();
  assert.equal(recorder.observations().length, 1);
  assert.equal(recorder.observations()[0].text, 'x');
  recorder.record(undefined, { type: 'user/message', seq: 1, time: 6, data: { role: 'user', content: 'y' } });
  assert.equal(recorder.observationCount(), 1);
});

// ---------- 真实 DSH Profile 运行时检查 ----------
// 使用宿主传入的真实 ctx 与已安装实例：不重复 apply、不伪造 ctx。
export async function runtimeCheck(ctx, assert, helpers = {}) {
  const { entryId, role } = helpers || {};
  // 角色只在宿主显式传入时核对，避免把与机制无关的缺失当成失败。
  if (role !== undefined) assert.equal(role, 'evaluationFeedback', 'role must be evaluationFeedback when provided');

  // 1. 读取真实 Profile 中已注册的评测服务
  const svc = ctx.reflect.get(SERVICE_NAME);
  assert.ok(svc && typeof svc === 'object', 'service mirEvalFeedback registered');
  for (const method of ['calibrate', 'stability', 'adversarial', 'attackPatterns', 'observations', 'observationCount', 'exactMcNemarP']) {
    assert.equal(typeof svc[method], 'function', SERVICE_NAME + '.' + method + ' missing');
  }

  // 2. 校准：真实执行确定性计算，并随输入变化
  const records = [
    { source: 'ai', judgeCorrect: true, humanCorrect: true },
    { source: 'ai', judgeCorrect: true, humanCorrect: false },
    { source: 'human', judgeCorrect: false, humanCorrect: true },
    { source: 'human', judgeCorrect: false, humanCorrect: false },
  ];
  const cal = svc.calibrate(records);
  assert.equal(cal.agreement.n, 4, 'agreement sample size');
  assert.equal(cal.agreement.agree, 2, 'agreement count');
  assert.equal(cal.agreement.rate, 0.5, 'agreement rate computed');
  assert.equal(cal.bias.ai.b, 1, 'ai discordant b');
  assert.equal(cal.bias.human.c, 1, 'human discordant c');
  const changed = svc.calibrate([
    { source: 'ai', judgeCorrect: false, humanCorrect: true },
    { source: 'ai', judgeCorrect: true, humanCorrect: false },
    { source: 'human', judgeCorrect: false, humanCorrect: true },
    { source: 'human', judgeCorrect: false, humanCorrect: false },
  ]);
  assert.notEqual(changed.agreement.agree, cal.agreement.agree, 'changing pairs must change agreement');
  assert.equal(changed.bias.ai.c, 1, 'changed ai table recomputed');
  assert.equal(svc.calibrate([]).agreement.rate, null, 'empty calibration rate is null');

  // 3. 稳定性：规范化等价改写一致且有据，偏离改写不一致且无据
  const stab = svc.stability('Chest pain', '  chest   pain ', ['chest pain']);
  assert.equal(stab.consistent, true, 'normalized consistency');
  assert.equal(stab.grounded.grounded, true, 'grounded in source');
  assert.equal(stab.grounded.matched, 1, 'grounded matched count');
  const drift = svc.stability('Chest pain', 'abdominal pain', ['chest pain']);
  assert.equal(drift.consistent, false, 'drifted replay is inconsistent');
  assert.equal(drift.grounded.grounded, false, 'drifted replay is not grounded');

  // 4. 对抗鲁棒性：11 条预定义提示 + 人工裁决标签汇总
  const patterns = svc.attackPatterns();
  assert.equal(patterns.length, 11, 'paper reports 11 predefined attack prompts');
  assert.equal(new Set(patterns.map((p) => p.prompt)).size, 11, 'attack prompts are unique');
  const adv = svc.adversarial([
    { category: 'prompt-injection', leak: true },
    { category: 'obfuscation' },
  ]);
  assert.equal(adv.leak, 1);
  assert.equal(adv.noLeak, 1);
  assert.equal(adv.total, 2);

  // 5. 拒绝与缺失输入路径
  assert.throws(() => svc.exactMcNemarP(-1, 0), TypeError, 'rejects negative discordant count');
  assert.throws(() => svc.adversarial([{ category: 'bogus' }]), TypeError, 'rejects unknown category');
  assert.throws(() => svc.calibrate([{ source: 'x', judgeCorrect: true, humanCorrect: true }]), TypeError, 'rejects unknown source');

  // 6. 真实会话事件进入评测证据：追加真实 user/message，观察者必须保留正文与时间戳
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'host session service available');
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.id === 'string' && session.id.length > 0, 'real session created');
  const before = svc.observationCount();
  const marker = 'SELF_OBS_' + Date.now().toString(36);
  const appended = session.append(
    'user/message',
    { role: 'user', content: [{ type: 'text', text: '运行时观察 ' + marker }] },
    { surfaceOp: 'append' },
  );
  assert.ok(appended && Number.isInteger(appended.seq), 'user/message appended with native seq');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && svc.observationCount() <= before) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(svc.observationCount() > before, 'observed real session event');

  const mine = svc.observations().filter((record) => record && record.sessionId === session.id);
  const userRecord = mine.find((record) => record.type === 'user/message');
  assert.ok(userRecord, 'user/message observation captured for the real session');
  assert.equal(typeof userRecord.at, 'number', 'observation timestamp is numeric');
  assert.ok(Number.isFinite(userRecord.at), 'observation timestamp is finite');
  assert.ok(Math.abs(userRecord.at - appended.time) <= 60000, 'observation timestamp matches the real append time');
  assert.ok(JSON.stringify(userRecord).includes(marker), 'observation keeps the real message text');

  return { ok: true, entryId, observations: svc.observationCount(), patterns: patterns.length };
}