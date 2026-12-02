// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGraph,
  selectTransition,
  createRunState,
  recordNodeResult,
  recordTransition,
  shouldTerminate,
  serializeState,
  deserializeState,
  buildEmulatRxGraph,
  apply,
  derivePatch,
  buildNodeSystemPrompt,
  buildNodeUserPrompt,
  buildRequestHeader,
  sameCallConfig,
  requestHeaderEquals,
  buildRequestContext,
  requestContextEquals,
  requestHeaderReason,
} from './index.mjs';

/* ---------------- 单元测试：图引擎 ---------------- */

test('createGraph rejects empty nodes', () => {
  assert.throws(() => createGraph({ nodes: [], edges: [], start: 'a' }), TypeError);
});

test('createGraph rejects unknown start', () => {
  assert.throws(
    () => createGraph({ nodes: [{ id: 'a' }], edges: [], start: 'b' }),
    /start node b not found/,
  );
});

test('createGraph rejects duplicate node ids', () => {
  assert.throws(
    () => createGraph({ nodes: [{ id: 'a' }, { id: 'a' }], edges: [], start: 'a' }),
    /duplicate node id/,
  );
});

test('createGraph rejects edge to unknown node', () => {
  assert.throws(
    () => createGraph({ nodes: [{ id: 'a' }], edges: [{ from: 'a', to: 'z' }], start: 'a' }),
    /edge to unknown node/,
  );
});

test('selectTransition picks first truthy guard', () => {
  const g = createGraph({
    nodes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    edges: [
      { from: 'a', to: 'b', when: (s) => s.flag === 'b' },
      { from: 'a', to: 'c', when: (s) => s.flag === 'c' },
    ],
    start: 'a',
  });
  assert.equal(selectTransition(g, 'a', { flag: 'c' }).edge.to, 'c');
  assert.equal(selectTransition(g, 'a', { flag: 'b' }).edge.to, 'b');
});

test('selectTransition returns terminal when no guard matches', () => {
  const g = createGraph({
    nodes: [{ id: 'a' }, { id: 'b' }],
    edges: [{ from: 'a', to: 'b', when: () => false }],
    start: 'a',
  });
  assert.deepEqual(selectTransition(g, 'a', {}), { terminal: true });
});

test('selectTransition reports guard throw', () => {
  const g = createGraph({
    nodes: [{ id: 'a' }, { id: 'b' }],
    edges: [{ from: 'a', to: 'b', when: () => { throw new Error('boom'); } }],
    start: 'a',
  });
  const r = selectTransition(g, 'a', {});
  assert.match(r.error, /boom/);
});

test('recordNodeResult increments step and appends history', () => {
  const s0 = createRunState({ start: 'a' });
  const s1 = recordNodeResult(s0, { nodeId: 'a', output: 'x', patch: { k: 1 } });
  assert.equal(s1.step, 1);
  assert.equal(s1.history.length, 1);
  assert.equal(s1.data.k, 1);
  assert.equal(s0.step, 0);
});

test('recordTransition updates currentNode and transitions', () => {
  const s0 = createRunState({ start: 'a' });
  const s1 = recordTransition(s0, { from: 'a', to: 'b', label: 'feedback' });
  assert.equal(s1.currentNode, 'b');
  assert.equal(s1.transitions[0].label, 'feedback');
});

test('shouldTerminate respects maxSteps', () => {
  const g = createGraph({ nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ from: 'a', to: 'b' }], start: 'a', maxSteps: 2 });
  const s = { ...createRunState({ start: 'a' }), step: 2, currentNode: 'a' };
  assert.equal(shouldTerminate(g, s), true);
});

test('shouldTerminate true for terminal node', () => {
  const g = createGraph({ nodes: [{ id: 'a' }, { id: 'done', kind: 'terminal' }], edges: [{ from: 'a', to: 'done' }], start: 'a' });
  const s = { ...createRunState({ start: 'a' }), currentNode: 'done' };
  assert.equal(shouldTerminate(g, s), true);
});

