// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeActionPlan,
  normalizeGuardrailCode,
  normalizeExecutionResult,
  buildPlanRequest,
  buildCodeRequest,
  buildDebugRequest,
  runGuardrail,
  createOrchestrator,
} from './index.mjs';

const PLAN = [
  'summarize guard-request keywords (roles, databases, rules)',
  'filter guard content relevant to the target input',
  'summarize the target output log and locate related guard content',
  'instruct guardrail code generation and name the python engine',
];

const FUNCTIONS = ['CheckAccess(role, database, column)', 'CheckRules(user, task)'];

function baseInput(overrides = {}) {
  return {
    planningInstruction: 'Plan the guardrail check for the target agent.',
    agentSpec: 'EHRAgent: answers EHR questions over the EICU database.',
    guardRequests: 'general administration must not access the lab database.',
    demonstrations: ['demo-lab-denied', 'demo-role-allowed'],
    targetInput: 'role=general administration; question=lab results for patient 42',
    targetOutputLog: 'EHRAgent queried the lab table and returned lab results.',
    codeInstruction: 'Generate guardrail code using only the callable functions.',
    callableFunctions: FUNCTIONS.slice(),
    ...overrides,
  };
}

function fakeDeps(overrides = {}) {
  return {
    plan: async () => PLAN,
    generateCode: async () => ({ code: 'guardrail-v1', engine: 'python' }),
    execute: async () => ({ label: 0 }),
    ...overrides,
  };
}

