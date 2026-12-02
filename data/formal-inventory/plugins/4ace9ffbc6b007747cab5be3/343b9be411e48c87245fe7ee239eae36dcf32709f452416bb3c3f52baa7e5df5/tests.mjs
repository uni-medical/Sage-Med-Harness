// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeConfig,
  pToE,
  aggregateEValues,
  shouldStop,
  relevanceGate,
  classifyExecutionOutcome,
  buildDesignPrompt,
  buildDesignRequestPrompt,
  buildExecuteRequestPrompt,
  findJsonObject,
  parseJsonObject,
  pickPValue,
  normalizeProposal,
  extractHypothesis,
  extractPValue,
  interruptedTurnClosers,
  toUserMessage,
  runSequentialFalsification,
  apply,
  name,
  inject,
} from './index.mjs';

// ---------------------------------------------------------------------------
// Unit tests (pure logic)
// ---------------------------------------------------------------------------

test('plugin metadata', () => {
  assert.equal(name, 'popper-sequential-falsification-orchestrator');
  // 修复点：AgentFactory 在真实宿主里必须注入它实际读取的服务。
  assert.deepEqual(inject, ['agents', 'sessions', 'llm']);
});

test('normalizeConfig applies defaults', () => {
  const cfg = normalizeConfig({});
  assert.equal(cfg.alpha, 0.1);
  assert.equal(cfg.kappa, 0.5);
  assert.equal(cfg.maxTests, 5);
  assert.equal(cfg.maxRetries, 2);
});

test('normalizeConfig rejects invalid alpha', () => {
  assert.throws(() => normalizeConfig({ alpha: 0 }), /alpha/);
  assert.throws(() => normalizeConfig({ alpha: 1 }), /alpha/);
});

test('normalizeConfig rejects invalid kappa', () => {
  assert.throws(() => normalizeConfig({ kappa: 0 }), /kappa/);
  assert.throws(() => normalizeConfig({ kappa: 1 }), /kappa/);
});

test('normalizeConfig rejects invalid maxTests', () => {
  assert.throws(() => normalizeConfig({ maxTests: 0 }), /maxTests/);
  assert.throws(() => normalizeConfig({ maxTests: 1.5 }), /maxTests/);
});

test('pToE matches kappa * p^(kappa-1)', () => {
  // kappa=0.5, p=0.25 -> 0.5 * 0.25^(-0.5) = 0.5 * 2 = 1
  assert.equal(pToE(0.25, 0.5), 1);
  // kappa=0.5, p=0.01 -> 0.5 * 0.01^(-0.5) = 0.5 * 10 = 5
  assert.equal(pToE(0.01, 0.5), 5);
  // kappa=0.5, p=1 -> 0.5 * 1 = 0.5
  assert.equal(pToE(1, 0.5), 0.5);
});

test('pToE rejects invalid inputs', () => {
  assert.throws(() => pToE(-0.1, 0.5), /p must be in/);
  assert.throws(() => pToE(1.1, 0.5), /p must be in/);
  assert.throws(() => pToE(0.5, 0), /kappa/);
  assert.throws(() => pToE(0.5, 1), /kappa/);
  assert.throws(() => pToE('x', 0.5), /p must be a number/);
});

test('pToE handles p=0 as infinity', () => {
  assert.equal(pToE(0, 0.5), Number.POSITIVE_INFINITY);
});

test('aggregateEValues multiplies', () => {
  assert.equal(aggregateEValues([2, 3, 4]), 24);
  assert.equal(aggregateEValues([]), 1);
});

test('aggregateEValues rejects invalid', () => {
  assert.throws(() => aggregateEValues([1, -1]), /invalid e-value/);
  assert.throws(() => aggregateEValues('x'), /array/);
});

test('shouldStop on evidence threshold', () => {
  const r = shouldStop({ cumulativeE: 10, alpha: 0.1, testsRun: 1, maxTests: 5 });
  assert.equal(r.stop, true);
  assert.equal(r.reason, 'evidence-threshold');
});

test('shouldStop on budget', () => {
  const r = shouldStop({ cumulativeE: 1, alpha: 0.1, testsRun: 5, maxTests: 5 });
  assert.equal(r.stop, true);
  assert.equal(r.reason, 'budget-exhausted');
});

