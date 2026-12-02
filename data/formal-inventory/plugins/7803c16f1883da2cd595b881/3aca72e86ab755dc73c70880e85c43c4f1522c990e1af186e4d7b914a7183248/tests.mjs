// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  conformalThreshold,
  predictionSet,
  argmaxOption,
  triage,
  selectAgents,
  runIterativeLoop,
  synthesize,
  planOrchestration,
  apply,
} from './index.mjs';

const FAST = {
  question: 'A 17-year-old presents with acute dyspnea. Which inheritance pattern is most likely?',
  options: ['A', 'B', 'C', 'D'],
  probs: { A: 0.97, B: 0.01, C: 0.01, D: 0.01 },
  calibrationScores: [0.05, 0.1, 0.15, 0.2, 0.25],
  alpha: 0.2,
};

const SLOW = {
  question: 'A 17-year-old presents with acute dyspnea. Which inheritance pattern is most likely?',
  options: ['A', 'B', 'C', 'D'],
  probs: { A: 0.1, B: 0.54, C: 0.32, D: 0.04 },
  calibrationScores: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.7, 0.7, 0.9],
  alpha: 0.2,
  domainOf: { B: 'cardiology', C: 'cardiology' },
  maxIterations: 1,
};

function createFakeHost() {
  const provided = {};
  const tools = new Map();
  const host = {
    provide(key, value) {
      provided[key] = value;
      return () => { delete provided[key]; };
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
      get(name) {
        return tools.get(name);
      },
      schemas() {
        return [...tools.values()].map((definition) => ({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
        }));
      },
    },
  };
  return { host, provided, tools };
}