test('serialize/deserialize roundtrip', () => {
  const s = recordNodeResult(createRunState({ start: 'a' }), { nodeId: 'a', output: 1 });
  const json = serializeState(s);
  const back = deserializeState(json);
  assert.deepEqual(back, s);
});

test('deserializeState rejects invalid shape', () => {
  assert.throws(() => deserializeState('{"a":1}'), TypeError);
});

test('buildEmulatRxGraph has expected topology', () => {
  const g = buildEmulatRxGraph();
  assert.ok(g.nodes.has('supervisor'));
  assert.ok(g.nodes.has('trialist'));
  assert.ok(g.nodes.has('informatician'));
  assert.ok(g.nodes.has('clinician'));
  assert.ok(g.nodes.has('statistician'));
  assert.ok(g.nodes.has('done'));
  const fromInf = g.adjacency.get('informatician').map((e) => e.to);
  assert.ok(fromInf.includes('clinician'));
  assert.ok(fromInf.includes('statistician'));
});

test('buildEmulatRxGraph feedback edge fires on needsClinicalReview', () => {
  const g = buildEmulatRxGraph();
  const r = selectTransition(g, 'informatician', { data: { needsClinicalReview: true } });
  assert.equal(r.edge.to, 'clinician');
  assert.equal(r.edge.label, 'feedback');
});

test('apply rejects ctx without agents.setFactory', () => {
  assert.throws(() => apply({}, {}), /setFactory unavailable/);
});

/* ---------------- 集成层：模型决策折叠与 AgentFactory 契约 ---------------- */

test('derivePatch maps supervisor CONTINUE/FINISH onto the graph guard field', () => {
  assert.deepEqual(derivePatch('supervisor', 'DECISION: CONTINUE. Start the pipeline.'), { phase: 'start' });
  assert.deepEqual(derivePatch('supervisor', 'DECISION: FINISH. Terminate.'), { phase: 'finish' });
  // 缺少显式决策时仍允许开始专家流水线，否则首轮会直接终止。
  assert.equal(derivePatch('supervisor', 'no explicit decision').phase, 'start');
});

test('derivePatch reads the feedback-edge decisions of the specialist nodes', () => {
  assert.deepEqual(derivePatch('informatician', 'cohort assembled; NEEDS_CLINICAL_REVIEW: true.'), { needsClinicalReview: true });
  assert.deepEqual(derivePatch('statistician', 'HR 1.2983; needs_clinical_review: false.'), { needsClinicalReview: false });
  assert.deepEqual(derivePatch('clinician', 'use base excess; RETURN_TO: informatician.'), { returnTo: 'informatician' });
  assert.deepEqual(derivePatch('clinician', 'use base excess; RETURN_TO: supervisor.'), { returnTo: 'supervisor' });
  // 默认路径：没有 RETURN_TO 标记时不写 returnTo，clinician→statistician 守卫成立。
  assert.deepEqual(derivePatch('clinician', 'use base excess as a surrogate'), {});
});

function walkGraph(graph, decisions) {
  let state = createRunState({ start: graph.start, input: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'emulate hydrocortisone' }] } });
  for (const [nodeId, output] of decisions) {
    state = recordNodeResult(state, { nodeId, output, patch: derivePatch(nodeId, output) });
    const selected = selectTransition(graph, state.currentNode, state);
    assert.ok(selected.edge, `node ${nodeId} must select an outgoing edge`);
    state = recordTransition(state, { from: nodeId, to: selected.edge.to, label: selected.edge.label });
  }
  return state;
}

