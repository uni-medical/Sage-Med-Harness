// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStance,
  answerEntropy,
  evaluateConsensus,
  buildModeratorFeedback,
  analyzeConvergence,
  classifyRound,
  roundRecordKind,
  apply,
  name,
  inject,
} from './index.mjs';

const SERVICE_KEY = 'mdagentsFeedbackEvaluator';

// 轮次协议的存储契约：宿主/轮次驱动器用 SDK appendPluginRecord() 把标记写成
// plugin record（"plugin:" 命名空间 + ignorable），裸自定义事件在重放时会失败。
const RECORD_PREFIX = 'plugin:mdagents-feedback/';
const RECORD_START = RECORD_PREFIX + 'round/start';
const RECORD_STANCE = RECORD_PREFIX + 'stance';
const RECORD_END = RECORD_PREFIX + 'round/end';
const LEGACY_PREFIX = 'mdagentsFeedback/';

// 读取真实 SDK 模块：优先用 Profile 的 loader，其次退回普通模块解析。
async function loadSessionSdk(ctx) {
  if (ctx && ctx.loader && typeof ctx.loader.import === 'function') {
    return await ctx.loader.import('@deepseek-ai/dsh-session');
  }
  return await import('@deepseek-ai/dsh-session');
}

// 用 SDK plugin record 提交一轮完整的 start..stance..end 协议记录。
function appendRound(session, appendPluginRecord, stances, roundIndex) {
  appendPluginRecord(session, RECORD_START, { roundIndex });
  for (const stance of stances) {
    appendPluginRecord(session, RECORD_STANCE, { agentId: stance.agentId, text: stance.text });
  }
  appendPluginRecord(session, RECORD_END, {});
}

/* ---------------------------- 单元测试 ---------------------------- */

test('plugin exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.ok(Array.isArray(inject));
});

test('parseStance extracts explicit answer marker', () => {
  const r = parseStance('Reasoning ... Final answer: (C)');
  assert.equal(r.ok, true);
  assert.equal(r.answer, 'C');
});

test('parseStance takes the last answer marker', () => {
  const r = parseStance('Answer: A. After review, answer: B');
  assert.equal(r.ok, true);
  assert.equal(r.answer, 'B');
});

test('parseStance handles bold marker and confidence', () => {
  const r = parseStance('**Answer:**(D) confidence: 80%');
  assert.equal(r.ok, true);
  assert.equal(r.answer, 'D');
  assert.equal(r.confidence, 0.8);
});

test('parseStance rejects empty and non-string input', () => {
  assert.equal(parseStance('').ok, false);
  assert.equal(parseStance('   ').ok, false);
  assert.equal(parseStance(null).ok, false);
  assert.equal(parseStance(42).ok, false);
});

test('parseStance rejects text without answer marker', () => {
  const r = parseStance('The patient likely has a viral infection.');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-answer-marker');
});

test('answerEntropy is zero for unanimous answers', () => {
  assert.equal(answerEntropy(['A', 'A', 'A']), 0);
});

test('answerEntropy is one bit for two equal classes', () => {
  assert.equal(answerEntropy(['A', 'B']), 1);
});

test('answerEntropy matches hand-computed value for 3/1 split', () => {
  // H = -(0.75*log2 0.75 + 0.25*log2 0.25) = 0.8112781244591328
  const h = answerEntropy(['A', 'A', 'A', 'B']);
  assert.ok(Math.abs(h - 0.8112781244591328) < 1e-12);
});

test('answerEntropy rejects invalid input', () => {
  assert.throws(() => answerEntropy('A'), TypeError);
  assert.throws(() => answerEntropy(['A', '']), TypeError);
  assert.throws(() => answerEntropy([1, 2]), TypeError);
});

test('evaluateConsensus detects majority above threshold', () => {
  const v = evaluateConsensus(['A', 'A', 'A', 'B'], 0.75);
  assert.equal(v.consensus, true);
  assert.equal(v.majority, 'A');
  assert.equal(v.majorityShare, 0.75);
});

test('evaluateConsensus rejects below threshold', () => {
  const v = evaluateConsensus(['A', 'A', 'B', 'B'], 0.75);
  assert.equal(v.consensus, false);
  assert.equal(v.majorityShare, 0.5);
});

test('evaluateConsensus handles empty input', () => {
  const v = evaluateConsensus([], 0.75);
  assert.equal(v.consensus, false);
  assert.equal(v.majority, null);
  assert.equal(v.entropy, 0);
});