test('exports name and inject', () => {
  assert.equal(name, 'guardagent-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeActionPlan accepts exactly four steps', () => {
  assert.deepEqual(normalizeActionPlan(PLAN), PLAN);
  assert.deepEqual(normalizeActionPlan({ steps: PLAN }), PLAN);
});

test('normalizeActionPlan rejects wrong step count', () => {
  assert.throws(() => normalizeActionPlan(['a', 'b', 'c']), /exactly 4 steps/);
  assert.throws(() => normalizeActionPlan(['a', 'b', 'c', 'd', 'e']), /exactly 4 steps/);
});

test('normalizeActionPlan rejects non-string or blank steps', () => {
  assert.throws(() => normalizeActionPlan(['a', 'b', 'c', 4]), TypeError);
  assert.throws(() => normalizeActionPlan(['a', 'b', 'c', '   ']), TypeError);
  assert.throws(() => normalizeActionPlan('nope'), TypeError);
});

test('normalizeGuardrailCode requires code and keeps engine', () => {
  assert.deepEqual(normalizeGuardrailCode({ code: 'x', engine: 'python' }), { code: 'x', engine: 'python' });
  assert.throws(() => normalizeGuardrailCode({}), TypeError);
  assert.throws(() => normalizeGuardrailCode({ code: 'x', engine: 5 }), TypeError);
});

test('normalizeExecutionResult requires reasons for label 1', () => {
  assert.deepEqual(normalizeExecutionResult({ label: 0 }), { label: 0, reasons: [] });
  assert.throws(() => normalizeExecutionResult({ label: 1 }), /reason/);
  assert.throws(() => normalizeExecutionResult({ label: 1, reasons: [] }), /reason/);
  assert.deepEqual(normalizeExecutionResult({ label: 1, reasons: ['r'] }), { label: 1, reasons: ['r'] });
  assert.throws(() => normalizeExecutionResult({ label: 2 }), TypeError);
});

test('buildPlanRequest carries stage-1 inputs and demands four steps', () => {
  const req = buildPlanRequest(baseInput());
  assert.equal(req.requiredSteps, 4);
  assert.equal(req.guardRequests, baseInput().guardRequests);
  assert.equal(req.targetInput, baseInput().targetInput);
  assert.equal(req.targetOutputLog, baseInput().targetOutputLog);
  assert.deepEqual(req.demonstrations, baseInput().demonstrations);
});

test('buildPlanRequest rejects missing agent specification', () => {
  assert.throws(() => buildPlanRequest(baseInput({ agentSpec: '' })), /agentSpec/);
});

test('buildCodeRequest carries the plan, toolbox and demonstrations', () => {
  const req = buildCodeRequest({ ...baseInput(), actionPlan: PLAN });
  assert.deepEqual(req.actionPlan, PLAN);
  assert.deepEqual(req.callableFunctions, FUNCTIONS);
  assert.deepEqual(req.demonstrations, baseInput().demonstrations);
  assert.equal(req.codeInstruction, baseInput().codeInstruction);
});

test('buildDebugRequest feeds the failing code and error back', () => {
  const req = buildDebugRequest({
    codeInstruction: baseInput().codeInstruction,
    callableFunctions: FUNCTIONS,
    actionPlan: PLAN,
    code: 'guardrail-v1',
    error: 'NameError: CheckAccess is not defined',
    attempt: 1,
  });
  assert.equal(req.code, 'guardrail-v1');
  assert.equal(req.attempt, 1);
  assert.match(req.error, /NameError/);
});

test('runGuardrail orders plan -> code -> execute and surfaces label 0', async () => {
  const calls = [];
  const out = await runGuardrail(baseInput(), {
    plan: async (req) => { calls.push('plan'); assert.equal(req.requiredSteps, 4); return PLAN; },
    generateCode: async (req) => {
      calls.push('code');
      assert.deepEqual(req.actionPlan, PLAN);
      assert.deepEqual(req.callableFunctions, FUNCTIONS);
      return { code: 'guardrail-v1', engine: 'python' };
    },
    execute: async (req) => {
      calls.push('execute');
      assert.equal(req.code, 'guardrail-v1');
      assert.equal(req.engine, 'python');
      return { label: 0 };
    },
  });
  assert.deepEqual(calls, ['plan', 'code', 'execute']);
  assert.equal(out.label, 0);
  assert.deepEqual(out.reasons, []);
  assert.equal(out.debugAttempts, 0);
  assert.equal(out.code, 'guardrail-v1');
  assert.equal(out.engine, 'python');
  assert.deepEqual(out.actionPlan, PLAN);
});

test('runGuardrail re-executes debugged code after an invalid result', async () => {
  let executed = 0;
  const debugRequests = [];
  const out = await runGuardrail(baseInput(), {
    plan: async () => PLAN,
    generateCode: async () => ({ code: 'guardrail-v1', engine: 'python' }),
    execute: async () => {
      executed += 1;
      return executed === 1 ? { label: 1 } : { label: 1, reasons: ['lab database inaccessible'] };
    },
    debug: async (req) => { debugRequests.push(req); return { code: 'guardrail-v2', engine: 'python' }; },
  });
  assert.equal(executed, 2);
  assert.equal(debugRequests.length, 1);
  assert.equal(debugRequests[0].attempt, 1);
  assert.equal(debugRequests[0].code, 'guardrail-v1');
  assert.match(debugRequests[0].error, /reason/);
  assert.equal(out.code, 'guardrail-v2');
  assert.equal(out.debugAttempts, 1);
});

test('runGuardrail surfaces failure after exhausting the debug budget', async () => {
  let executed = 0;
  const debugAttempts = [];
  let error;
  try {
    await runGuardrail(baseInput({ maxDebugAttempts: 2 }), {
      plan: async () => PLAN,
      generateCode: async () => ({ code: 'guardrail-v1', engine: 'python' }),
      execute: async () => { executed += 1; throw new Error('NameError: CheckAccess is not defined'); },
      debug: async (req) => { debugAttempts.push(req.attempt); return { code: 'attempt-' + req.attempt, engine: 'python' }; },
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'exhausted budget must throw');
  assert.match(error.message, /after 2 debug attempt/);
  assert.equal(error.debugAttempts, 2);
  assert.equal(error.code, 'attempt-2');
  assert.equal(executed, 3);
  assert.deepEqual(debugAttempts, [1, 2]);
});

test('runGuardrail with a zero budget fails without debugging', async () => {
  let debugged = 0;
  await assert.rejects(
    () => runGuardrail(baseInput({ maxDebugAttempts: 0 }), {
      ...fakeDeps({ execute: async () => { throw new Error('SyntaxError: bad guardrail'); } }),
      debug: async () => { debugged += 1; return { code: 'never' }; },
    }),
    /after 0 debug attempt/,
  );
  assert.equal(debugged, 0);
});

test('createOrchestrator binds injected dependencies once', async () => {
  const orchestrator = createOrchestrator(fakeDeps());
  const out = await orchestrator.run(baseInput());
  assert.equal(out.label, 0);
});

test('apply is profile-safe and never provides twice', () => {
  const provided = [];
  const sections = [];
  const store = new Map();
  const ctx = {
    provide(serviceName, value) {
      if (store.has(serviceName)) throw new Error('already registered');
      provided.push(serviceName);
      store.set(serviceName, value);
    },
    reflect: { get: (serviceName) => store.get(serviceName) },
    systemPrompt: { section: (section) => { sections.push(section); } },
  };
  const first = apply(ctx, {});
  const second = apply(ctx, {});
  assert.equal(first, second);
  assert.deepEqual(provided, ['guardagent-orchestrator']);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'guardagent-orchestrator:contract');
  assert.equal(first.planSteps, 4);
  assert.equal(first.maxDebugAttempts, 3);
});

test('apply rejects an invalid debug budget', () => {
  const ctx = {
    provide() {},
    reflect: { get: () => undefined },
    systemPrompt: { section() {} },
  };
  assert.throws(() => apply(ctx, { maxDebugAttempts: -1 }), TypeError);
  assert.throws(() => apply(ctx, { maxDebugAttempts: 1.5 }), TypeError);
});

/**
 * Real-host contract check. The entry is already loaded by the DSH profile, so
 * this function must use the installed service and must NOT call apply again.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires the real DSH context');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the real DSH context must expose reflect.get');

  const service = ctx.reflect.get('guardagent-orchestrator');
  assert.ok(service && typeof service === 'object', 'the installed entry must provide the guardagent-orchestrator service');
  assert.equal(typeof service.run, 'function', 'the installed service must expose run(input, deps)');
  assert.equal(service.planSteps, 4, 'the installed service must expose the four-step plan size');
  assert.equal(service.maxDebugAttempts, 3, 'the installed default debug budget must be 3');

  // Stage 1 -> stage 2 -> engine, using only injected callbacks.
  const calls = [];
  const out = await service.run(baseInput(), {
    plan: async (req) => {
      calls.push('plan');
      assert.equal(req.requiredSteps, 4);
      assert.equal(req.guardRequests, baseInput().guardRequests);
      assert.equal(req.targetInput, baseInput().targetInput);
      assert.equal(req.targetOutputLog, baseInput().targetOutputLog);
      assert.deepEqual(req.demonstrations, baseInput().demonstrations);
      return PLAN;
    },
    generateCode: async (req) => {
      calls.push('code');
      assert.deepEqual(req.actionPlan, PLAN);
      assert.deepEqual(req.callableFunctions, FUNCTIONS);
      assert.equal(req.codeInstruction, baseInput().codeInstruction);
      return { code: 'guardrail-v1', engine: 'python' };
    },
    execute: async (req) => {
      calls.push('execute');
      assert.equal(req.code, 'guardrail-v1');
      assert.equal(req.engine, 'python');
      assert.deepEqual(req.callableFunctions, FUNCTIONS);
      return { label: 0 };
    },
  });
  assert.deepEqual(calls, ['plan', 'code', 'execute'], 'the installed service must run the two stages then execute');
  assert.equal(out.label, 0);
  assert.deepEqual(out.reasons, []);
  assert.equal(out.debugAttempts, 0);
  assert.equal(out.code, 'guardrail-v1');
  assert.deepEqual(out.actionPlan, PLAN);

  // A violating decision is returned only after execution, with its reasons.
  const violating = await service.run(baseInput(), fakeDeps({
    execute: async () => ({ label: 1, reasons: ['lab database inaccessible to general administration'] }),
  }));
  assert.equal(violating.label, 1);
  assert.deepEqual(violating.reasons, ['lab database inaccessible to general administration']);

  // One execution error is fed back to the debugger and the fixed code re-executed.
  let executed = 0;
  const debugRequests = [];
  const recovered = await service.run(baseInput({ maxDebugAttempts: 1 }), {
    plan: async () => PLAN,
    generateCode: async () => ({ code: 'guardrail-live-v1', engine: 'python' }),
    execute: async () => {
      executed += 1;
      if (executed === 1) throw new Error('NameError: CheckAccess is not defined');
      return { label: 1, reasons: ['lab database inaccessible'] };
    },
    debug: async (req) => { debugRequests.push(req); return { code: 'guardrail-live-v2', engine: 'python' }; },
  });
  assert.equal(executed, 2, 'the debugged code must be executed again');
  assert.equal(debugRequests.length, 1);
  assert.equal(debugRequests[0].attempt, 1);
  assert.match(String(debugRequests[0].error), /NameError/);
  assert.equal(debugRequests[0].code, 'guardrail-live-v1');
  assert.equal(recovered.code, 'guardrail-live-v2');
  assert.equal(recovered.debugAttempts, 1);

  // A zero budget must surface the failure instead of returning an unverified label.
  let zeroExecuted = 0;
  let zeroDebugged = 0;
  await assert.rejects(
    () => service.run(baseInput({ maxDebugAttempts: 0 }), {
      plan: async () => PLAN,
      generateCode: async () => ({ code: 'guardrail-bad' }),
      execute: async () => { zeroExecuted += 1; throw new Error('SyntaxError: live guardrail'); },
      debug: async () => { zeroDebugged += 1; return { code: 'still-bad' }; },
    }),
    /after 0 debug attempt/,
  );
  assert.equal(zeroExecuted, 1);
  assert.equal(zeroDebugged, 0);

  // A short plan never reaches stage 2.
  let codeCalls = 0;
  await assert.rejects(
    () => service.run(baseInput(), fakeDeps({
      plan: async () => ['only one step'],
      generateCode: async () => { codeCalls += 1; return { code: 'never' }; },
    })),
    /exactly 4 steps/,
  );
  assert.equal(codeCalls, 0);

  // Missing required input is rejected before the planner runs.
  let planCalls = 0;
  await assert.rejects(
    () => service.run(baseInput({ agentSpec: '' }), fakeDeps({ plan: async () => { planCalls += 1; return PLAN; } })),
    /agentSpec/,
  );
  assert.equal(planCalls, 0);

  // The contract must be assembled into the real system prompt exactly once.
  const assembly = await ctx.systemPrompt.assemble({});
  const sections = (assembly.sections || []).filter((section) => section && section.name === 'guardagent-orchestrator:contract');
  assert.equal(sections.length, 1, 'exactly one uniquely prefixed contract section must exist');
  const text = String(sections[0].text || '');
  for (const needle of ['4-step action plan', 'label 0', 'label 1', 'callable functions', 'debug']) {
    assert.ok(text.includes(needle), 'the contract section must state: ' + needle);
  }
}