test('model decisions drive the static pipeline and terminate at done', () => {
  const graph = buildEmulatRxGraph();
  const state = walkGraph(graph, [
    ['supervisor', 'DECISION: CONTINUE. Start.'],
    ['trialist', 'protocol drafted for hydrocortisone'],
    ['informatician', 'cohort assembled; NEEDS_CLINICAL_REVIEW: false.'],
    ['statistician', 'HR 1.2983; NEEDS_CLINICAL_REVIEW: false.'],
    ['supervisor', 'DECISION: FINISH.'],
  ]);
  assert.deepEqual(state.transitions.map((t) => t.from + '>' + t.to), [
    'supervisor>trialist', 'trialist>informatician', 'informatician>statistician', 'statistician>supervisor', 'supervisor>done',
  ]);
  assert.deepEqual(state.history.map((entry) => entry.nodeId), ['supervisor', 'trialist', 'informatician', 'statistician', 'supervisor']);
  assert.equal(shouldTerminate(graph, state), true);
  assert.equal(JSON.parse(serializeState(state)).transitions.length, 5);
});

test('a NEEDS_CLINICAL_REVIEW decision inserts the Clinician feedback node', () => {
  const graph = buildEmulatRxGraph();
  const state = walkGraph(graph, [
    ['supervisor', 'DECISION: CONTINUE. Start.'],
    ['trialist', 'protocol drafted'],
    ['informatician', 'lactate missing in 42.0%; NEEDS_CLINICAL_REVIEW: true.'],
    ['clinician', 'use base excess as a surrogate'],
    ['statistician', 'complete-case sensitivity analysis; NEEDS_CLINICAL_REVIEW: false.'],
    ['supervisor', 'DECISION: FINISH.'],
  ]);
  assert.deepEqual(state.transitions.map((t) => t.from + '>' + t.to), [
    'supervisor>trialist', 'trialist>informatician', 'informatician>clinician', 'clinician>statistician', 'statistician>supervisor', 'supervisor>done',
  ]);
  assert.equal(state.transitions[2].label, 'feedback');
});

test('buildNodeSystemPrompt exposes exactly one Node role marker per node', () => {
  const expected = {
    supervisor: 'Supervisor',
    trialist: 'Trialist',
    informatician: 'Informatician',
    clinician: 'Clinician',
    statistician: 'Statistician',
  };
  for (const [nodeId, label] of Object.entries(expected)) {
    const text = buildNodeSystemPrompt(nodeId);
    const markers = [...text.matchAll(/\bNode\s+role\s*:\s*([A-Za-z]+)/gi)].map((match) => match[1]);
    assert.deepEqual(markers, [label]);
  }
  assert.throws(() => buildNodeSystemPrompt('done'), /unknown graph node/);
});

test('buildNodeUserPrompt carries the original task and the centralized state', () => {
  const state = createRunState({
    start: 'supervisor',
    input: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hydrocortisone target trial' }] },
  });
  const text = buildNodeUserPrompt(state, 'informatician', 'use the claims cohort');
  assert.match(text, /hydrocortisone target trial/);
  assert.match(text, /use the claims cohort/);
  const parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  assert.equal(parsed.runId, state.runId);
  assert.equal(parsed.currentNode, 'supervisor');
  assert.equal(parsed.status, 'pending');
  assert.throws(() => buildNodeUserPrompt(null, 'supervisor'), /centralized graph state/);
});

test('apply registers a factory implementing the AgentFactory create/resume contract', () => {
  const registrations = [];
  const effects = [];
  const ctx = {
    agents: {
      setFactory(factory) {
        registrations.push(factory);
        return () => { registrations.splice(registrations.indexOf(factory), 1); };
      },
    },
    sessions: {},
    llm: {},
    get() { return undefined; },
    effect(callback) {
      const dispose = callback();
      effects.push(dispose);
      return () => {};
    },
  };
  const applied = apply(ctx, { maxSteps: 8 });
  assert.equal(typeof applied.factory.createAgent, 'function');
  assert.equal(typeof applied.factory.resume, 'function');
  assert.equal(applied.graph.start, 'supervisor');
  assert.equal(applied.graph.maxSteps, 8);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0], applied.factory);
  for (const dispose of effects) dispose();
  assert.equal(registrations.length, 0);
});