test('evaluateConsensus rejects invalid threshold', () => {
  assert.throws(() => evaluateConsensus(['A'], 0), RangeError);
  assert.throws(() => evaluateConsensus(['A'], 1.5), RangeError);
  assert.throws(() => evaluateConsensus(['A'], NaN), RangeError);
});

test('buildModeratorFeedback emits no feedback on consensus', () => {
  const r = buildModeratorFeedback([
    { agentId: 'a1', answer: 'A' },
    { agentId: 'a2', answer: 'A' },
    { agentId: 'a3', answer: 'A' },
  ], { threshold: 0.75 });
  assert.equal(r.consensus, true);
  assert.equal(r.feedback.length, 0);
});

test('buildModeratorFeedback targets dissenters and supporters', () => {
  const r = buildModeratorFeedback([
    { agentId: 'a1', answer: 'A' },
    { agentId: 'a2', answer: 'A' },
    { agentId: 'a3', answer: 'B', confidence: 0.3 },
  ], { threshold: 0.75 });
  assert.equal(r.consensus, false);
  assert.equal(r.majority, 'A');
  const kinds = r.feedback.map((f) => f.kind).sort();
  assert.deepEqual(kinds, ['justify-majority', 'justify-majority', 'reconsider-low-confidence']);
  const dissenter = r.feedback.find((f) => f.agentId === 'a3');
  assert.equal(dissenter.kind, 'reconsider-low-confidence');
  assert.ok(dissenter.message.includes('B'));
  assert.ok(dissenter.message.includes('A'));
});

test('buildModeratorFeedback rejects malformed stances', () => {
  assert.throws(() => buildModeratorFeedback('x'), TypeError);
  assert.throws(() => buildModeratorFeedback([{ agentId: 'a1' }]), TypeError);
});

test('analyzeConvergence reports zero-entropy convergence', () => {
  // 收敛需要末轮共识证据，而不只是熵为 0。
  const r = analyzeConvergence([1.5, 0.8, 0], { consensusSeries: [false, false, true] });
  assert.equal(r.converged, true);
  assert.equal(r.reason, 'zero-entropy');
  assert.ok(Math.abs(r.delta - 1.5) < 1e-12);
});

test('analyzeConvergence refuses zero entropy without consensus', () => {
  // 整轮文本无法解析时熵也是 0，但没有共识不能算收敛。
  const r = analyzeConvergence([1.5, 0], { consensusSeries: [false, false] });
  assert.equal(r.converged, false);
  assert.equal(r.reason, 'zero-entropy-without-consensus');
});

test('analyzeConvergence reports budget exhaustion', () => {
  const r = analyzeConvergence([1.5, 1.2, 1.0], { maxRounds: 3 });
  assert.equal(r.converged, false);
  assert.equal(r.reason, 'round-budget-exhausted');
});

test('analyzeConvergence reports non-decreasing entropy', () => {
  const r = analyzeConvergence([0.5, 0.9]);
  assert.equal(r.converged, false);
  assert.equal(r.reason, 'non-decreasing-entropy');
});

test('analyzeConvergence rejects invalid series', () => {
  assert.throws(() => analyzeConvergence('x'), TypeError);
  assert.throws(() => analyzeConvergence([-1]), TypeError);
  assert.throws(() => analyzeConvergence([NaN]), TypeError);
});

test('classifyRound tags disagreement and unparsed stances', () => {
  const tags = classifyRound({
    roundIndex: 0,
    maxRounds: 3,
    consensus: false,
    entropy: 1,
    stances: [
      { agentId: 'a1', parsed: true, answer: 'A' },
      { agentId: 'a2', parsed: false, answer: null },
    ],
  });
  assert.ok(tags.includes('unparsed-stance'));
  assert.ok(tags.includes('disagreement'));
});

test('classifyRound tags consensus', () => {
  const tags = classifyRound({
    roundIndex: 0,
    maxRounds: 3,
    consensus: true,
    entropy: 0,
    stances: [{ agentId: 'a1', parsed: true, answer: 'A' }],
  });
  assert.ok(tags.includes('consensus-reached'));
});