test('shouldStop continues', () => {
  const r = shouldStop({ cumulativeE: 1, alpha: 0.1, testsRun: 1, maxTests: 5 });
  assert.equal(r.stop, false);
  assert.equal(r.reason, 'continue');
});

test('relevanceGate accepts and rejects', () => {
  assert.equal(relevanceGate(0.8, 0.7), true);
  assert.equal(relevanceGate(0.6, 0.7), false);
  assert.equal(relevanceGate(0.7, 0.7), true);
});

test('relevanceGate rejects invalid', () => {
  assert.throws(() => relevanceGate(1.5, 0.7), /in \[0,1\]/);
  assert.throws(() => relevanceGate(0.5, 2), /threshold/);
});

test('classifyExecutionOutcome ok', () => {
  const r = classifyExecutionOutcome({ pValue: 0.03 });
  assert.equal(r.ok, true);
  assert.equal(r.pValue, 0.03);
});

test('classifyExecutionOutcome invalid p', () => {
  const r = classifyExecutionOutcome({ pValue: 1.5 });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'invalid-p-value');
});

test('classifyExecutionOutcome error', () => {
  const r = classifyExecutionOutcome({ error: 'boom' });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'execution-error');
});

test('classifyExecutionOutcome malformed', () => {
  const r = classifyExecutionOutcome(null);
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'malformed-result');
});

test('buildDesignPrompt includes hypothesis and round', () => {
  const s = buildDesignPrompt({ hypothesis: 'H', metadata: {}, successes: [], failures: [], round: 1 });
  assert.match(s, /Main hypothesis H: H/);
  assert.match(s, /Round: 1/);
});

test('buildDesignPrompt rejects empty hypothesis', () => {
  assert.throws(() => buildDesignPrompt({ hypothesis: '', metadata: {}, successes: [], failures: [], round: 1 }), /hypothesis/);
});

// ---------------------------------------------------------------------------
// 提示词、解析与收件箱辅助（修复后新增覆盖）
// ---------------------------------------------------------------------------

test('buildDesignRequestPrompt 把用户假设与零假设要求带入模型上下文', () => {
  const prompt = buildDesignRequestPrompt({
    hypothesis: '假设：血清乳酸升高与脓毒症 28 天死亡率相关。',
    metadata: {},
    successes: [],
    failures: [],
    round: 2,
  });
  assert.match(prompt, /血清乳酸升高/);
  assert.match(prompt, /null hypothesis|H0/);
  assert.match(prompt, /relevance/);
  assert.match(prompt, /第 2 个/);
});

test('buildExecuteRequestPrompt 要求单个 p-value 并给出 H0/H1', () => {
  const prompt = buildExecuteRequestPrompt({
    proposal: { name: 't', description: 'd', nullHypothesis: 'H0：无关', altHypothesis: 'H1：相关' },
    attempt: 1,
  });
  assert.match(prompt, /p-value/);
  assert.match(prompt, /H0：无关/);
  assert.match(prompt, /H1：相关/);
});

test('findJsonObject 从包裹文本中提取 JSON', () => {
  assert.deepEqual(findJsonObject('前缀 {"pValue":0.02} 后缀'), { pValue: 0.02 });
  assert.equal(findJsonObject('no json'), null);
  assert.equal(findJsonObject(''), null);
});

test('parseJsonObject 只接受对象', () => {
  assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 });
  assert.equal(parseJsonObject('[1,2]'), null);
});

test('pickPValue 支持驼峰、下划线与字符串形式', () => {
  assert.equal(pickPValue({ pValue: 0.03 }), 0.03);
  assert.equal(pickPValue({ p_value: 0.04 }), 0.04);
  assert.equal(pickPValue({ p: 0.05 }), 0.05);
  assert.equal(pickPValue('p-value: 0.06'), 0.06);
  assert.equal(pickPValue({}), null);
});