test('the factory rejects invalid create/resume requests instead of faking a session', async () => {
  const applied = apply({
    agents: { setFactory: () => () => {} },
    sessions: {},
    llm: {},
    get() { return undefined; },
    effect(callback) { callback(); return () => {}; },
  }, {});
  await assert.rejects(applied.factory.createAgent({}, {}), /requires options\.sessionId/);
  await assert.rejects(applied.factory.resume({}, {}), /requires options\.resumeSessionId/);
  await assert.rejects(applied.factory.resume({}, { resumeSessionId: 'missing' }), /session persistence is not configured/);
});

/* ---------------- 单元测试：宿主原生请求信封 ---------------- */

test('buildRequestHeader mirrors the canonical header shape', () => {
  const header = buildRequestHeader({ provider: 'p', model: 'm', maxTokens: 1024, reasoningEffort: 'low' }, {});
  assert.deepEqual(header, { config: { provider: 'p', model: 'm', reasoningEffort: 'low', maxTokens: 1024 } });
  assert.deepEqual(
    buildRequestHeader({ provider: 'p', model: 'm', maxTokens: 512 }, { maxTokens: true }),
    { config: { provider: 'p', model: 'm', maxTokens: 512 }, adapterDefaults: { maxTokens: true } },
  );
  // 只记录真实的 adapter default 标记，且对应字段必须留在 config 里
  assert.deepEqual(
    buildRequestHeader({ provider: 'p', model: 'm' }, { maxTokens: true, reasoningEffort: false }),
    { config: { provider: 'p', model: 'm' } },
  );
  assert.throws(() => buildRequestHeader({ model: 'm' }), /nonempty provider/);
  assert.throws(() => buildRequestHeader({ provider: 'p' }), /nonempty model/);
  assert.throws(() => buildRequestHeader(undefined), TypeError);
});

test('sameCallConfig and requestHeaderEquals compare every call field', () => {
  const config = { provider: 'p', model: 'm', maxTokens: 1024, stop: ['a', 'b'] };
  assert.equal(sameCallConfig(config, { ...config, stop: ['a', 'b'] }), true);
  assert.equal(sameCallConfig(config, { ...config, stop: ['a'] }), false);
  assert.equal(sameCallConfig(config, { ...config, maxTokens: 512 }), false);
  assert.equal(sameCallConfig(config, { ...config, reasoningEffort: undefined }), true);
  const header = buildRequestHeader(config, { maxTokens: true });
  assert.equal(requestHeaderEquals(header, buildRequestHeader(config, { maxTokens: true })), true);
  assert.equal(requestHeaderEquals(header, buildRequestHeader(config, {})), false);
  assert.equal(requestHeaderEquals(header, buildRequestHeader({ ...config, provider: 'q' }, { maxTokens: true })), false);
  // 日志里的头可能带 tools：插件不声明 tools，因此只有两端一致时才算相同
  assert.equal(requestHeaderEquals({ ...header, tools: [{ name: 't' }] }, header), false);
  assert.equal(requestHeaderEquals({ ...header, tools: [{ name: 't' }] }, { ...header, tools: [{ name: 't' }] }), true);
});

test('requestHeaderReason distinguishes initial, series, and change', () => {
  const header = buildRequestHeader({ provider: 'p', model: 'm', maxTokens: 1024 });
  assert.equal(requestHeaderReason(undefined, header), 'initial');
  assert.equal(requestHeaderReason(header, buildRequestHeader({ provider: 'p', model: 'm', maxTokens: 1024 })), 'series');
  assert.equal(requestHeaderReason(header, buildRequestHeader({ provider: 'p', model: 'm2', maxTokens: 1024 })), 'change');
});

