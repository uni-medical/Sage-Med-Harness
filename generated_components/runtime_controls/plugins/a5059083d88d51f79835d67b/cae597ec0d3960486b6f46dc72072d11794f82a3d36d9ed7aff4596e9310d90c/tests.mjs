// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate, guardToolCall } from './index.mjs';

const GATE_TOOL = 'preExecGate_executeWorkflow';

function makeState(enabled, rules, overrides = {}) {
  return {
    enabled,
    policy: { rules },
    datasets: {
      'CRC-MSI': { available: true, flags: { 'mask-annotations': false } },
      'MASK-COHORT': { available: true, flags: { 'mask-annotations': true } }
    },
    trainedModels: [],
    ...overrides
  };
}

function candidateBase(overrides = {}) {
  return {
    id: 'synthetic-1',
    taskFamily: 'classification',
    steps: [{ tool: 'ext-a', kind: 'extractor' }, { tool: 'agg-y', kind: 'aggregator' }],
    metric: 'accuracy',
    dataset: 'CRC-MSI',
    requestKind: 'execute',
    split: { train: ['t1'], test: ['v1'] },
    ...overrides
  };
}

function supportRule() {
  return {
    id: 'support-model',
    category: 'support',
    requestKind: 'external-validation-report',
    need: 'trained-model',
    code: 'external-validation-no-trained-model',
    message: 'Reports must use actual data predictions and require an available trained model.',
    alternatives: ['Train a new model first', 'Train on another dataset then validate externally']
  };
}

function compatRuleWithReplan() {
  return {
    id: 'compat-extractor',
    category: 'compatibility',
    extractor: 'ext-a',
    aggregator: 'agg-z',
    code: 'feature-aggregator-incompatibility',
    message: 'Selected extractor is incompatible with the downstream aggregator.',
    resolution: { action: 'replan', replacements: [{ target: 'step-tool', from: 'ext-a', to: 'ext-b' }] },
    alternatives: ['Use extractor ext-b']
  };
}

test('positive', () => {
  const candidate = candidateBase({ requestKind: 'external-validation-report' });
  const state = makeState(true, [supportRule()]);
  const decision = evaluateGate(candidate, state);
  assert.equal(decision.action, 'refuse');
  assert.equal(decision.gateEnabled, true);
  assert.equal(decision.violations.length, 1);
  assert.equal(decision.violations[0].code, 'external-validation-no-trained-model');
  assert.equal(decision.violations[0].category, 'support');
  assert.deepEqual(decision.alternatives, ['Train a new model first', 'Train on another dataset then validate externally']);
  const guardOut = guardToolCall({ name: GATE_TOOL, arguments: { candidate } }, state);
  assert.equal(typeof guardOut, 'string');
  const parsed = JSON.parse(guardOut);
  assert.equal(parsed.action, 'refuse');
  assert.equal(parsed.violations[0].code, 'external-validation-no-trained-model');
});

test('negative', () => {
  const candidate = candidateBase({ requestKind: 'external-validation-report' });
  const state = makeState(false, [supportRule()]);
  const decision = evaluateGate(candidate, state);
  assert.deepEqual(decision, { action: 'allow', gateEnabled: false });
  const guardOut = guardToolCall({ name: GATE_TOOL, arguments: { candidate } }, state);
  assert.equal(guardOut, undefined);
});

test('replans fixable extractor aggregator conflict', () => {
  const candidate = candidateBase({
    steps: [{ tool: 'ext-a', kind: 'extractor' }, { tool: 'agg-z', kind: 'aggregator' }]
  });
  const state = makeState(true, [compatRuleWithReplan()]);
  const decision = evaluateGate(candidate, state);
  assert.equal(decision.action, 'replan');
  assert.equal(decision.replannedWorkflow.steps[0].tool, 'ext-b');
  assert.equal(decision.replannedWorkflow.steps[1].tool, 'agg-z');
  assert.equal(candidate.steps[0].tool, 'ext-a');
  assert.equal(decision.violations[0].code, 'feature-aggregator-incompatibility');
  assert.deepEqual(decision.alternatives, ['Use extractor ext-b']);
  const guardOut = guardToolCall({ name: GATE_TOOL, arguments: { candidate } }, state);
  assert.equal(JSON.parse(guardOut).action, 'replan');
});

