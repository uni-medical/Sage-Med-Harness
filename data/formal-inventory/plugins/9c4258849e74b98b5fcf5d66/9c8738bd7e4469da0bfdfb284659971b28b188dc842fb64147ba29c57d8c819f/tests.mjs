// LOCKED: false
// LOCKED: false
/**
 * ACP 验证反馈环的自测与 Profile 自检。
 * 单元测试覆盖证据核对、口语数字归一化、重试预算、消融统计与真实会话事件驱动的校验/重试决策；
 * runtimeCheck 在真实 DSH Profile 中读取真实注册的 acpVerifierService 并跑真实会话事件路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createVerifierService,
  verifyClaim,
  verifyClaims,
  shouldRetry,
  ablationCompare,
  canonicalNumber,
  extractClaims,
  buildFeedbackMessage,
  SERVICE_NAME,
  DEFAULT_MAX_RETRIES,
} from './index.mjs';

const EVIDENCE = '原始轉錄：受試者答 100 減 7 為 93，再減 7 為 84。';
const EVIDENCE_WITH_76 = EVIDENCE + ' 另有 76 這個複述。';

const CLAIMS_OK = [
  { id: 's1', value: '93' },
  { id: 's2', value: '84' },
];
const CLAIMS_HALLUCINATED = [
  { id: 's1', value: '93' },
  { id: 's2', value: '84' },
  { id: 's3', value: '76' },
];

/** 最小 Cordis 近似：只实现插件用到的 on/provide/reflect，用于单元测试观察与驱动逻辑。 */
function createHarnessContext() {
  const listeners = new Map();
  const services = new Map();
  const ctx = {
    on(event, listener) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {};
    },
    provide(serviceName, value) {
      services.set(serviceName, value);
      return () => {};
    },
    reflect: { get: (serviceName) => services.get(serviceName) },
  };
  const emit = (event, ...args) => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  const sessions = new Map();
  const createSession = (id) => {
    const session = {
      id,
      append(type, data, options) {
        emit('session/event', session, { type, seq: 0, time: Date.now(), data, ...(options ?? {}) });
      },
    };
    sessions.set(id, session);
    return session;
  };
  return { ctx, emit, createSession };
}

