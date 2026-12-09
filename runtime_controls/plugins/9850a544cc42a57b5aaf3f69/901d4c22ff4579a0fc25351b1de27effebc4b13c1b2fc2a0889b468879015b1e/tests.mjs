// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditCandidateSet,
  dominantFailure,
  compressMemory,
  createLoopState,
  recordIteration,
  createProtocolLoop,
  normalizeRequirements,
  apply,
} from './index.mjs';

const REQS = [
  { metric: 'size', aggregation: 'cardinality', comparator: '>=', threshold: 3 },
  { metric: 'qed', aggregation: 'min', comparator: '>', threshold: 0.5 },
  { metric: 'sas', aggregation: 'max', comparator: '<=', threshold: 4 },
];

function cand(qed, sas) {
  return { metrics: { qed, sas } };
}

test('audit passes when all requirements satisfied', () => {
  const result = auditCandidateSet([cand(0.6, 3), cand(0.7, 2), cand(0.55, 3.5)], REQS);
  assert.equal(result.passed, true);
  assert.equal(result.violated.length, 0);
  assert.equal(result.observations[0].observation, 3);
  assert.equal(result.observations[1].observation, 0.55);
  assert.equal(result.observations[2].observation, 3.5);
});

test('audit detects cardinality and worst-case violations with signed residuals', () => {
  const result = auditCandidateSet([cand(0.6, 3), cand(0.4, 5)], REQS);
  assert.equal(result.passed, false);
  const metrics = result.violated.map((v) => v.metric).sort();
  assert.deepEqual(metrics, ['qed', 'sas', 'size']);
  const qed = result.violated.find((v) => v.metric === 'qed');
  assert.equal(qed.observation, 0.4);
  assert.ok(Math.abs(qed.residual - (0.4 - 0.5)) < 1e-12);
  const sas = result.violated.find((v) => v.metric === 'sas');
  assert.equal(sas.observation, 5);
  assert.ok(Math.abs(sas.residual - (4 - 5)) < 1e-12);
});

test('strict comparator rejects equality', () => {
  const result = auditCandidateSet([cand(0.5, 3), cand(0.5, 3), cand(0.5, 3)], REQS);
  assert.equal(result.passed, false);
  assert.deepEqual(result.violated.map((v) => v.metric), ['qed']);
});

test('dominantFailure picks largest absolute residual', () => {
  const result = auditCandidateSet([cand(0.1, 3), cand(0.1, 3), cand(0.1, 3)], REQS);
  const dominant = dominantFailure(result);
  assert.equal(dominant.metric, 'qed');
  assert.ok(Math.abs(dominant.severity - 0.4) < 1e-12);
  assert.equal(dominantFailure({ passed: true, violated: [] }), null);
});

test('invalid requirements are rejected', () => {
  assert.throws(() => normalizeRequirements([]), /non-empty/);
  assert.throws(() => normalizeRequirements([{ metric: 'x', aggregation: 'min', comparator: '==', threshold: 1 }]), /comparator/);
  assert.throws(() => normalizeRequirements([{ metric: 'x', aggregation: 'median', comparator: '>=', threshold: 1 }]), /aggregation/);
  assert.throws(() => normalizeRequirements([{ metric: 'x', aggregation: 'min', comparator: '>=', threshold: Number.NaN }]), /threshold/);
});

test('invalid candidates are rejected', () => {
  assert.throws(() => auditCandidateSet([{ metrics: { qed: 'high', sas: 1 } }], REQS), /finite number/);
  assert.throws(() => auditCandidateSet([{}], REQS), /metrics/);
});

test('compressMemory respects count and character budgets', () => {
  const state = createLoopState({ target: 'T', pocket: 'P', requirements: REQS });
  for (let i = 0; i < 6; i += 1) {
    state.pools.push({ iteration: i, size: 10, score: i / 10 });
    state.actions.push({ iteration: i, type: 'Generate', outcome: 'ok' });
    state.corrective.push({ iteration: i, family: 'qed', severity: i, bias: 'repair', hint: 'h', failed: ['qed'] });
  }
  const memory = compressMemory(state, { Kd: 2, Wd: 2, Kc: 2, Bs: 200, Bd: 200, Bc: 200 });
  assert.ok(memory.dynamicText.includes('pool#5'));
  assert.ok(memory.dynamicText.includes('pool#4'));
  assert.ok(!memory.dynamicText.includes('pool#3'));
  assert.ok(memory.dynamicText.includes('action#5'));
  assert.ok(!memory.dynamicText.includes('action#3'));
  assert.ok(memory.correctiveText.includes('iter#5'));
  assert.ok(!memory.correctiveText.includes('iter#3'));
  assert.ok(memory.lengths.static <= 200);
  assert.ok(memory.lengths.dynamic <= 200);
  assert.ok(memory.lengths.corrective <= 200);
});