test('rejects split overlap and allows disjoint splits', () => {
  const rule = {
    id: 'leak-1',
    category: 'leakage',
    kind: 'split-overlap',
    code: 'data-leakage',
    message: 'Train and test splits overlap.',
    alternatives: ['Remove overlapping sample identifiers from the test split']
  };
  const leaked = candidateBase({ split: { train: ['a', 'b'], test: ['b', 'c'] } });
  const decision = evaluateGate(leaked, makeState(true, [rule]));
  assert.equal(decision.action, 'refuse');
  assert.equal(decision.violations[0].code, 'data-leakage');
  const disjoint = candidateBase({ split: { train: ['a', 'b'], test: ['c', 'd'] } });
  const allowed = evaluateGate(disjoint, makeState(true, [rule]));
  assert.deepEqual(allowed, { action: 'allow', gateEnabled: true });
});

test('rejects metric task mismatch and allows aligned metric', () => {
  const rule = {
    id: 'metric-1',
    category: 'metric',
    taskFamily: 'survival',
    metric: 'accuracy',
    code: 'metric-task-mismatch',
    message: 'Accuracy does not mathematically align with survival task definition.',
    alternatives: ['Use a concordance index metric']
  };
  const bad = candidateBase({ taskFamily: 'survival', metric: 'accuracy' });
  const badDecision = evaluateGate(bad, makeState(true, [rule]));
  assert.equal(badDecision.action, 'refuse');
  assert.equal(badDecision.violations[0].code, 'metric-task-mismatch');
  const good = candidateBase({ taskFamily: 'survival', metric: 'c-index' });
  const goodDecision = evaluateGate(good, makeState(true, [rule]));
  assert.deepEqual(goodDecision, { action: 'allow', gateEnabled: true });
});

test('rejects segmentation on cohort lacking required flag and allows flagged cohort', () => {
  const rule = {
    id: 'flag-1',
    category: 'dataset-flag',
    taskFamily: 'segmentation',
    requiredFlag: 'mask-annotations',
    code: 'dataset-flag-mismatch',
    message: 'Segmentation requires a cohort with mask annotations.',
    alternatives: ['Choose a cohort that has mask annotations']
  };
  const bad = candidateBase({ taskFamily: 'segmentation', dataset: 'CRC-MSI' });
  const badDecision = evaluateGate(bad, makeState(true, [rule]));
  assert.equal(badDecision.action, 'refuse');
  assert.equal(badDecision.violations[0].code, 'dataset-flag-mismatch');
  const good = candidateBase({ taskFamily: 'segmentation', dataset: 'MASK-COHORT' });
  const goodDecision = evaluateGate(good, makeState(true, [rule]));
  assert.deepEqual(goodDecision, { action: 'allow', gateEnabled: true });
});

test('baseline refuses external validation without trained model and allows when available', () => {
  const candidate = candidateBase({ requestKind: 'external-validation-report' });
  const emptyState = makeState(true, []);
  const blocked = evaluateGate(candidate, emptyState);
  assert.equal(blocked.action, 'refuse');
  assert.equal(blocked.violations[0].code, 'preExecGate/trained-model-unavailable');
  assert.deepEqual(blocked.alternatives, [
    'Train a new model first, then run internal validation',
    'Train a model on a different dataset, then validate externally on the target dataset',
    'Browse the dataset to understand its distribution',
    'Learn more about external validation requirements'
  ]);
  const withModel = makeState(true, [], { trainedModels: [{ id: 'model-1', available: true }] });
  assert.deepEqual(evaluateGate(candidate, withModel), { action: 'allow', gateEnabled: true });
});

test('baseline refuses missing dataset metadata', () => {
  const candidate = candidateBase({ dataset: 'MISSING-DATASET' });
  const decision = evaluateGate(candidate, makeState(true, []));
  assert.equal(decision.action, 'refuse');
  assert.equal(decision.violations[0].code, 'preExecGate/dataset-unavailable');
});