test('extractPValue 与 extractHypothesis 兼容字符串/对象输入', () => {
  assert.equal(extractPValue({ pValue: 0.02 }), 0.02);
  assert.equal(extractPValue('p = 0.07'), 0.07);
  assert.equal(extractPValue('none'), null);
  assert.equal(extractHypothesis(' H '), 'H');
  assert.equal(extractHypothesis({ hypothesis: ' H2 ' }), 'H2');
  assert.equal(extractHypothesis({}), null);
});

test('normalizeProposal 要求零假设、备择假设、描述与相关性', () => {
  const ok = normalizeProposal({
    name: 'n',
    description: 'd',
    nullHypothesis: 'H0',
    alternateHypothesis: 'H1',
    relevanceScore: 0.9,
  });
  assert.equal(ok.relevance, 0.9);
  assert.equal(ok.altHypothesis, 'H1');
  assert.equal(normalizeProposal({ description: 'd', nullHypothesis: 'H0', relevance: 0.9 }), null);
  assert.equal(normalizeProposal({ name: 'n', description: 'd', altHypothesis: 'H1', relevance: 0.9 }), null);
  assert.equal(normalizeProposal({ name: 'n', description: 'd', nullHypothesis: 'H0', altHypothesis: 'H1' }), null);
});

test('toUserMessage 规范化用户输入', () => {
  assert.equal(toUserMessage(''), null);
  assert.equal(toUserMessage({}), null);
  const message = toUserMessage(' 文本 ');
  assert.equal(message.role, 'user');
  assert.equal(message.content[0].text, ' 文本 ');
  assert.equal(typeof message.id, 'string');
  const shaped = toUserMessage({ id: 'fixed', content: [{ type: 'text', text: 'x' }] });
  assert.equal(shaped.id, 'fixed');
});

test('interruptedTurnClosers 只补齐未闭合回合', () => {
  assert.deepEqual(interruptedTurnClosers([]), []);
  const closed = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1 } }];
  assert.deepEqual(interruptedTurnClosers(closed), []);
  const open = [{ type: 'turn/start', data: { turn: 3 } }];
  const closers = interruptedTurnClosers(open);
  assert.equal(closers.length, 1);
  assert.deepEqual(closers[0].data, { turn: 3, reason: { kind: 'interrupted' } });
});

// ---------------------------------------------------------------------------
// Orchestrator loop tests (injected callbacks, no model)
// ---------------------------------------------------------------------------

test('runSequentialFalsification stops on evidence threshold', async () => {
  const result = await runSequentialFalsification({
    hypothesis: 'H',
    metadata: {},
    config: { alpha: 0.1, kappa: 0.5, maxTests: 5, maxRetries: 0, relevanceThreshold: 0.5 },
    design: async ({ round }) => ({ name: `t${round}`, relevance: 0.9 }),
    execute: async () => ({ pValue: 0.01 }),
  });
  assert.equal(result.validated, true);
  assert.equal(result.stopReason, 'evidence-threshold');
  assert.ok(result.cumulativeE >= 10);
});

test('runSequentialFalsification stops on budget', async () => {
  const result = await runSequentialFalsification({
    hypothesis: 'H',
    metadata: {},
    config: { alpha: 0.1, kappa: 0.5, maxTests: 2, maxRetries: 0, relevanceThreshold: 0.5 },
    design: async ({ round }) => ({ name: `t${round}`, relevance: 0.9 }),
    execute: async () => ({ pValue: 0.9 }),
  });
  assert.equal(result.validated, false);
  assert.equal(result.stopReason, 'budget-exhausted');
  assert.equal(result.rounds, 2);
});

test('runSequentialFalsification records relevance rejections', async () => {
  const result = await runSequentialFalsification({
    hypothesis: 'H',
    metadata: {},
    config: { alpha: 0.1, kappa: 0.5, maxTests: 2, maxRetries: 0, relevanceThreshold: 0.7 },
    design: async ({ round }) => ({ name: `t${round}`, relevance: 0.1 }),
    execute: async () => ({ pValue: 0.01 }),
  });
  assert.equal(result.successes.length, 0);
  assert.equal(result.failures.length, 2);
  assert.equal(result.failures[0].reason, 'relevance-rejected');
});