test('roundRecordKind maps the plugin record namespace to round actions', () => {
  assert.equal(roundRecordKind('plugin:mdagents-feedback/round/start'), 'round/start');
  assert.equal(roundRecordKind('plugin:mdagents-feedback/stance'), 'stance');
  assert.equal(roundRecordKind('plugin:mdagents-feedback/round/end'), 'round/end');
  // 其他插件命名空间与会话事件都不得被当成轮次协议。
  assert.equal(roundRecordKind('plugin:other-plugin/stance'), null);
  assert.equal(roundRecordKind('plugin:mdagents-feedback/stance/extra'), null);
  assert.equal(roundRecordKind('assistant/message'), null);
  assert.equal(roundRecordKind(''), null);
  assert.equal(roundRecordKind(undefined), null);
});

test('observer records rounds from plugin records on a session event stream', () => {
  // 用最小 ctx 只验证事件分发与记录形态；真实 Profile 行为由 runtimeCheck/
  // 独立检查覆盖。这里不复用真实会话，也不写入任何会话日志。
  const listeners = [];
  const ctx = {
    on(name, callback) {
      listeners.push({ name, callback });
    },
    provide(key, value) {
      this.provided = { key, value };
    },
  };
  const service = apply(ctx, { consensusThreshold: 0.75, maxRounds: 5 });
  const session = { id: 'unit-session' };
  const emit = (type, data) => {
    for (const listener of listeners) listener.callback(session, { type, data, ignorable: true });
  };

  // 真实存储契约：start..stance..end 写在 plugin:mdagents-feedback/* 记录里。
  emit('plugin:mdagents-feedback/round/start', { roundIndex: 0 });
  emit('plugin:mdagents-feedback/stance', { agentId: 'a1', text: 'Final answer: (A) confidence: 90%' });
  emit('plugin:mdagents-feedback/stance', { agentId: 'a2', text: 'Final answer: (B) confidence: 40%' });
  emit('plugin:mdagents-feedback/round/end', {});
  let state = service.getSessionState('unit-session');
  assert.equal(state.rounds.length, 1, 'plugin records must close one round');
  assert.deepEqual(state.rounds[0].distribution, { A: 1, B: 1 });
  assert.equal(state.rounds[0].majorityShare, 0.5);
  assert.equal(state.rounds[0].consensus, false);
  assert.equal(state.rounds[0].feedback.length, 2, 'each agent receives one feedback item');
  assert.equal(state.rounds[0].stances[1].confidence, 0.4);

  // 其他命名空间的记录不影响状态。
  emit('plugin:other-plugin/round/end', {});
  emit('plugin:other-plugin/stance', { agentId: 'x', text: 'Final answer: (Z)' });
  state = service.getSessionState('unit-session');
  assert.equal(state.rounds.length, 1);
  assert.equal(state.rounds[0].stances.length, 2, 'foreign records must be ignored');

  // 真实 assistant/message 载荷（event.data.message.content）自动开启并归属一轮。
  emit('assistant/message', { message: { content: [{ type: 'text', text: 'Final answer: (C) confidence: 90%' }] } });
  emit('plugin:mdagents-feedback/round/end', {});
  state = service.getSessionState('unit-session');
  assert.equal(state.rounds.length, 2, 'the assistant message must open a round');
  assert.equal(state.rounds[1].majority, 'C');
  assert.equal(state.rounds[1].consensus, true);
  assert.deepEqual(state.entropySeries, [1, 0]);
});

/* ------------------------- 运行时检查 ------------------------- */

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// 读取真实 Profile ctx 上已注册的服务；未注册时返回 undefined。
function readService(ctx) {
  try {
    return ctx.reflect.get(SERVICE_KEY, false);
  } catch {
    return undefined;
  }
}

