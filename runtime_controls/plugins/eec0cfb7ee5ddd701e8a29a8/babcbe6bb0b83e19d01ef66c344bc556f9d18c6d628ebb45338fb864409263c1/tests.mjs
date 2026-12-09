// LOCKED: false
// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  validateChain,
  compileChain,
  runChain,
  countRepeatedCritiques,
  parseCritique,
  apply,
} from './index.mjs';

const dagGraph = () => ({
  nodes: [
    { id: 'p', role: 'primary' },
    { id: 'c', role: 'critic' },
  ],
  edges: [{ from: 'p', to: 'c', when: 'accept' }],
});

const loopGraph = () => {
  const graph = dagGraph();
  graph.edges.push({ from: 'c', to: 'p', when: 'revise' });
  return graph;
};

const groundedGraph = () => ({
  nodes: [
    { id: 'p', role: 'primary' },
    { id: 't', role: 'tool' },
    { id: 'c', role: 'critic' },
  ],
  edges: [
    { from: 'p', to: 't' },
    { from: 't', to: 'c' },
    { from: 'c', to: 'p', when: 'revise' },
  ],
});

test('exports name and inject', () => {
  assert.equal(name, 'biochatter-reflexion-chain');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.includes('systemPrompt'));
  assert.ok(inject.includes('agents'));
  assert.ok(inject.includes('sessions'));
  assert.ok(inject.includes('llm'));
});

test('validateChain accepts a minimal valid graph', () => {
  const r = validateChain(dagGraph());
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.order, ['p', 'c']);
});

test('validateChain accepts one bounded critic->primary revise edge', () => {
  const r = validateChain(loopGraph());
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual(r.order, ['p', 'c']);
});

test('validateChain rejects non-object graph', () => {
  const r = validateChain(null);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /graph must be an object/);
});

test('validateChain rejects empty nodes', () => {
  const r = validateChain({ nodes: [], edges: [] });
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /non-empty array/);
});

test('validateChain rejects duplicate ids', () => {
  const g = dagGraph();
  g.nodes.push({ id: 'p', role: 'critic' });
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('duplicate node id')));
});

test('validateChain rejects invalid role', () => {
  const g = dagGraph();
  g.nodes[1].role = 'judge';
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('invalid role')));
});

test('validateChain rejects unknown edge endpoints', () => {
  const g = dagGraph();
  g.edges.push({ from: 'p', to: 'ghost' });
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('unknown node')));
});

test('validateChain rejects invalid when', () => {
  const g = dagGraph();
  g.edges[0].when = 'maybe';
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('when must be one of')));
});

test('validateChain rejects an actionless cycle', () => {
  const g = {
    nodes: [
      { id: 'a', role: 'primary' },
      { id: 'b', role: 'critic' },
    ],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ],
  };
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /cycle/i.test(e)));
});

test('validateChain rejects a revise edge that is not critic->primary', () => {
  const g = dagGraph();
  g.edges.push({ from: 'p', to: 'c', when: 'revise' });
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /critic to primary/.test(e)));
});

test('validateChain requires a primary node', () => {
  const g = { nodes: [{ id: 'c', role: 'critic' }], edges: [] };
  const r = validateChain(g);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('primary')));
});

test('validateChain warns on unreachable nodes', () => {
  const g = dagGraph();
  g.nodes.push({ id: 'orphan', role: 'tool' });
  const r = validateChain(g);
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.includes('unreachable')));
});