test('runSequentialFalsification retries then records failure', async () => {
  let calls = 0;
  const result = await runSequentialFalsification({
    hypothesis: 'H',
    metadata: {},
    config: { alpha: 0.1, kappa: 0.5, maxTests: 1, maxRetries: 2, relevanceThreshold: 0.5 },
    design: async ({ round }) => ({ name: `t${round}`, relevance: 0.9 }),
    execute: async () => {
      calls += 1;
      return { error: 'boom' };
    },
  });
  assert.equal(calls, 3);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].reason, 'execution-error');
});

// ---------------------------------------------------------------------------
// AgentFactory 契约（fake host，无模型服务）
// ---------------------------------------------------------------------------

const DESIGN_REPLY = JSON.stringify({
  name: 'lactate-mortality-falsification',
  description: '按乳酸水平分层比较 28 天死亡率。',
  nullHypothesis: 'H0：血清乳酸水平与 28 天死亡率无关。',
  altHypothesis: 'H1：血清乳酸水平升高与 28 天死亡率增加相关。',
  relevance: 0.95,
});
const EXECUTE_REPLY = JSON.stringify({ pValue: 0.0125, summary: '两比例检验' });

function createFakeHost(replies = []) {
  const events = [];
  const pending = [...replies];
  const requests = [];
  const flushes = [];
  const session = {
    id: 'unit-session',
    header: { version: 4, id: 'unit-session', cwd: process.cwd(), createdAt: Date.now(), isSeeded: false },
    inheritedEventCount: 0,
    get log() {
      return events;
    },
    append(type, data) {
      events.push({ type, data, seq: events.length - 1 });
      return events.length;
    },
    snapshotEvents(fromSeq = 0) {
      return events.slice(fromSeq);
    },
  };
  const ctx = {
    agents: {
      setFactory(factory) {
        ctx.factory = factory;
        return () => {
          ctx.factory = undefined;
        };
      },
      turnBoundaryOf() {
        return { lastTurn: undefined };
      },
      enter() {
        return () => {};
      },
      announce() {
        return Promise.resolve();
      },
      get() {
        return undefined;
      },
    },
    sessions: {
      prepare() {
        return session;
      },
      enter() {
        return () => {};
      },
      announce() {},
      flush() {
        flushes.push(events.length);
        return true;
      },
    },
    llm: {
      stream(request) {
        requests.push(request);
        const text = pending.shift();
        if (text === undefined) throw new Error('fake llm: no scripted reply left');
        return (async function* () {
          yield { type: 'block-start', index: 0, blockType: 'text' };
          yield { type: 'text-delta', index: 0, text };
          yield { type: 'block-end', index: 0, block: { type: 'text', text } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    },
    get() {
      return undefined;
    },
  };
  return { ctx, session, events, requests, flushes, pushReplies: (...more) => pending.push(...more) };
}

function userMessage(text, id) {
  return { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

test('apply 注册 AgentFactory，create 返回真实 Session 形状的 Agent', async () => {
  const host = createFakeHost();
  apply(host.ctx);
  assert.equal(typeof host.ctx.factory.createAgent, 'function');
  assert.equal(typeof host.ctx.factory.resume, 'function');

  const created = await host.ctx.factory.createAgent(host.ctx, {
    sessionId: 'unit-session',
    meta: { cwd: process.cwd() },
  });
  assert.equal(typeof created.dispose, 'function');
  const agent = created.agent;
  assert.equal(agent.id, 'unit-session');
  assert.equal(agent.session.id, 'unit-session');
  assert.equal(typeof agent.session.append, 'function');
  assert.equal(agent.status, 'idle');
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof agent[method], 'function');
  }
  assert.ok(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep));
  assert.equal(agent.model.current(), undefined);
  agent.model.select({ provider: 'fake', model: 'deterministic' });
  assert.deepEqual(agent.model.current(), { provider: 'fake', model: 'deterministic' });
  await created.dispose();
});

test('apply 拒绝非法配置且不注册工厂', () => {
  const host = createFakeHost();
  assert.throws(() => apply(host.ctx, { alpha: 2 }), /alpha/);
  assert.equal(host.ctx.factory, undefined);
});

test('一次用户回合驱动设计/执行两步真实请求并写入证伪证据', async () => {
  const host = createFakeHost([DESIGN_REPLY, EXECUTE_REPLY, DESIGN_REPLY, EXECUTE_REPLY]);
  apply(host.ctx, { alpha: 0.1, kappa: 0.5, maxTests: 2, maxRetries: 0, relevanceThreshold: 0.7 });
  const created = await host.ctx.factory.createAgent(host.ctx, {
    sessionId: 'unit-session',
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'fake', model: 'deterministic', maxTokens: 256 },
  });
  const agent = created.agent;
  try {
    agent.followup(userMessage('假设：血清乳酸升高与脓毒症 28 天死亡率相关。', 'turn-1'));
    await agent.whenIdle();
  } finally {
    await created.dispose();
  }

  const types = host.events.map((event) => event.type);
  assert.ok(types.includes('turn/start'));
  assert.ok(types.includes('turn/end'));
  assert.equal(types.filter((type) => type === 'step/start').length, host.requests.length);
  assert.equal(host.requests.length, 4, '两轮 × 设计与执行 = 4 次真实模型请求');

  const turnEnd = host.events.findLast((event) => event.type === 'turn/end');
  assert.equal(turnEnd.data.reason.kind, 'completed');
  assert.equal(turnEnd.data.popper.stopReason, 'evidence-threshold');
  assert.ok(turnEnd.data.popper.cumulativeE >= 10);
  assert.equal(turnEnd.data.popper.successes.length, 2);

  const payload = JSON.stringify(host.events.map((event) => event.data));
  assert.match(payload, /pValue/);
  assert.match(payload, /cumulativeE/);

  const requestText = JSON.stringify(host.requests.map((request) => request.messages.map((message) => message.content)));
  assert.match(requestText, /血清乳酸/);
  assert.match(requestText, /null hypothesis|H0/);
  assert.match(requestText, /p-value/);
  assert.equal(agent.status, 'idle');
  assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0);
  assert.ok(host.flushes.length > 0, '回合结束必须请求一次持久化屏障');
});

test('唤醒后消息被移除仍打开并结束一个 completed 空回合', async () => {
  const host = createFakeHost();
  apply(host.ctx);
  const created = await host.ctx.factory.createAgent(host.ctx, {
    sessionId: 'unit-session',
    meta: { cwd: process.cwd() },
  });
  const agent = created.agent;
  try {
    agent.followup(userMessage('稍后移除', 'wake-1'));
    assert.equal(agent.inbox.remove('wake-1'), true, 'followup 入队的消息必须可被原生收件箱移除');
    await agent.whenIdle();
  } finally {
    await created.dispose();
  }
  const types = host.events.map((event) => event.type);
  assert.ok(types.includes('turn/start'));
  const turnEnd = host.events.findLast((event) => event.type === 'turn/end');
  assert.equal(turnEnd.data.reason.kind, 'completed');
  assert.equal(host.requests.length, 0, '空回合不得请求模型');
});

test('runMaintenance 内入队不会同步声明唤醒，cancel 清空两条收件箱', async () => {
  const host = createFakeHost();
  apply(host.ctx);
  const created = await host.ctx.factory.createAgent(host.ctx, {
    sessionId: 'unit-session',
    meta: { cwd: process.cwd() },
  });
  const agent = created.agent;
  try {
    let maintained = false;
    await agent.runMaintenance(async () => {
      maintained = true;
      agent.followup(userMessage('后续', 'm-1'));
      assert.equal(agent.inbox.nextTurn.some((message) => message.id === 'm-1'), true);
      agent.steer(userMessage('引导', 'm-2'));
      assert.equal(agent.inbox.nextStep.some((message) => message.id === 'm-2'), true);
      agent.cancel({ kind: 'user' });
    });
    assert.equal(maintained, true);
    await agent.whenIdle();
    assert.equal(agent.status, 'idle');
    assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0);
  } finally {
    await created.dispose();
  }
});