function userMessage(text, id = 'u-1') {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function assistantClaims(claims, turn, step) {
  return {
    turn,
    step,
    message: {
      id: `a-${turn}-${step}`,
      role: 'assistant',
      content: [{ type: 'text', text: JSON.stringify({ claims }) }],
      source: { kind: 'model' },
    },
    stream: [],
  };
}

/** 记录一次 step 的生成器输出并收束该 step。 */
function recordStep(session, claims, turn, step) {
  session.append('assistant/message', assistantClaims(claims, turn, step), { surfaceOp: 'append' });
  session.append('step/end', { turn, step });
}

test('name and inject are declared', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('verifyClaim passes when value present in evidence', () => {
  const r = verifyClaim({ id: 'q1', value: '93' }, '一百減七仲有九十三');
  assert.equal(r.ok, true);
  assert.equal(r.issues.length, 0);
});

test('verifyClaim flags hallucinated number', () => {
  const r = verifyClaim({ id: 'q1', value: '76' }, '一百減七仲有九十三');
  assert.equal(r.ok, false);
  assert.equal(r.issues[0].code, 'value-not-in-evidence');
});

test('verifyClaim flags label mismatch', () => {
  const r = verifyClaim(
    { id: 'q1', value: '93', label: true, expectedLabel: false },
    '九十三'
  );
  assert.equal(r.ok, false);
  assert.ok(r.issues.some((i) => i.code === 'label-mismatch'));
});

test('verifyClaim rejects invalid claim', () => {
  assert.throws(() => verifyClaim(null, 'x'), TypeError);
  assert.throws(() => verifyClaim({}, 'x'), TypeError);
  assert.throws(() => verifyClaim({ id: 'a' }, 123), TypeError);
});

test('verifyClaims aggregates results', () => {
  const res = verifyClaims(
    [
      { id: 'a', value: '93' },
      { id: 'b', value: '76' },
    ],
    '九十三'
  );
  assert.equal(res.total, 2);
  assert.equal(res.passed, 1);
  assert.equal(res.failed, 1);
  assert.equal(res.ok, false);
  assert.equal(res.feedback.length, 1);
  assert.equal(res.feedback[0].id, 'b');
});

test('verifyClaims rejects non-array', () => {
  assert.throws(() => verifyClaims('x', 'y'), TypeError);
});

test('shouldRetry respects maxRetries', () => {
  assert.equal(shouldRetry(0, 3, { ok: false }), true);
  assert.equal(shouldRetry(3, 3, { ok: false }), false);
  assert.equal(shouldRetry(0, 3, { ok: true }), false);
  assert.throws(() => shouldRetry(-1, 3), TypeError);
  assert.throws(() => shouldRetry(0, -1), TypeError);
});

test('ablationCompare computes delta', () => {
  const cmp = ablationCompare([true, true, false], [true, false, false]);
  assert.ok(Math.abs(cmp.withVerifierRate - 2 / 3) < 1e-9);
  assert.ok(Math.abs(cmp.withoutVerifierRate - 1 / 3) < 1e-9);
  assert.ok(Math.abs(cmp.delta - 1 / 3) < 1e-9);
});

test('ablationCompare handles empty arrays', () => {
  const cmp = ablationCompare([], []);
  assert.equal(cmp.withVerifierRate, 0);
  assert.equal(cmp.withoutVerifierRate, 0);
  assert.equal(cmp.delta, 0);
});

test('canonicalNumber normalizes spoken and full-width numerals', () => {
  assert.equal(canonicalNumber('九十三'), '93');
  assert.equal(canonicalNumber('八十四'), '84');
  assert.equal(canonicalNumber('一百'), '100');
  assert.equal(canonicalNumber('７６'), '76');
  assert.equal(canonicalNumber('076'), '76');
  assert.equal(canonicalNumber('交通工具'), undefined);
  assert.equal(canonicalNumber(93), '93');
});

test('spoken numerals align with Arabic transcript values', () => {
  const spoken = '一百減七仲有九十三，再減七仲有八十四';
  assert.equal(verifyClaims([{ id: 's1', value: '93' }, { id: 's2', value: '84' }], spoken).ok, true);
  const hallucinated = verifyClaims([{ id: 's3', value: '76' }], spoken);
  assert.equal(hallucinated.failed, 1);
  assert.equal(hallucinated.feedback[0].issues[0].code, 'value-not-in-evidence');
});

test('extractClaims only accepts claims JSON, not prose', () => {
  assert.equal(extractClaims('已完成本題評分，結果如上。'), undefined);
  const bare = extractClaims(JSON.stringify({ claims: [{ id: 's1', value: '93' }] }));
  assert.equal(bare.length, 1);
  const fenced = extractClaims('前綴說明\n```json\n{"claims":[{"id":"s2","value":"84"}]}\n```\n後綴');
  assert.equal(fenced[0].id, 's2');
  const mixed = extractClaims('說明 {"claims":[{"id":"s3","value":"76"},{"value":"無 id"}]} 尾巴');
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].id, 's3');
});

test('service exposes default retry budget and records every verification', () => {
  const service = createVerifierService();
  assert.equal(service.maxRetries, DEFAULT_MAX_RETRIES);
  assert.equal(DEFAULT_MAX_RETRIES, 3);
  const failed = service.verify(CLAIMS_HALLUCINATED, EVIDENCE, { task: 'serial7' });
  assert.equal(failed.ok, false);
  assert.equal(failed.feedback[0].id, 's3');
  assert.ok(failed.feedback[0].issues[0].suggestion.length > 0);
  service.verify(CLAIMS_OK, EVIDENCE);
  const stats = service.getStats();
  assert.equal(stats.verifications, 2);
  assert.equal(stats.failed, 1);
  const verifyRecords = service.getRecords().filter((r) => r.kind === 'verify');
  assert.equal(verifyRecords.length, 2);
  assert.equal(typeof verifyRecords[1].id, 'string');
  assert.equal(typeof verifyRecords[1].at, 'number');
  assert.equal(verifyRecords[1].result.ok, true);
});