test('buildRequestContext mirrors the native request/context snapshot', () => {
  const config = { provider: 'p', model: 'm' };
  assert.deepEqual(buildRequestContext(config, undefined), { provider: 'p', model: 'm' });
  assert.deepEqual(
    buildRequestContext(config, { context: { contextWindow: 128000 }, systemPromptUpdate: 'in-history' }),
    { provider: 'p', model: 'm', contextWindow: 128000, systemPromptUpdate: 'in-history' },
  );
  assert.equal(requestContextEquals(undefined, buildRequestContext(config, undefined)), false);
  assert.equal(requestContextEquals(buildRequestContext(config, undefined), buildRequestContext(config, undefined)), true);
  assert.equal(
    requestContextEquals({ provider: 'p', model: 'm', contextWindow: 1 }, { provider: 'p', model: 'm', contextWindow: 2 }),
    false,
  );
});

/* ---------------- 真实宿主 runtimeCheck（由 Profile 探针在安装实例上执行） ---------------- */

export async function runtimeCheck(ctx, assert, { role } = {}) {
  // 该 Profile 已加载本插件，工厂由 apply(ctx) 注册；这里只通过真实宿主服务验证行为，
  // 不再次调用 apply，也不构造 mock ctx。
  assert.equal(typeof ctx.agents.create, 'function');
  assert.equal(typeof ctx.agents.resume, 'function');
  assert.equal(typeof ctx.sessions.create, 'function');
  assert.equal(typeof role === 'string' || role === undefined, true);

  const sessionId = globalThis.crypto.randomUUID();
  const cwd = process.cwd();
  const handle = await ctx.agents.create({ sessionId, meta: { cwd } });
  assert.equal(typeof handle.agent, 'object');
  assert.equal(typeof handle.dispose, 'function');
  const agent = handle.agent;
  try {
    // 真实会话身份与宿主登记
    assert.equal(agent.id, sessionId);
    assert.equal(agent.session.id, sessionId);
    assert.equal(agent.session.header.cwd, cwd);
    assert.equal(ctx.sessions.get(sessionId), agent.session);
    assert.equal(ctx.agents.get(sessionId), agent);
    // 集中式可序列化状态初值
    assert.equal(agent.state.status, 'pending');
    assert.equal(agent.state.currentNode, 'supervisor');
    assert.deepEqual(agent.state.history, []);
    assert.deepEqual(agent.state.transitions, []);
    assert.equal(JSON.parse(JSON.stringify(agent.state)).status, 'pending');
    // 真实维护任务：宿主提供有效 AbortSignal，返回值原样交回
    const maintained = await agent.runMaintenance(async (signal) => {
      assert.equal(typeof signal.addEventListener, 'function');
      assert.equal(signal.aborted, false);
      return 'emulatrx-graph-maintenance';
    });
    assert.equal(maintained, 'emulatrx-graph-maintenance');
    // 机制自身的决策折叠：模型输出 -> 图守卫字段
    assert.deepEqual(derivePatch('supervisor', 'DECISION: FINISH. Terminate.'), { phase: 'finish' });
    assert.deepEqual(derivePatch('informatician', 'NEEDS_CLINICAL_REVIEW: true.'), { needsClinicalReview: true });
    assert.deepEqual(derivePatch('clinician', 'no return marker'), {});
    // 真实事件写入：user/message 进入会话并返回序号
    const marker = 'emulatrx-runtime-check-' + sessionId;
    const appended = agent.session.append('user/message', {
      id: sessionId + '-marker',
      role: 'user',
      content: [{ type: 'text', text: marker }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' });
    assert.equal(typeof appended.seq, 'number');
    await ctx.sessions.flush(agent.session);
  } finally {
    agent.cancel({ kind: 'user' });
    await agent.whenIdle();
    await handle.dispose();
  }
  // 释放后宿主登记与会话都消失
  assert.equal(ctx.agents.get(sessionId), undefined);
  assert.equal(ctx.sessions.get(sessionId), undefined);
  // 拒绝路径：缺少 sessionId 的创建请求必须失败，不能伪造会话
  await assert.rejects(ctx.agents.create({}), /sessionId|required/i);
}