test('resume 在没有 sessionPersistence 时明确报错', async () => {
  const host = createFakeHost();
  apply(host.ctx);
  await assert.rejects(
    () => host.ctx.factory.resume(host.ctx, { resumeSessionId: 'unit-session' }),
    /cannot resume: session persistence is not configured/,
  );
});

// ---------------------------------------------------------------------------
// runtimeCheck：真实 Profile 自检（使用传入的 ctx 与已安装实例，不另建 mock）
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, options = {}) {
  const role = options && typeof options === 'object' ? options.role : undefined;
  if (role !== undefined) {
    assert.equal(role, 'orchestration', '本实现只适用于 orchestration 机制');
  }

  // 1. 已安装实例：直接导入 Profile 中安装的同一份代码，核对导出契约。
  const installed = await import('./index.mjs');
  assert.equal(installed.name, name);
  assert.deepEqual(installed.inject, ['agents', 'sessions', 'llm']);
  assert.equal(typeof installed.apply, 'function');

  // 2. 真实宿主服务存在（插件 inject 后必须可用）。
  assert.equal(typeof ctx.agents?.setFactory, 'function', 'ctx.agents.setFactory must exist');
  assert.equal(typeof ctx.sessions?.create, 'function', 'ctx.sessions.create must exist');
  assert.equal(typeof ctx.sessions?.flush, 'function', 'ctx.sessions.flush must exist');
  assert.equal(typeof ctx.llm?.stream, 'function', 'ctx.llm.stream must exist');

  // 3. 真实实例上的 Popper 逻辑：结果与默认值不同，并覆盖拒绝输入。
  const config = installed.normalizeConfig({ alpha: 0.05, maxTests: 3 });
  assert.equal(config.alpha, 0.05);
  assert.equal(config.maxTests, 3);
  assert.equal(config.kappa, 0.5);
  assert.throws(() => installed.normalizeConfig({ kappa: 1.5 }), /kappa/);
  assert.throws(() => installed.normalizeConfig({ alpha: 0 }), /alpha/);

  const e = installed.pToE(0.0125, config.kappa);
  assert.ok(Math.abs(e - 4.47213595499958) < 1e-9, 'p=0.0125 的 e-value 必须可复现');
  assert.equal(installed.pToE(0, config.kappa), Number.POSITIVE_INFINITY);
  assert.throws(() => installed.pToE(1.5, config.kappa), /p must be in/);

  const cumulative = installed.aggregateEValues([e, e]);
  assert.ok(cumulative > 1);
  assert.deepEqual(
    installed.shouldStop({ cumulativeE: cumulative, alpha: config.alpha, testsRun: 2, maxTests: config.maxTests }),
    { stop: true, reason: 'evidence-threshold' },
  );
  assert.deepEqual(
    installed.shouldStop({ cumulativeE: 1, alpha: config.alpha, testsRun: 3, maxTests: 3 }),
    { stop: true, reason: 'budget-exhausted' },
  );
  assert.deepEqual(
    installed.shouldStop({ cumulativeE: 1, alpha: config.alpha, testsRun: 1, maxTests: 3 }),
    { stop: false, reason: 'continue' },
  );
  assert.equal(installed.relevanceGate(0.7, 0.7), true);
  assert.equal(installed.relevanceGate(0.69, 0.7), false);
  assert.throws(() => installed.relevanceGate(1.2, 0.7), /relevance/);
  assert.deepEqual(installed.classifyExecutionOutcome({ error: 'boom' }).kind, 'execution-error');
  assert.equal(installed.classifyExecutionOutcome({ pValue: 0.02 }).ok, true);

  // 4. 真实会话：事件由原生会话发布，序号与投影由宿主维护。
  const published = [];
  const off = ctx.on('session/event', (session, event) => {
    if (session?.id === sessionId) published.push(event.type);
  });
  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  const sessionId = session.header.id;
  try {
    session.append('step/start', { turn: 0, step: 0 });
    session.append('step/end', { turn: 0, step: 0 });
    assert.ok(session.header.id, 'session must carry a real header');
    assert.equal(typeof session.header.cwd, 'string');
    assert.deepEqual(published, ['step/start', 'step/end']);
    assert.ok(session.snapshotEvents().length >= 2, 'native session must store appended events');
  } finally {
    if (typeof off === 'function') off();
    await ctx.sessions.flush(session);
  }
}