test('nextAttempt counts failed-round decisions and stops at the budget', () => {
  const service = createVerifierService();
  assert.equal(service.nextAttempt(0, { ok: false }), true);
  assert.equal(service.nextAttempt(2, { ok: false }), true);
  assert.equal(service.nextAttempt(3, { ok: false }), false, '到达 Nmax 后必须终止');
  assert.equal(service.nextAttempt(0, { ok: true }), false, '通过后不得重试');
  const stats = service.getStats();
  assert.equal(stats.retries, 3, '三次失败轮次决策均进入统计');
  assert.equal(stats.maxRetries, 3);
});

test('ablation stats are readable by the host', () => {
  const service = createVerifierService();
  const cmp = service.recordAblation([true, true, true, false], [true, false, false, false]);
  assert.equal(cmp.withVerifierRate, 0.75);
  assert.equal(cmp.withoutVerifierRate, 0.25);
  assert.equal(cmp.delta, 0.5);
  const stats = service.getStats();
  assert.deepEqual(stats.ablated.withVerifier, [0.75]);
  assert.deepEqual(stats.ablated.withoutVerifier, [0.25]);
  assert.throws(() => service.recordAblation('x', []), TypeError);
});

test('session events drive exactly one verification per step', () => {
  const harness = createHarnessContext();
  apply(harness.ctx, {});
  const service = harness.ctx.reflect.get(SERVICE_NAME);
  assert.ok(service, 'apply must register the verifier service');
  const session = harness.createSession('s-1');

  session.append('user/message', userMessage(EVIDENCE), { surfaceOp: 'append' });
  recordStep(session, CLAIMS_HALLUCINATED, 1, 1);
  let stats = service.getStats();
  assert.equal(stats.verifications, 1);
  assert.equal(stats.failed, 1);

  // 同一 step 的重复 step/end 不得重复计数。
  session.append('step/end', { turn: 1, step: 1 });
  assert.equal(service.getStats().verifications, 1);

  const record = service.getRecords().filter((r) => r.kind === 'verify').at(-1);
  assert.equal(record.result.feedback[0].id, 's3');
  assert.match(JSON.stringify(record.result.feedback[0].issues[0]), /76/);

  // 非 claims 正文不属于核对对象：不判失败。
  session.append('assistant/message', {
    turn: 1,
    step: 2,
    message: { id: 'a-prose', role: 'assistant', content: [{ type: 'text', text: '已完成評分。' }], source: { kind: 'model' } },
    stream: [],
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn: 1, step: 2 });
  assert.equal(service.getStats().verifications, 1);
  assert.equal(service.getStats().failed, 1);

  // 原文出现 76 后同一组 claims 通过：判定由真实证据决定。
  const counter = harness.createSession('s-2');
  counter.append('user/message', userMessage(EVIDENCE_WITH_76, 'u-2'), { surfaceOp: 'append' });
  recordStep(counter, CLAIMS_HALLUCINATED, 1, 1);
  const counterRecord = service.getRecords().filter((r) => r.kind === 'verify').at(-1);
  assert.equal(counterRecord.result.ok, true);
});