test('validateChain accepts a single primary terminal chain', () => {
  const r = validateChain({ nodes: [{ id: 'solo', role: 'primary' }], edges: [] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.order, ['solo']);
});

test('compileChain throws on invalid graph', () => {
  assert.throws(() => compileChain({ nodes: [], edges: [] }), /invalid chain graph/);
});

test('compileChain applies defaults', () => {
  const plan = compileChain(loopGraph());
  assert.equal(plan.maxSteps, 12);
  assert.equal(plan.maxRevisions, 2);
  assert.equal(plan.primaryId, 'p');
  assert.equal(plan.criticId, 'c');
});

test('compileChain retains explicit budgets', () => {
  const plan = compileChain(loopGraph(), { maxSteps: 6, maxRevisions: 1 });
  assert.equal(plan.maxSteps, 6);
  assert.equal(plan.maxRevisions, 1);
});

test('compileChain rejects negative budgets', () => {
  assert.throws(() => compileChain(loopGraph(), { maxSteps: -1 }), /non-negative integer/);
  assert.throws(() => compileChain(loopGraph(), { maxRevisions: -1 }), /non-negative integer/);
});

test('runChain accepts when critic returns ok', async () => {
  const plan = compileChain(loopGraph());
  const result = await runChain(plan, 'q', {
    primary: () => ({ text: 'answer' }),
    critic: () => ({ verdict: 'ok', action: 'accept' }),
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.finalText, 'answer');
  assert.equal(result.revisions, 0);
});

test('runChain revises then accepts', async () => {
  const plan = compileChain(loopGraph());
  const seenRevisions = [];
  const seenHandoffs = [];
  let calls = 0;
  const result = await runChain(plan, 'q', {
    primary: ({ revision, draft, critique }) => {
      seenRevisions.push(revision);
      if (revision > 0) seenHandoffs.push({ draft, critique });
      return { text: `draft-${revision}` };
    },
    critic: () => {
      calls += 1;
      return calls === 1
        ? { verdict: 'error', action: 'revise', issue: 'unsupported claim' }
        : { verdict: 'ok', action: 'accept' };
    },
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.revisions, 1);
  assert.deepEqual(seenRevisions, [0, 1]);
  assert.equal(result.finalText, 'draft-1');
  assert.equal(result.trace.filter((t) => t.role === 'critic').length, 2);
  assert.equal(seenHandoffs.length, 1);
  assert.equal(seenHandoffs[0].draft.text, 'draft-0');
  assert.equal(seenHandoffs[0].critique.issue, 'unsupported claim');
});

test('runChain forwards correction when action is forward', async () => {
  const plan = compileChain(loopGraph());
  const result = await runChain(plan, 'q', {
    primary: () => ({ text: 'wrong' }),
    critic: () => ({ verdict: 'error', action: 'forward', text: 'corrected' }),
  });
  assert.equal(result.outcome, 'forwarded');
  assert.equal(result.finalText, 'corrected');
});

test('runChain stops at revision budget', async () => {
  let primaryCalls = 0;
  let criticCalls = 0;
  const plan = compileChain(loopGraph(), { maxSteps: 8, maxRevisions: 1 });
  const result = await runChain(plan, 'q', {
    primary: () => {
      primaryCalls += 1;
      return { text: 'draft' };
    },
    critic: () => {
      criticCalls += 1;
      return { verdict: 'error', action: 'revise' };
    },
  });
  assert.equal(result.outcome, 'revision-budget-exhausted');
  assert.equal(result.revisions, 1);
  assert.equal(primaryCalls, 2);
  assert.equal(criticCalls, 2);
});

test('runChain stops at step budget', async () => {
  const plan = compileChain(loopGraph(), { maxSteps: 3, maxRevisions: 5 });
  const result = await runChain(plan, 'q', {
    primary: () => ({ text: 'draft' }),
    critic: () => ({ verdict: 'error', action: 'revise' }),
  });
  assert.equal(result.outcome, 'step-budget-exhausted');
  assert.equal(result.steps, 3);
});

test('runChain rejects missing handlers', async () => {
  const plan = compileChain(loopGraph());
  await assert.rejects(() => runChain(plan, 'q', {}), /handlers.primary must be a function/);
  await assert.rejects(
    () => runChain(plan, 'q', { primary: () => ({ text: 'x' }) }),
    /handlers.critic must be a function/,
  );
});

test('runChain rejects invalid plan', async () => {
  await assert.rejects(
    () => runChain({}, 'q', { primary: () => ({}), critic: () => ({}) }),
    /compileChain/,
  );
});

test('runChain invokes tool handler and attaches evidence', async () => {
  const plan = compileChain(groundedGraph());
  let sawEvidence = false;
  const result = await runChain(plan, 'q', {
    primary: () => ({ text: 'draft' }),
    tool: () => ({ evidence: ['kg-hit'] }),
    critic: ({ draft }) => {
      sawEvidence = Array.isArray(draft.evidence) && draft.evidence[0] === 'kg-hit';
      return { verdict: 'ok', action: 'accept' };
    },
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(sawEvidence, true);
});

test('runChain skips tool node without handler', async () => {
  const plan = compileChain(groundedGraph());
  const result = await runChain(plan, 'q', {
    primary: () => ({ text: 'draft' }),
    critic: () => ({ verdict: 'ok', action: 'accept' }),
  });
  assert.equal(result.outcome, 'accepted');
  assert.ok(result.trace.some((t) => t.role === 'tool' && t.skipped));
});

test('countRepeatedCritiques counts duplicates', () => {
  const trace = [
    { role: 'critic', verdict: 'error', action: 'revise' },
    { role: 'critic', verdict: 'error', action: 'revise' },
    { role: 'critic', verdict: 'ok', action: 'accept' },
  ];
  assert.equal(countRepeatedCritiques(trace), 1);
});

test('countRepeatedCritiques rejects non-array', () => {
  assert.throws(() => countRepeatedCritiques(null), /trace must be an array/);
});

test('parseCritique reads verdict, action and issue', () => {
  const c = parseCritique('VERDICT: ERROR\nACTION: revise\nISSUE: unsupported claim: X');
  assert.equal(c.verdict, 'error');
  assert.equal(c.action, 'revise');
  assert.match(c.issue, /unsupported claim/);
  const ok = parseCritique('VERDICT: OK\nACTION: accept\nISSUE: none');
  assert.equal(ok.action, 'accept');
});

test('parseCritique defaults to revise on unparseable output', () => {
  const c = parseCritique('the model rambled without markers');
  assert.equal(c.verdict, 'error');
  assert.equal(c.action, 'revise');
  assert.equal(c.text, null);
});

test('apply registers service and prompt section', () => {
  const provided = new Map();
  const sections = [];
  const ctx = {
    provide: (k, v) => provided.set(k, v),
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const service = apply(ctx, { maxSteps: 5, maxRevisions: 1 });
  assert.equal(provided.get('biochatterReflexionChain'), service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'biochatter-reflexion-chain/state');
  const text = sections[0].text();
  assert.match(text, /maxSteps=5/);
  assert.match(text, /maxRevisions=1/);
});

test('apply rejects missing ctx', () => {
  assert.throws(() => apply(null), /ctx is required/);
});

test('service session lifecycle', () => {
  const provided = new Map();
  apply({ provide: (k, v) => provided.set(k, v) }, {});
  const service = provided.get('biochatterReflexionChain');
  const session = service.createSession({ tag: 'x' });
  assert.equal(service.getSession(session.id).meta.tag, 'x');
  service.recordRun(session.id, { outcome: 'accepted' });
  assert.equal(service.getSession(session.id).lastRun.outcome, 'accepted');
  assert.throws(() => service.recordRun('missing', {}), /unknown session/);
});

/**
 * Real-Profile runtime check. Uses the installed instance through the passed
 * ctx only; no apply(), no mock ctx, no model requests.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.reflect?.get, 'function', 'real ctx must expose reflect.get');
  const service = ctx.reflect.get('biochatterReflexionChain');
  assert.ok(service, 'biochatterReflexionChain service must be provided on the real ctx');

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = (assembled.sections ?? []).filter((s) =>
    String(s.name ?? '').startsWith('biochatter-reflexion-chain/'),
  );
  assert.equal(sections.length, 1, 'exactly one reflexion-chain prompt section');
  const sectionText = sections.map((s) => (typeof s.text === 'string' ? s.text : '')).join(' ');
  assert.match(sectionText, /maxSteps=\d+/);
  assert.match(sectionText, /maxRevisions=\d+/);

  const bad = service.validate({ nodes: [], edges: [] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);

  const plan = service.compile(
    {
      nodes: [
        { id: 'p', role: 'primary' },
        { id: 'c', role: 'critic' },
      ],
      edges: [
        { from: 'p', to: 'c' },
        { from: 'c', to: 'p', when: 'revise' },
      ],
    },
    { maxRevisions: 1 },
  );
  let criticCalls = 0;
  const handoffs = [];
  const result = await service.run(plan, 'question', {
    primary: ({ revision, draft, critique }) => {
      if (revision > 0) handoffs.push({ draft, critique });
      return { text: `draft-${revision}` };
    },
    critic: () => {
      criticCalls += 1;
      return criticCalls === 1
        ? { verdict: 'error', action: 'revise', issue: 'unsupported claim' }
        : { verdict: 'ok', action: 'accept' };
    },
  });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.revisions, 1);
  assert.equal(result.finalText, 'draft-1');
  assert.ok(result.trace.length >= 3);
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].draft.text, 'draft-0');
  assert.equal(handoffs[0].critique.issue, 'unsupported claim');

  const session = service.createSession({ role: 'orchestration' });
  service.recordRun(session.id, result);
  assert.equal(service.getSession(session.id).lastRun.outcome, 'accepted');

  // The factory must be installed and must refuse resume (declared limitation).
  assert.equal(typeof ctx.agents?.setFactory, 'function', 'agents.setFactory must exist');
  const factory = ctx.agents.factory?.target;
  assert.ok(factory, 'agent factory must be installed');
  await assert.rejects(() => factory.resume({}, { sessionId: 'x' }), /does not support resuming/);
}

/**
 * The factory must drive the real model calls of a turn through a native
 * request lifecycle: a turn bracket, one step bracket per chain link, a full
 * header snapshot inside each step before dispatch, and a stamped session id
 * on every request. This is the contract the agent loop owes its session log,
 * exercised here against a recording session stub.
 */
test('agent factory emits the native request lifecycle for every chain link', async () => {
  const provided = new Map();
  const events = [];
  const requests = [];
  let streamCalls = 0;
  const session = {
    id: 'sess-lifecycle',
    append(type, data) {
      events.push({ type, data });
    },
  };
  let installed = null;
  const ctx = {
    provide: (key, value) => provided.set(key, value),
    systemPrompt: {
      section: () => {},
      assemble: async () => ({
        sections: [{ name: 'biochatter-reflexion-chain/state', text: 'chain state' }],
      }),
    },
    sessions: {
      prepare: (id) => ({ ...session, id }),
      enter: () => () => {},
      announce: () => {},
    },
    agents: {
      setFactory: (factory) => {
        installed = factory;
      },
      enter: () => () => {},
      announce: async () => {},
    },
    effect: (register) => register(),
    llm: {
      stream: async function* (request) {
        requests.push(request);
        streamCalls += 1;
        yield {
          type: 'text-delta',
          text:
            streamCalls === 1
              ? 'DRAFT-ACCEPT: drug X reduces events in the trial.'
              : 'VERDICT: OK\nACTION: accept\nISSUE: none',
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    reflect: { get: (key) => provided.get(key) },
  };

  apply(ctx, {});
  assert.ok(installed, 'apply must install the agent factory');
  const { agent, dispose } = await installed.createAgent(ctx, {
    sessionId: 'sess-lifecycle',
    meta: { cwd: '/tmp' },
    agentOptions: { provider: 'test-provider', model: 'test-model', maxTokens: 256 },
  });
  agent.followup({
    id: 'user-1',
    role: 'user',
    content: [{ type: 'text', text: 'question' }],
    source: { kind: 'user' },
  });
  await agent.whenIdle();

  const types = events.map((event) => event.type);
  // The final link's step stays open until the answer event is appended, so
  // assistant/message lands inside a legal turn/step span, not after step/end.
  assert.deepEqual(types, [
    'turn/start',
    'step/start',
    'request/header',
    'step/end',
    'step/start',
    'request/header',
    'assistant/message',
    'step/end',
    'turn/end',
  ]);
  assert.deepEqual(events[0].data, { turn: 1 });
  assert.deepEqual(events[1].data, { turn: 1, step: 1 });
  assert.deepEqual(events[3].data, { turn: 1, step: 1 });
  assert.deepEqual(events[4].data, { turn: 1, step: 2 });
  assert.deepEqual(events[7].data, { turn: 1, step: 2 });
  assert.deepEqual(events[8].data, { turn: 1, reason: { kind: 'completed' } });

  const headers = events.filter((event) => event.type === 'request/header');
  assert.equal(headers.length, 2);
  assert.deepEqual(headers[0].data.header.config, {
    provider: 'test-provider',
    model: 'test-model',
    maxTokens: 256,
  });
  assert.equal(headers[0].data.reason, 'initial');
  assert.equal(headers[1].data.reason, 'series');
  assert.deepEqual(
    headers.map((header) => ({ turn: header.data.turn, step: header.data.step })),
    [{ turn: 1, step: 1 }, { turn: 1, step: 2 }],
    'each header carries the turn/step that owns it',
  );
  for (const header of headers) {
    const at = events.indexOf(header);
    const opened = events.slice(0, at).filter((event) => event.type === 'step/start').length;
    const closed = events.slice(0, at).filter((event) => event.type === 'step/end').length;
    assert.ok(opened > closed, 'every header is emitted inside an open step span');
    assert.ok(
      events.slice(at).some((event) => event.type === 'step/end'),
      'the step opened before a header is closed after it',
    );
  }
  const assistantAt = events.findIndex((event) => event.type === 'assistant/message');
  assert.ok(assistantAt > 0 && assistantAt < events.length - 1, 'assistant/message sits inside the turn');
  assert.ok(
    events.slice(0, assistantAt).filter((event) => event.type === 'step/start').length >
      events.slice(0, assistantAt).filter((event) => event.type === 'step/end').length,
    'assistant/message is appended inside an open step span',
  );

  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.sessionId, 'sess-lifecycle');
    assert.equal(request.provider, 'test-provider');
    assert.equal(request.model, 'test-model');
  }
  const assistant = events[assistantAt];
  assert.equal(assistant.data.step, 2);
  // The durable assistant event must carry the native settlement fields: a
  // model-sourced message plus the compact attempt stream.
  assert.deepEqual(Object.keys(assistant.data).sort(), ['message', 'step', 'stream', 'turn']);
  assert.equal(assistant.data.message.source.kind, 'model');
  assert.equal(assistant.data.message.source.provider, 'test-provider');
  assert.equal(assistant.data.message.source.model, 'test-model');
  assert.ok(
    Array.isArray(assistant.data.stream) && assistant.data.stream.length > 0,
    'the answer event must carry the compact attempt stream',
  );
  const textRecords = assistant.data.stream.filter((record) => record.type === 'text-chunks');
  assert.equal(textRecords.length, 1);
  assert.equal(textRecords[0].index, 0);
  assert.ok(Number.isSafeInteger(textRecords[0].time0));
  assert.ok(Array.isArray(textRecords[0].dt));
  assert.equal(textRecords[0].texts.join(''), 'DRAFT-ACCEPT: drug X reduces events in the trial.');
  assert.ok(
    assistant.data.stream.some(
      (record) => record.type === 'chunk' && record.chunk?.type === 'finish',
    ),
    'the attempt stream must end with a finish chunk',
  );
  assert.equal(
    assistant.data.message.content.map((block) => block.text).join(' '),
    'DRAFT-ACCEPT: drug X reduces events in the trial.',
  );
  await dispose();
});