test('recordIteration appends corrective record only on failure', () => {
  const state = createLoopState({ target: 'T', pocket: 'P', requirements: REQS });
  const pass = recordIteration(state, { actionType: 'Generate', outcome: 'ok', candidates: [cand(0.6, 3), cand(0.7, 2), cand(0.8, 1)], score: 0.9 });
  assert.equal(pass.terminated, true);
  assert.equal(state.corrective.length, 0);
  const fail = recordIteration(state, { actionType: 'Optimize', outcome: 'weak', candidates: [cand(0.2, 3)], score: 0.1 });
  assert.equal(fail.terminated, false);
  assert.equal(state.corrective.length, 1);
  assert.equal(state.iteration, 2);
});

test('loop terminates on satisfaction and separates planner from diagnoser', async () => {
  const plannerCalls = [];
  const diagnoserCalls = [];
  const run = createProtocolLoop({
    requirements: REQS,
    budgets: { Kd: 2, Wd: 2, Kc: 2 },
    maxIterations: 5,
    planner: async ({ iteration }) => {
      plannerCalls.push(iteration);
      return { type: iteration === 0 ? 'Generate' : 'Optimize', input: {} };
    },
    executor: async ({ iteration }) => ({
      candidates: iteration === 0 ? [cand(0.2, 3)] : [cand(0.6, 3), cand(0.7, 2), cand(0.8, 1)],
      outcome: 'done',
      score: iteration === 0 ? 0.1 : 0.9,
    }),
    diagnoser: async ({ iteration }) => {
      diagnoserCalls.push(iteration);
      return { family: 'qed', severity: 0.3, bias: 'Optimize', hint: 'raise qed', failed: ['qed'] };
    },
  });
  const result = await run({ target: 'T', pocket: 'P' });
  assert.equal(result.status, 'satisfied');
  assert.deepEqual(plannerCalls, [0, 1]);
  assert.deepEqual(diagnoserCalls, [0]);
  assert.equal(result.history.length, 2);
  assert.equal(result.history[0].passed, false);
  assert.equal(result.history[1].passed, true);
});

test('loop reports exhausted when budget runs out', async () => {
  const run = createProtocolLoop({
    requirements: REQS,
    maxIterations: 2,
    planner: async () => ({ type: 'Generate' }),
    executor: async () => ({ candidates: [cand(0.1, 9)], outcome: 'weak', score: 0 }),
  });
  const result = await run({ target: 'T', pocket: 'P' });
  assert.equal(result.status, 'exhausted');
  assert.equal(result.history.length, 2);
  assert.equal(result.state.corrective.length, 2);
});

test('loop honours abort signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const run = createProtocolLoop({
    requirements: REQS,
    planner: async () => ({ type: 'Generate' }),
    executor: async () => ({ candidates: [] }),
  });
  const result = await run({ target: 'T', pocket: 'P', signal: controller.signal });
  assert.equal(result.status, 'cancelled');
});

test('apply registers a prefixed service and rejects missing ctx', () => {
  const provided = {};
  const ctx = { provide: (key, value) => { provided[key] = value; }, effect: (fn) => fn() };
  const service = apply(ctx, { budgets: { Kd: 1 } });
  assert.ok(provided.cacmProtocolLoop);
  assert.equal(provided.cacmProtocolLoop.id, service.id);
  assert.equal(service.budgets.Kd, 1);
  assert.equal(service.budgets.Wd, 3);
  assert.throws(() => apply(null), /ctx is required/);
});

const SERVICE_KEY = 'cacmProtocolLoop';

function resolveService(ctx) {
  if (!ctx) return undefined;
  try {
    if (ctx.reflect && typeof ctx.reflect.get === 'function') {
      const viaReflect = ctx.reflect.get(SERVICE_KEY);
      if (viaReflect) return viaReflect;
    }
  } catch {
    // Fall through to the direct property for profiles without a reflect scope.
  }
  return ctx[SERVICE_KEY];
}