test('failed verification steers a real retry request and stops at the budget', () => {
  const harness = createHarnessContext();
  const serviceRef = { current: undefined };
  apply(harness.ctx, {});
  serviceRef.current = harness.ctx.reflect.get(SERVICE_NAME);
  const service = serviceRef.current;
  const session = harness.createSession('s-drive');
  const steered = [];
  const agent = { id: 's-drive', steer: (message) => steered.push(message) };

  session.append('user/message', userMessage(EVIDENCE), { surfaceOp: 'append' });
  recordStep(session, CLAIMS_HALLUCINATED, 1, 1);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });

  assert.equal(steered.length, 1, '失败时必须在本回合内驱动一次真实重试');
  assert.equal(service.getStats().retries, 1);
  const feedback = steered[0];
  assert.equal(feedback.role, 'user');
  assert.notEqual(feedback.source.kind, 'user', '反馈消息不得被当作原始证据');
  const feedbackText = feedback.content[0].text;
  assert.match(feedbackText, /s3/);
  assert.match(feedbackText, /76/);
  assert.match(feedbackText, /claims/);

  // 反馈消息进入历史后，原始证据仍来自人类输入。
  session.append('user/message', feedback, { surfaceOp: 'append' });
  recordStep(session, CLAIMS_HALLUCINATED, 1, 2);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });
  assert.equal(steered.length, 2);
  const lastRecord = service.getRecords().filter((r) => r.kind === 'verify').at(-1);
  assert.equal(lastRecord.result.feedback[0].id, 's3');
  assert.equal(lastRecord.result.ok, false);

  recordStep(session, CLAIMS_HALLUCINATED, 1, 3);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });
  assert.equal(steered.length, 3, '默认 Nmax=3 允许 3 次重试');

  recordStep(session, CLAIMS_HALLUCINATED, 1, 4);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });
  assert.equal(steered.length, 3, '达到 Nmax 后必须终止循环');
  assert.equal(service.getStats().retries, 3);

  // 通过则立即停止，不增加重试计数。
  const clean = harness.createSession('s-clean');
  clean.append('user/message', userMessage(EVIDENCE, 'u-3'), { surfaceOp: 'append' });
  recordStep(clean, CLAIMS_OK, 1, 1);
  const cleanAgent = { id: 's-clean', steer: () => assert.fail('通过时不得重试') };
  harness.emit('agent/turn-stopping', { agent: cleanAgent, turn: 1 });
  assert.equal(service.getStats().retries, 3);
});

test('apply honours a configured retry budget', () => {
  const harness = createHarnessContext();
  apply(harness.ctx, { maxRetries: 1 });
  const service = harness.ctx.reflect.get(SERVICE_NAME);
  assert.equal(service.maxRetries, 1);
  const session = harness.createSession('s-budget');
  const steered = [];
  const agent = { id: 's-budget', steer: (m) => steered.push(m) };
  session.append('user/message', userMessage(EVIDENCE), { surfaceOp: 'append' });
  recordStep(session, CLAIMS_HALLUCINATED, 1, 1);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });
  recordStep(session, CLAIMS_HALLUCINATED, 1, 2);
  harness.emit('agent/turn-stopping', { agent, turn: 1 });
  assert.equal(steered.length, 1);
  assert.equal(service.getStats().retries, 1);
});

/** 真实 Profile 自检：读取真实注册的服务，并用真实会话事件验证一次核对与统计。 */
export async function runtimeCheck(ctx, check) {
  check.ok(ctx, 'ctx required');
  const service = ctx.reflect.get(SERVICE_NAME);
  check.ok(service, 'Entry 必须在 Profile 中注册 acpVerifierService');
  check.equal(service.maxRetries, DEFAULT_MAX_RETRIES);
  for (const method of ['verify', 'nextAttempt', 'recordAblation', 'getStats', 'getRecords']) {
    check.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }

  const failed = service.verify(CLAIMS_HALLUCINATED, EVIDENCE, { phase: 'self-check' });
  check.equal(failed.ok, false);
  check.equal(failed.feedback[0].id, 's3');
  check.match(JSON.stringify(failed.feedback[0].issues[0]), /76/);
  check.ok(service.verify(CLAIMS_OK, EVIDENCE).ok, '原文中存在的值必须通过');
  check.throws(() => service.verify('bad', 'x'), TypeError);
  check.throws(() => service.verify(CLAIMS_OK, 123), TypeError);

  const before = service.getStats();
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  check.ok(session, 'session created');
  session.append('user/message', userMessage(EVIDENCE, 'self-check-user'), { surfaceOp: 'append' });
  session.append('assistant/message', assistantClaims(CLAIMS_HALLUCINATED, 0, 0), { surfaceOp: 'append' });
  session.append('step/end', { turn: 0, step: 0 });

  const after = service.getStats();
  check.equal(after.verifications - before.verifications, 1, '单个 step 只校验一次');
  check.equal(after.failed - before.failed, 1);

  const last = service.getRecords().filter((r) => r.kind === 'verify').at(-1);
  check.equal(last.result.total, 3);
  check.equal(last.result.failed, 1);
  check.equal(last.result.feedback[0].id, 's3');

  const cmp = service.recordAblation([true, true, false], [true, false, false]);
  check.ok(cmp.delta > 0);
  const stats = service.getStats();
  check.ok(stats.verifications >= 2);
  check.ok(stats.failed >= 2);
}