function createFakeAgents(reply) {
  const created = [];
  const prompts = [];
  const agents = {
    async create(options) {
      const listeners = new Set();
      const session = {
        id: options.sessionId,
        header: {
          id: options.sessionId,
          cwd: options.meta.cwd,
          parentSession: options.meta.parentSession,
          delegationDepth: options.meta.delegationDepth,
        },
        append() {},
      };
      const agent = {
        id: options.sessionId,
        session,
        options: options.agentOptions,
        model: { current: () => options.agentOptions },
        ctx: {
          on(event, listener) {
            if (event !== 'session/event') return () => {};
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        followup(message) {
          prompts.push(message.content.map((block) => block.text).join(''));
          queueMicrotask(() => {
            for (const listener of listeners) {
              listener(session, {
                type: 'assistant/message',
                seq: 1,
                time: Date.now(),
                data: {
                  turn: 1,
                  step: 1,
                  message: {
                    id: 'assistant-1',
                    role: 'assistant',
                    content: [{ type: 'text', text: reply }],
                    source: { kind: 'model', provider: 'fake', model: 'fake' },
                  },
                  stream: [],
                },
              });
            }
          });
        },
        async whenIdle() {
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
      };
      let disposed = false;
      const handle = {
        agent,
        async dispose() {
          disposed = true;
          listeners.clear();
        },
      };
      created.push({ options, handle, isDisposed: () => disposed });
      return handle;
    },
  };
  return { agents, created, prompts };
}

test('conformalThreshold: finite-sample correction picks the ceil((n+1)(1-a))-th smallest', () => {
  const scores = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];
  // n=10, alpha=0.1 -> rank = ceil(11*0.9)=ceil(9.9)=10 -> sorted[9]=1.0
  assert.equal(conformalThreshold(scores, 0.1), 1.0);
  // alpha=0.2 -> rank=ceil(11*0.8)=ceil(8.8)=9 -> sorted[8]=0.9
  assert.equal(conformalThreshold(scores, 0.2), 0.9);
});

test('conformalThreshold: rejects invalid alpha and empty scores', () => {
  assert.throws(() => conformalThreshold([], 0.1), RangeError);
  assert.throws(() => conformalThreshold([0.1], 0), RangeError);
  assert.throws(() => conformalThreshold([0.1], 1), RangeError);
  assert.throws(() => conformalThreshold([0.1], NaN), TypeError);
});

test('conformalThreshold: rank beyond n falls back to max', () => {
  // n=2, alpha=0.01 -> rank=ceil(3*0.99)=3 > 2 -> max
  assert.equal(conformalThreshold([0.2, 0.7], 0.01), 0.7);
});

test('predictionSet: singleton when one option dominates', () => {
  const probs = { A: 0.9, B: 0.05, C: 0.03, D: 0.02 };
  const set = predictionSet(probs, 0.2);
  assert.deepEqual(set, ['A']);
});

test('predictionSet: multiple options when uncertain', () => {
  const probs = { A: 0.1, B: 0.54, C: 0.32, D: 0.04 };
  const set = predictionSet(probs, 0.7);
  assert.deepEqual(set.sort(), ['B', 'C']);
});

test('predictionSet: rejects invalid probability maps', () => {
  assert.throws(() => predictionSet({}, 0.5), RangeError);
  assert.throws(() => predictionSet({ A: 0.5, B: 0.6 }, 0.5), RangeError);
  assert.throws(() => predictionSet({ A: -0.1, B: 1.1 }, 0.5), RangeError);
});

test('argmaxOption: picks highest probability', () => {
  assert.equal(argmaxOption({ A: 0.1, B: 0.54, C: 0.32, D: 0.04 }), 'B');
});

test('argmaxOption: tie keeps the first declared option without requiring normalization', () => {
  assert.equal(argmaxOption({ A: 0.4, B: 0.4 }), 'A');
});

test('triage: fast path when prediction set is singleton', () => {
  const r = triage(FAST);
  assert.equal(r.escalate, false);
  assert.equal(r.decision, 'fast-path');
  assert.equal(r.initialAnswer, 'A');
  assert.deepEqual(r.predictionSet, ['A']);
  assert.equal(r.tau, 0.25);
});

test('triage: escalate when prediction set has >1 option', () => {
  const r = triage(SLOW);
  assert.equal(r.escalate, true);
  assert.equal(r.decision, 'escalate');
  assert.deepEqual(r.predictionSet, ['B', 'C']);
  assert.equal(r.initialAnswer, 'B');
  assert.equal(r.tau, 0.7);
});

test('selectAgents: maps options to domains and dedupes', () => {
  const agents = selectAgents(['B', 'C'], { B: 'cardiology', C: 'neurology' });
  assert.equal(agents.length, 2);
  assert.deepEqual(agents.map((a) => a.domain), ['cardiology', 'neurology']);
});

test('selectAgents: dedupes same domain', () => {
  const agents = selectAgents(['B', 'C'], { B: 'cardiology', C: 'cardiology' });
  assert.equal(agents.length, 1);
  assert.equal(agents[0].domain, 'cardiology');
  assert.equal(agents[0].hypothesis, 'B');
});

test('selectAgents: falls back to per-option agents without mapping', () => {
  const agents = selectAgents(['B', 'C'], null);
  assert.equal(agents.length, 2);
  assert.deepEqual(agents.map((a) => a.domain), ['option:B', 'option:C']);
});

test('selectAgents: rejects empty prediction set', () => {
  assert.throws(() => selectAgents([], null), RangeError);
});

test('runIterativeLoop: stops on unambiguous judgment', async () => {
  let calls = 0;
  const r = await runIterativeLoop({
    agent: { id: 'a1' },
    maxIterations: 5,
    step: async () => {
      calls += 1;
      return { subQuestions: ['q'], retrieved: ['d'], judgment: 'B', candidates: calls === 1 ? ['B', 'C'] : ['B'] };
    },
  });
  assert.equal(r.stopReason, 'unambiguous');
  assert.equal(r.iterations.length, 2);
  assert.equal(r.finalJudgment, 'B');
});

test('runIterativeLoop: stops at max iterations', async () => {
  const r = await runIterativeLoop({
    agent: { id: 'a1' },
    maxIterations: 3,
    step: async () => ({ subQuestions: [], retrieved: [], judgment: null, candidates: ['B', 'C'] }),
  });
  assert.equal(r.stopReason, 'max-iterations');
  assert.equal(r.iterations.length, 3);
});

test('runIterativeLoop: stops on no-progress', async () => {
  const r = await runIterativeLoop({
    agent: { id: 'a1' },
    maxIterations: 5,
    step: async () => ({ subQuestions: [], retrieved: [], judgment: null, candidates: [] }),
  });
  assert.equal(r.stopReason, 'no-progress');
  assert.equal(r.iterations.length, 1);
});

test('runIterativeLoop: rejects invalid maxIterations', async () => {
  await assert.rejects(
    runIterativeLoop({ agent: {}, maxIterations: 0, step: async () => ({}) }),
    RangeError,
  );
});

test('synthesize: evidence-weighted, not majority vote', () => {
  const r = synthesize({
    initialAnswer: 'A',
    options: ['A', 'B', 'C'],
    reports: [
      { domain: 'd1', answer: 'B', confidence: 0.9, evidenceStrength: 0.9 },
      { domain: 'd2', answer: 'A', confidence: 0.3, evidenceStrength: 0.3 },
      { domain: 'd3', answer: 'A', confidence: 0.2, evidenceStrength: 0.2 },
    ],
  });
  // B weight = 0.81, A weight = 0.09 + 0.04 = 0.13 -> B wins despite 2 votes for A
  assert.equal(r.finalAnswer, 'B');
});

test('synthesize: tie-break prefers initial answer', () => {
  const r = synthesize({
    initialAnswer: 'B',
    options: ['A', 'B'],
    reports: [
      { answer: 'A', confidence: 0.5, evidenceStrength: 0.5 },
      { answer: 'B', confidence: 0.5, evidenceStrength: 0.5 },
    ],
  });
  assert.equal(r.finalAnswer, 'B');
});

test('synthesize: rejects empty options', () => {
  assert.throws(() => synthesize({ initialAnswer: 'A', options: [], reports: [] }), RangeError);
});

test('planOrchestration: fast path returns no agents', () => {
  const p = planOrchestration({ ...FAST });
  assert.equal(p.plan, 'fast-path');
  assert.equal(p.agents.length, 0);
});

test('planOrchestration: collaborate returns agents for prediction set', () => {
  const p = planOrchestration({ ...SLOW, alpha: 0.2 });
  assert.equal(p.plan, 'collaborate');
  assert.deepEqual(p.agents.map((a) => a.domain), ['cardiology']);
});

test('apply: registers service and model-visible tool schema', () => {
  const { host, provided, tools } = createFakeHost();
  const svc = apply(host, { maxIterations: 2, alpha: 0.1 });

  assert.equal(provided.confagentsOrchestrator, svc);
  assert.equal(svc.config.maxIterations, 2);
  assert.equal(svc.config.alpha, 0.1);

  const tool = tools.get('confagents_orchestrate');
  assert.ok(tool, 'confagents_orchestrate must be registered');
  assert.equal(typeof tool.execute, 'function');
  assert.ok(tool.output && tool.output.schema, 'tool output schema is required');
  assert.deepEqual(tool.parameters.required, ['question', 'options', 'probs', 'calibrationScores']);
  assert.equal(tool.parameters.properties.probs.type, 'object');
  assert.equal(tool.parameters.properties.calibrationScores.type, 'array');
});

test('apply: fast path tool result uses no child agents and records triage trace', async () => {
  const { host, provided } = createFakeHost();
  const { agents, created } = createFakeAgents('{}');
  host.agents = agents;
  const svc = apply(host, { maxIterations: 1, alpha: 0.1 });
  const tool = host.tools.get('confagents_orchestrate');
  const outer = {
    id: 'outer-fast',
    session: { id: 'outer-fast', header: { id: 'outer-fast', cwd: process.cwd() } },
    model: { current: () => ({ provider: 'fake', model: 'fake' }) },
    options: { maxTokens: 128 },
  };

  const result = await tool.execute(
    {
      question: FAST.question,
      options: FAST.options,
      probs: FAST.probs,
      calibrationScores: FAST.calibrationScores,
      alpha: FAST.alpha,
    },
    { agent: outer, signal: new AbortController().signal },
  );

  assert.equal(result.decision, 'fast-path');
  assert.equal(result.escalated, false);
  assert.equal(result.finalAnswer, 'A');
  assert.equal(result.initialAnswer, 'A');
  assert.deepEqual(result.agents, []);
  assert.equal(result.iterations, 0);
  assert.equal(result.modelCalls, 0);
  assert.equal(created.length, 0, 'fast path must not create AssistAgents');

  const trace = provided.confagentsOrchestrator.getTrace();
  assert.ok(trace.some((entry) => entry.type === 'confagents-orchestrator/triage' && entry.sessionId === 'outer-fast'));
  assert.ok(trace.some((entry) => entry.type === 'confagents-orchestrator/synthesis' && entry.sessionId === 'outer-fast'));
});

test('apply: escalate path creates a real child agent, drives one bounded round, and disposes it', async () => {
  const { host, provided } = createFakeHost();
  const reply = JSON.stringify({ answer: 'B', confidence: 0.9, evidenceStrength: 0.9, candidates: ['B'] });
  const { agents, created, prompts } = createFakeAgents(reply);
  host.agents = agents;
  const svc = apply(host, { maxIterations: 1, alpha: 0.1 });
  const tool = host.tools.get('confagents_orchestrate');
  const outer = {
    id: 'outer-slow',
    session: { id: 'outer-slow', header: { id: 'outer-slow', cwd: process.cwd() } },
    model: { current: () => ({ provider: 'fake-provider', model: 'fake-model' }) },
    options: { maxTokens: 256 },
  };

  const result = await tool.execute(
    {
      question: SLOW.question,
      options: SLOW.options,
      probs: SLOW.probs,
      calibrationScores: SLOW.calibrationScores,
      alpha: SLOW.alpha,
      domainOf: SLOW.domainOf,
      maxIterations: SLOW.maxIterations,
    },
    { agent: outer, signal: new AbortController().signal },
  );

  assert.equal(result.escalated, true);
  assert.deepEqual(result.agents, ['cardiology']);
  assert.equal(result.iterations, 1);
  assert.equal(result.modelCalls, 1, 'one child model round must be reported');
  assert.equal(result.finalAnswer, 'B');
  assert.equal(created.length, 1, 'one AssistAgent per distinct domain');

  const child = created[0];
  assert.equal(child.options.agentOptions.provider, 'fake-provider');
  assert.equal(child.options.agentOptions.model, 'fake-model');
  assert.equal(child.options.agentOptions.maxTokens, 256);
  assert.equal(child.options.meta.cwd, process.cwd());
  assert.equal(child.options.meta.parentSession, 'outer-slow');
  assert.equal(child.options.meta.origin, 'subagent');
  assert.equal(child.isDisposed(), true, 'child agent must be disposed after the round');

  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('cardiology'), 'child prompt must name the assigned domain');
  assert.ok(prompts[0].includes('B'), 'child prompt must include the hypothesis');

  const trace = provided.confagentsOrchestrator.getTrace();
  assert.ok(trace.some((entry) => entry.type === 'confagents-orchestrator/triage' && entry.sessionId === 'outer-slow'));
  assert.ok(trace.some((entry) => entry.type === 'confagents-orchestrator/selection' && entry.sessionId === 'outer-slow'));
  assert.ok(trace.some((entry) => entry.type === 'confagents-orchestrator/synthesis' && entry.sessionId === 'outer-slow'));
});

test('apply: rejects malformed tool input without creating agents', async () => {
  const { host } = createFakeHost();
  const { agents, created } = createFakeAgents('{}');
  host.agents = agents;
  apply(host, { maxIterations: 1, alpha: 0.1 });
  const tool = host.tools.get('confagents_orchestrate');
  const outer = {
    id: 'outer-bad',
    session: { id: 'outer-bad', header: { id: 'outer-bad', cwd: process.cwd() } },
    model: { current: () => ({ provider: 'fake', model: 'fake' }) },
    options: {},
  };

  await assert.rejects(
    tool.execute(
      { question: 'q', options: ['A'], probs: { A: 0.5, B: 0.6 }, calibrationScores: [0.1] },
      { agent: outer, signal: new AbortController().signal },
    ),
    /sum to 1/,
  );
  assert.equal(created.length, 0);
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required');
  const svc = typeof ctx.reflect?.get === 'function'
    ? ctx.reflect.get('confagentsOrchestrator')
    : ctx.confagentsOrchestrator;
  assert.ok(svc, 'confagentsOrchestrator service must be provided');
  assert.ok(svc.config && Number.isInteger(svc.config.maxIterations) && svc.config.maxIterations > 0);
  assert.ok(typeof svc.config.alpha === 'number' && svc.config.alpha > 0 && svc.config.alpha < 1);

  const tool = ctx.tools.get('confagents_orchestrate');
  assert.ok(tool, 'confagents_orchestrate must be model-visible');
  assert.equal(typeof tool.execute, 'function');
  assert.ok(tool.output && tool.output.schema, 'tool must declare an output schema');
  for (const field of ['question', 'options', 'probs', 'calibrationScores']) {
    assert.ok(tool.parameters.required.includes(field), `tool schema requires ${field}`);
  }
  assert.equal(tool.parameters.properties.probs.type, 'object');
  assert.equal(tool.parameters.properties.calibrationScores.type, 'array');

  const fast = svc.triage({
    probs: { A: 0.97, B: 0.01, C: 0.01, D: 0.01 },
    calibrationScores: [0.05, 0.1, 0.15, 0.2, 0.25],
    alpha: 0.2,
  });
  assert.equal(fast.escalate, false);
  assert.deepEqual(fast.predictionSet, ['A']);
  assert.equal(fast.initialAnswer, 'A');

  const slow = svc.triage({
    probs: { A: 0.1, B: 0.54, C: 0.32, D: 0.04 },
    calibrationScores: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.7, 0.7, 0.9],
    alpha: 0.2,
  });
  assert.equal(slow.escalate, true);
  assert.deepEqual(slow.predictionSet, ['B', 'C']);
  assert.deepEqual(svc.selectAgents(slow.predictionSet, { B: 'cardiology', C: 'cardiology' }).map((a) => a.domain), ['cardiology']);

  assert.throws(() => svc.triage({ probs: {}, calibrationScores: [0.1], alpha: 0.1 }), RangeError);

  const loop = await svc.runIterativeLoop({
    agent: { id: 'runtime-agent' },
    maxIterations: 3,
    step: async ({ iteration }) => ({
      subQuestions: [`q${iteration}`],
      retrieved: [`doc${iteration}`],
      judgment: iteration >= 2 ? 'B' : null,
      candidates: iteration >= 2 ? ['B'] : ['B', 'C'],
    }),
  });
  assert.equal(loop.stopReason, 'unambiguous');
  assert.equal(loop.iterations.length, 2);

  const syn = svc.synthesize({
    initialAnswer: 'A',
    options: ['A', 'B'],
    reports: [
      { answer: 'B', confidence: 0.95, evidenceStrength: 0.95 },
      { answer: 'A', confidence: 0.1, evidenceStrength: 0.1 },
      { answer: 'A', confidence: 0.1, evidenceStrength: 0.1 },
    ],
  });
  assert.equal(syn.finalAnswer, 'B');
}