function requestText(request) {
  const parts = [];
  for (const field of ['system', 'systemPrompt', 'prompt']) {
    const value = request ? request[field] : undefined;
    if (typeof value === 'string' && value.length > 0) parts.push(value);
  }
  for (const message of (request && request.messages) || []) {
    const content = message && message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    }
  }
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, meta = {}) {
  assert.ok(ctx, 'runtime ctx is required');
  const service = resolveService(ctx);
  assert.ok(service, 'cacmProtocolLoop service must be provided by the plugin');
  assert.equal(typeof service.audit, 'function');
  assert.equal(typeof service.createLoop, 'function');
  assert.equal(typeof service.runAgentLoop, 'function', 'the service must expose a host-driving entry');

  const requirements = [
    { metric: 'size', aggregation: 'cardinality', comparator: '>=', threshold: 2 },
    { metric: 'qed', aggregation: 'min', comparator: '>', threshold: 0.5 },
  ];
  const rejected = service.audit([{ metrics: { qed: 0.2 } }], requirements);
  assert.equal(rejected.passed, false, 'single weak candidate must fail the protocol');
  assert.equal(rejected.violated.length, 2);

  const accepted = service.audit([{ metrics: { qed: 0.6 } }, { metrics: { qed: 0.7 } }], requirements);
  assert.equal(accepted.passed, true, 'two strong candidates must satisfy the protocol');

  let plannerCalls = 0;
  let diagnoserCalls = 0;
  const run = service.createLoop({
    requirements,
    maxIterations: 3,
    planner: async () => {
      plannerCalls += 1;
      return { type: plannerCalls === 1 ? 'Generate' : 'Optimize' };
    },
    executor: async ({ iteration }) => ({
      candidates: iteration === 0 ? [{ metrics: { qed: 0.1 } }] : [{ metrics: { qed: 0.6 } }, { metrics: { qed: 0.7 } }],
      outcome: 'done',
      score: iteration === 0 ? 0 : 1,
    }),
    diagnoser: async () => {
      diagnoserCalls += 1;
      return { family: 'qed', severity: 0.4, bias: 'Optimize', hint: 'raise qed', failed: ['qed', 'size'] };
    },
  });
  const result = await run({ target: 'runtime-target', pocket: 'runtime-pocket' });
  assert.equal(result.status, 'satisfied', 'loop must terminate once the protocol is satisfied');
  assert.equal(plannerCalls, 2);
  assert.equal(diagnoserCalls, 1);
  assert.equal(result.history[0].passed, false);
  assert.equal(result.history[1].passed, true);
  assert.ok(result.finalMemory.text.includes('[static]'));
  assert.ok(result.finalMemory.text.includes('[dynamic]'));

  assert.throws(() => service.audit([{ metrics: { qed: 'bad' } }], requirements), /finite number/);
  assert.throws(() => service.createLoop({ requirements: [], planner: async () => ({}), executor: async () => ({}) }), /non-empty/);
}

export async function integrationCheck(ctx, assert, { runTask } = {}) {
  if (typeof runTask !== 'function') return;
  const service = resolveService(ctx);
  assert.ok(service, 'cacmProtocolLoop service must be provided by the plugin');
  assert.equal(typeof service.runAgentLoop, 'function', 'the service must expose a host-driving entry');

  const requirements = [
    { metric: 'size', aggregation: 'cardinality', comparator: '>=', threshold: 2 },
    { metric: 'qed', aggregation: 'min', comparator: '>', threshold: 0.5 },
  ];
  const hint = 'keep only the two strongest QED candidates';
  let report;
  await runTask({
    prompt: 'Summarize the protocol loop outcome for the audit log.',
    responses: ['ACTION: Generate', 'ACTION: Optimize', 'The protocol loop satisfied the requirement set.'],
    before: async (agent) => {
      report = await service.runAgentLoop({
        agent,
        target: 'work-target',
        pocket: 'work-pocket',
        requirements,
        budgets: { Kd: 2, Wd: 2, Kc: 2 },
        maxIterations: 3,
        executor: async ({ iteration }) => (iteration === 0
          ? { candidates: [{ metrics: { qed: 0.2 } }], outcome: 'weak', score: 0.1 }
          : { candidates: [{ metrics: { qed: 0.6 } }, { metrics: { qed: 0.7 } }], outcome: 'ok', score: 0.9 }),
        diagnoser: async () => ({ family: 'qed', severity: 0.3, bias: 'Optimize', hint, failed: ['qed'] }),
      });
    },
    after: async (agent, { requests, events }) => {
      assert.ok(report && typeof report === 'object', 'controller must report the loop result');
      assert.equal(report.status, 'satisfied', 'the passing pool must stop the loop');
      assert.equal((report.history || []).length, 2, 'exactly two iterations must execute');
      assert.equal(requests.length, 3, 'two planner turns plus the closing user turn');
      const first = requestText(requests[0]);
      const second = requestText(requests[1]);
      assert.ok(first.includes('[static]') && first.includes('qed'), 'first turn must expose the static channel');
      assert.ok(!first.includes(hint), 'no corrective hint before a failing audit is diagnosed');
      assert.ok(second.includes(hint), 'the diagnoser hint must reach the next real model request');
      assert.ok(second.includes('[corrective]') && second.includes('pool#0') && second.includes('action#0'));
      assert.ok(events.filter((event) => event.type === 'turn/start').length >= 3, 'driven iterations must be real Agent turns');
    },
  });
}