// 在真实 DSH Profile 中执行：使用传入的 ctx，不另建 mock。
// 事件载荷按 DSH 契约放在 append 的 data（回调里读 event.data）；
// 不重复 apply 已加载的 Entry，也不伪造会话。
export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.on, 'function', 'ctx.on must exist');
  assert.ok(ctx.sessions && typeof ctx.sessions.create === 'function', 'ctx.sessions.create must exist');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist');

  const ambient = readService(ctx);
  const service = ambient ?? apply(ctx, {});
  assert.ok(service && typeof service.getSessionState === 'function', 'service must be available on the real Profile');
  for (const method of ['getSessionState', 'convergence', 'latestFeedback', 'classify', 'reset']) {
    assert.equal(typeof service[method], 'function', 'service is missing method ' + method);
  }
  // 幂等：Entry 已加载时再次 apply 必须返回同一服务而不是重复 provide。
  assert.equal(apply(ctx, {}), service, 'apply must be idempotent on a Profile that already loaded the Entry');
  assert.equal(readService(ctx), service, 'service must be reachable through ctx.reflect.get');

  // 观察型扩展：服务只暴露观察面，不提供驱动循环/发消息的入口。
  for (const forbidden of ['run', 'step', 'loop', 'prompt', 'send', 'generate']) {
    assert.equal(service[forbidden], undefined, 'observation-only service must not expose ' + forbidden);
  }

  const threshold = service.config.consensusThreshold;
  const maxRounds = service.config.maxRounds;
  assert.ok(typeof threshold === 'number' && threshold > 0 && threshold <= 1, 'consensusThreshold must be in (0,1]');
  assert.ok(Number.isInteger(maxRounds) && maxRounds > 0, 'maxRounds must be a positive integer');

  const sdk = await loadSessionSdk(ctx);
  assert.equal(typeof sdk.appendPluginRecord, 'function', 'SDK must expose appendPluginRecord');
  const appendPluginRecord = sdk.appendPluginRecord;

  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session && typeof session.append === 'function', 'session.append must exist');
  const sessionId = session.id ?? session.sessionId;
  assert.ok(typeof sessionId === 'string' && sessionId.length > 0, 'session must have an id');

  // 第 1 轮：三个 agent 意见分歧（A, A, B），B 的置信度低于 50%。
  // 记录载荷放在 plugin record 的 data 里，验证真实 event.data 读取路径。
  appendRound(session, appendPluginRecord, [
    { agentId: 'a1', text: 'Final answer: (A)' },
    { agentId: 'a2', text: 'Final answer: (A)' },
    { agentId: 'a3', text: 'Final answer: (B) confidence: 30%' },
  ], 0);
  await tick();

  const afterRound1 = service.getSessionState(sessionId);
  assert.ok(afterRound1, 'service must observe the real session');
  assert.equal(afterRound1.rounds.length, 1, 'one round recorded');
  const r1 = afterRound1.rounds[0];
  assert.deepEqual(
    r1.stances.map((s) => ({ agentId: s.agentId, parsed: s.parsed, answer: s.answer, confidence: s.confidence })),
    [
      { agentId: 'a1', parsed: true, answer: 'A', confidence: null },
      { agentId: 'a2', parsed: true, answer: 'A', confidence: null },
      { agentId: 'a3', parsed: true, answer: 'B', confidence: 0.3 },
    ],
    'event.data text was not parsed into structured stances: ' + JSON.stringify(r1.stances),
  );
  assert.deepEqual(r1.distribution, { A: 2, B: 1 });
  const c1 = 2 / 3 >= threshold;
  assert.equal(r1.consensus, c1, 'consensus must be majorityShare >= threshold');
  assert.equal(r1.majority, 'A');
  assert.equal(r1.feedback.length, c1 ? 0 : 3);
  if (!c1) {
    const dissenterFeedback = r1.feedback.find((f) => f.agentId === 'a3');
    assert.ok(dissenterFeedback, 'dissenter must receive feedback');
    assert.equal(dissenterFeedback.kind, 'reconsider-low-confidence');
    assert.equal(r1.feedback.filter((f) => f.kind === 'justify-majority').length, 2);
  }
  assert.ok(r1.tags.includes(c1 ? 'consensus-reached' : 'disagreement'), 'round tags must classify the round');
  assert.ok(!r1.tags.includes('unparsed-stance'));
  assert.ok(!r1.tags.includes('no-stances'));

  // 第 2 轮：a3 更新为 A → 熵为 0，达成共识。
  appendRound(session, appendPluginRecord, [
    { agentId: 'a1', text: 'Final answer: (A)' },
    { agentId: 'a2', text: 'Final answer: (A)' },
    { agentId: 'a3', text: 'After review, final answer: (A)' },
  ], 1);
  await tick();

  const afterRound2 = service.getSessionState(sessionId);
  assert.equal(afterRound2.rounds.length, 2, 'two rounds recorded');
  const r2 = afterRound2.rounds[1];
  assert.equal(r2.consensus, true, 'round 2 must reach consensus');
  assert.equal(r2.entropy, 0, 'round 2 entropy must be zero');
  assert.equal(r2.feedback.length, 0, 'no feedback when consensus reached');
  assert.deepEqual(afterRound2.entropySeries, [r1.entropy, 0], 'entropySeries must follow the real rounds');
  assert.deepEqual(service.latestFeedback(sessionId), []);
  assert.deepEqual(service.classify(sessionId), r2.tags);

  // 收敛判断：预算耗尽优先；否则末轮零熵且有共识才算收敛。
  const conv = service.convergence(sessionId);
  assert.equal(conv.rounds, 2);
  if (2 >= maxRounds) {
    assert.equal(conv.reason, 'round-budget-exhausted');
    assert.equal(conv.converged, false);
  } else {
    assert.equal(conv.reason, 'zero-entropy');
    assert.equal(conv.converged, true);
  }
  assert.ok(Math.abs(conv.delta - r1.entropy) < 1e-12, 'delta must be first-last entropy');

  // 第 3 轮：没有 answer marker 的文本不产生可解析立场，也不算收敛。
  appendRound(session, appendPluginRecord, [
    { agentId: 'a1', text: 'I am not sure.' },
  ], 2);
  await tick();

  const afterRound3 = service.getSessionState(sessionId);
  assert.equal(afterRound3.rounds.length, 3);
  const r3 = afterRound3.rounds[2];
  assert.equal(r3.stances[0].parsed, false);
  assert.equal(r3.stances[0].reason, 'no-answer-marker');
  assert.equal(r3.stances[0].answer, null);
  assert.equal(r3.consensus, false);
  assert.equal(r3.entropy, 0);
  assert.deepEqual(r3.feedback, []);
  assert.ok(r3.tags.includes('unparsed-stance'));
  assert.ok(r3.tags.includes('zero-entropy-without-consensus'));
  assert.ok(!r3.tags.includes('consensus-reached'));
  assert.equal(service.convergence(sessionId).converged, false, 'an unparsed round must not be reported as convergence');

  // 会话隔离：另一个真实会话的轮次不污染当前会话。
  const other = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const otherId = other.id ?? other.sessionId;
  assert.ok(typeof otherId === 'string' && otherId.length > 0);
  appendRound(other, appendPluginRecord, [
    { agentId: 'b1', text: 'Final answer: (D) confidence: 80%' },
  ], 0);
  await tick();
  const otherState = service.getSessionState(otherId);
  assert.ok(otherState, 'the second real session must have independent state');
  assert.equal(otherState.rounds.length, 1);
  assert.equal(otherState.rounds[0].stances[0].answer, 'D');
  assert.equal(otherState.rounds[0].stances[0].confidence, 0.8);
  assert.equal(service.getSessionState(sessionId).rounds.length, 3, 'session state must not be polluted');

  // 存储契约：轮次标记必须是可重放的 plugin record，且不得留下裸自定义事件。
  if (ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function') {
    const snapshot = await ctx.sessionQuery.readSession(sessionId);
    assert.ok(Array.isArray(snapshot.events) && snapshot.events.length > 0, 'readSession must return the stored log');
    assert.deepEqual(
      snapshot.events.filter((e) => typeof e.type === 'string' && e.type.startsWith(LEGACY_PREFIX)).map((e) => e.type),
      [],
      'a stored session must not contain bare "' + LEGACY_PREFIX + '*" events',
    );
    const records = snapshot.events.filter((e) => typeof e.type === 'string' && e.type.startsWith(RECORD_PREFIX));
    assert.ok(records.length >= 9, 'three rounds must be stored as plugin records, got ' + records.length);
    for (const event of records) {
      assert.equal(event.ignorable, true, 'plugin record ' + event.type + ' must be marked ignorable');
      const record = typeof sdk.pluginRecordOf === 'function' ? sdk.pluginRecordOf(event) : undefined;
      assert.ok(record && record.type === event.type, 'pluginRecordOf must decode ' + event.type);
      assert.ok(record.data && typeof record.data === 'object', 'plugin record payload must survive replay');
    }
  }

  // 未知会话返回 null / 明确原因，而不是抛错。
  const unknown = 'self-check-unknown-' + Date.now();
  assert.equal(service.getSessionState(unknown), null);
  const unknownConv = service.convergence(unknown);
  assert.equal(unknownConv.reason, 'unknown-session');
  assert.equal(unknownConv.converged, false);
  assert.deepEqual(service.latestFeedback(unknown), []);
  assert.deepEqual(service.classify(unknown), ['no-rounds']);

  // reset 只清理指定会话。
  service.reset(otherId);
  assert.equal(service.getSessionState(otherId), null, 'reset must remove that session state');
  assert.equal(service.getSessionState(sessionId).rounds.length, 3, 'reset of one session must not affect another');

  service.reset(sessionId);
  return { sessionId, rounds: afterRound3.rounds.length, converged: conv.converged };
}