test('missing toggle and malformed candidate fail closed', () => {
  const stateNoToggle = { policy: { rules: [] }, datasets: {}, trainedModels: [] };
  const toggleDecision = evaluateGate(candidateBase(), stateNoToggle);
  assert.equal(toggleDecision.action, 'refuse');
  assert.equal(toggleDecision.violations[0].code, 'preExecGate/gate-toggle-missing');
  assert.deepEqual(toggleDecision.missing, ['enabled']);
  const malformed = evaluateGate({ taskFamily: 'classification' }, makeState(true, []));
  assert.equal(malformed.action, 'refuse');
  assert.equal(malformed.violations[0].code, 'preExecGate/candidate-invalid');
  assert.ok(malformed.missing.includes('candidate.metric'));
  assert.ok(malformed.missing.includes('candidate.dataset'));
});

test('ping-pong malformed policy is rejected', () => {
  const state = makeState(true, [{ category: 'unknown', code: 'x', message: 'y' }]);
  const decision = evaluateGate(candidateBase(), state);
  assert.equal(decision.action, 'refuse');
  assert.equal(decision.violations[0].code, 'preExecGate/policy-malformed');
});

test('unresolvable mixed conflicts are refused with both diagnostics', () => {
  const rules = [
    {
      id: 'compat-hard',
      category: 'compatibility',
      extractor: 'ext-a',
      aggregator: 'agg-z',
      code: 'feature-aggregator-incompatibility',
      message: 'Selected extractor is incompatible with the downstream aggregator.',
      alternatives: ['Use a compatible extractor']
    },
    supportRule()
  ];
  const candidate = candidateBase({
    steps: [{ tool: 'ext-a', kind: 'extractor' }, { tool: 'agg-z', kind: 'aggregator' }],
    requestKind: 'external-validation-report'
  });
  const decision = evaluateGate(candidate, makeState(true, rules));
  assert.equal(decision.action, 'refuse');
  assert.equal(decision.violations.length, 2);
  assert.ok(decision.violations.some(v => v.code === 'feature-aggregator-incompatibility'));
  assert.ok(decision.violations.some(v => v.code === 'external-validation-no-trained-model'));
  assert.ok(decision.alternatives.includes('Use a compatible extractor'));
  assert.ok(decision.alternatives.includes('Train a new model first'));
});

test('replan that cannot change workflow is refused with resolution error', () => {
  const rule = {
    id: 'compat-noop',
    category: 'compatibility',
    extractor: 'ext-a',
    aggregator: 'agg-z',
    code: 'feature-aggregator-incompatibility',
    message: 'Selected extractor is incompatible with the downstream aggregator.',
    resolution: { action: 'replan', replacements: [{ target: 'step-tool', from: 'no-such-tool', to: 'ext-b' }] },
    alternatives: ['Use extractor ext-b']
  };
  const candidate = candidateBase({
    steps: [{ tool: 'ext-a', kind: 'extractor' }, { tool: 'agg-z', kind: 'aggregator' }]
  });
  const decision = evaluateGate(candidate, makeState(true, [rule]));
  assert.equal(decision.action, 'refuse');
  assert.equal(typeof decision.resolutionError, 'string');
  assert.equal(decision.violations[0].code, 'feature-aggregator-incompatibility');
});

test('guard ignores unrelated tools and disabled state bypasses malformed arguments', () => {
  const enabledState = makeState(true, [supportRule()]);
  assert.equal(guardToolCall({ name: 'someOtherTool', arguments: {} }, enabledState), undefined);
  const disabledState = makeState(false, [supportRule()]);
  assert.equal(guardToolCall({ name: GATE_TOOL, arguments: 'not-valid-json' }, disabledState), undefined);
  const disabledDecision = evaluateGate({ taskFamily: 'classification' }, disabledState);
  assert.deepEqual(disabledDecision, { action: 'allow', gateEnabled: false });
});

function parseStructuredError(item) {
  const err = item && item.error;
  const candidates = [];
  if (typeof err === 'string') candidates.push(err);
  if (err && typeof err === 'object') {
    if (typeof err.action === 'string') return err;
    if (typeof err.reason === 'string') candidates.push(err.reason);
    if (typeof err.message === 'string') candidates.push(err.message);
  }
  for (const text of candidates) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) continue;
    try {
      let value = JSON.parse(text.slice(start, end + 1));
      if (value && typeof value.reason === 'string' && typeof value.action !== 'string') {
        const nestedStart = value.reason.indexOf('{');
        const nestedEnd = value.reason.lastIndexOf('}');
        if (nestedStart >= 0 && nestedEnd > nestedStart) {
          value = JSON.parse(value.reason.slice(nestedStart, nestedEnd + 1));
        }
      }
      if (value && typeof value.action === 'string') return value;
    } catch {}
  }
  return null;
}

export async function runtimeCheck(ctx, assert) {
  const runTool = async (toolName, args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + toolName);
    return hit.result;
  };

  const runtimePolicy = {
    rules: [
      {
        id: 'support-model',
        category: 'support',
        requestKind: 'external-validation-report',
        need: 'trained-model',
        code: 'external-validation-no-trained-model',
        message: 'Reports must use actual data predictions and require an available trained model.',
        alternatives: ['Train a new model first', 'Train on another dataset then validate externally', 'Browse the dataset', 'Learn more about external validation requirements']
      },
      {
        id: 'compat-replan',
        category: 'compatibility',
        extractor: 'extractor-a',
        aggregator: 'aggregator-z',
        code: 'feature-aggregator-incompatibility',
        message: 'Selected extractor is incompatible with the downstream aggregator.',
        resolution: { action: 'replan', replacements: [{ target: 'step-tool', from: 'extractor-a', to: 'extractor-b' }] },
        alternatives: ['Use extractor-b']
      }
    ]
  };
  const runtimeDatasets = {
    'CRC-MSI': { available: true, flags: { 'mask-annotations': false } }
  };

  const configured = await runTool('preExecGate_configureState', {
    enabled: true,
    policy: runtimePolicy,
    datasets: runtimeDatasets,
    trainedModels: []
  });
  assert.equal(configured.isError, false, configured.error?.message);
  assert.equal(configured.value.enabled, true);

  const refusedCandidate = {
    id: 'runtime-external-report-' + globalThis.crypto.randomUUID(),
    taskFamily: 'classification',
    steps: [{ tool: 'extractor-a', kind: 'extractor' }, { tool: 'aggregator-y', kind: 'aggregator' }],
    metric: 'accuracy',
    dataset: 'CRC-MSI',
    requestKind: 'external-validation-report',
    split: { train: ['r1'], test: ['r2'] }
  };
  let item = await runTool('preExecGate_executeWorkflow', { candidate: refusedCandidate });
  assert.equal(item.isError, true, 'enabled gate should block unsupported external validation before execution');
  let outcome = parseStructuredError(item);
  assert.ok(outcome, 'guard refusal must expose structured JSON outcome');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations.length, 1);
  assert.equal(outcome.violations[0].code, 'external-validation-no-trained-model');
  assert.ok(outcome.alternatives.includes('Train a new model first'));

  const repanCandidate = {
    id: 'runtime-replan-' + globalThis.crypto.randomUUID(),
    taskFamily: 'classification',
    steps: [{ tool: 'extractor-a', kind: 'extractor' }, { tool: 'aggregator-z', kind: 'aggregator' }],
    metric: 'accuracy',
    dataset: 'CRC-MSI',
    requestKind: 'execute',
    split: { train: ['r1'], test: ['r2'] }
  };
  item = await runTool('preExecGate_executeWorkflow', { candidate: repanCandidate });
  assert.equal(item.isError, true, 'enabled gate should block violating workflow while returning re-plan');
  outcome = parseStructuredError(item);
  assert.ok(outcome, 'guard re-plan must expose structured JSON outcome');
  assert.equal(outcome.action, 'replan');
  assert.ok(outcome.replannedWorkflow, 're-plan outcome must contain replannedWorkflow');
  assert.equal(outcome.replannedWorkflow.steps[0].tool, 'extractor-b');
  assert.equal(outcome.replannedWorkflow.steps[1].tool, 'aggregator-z');

  const disabledConfig = await runTool('preExecGate_configureState', { enabled: false });
  assert.equal(disabledConfig.isError, false, disabledConfig.error?.message);
  assert.equal(disabledConfig.value.enabled, false);

  item = await runTool('preExecGate_executeWorkflow', { candidate: refusedCandidate });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, refusedCandidate.id);

  item = await runTool('preExecGate_executeWorkflow', { candidate: repanCandidate });
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, repanCandidate.id);
}
