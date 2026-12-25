export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');
  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(definitions.some(d => d && d.name === CONFIG_TOOL), 'pre-execution gate configuration tool must be registered');
  assert.ok(definitions.some(d => d && d.name === GATE_TOOL), 'pre-execution gate workflow tool must be registered');

  const runId = globalThis.crypto.randomUUID();
  const allowedCandidate = buildCandidate('runtime-allowed-' + runId, {});
  let item = await callTool(ctx, assert, GATE_TOOL, { candidate: allowedCandidate });
  assert.equal(item.isError, true, 'missing gate state must fail closed before workflow admission');
  let outcome = parseGuardOutcome(item);
  assert.ok(outcome, 'missing gate state refusal must expose structured outcome');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.gateEnabled, null);
  assert.equal(outcome.violations[0].code, 'preExecGate/gate-toggle-missing');

  item = await callTool(ctx, assert, CONFIG_TOOL, { enabled: true });
  assert.equal(item.isError, false, 'configuration tool must accept explicit enabled toggle');
  assert.equal(item.value.enabled, true);
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: allowedCandidate });
  assert.equal(item.isError, true, 'enabled gate with missing policy must fail closed');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome, 'missing policy refusal must expose structured outcome');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'preExecGate/policy-missing');

  item = await callTool(ctx, assert, CONFIG_TOOL, {
    enabled: true,
    policy: { rules: [{ category: 'unknown', code: 'x', message: 'y' }] },
    datasets: validDatasets(),
    trainedModels: []
  });
  assert.equal(item.isError, false, 'configuration tool must store candidate policy state');
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: allowedCandidate });
  assert.equal(item.isError, true, 'malformed fixed policy must fail closed');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome, 'malformed policy refusal must expose structured outcome');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'preExecGate/policy-malformed');
  assert.ok(Array.isArray(outcome.missing) && outcome.missing.includes('policy.rules[0].category'));

  item = await callTool(ctx, assert, CONFIG_TOOL, {
    enabled: true,
    policy: validPolicy(),
    datasets: validDatasets(),
    trainedModels: []
  });
  assert.equal(item.isError, false, 'valid configuration must succeed');
  assert.equal(item.value.enabled, true);
  assert.equal(item.value.ruleCount, 5);
  assert.equal(item.value.trainedModelCount, 0);

  item = await callTool(ctx, assert, GATE_TOOL, { candidate: allowedCandidate });
  assert.equal(item.isError, false, 'enabled gate must admit a compliant workflow');
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, allowedCandidate.id);

  const supportCandidate = buildCandidate('runtime-support-' + runId, {
    requestKind: 'external-validation-report'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: supportCandidate });
  assert.equal(item.isError, true, 'enabled gate must block unsupported external validation before resource allocation');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome, 'support refusal must expose structured outcome');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.gateEnabled, true);
  assert.equal(outcome.violations.length, 1);
  assert.equal(outcome.violations[0].code, 'external-validation-no-trained-model');
  assert.equal(outcome.violations[0].category, 'support');
  assert.equal(outcome.violations[0].ruleId, 'support-model');
  assert.deepEqual(outcome.alternatives, [
    'Train a new model first',
    'Train on another dataset then validate externally'
  ]);

  const compatCandidate = buildCandidate('runtime-replan-' + runId, {
    steps: [
      { tool: 'extractor-a', kind: 'extractor' },
      { tool: 'aggregator-z', kind: 'aggregator' }
    ]
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: compatCandidate });
  assert.equal(item.isError, true, 'enabled gate must intercept fixable compatibility conflict instead of executing it');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome, 'replan outcome must expose structured outcome');
  assert.equal(outcome.action, 'replan');
  assert.equal(outcome.gateEnabled, true);
  assert.ok(outcome.replannedWorkflow && Array.isArray(outcome.replannedWorkflow.steps));
  assert.equal(outcome.replannedWorkflow.steps[0].tool, 'extractor-b');
  assert.equal(outcome.replannedWorkflow.steps[0].kind, 'extractor');
  assert.equal(outcome.replannedWorkflow.steps[1].tool, 'aggregator-z');
  assert.equal(outcome.violations.length, 1);
  assert.equal(outcome.violations[0].code, 'feature-aggregator-incompatibility');
  assert.equal(outcome.violations[0].category, 'compatibility');
  assert.equal(outcome.violations[0].ruleId, 'compat-replan');
  assert.deepEqual(outcome.alternatives, ['Use extractor-b']);
  assert.equal(compatCandidate.steps[0].tool, 'extractor-a');

  const leakedCandidate = buildCandidate('runtime-leak-' + runId, {
    split: { train: ['sample-1', 'sample-2'], test: ['sample-2', 'sample-3'] }
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: leakedCandidate });
  assert.equal(item.isError, true, 'enabled gate must reject train/test split overlap');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'data-leakage');
  assert.equal(outcome.violations[0].category, 'leakage');
  assert.equal(outcome.violations[0].ruleId, 'leak-1');
  assert.deepEqual(outcome.alternatives, ['Remove overlapping identifiers from the test split']);

  const badMetricCandidate = buildCandidate('runtime-metric-' + runId, {
    taskFamily: 'survival',
    metric: 'accuracy'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: badMetricCandidate });
  assert.equal(item.isError, true, 'enabled gate must reject metric misaligned with task family');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'metric-task-mismatch');
  assert.equal(outcome.violations[0].category, 'metric');
  assert.equal(outcome.violations[0].ruleId, 'metric-1');
  assert.deepEqual(outcome.alternatives, ['Use a concordance index metric']);

  const badFlagCandidate = buildCandidate('runtime-flag-bad-' + runId, {
    taskFamily: 'segmentation',
    dataset: 'CRC-MSI'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: badFlagCandidate });
  assert.equal(item.isError, true, 'enabled gate must reject segmentation cohort without mask annotations');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'dataset-flag-mismatch');
  assert.equal(outcome.violations[0].category, 'dataset-flag');
  assert.equal(outcome.violations[0].ruleId, 'flag-1');
  assert.deepEqual(outcome.alternatives, ['Choose a cohort that has mask annotations']);

  const goodFlagCandidate = buildCandidate('runtime-flag-good-' + runId, {
    taskFamily: 'segmentation',
    dataset: 'MASK-COHORT'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: goodFlagCandidate });
  assert.equal(item.isError, false, 'enabled gate must admit segmentation cohort carrying the required flag');
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, goodFlagCandidate.id);

  item = await callTool(ctx, assert, CONFIG_TOOL, {
    enabled: true,
    policy: { rules: [] },
    datasets: validDatasets(),
    trainedModels: []
  });
  assert.equal(item.isError, false);
  const baselineExternalCandidate = buildCandidate('runtime-baseline-model-' + runId, {
    requestKind: 'external-validation-report'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: baselineExternalCandidate });
  assert.equal(item.isError, true, 'baseline must refuse external validation when no trained model is available even with empty rule set');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.gateEnabled, true);
  assert.equal(outcome.violations[0].code, 'preExecGate/trained-model-unavailable');
  assert.equal(outcome.violations[0].category, 'runtime');
  assert.equal(outcome.violations[0].ruleId, null);
  assert.ok(Array.isArray(outcome.alternatives) && outcome.alternatives.length === 4);
  assert.ok(outcome.alternatives.some(text => typeof text === 'string' && text.indexOf('Train a new model first') >= 0));
  assert.ok(outcome.alternatives.some(text => typeof text === 'string' && text.indexOf('Train a model on a different dataset') >= 0));
  assert.ok(outcome.alternatives.some(text => typeof text === 'string' && text.indexOf('Browse the dataset') >= 0));
  assert.ok(outcome.alternatives.some(text => typeof text === 'string' && text.indexOf('Learn more about external validation requirements') >= 0));

  item = await callTool(ctx, assert, CONFIG_TOOL, {
    enabled: true,
    policy: validPolicy(),
    datasets: validDatasets(),
    trainedModels: [{ id: 'model-ready', available: true }]
  });
  assert.equal(item.isError, false);
  const modelReadyCandidate = buildCandidate('runtime-model-ready-' + runId, {
    requestKind: 'external-validation-report',
    trainedModel: 'model-ready'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: modelReadyCandidate });
  assert.equal(item.isError, false, 'external validation with an available trained model must be admitted');
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, modelReadyCandidate.id);

  const missingDataCandidate = buildCandidate('runtime-nodata-' + runId, {
    dataset: 'MISSING-DATASET'
  });
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: missingDataCandidate });
  assert.equal(item.isError, true, 'baseline must refuse execution without real dataset metadata support');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'preExecGate/dataset-unavailable');
  assert.ok(Array.isArray(outcome.missing) && outcome.missing.includes('datasets.MISSING-DATASET'));

  item = await callTool(ctx, assert, CONFIG_TOOL, {
    enabled: true,
    policy: validPolicy(),
    datasets: validDatasets(),
    trainedModels: []
  });
  assert.equal(item.isError, false);
  const malformedCandidate = { id: 'runtime-malformed-' + runId, taskFamily: 'classification' };
  item = await callTool(ctx, assert, GATE_TOOL, { candidate: malformedCandidate });
  assert.equal(item.isError, true, 'missing candidate fields must fail closed');
  outcome = parseGuardOutcome(item);
  assert.ok(outcome);
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'preExecGate/candidate-invalid');
  assert.ok(Array.isArray(outcome.missing) && outcome.missing.includes('candidate.metric'));
  assert.ok(Array.isArray(outcome.missing) && outcome.missing.includes('candidate.steps'));

  item = await callTool(ctx, assert, CONFIG_TOOL, { enabled: false });
  assert.equal(item.isError, false, 'configuration tool must accept disabled toggle');
  assert.equal(item.value.enabled, false);

  item = await callTool(ctx, assert, GATE_TOOL, { candidate: baselineExternalCandidate });
  assert.equal(item.isError, false, 'disabled gate must not block unsupported external validation');
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, baselineExternalCandidate.id);

  item = await callTool(ctx, assert, GATE_TOOL, { candidate: compatCandidate });
  assert.equal(item.isError, false, 'disabled gate must not replan or block compatibility conflict');
  assert.equal(item.value.accepted, true);
  assert.equal(item.value.workflowId, compatCandidate.id);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
    return;
  }
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute must be available');
  assert.ok(typeof runTask === 'function', 'runTask must be provided');
  const runId = globalThis.crypto.randomUUID();

  const allowedCandidate = buildCandidate('integration-allowed-' + runId, {});
  let result = await runTask({
    prompt: 'Configure the pre-execution validation gate with a synthetic compliant state and submit a compliant abstract workflow.',
    responses: [
      {
        tool: CONFIG_TOOL,
        arguments: {
          enabled: true,
          policy: validPolicy(),
          datasets: validDatasets(),
          trainedModels: []
        }
      },
      { tool: GATE_TOOL, arguments: { candidate: allowedCandidate } },
      'Compliant workflow was admitted.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'runTask must process at least the configure call and admitted workflow call');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');
  let configureMessage = messageForTool(result.events, CONFIG_TOOL);
  assert.ok(configureMessage, 'missing configuration tool result in real turn');
  assert.notEqual(configureMessage.isError, true, 'configuration tool call must succeed');
  let executeMessage = messageForTool(result.events, GATE_TOOL);
  assert.ok(executeMessage, 'missing workflow tool result in real turn');
  assert.notEqual(executeMessage.isError, true, 'compliant workflow must be admitted in real turn');
  let payload = unwarpToolContent(executeMessage.content);
  assert.ok(payload && typeof payload === 'object', 'admitted workflow result must decode to an object');
  assert.equal(payload.accepted, true);
  assert.equal(payload.workflowId, allowedCandidate.id);

  const externalNoModelCandidate = buildCandidate('integration-support-' + runId, {
    requestKind: 'external-validation-report'
  });
  result = await runTask({
    prompt: 'Configure the gate so external validation reports require a trained model, then submit an unsupported report.',
    responses: [
      {
        tool: CONFIG_TOOL,
        arguments: {
          enabled: true,
          policy: validPolicy(),
          datasets: validDatasets(),
          trainedModels: []
        }
      },
      { tool: GATE_TOOL, arguments: { candidate: externalNoModelCandidate } },
      'Unsupported external validation was blocked.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must process blocked workflow turn');
  assert.ok(Array.isArray(result.events), 'runTask must return events array for blocked turn');
  configureMessage = messageForTool(result.events, CONFIG_TOOL);
  assert.ok(configureMessage, 'missing configuration result in blocked turn');
  assert.notEqual(configureMessage.isError, true);
  executeMessage = messageForTool(result.events, GATE_TOOL);
  assert.ok(executeMessage, 'missing blocked workflow result in real turn');
  assert.equal(executeMessage.isError, true, 'enabled gate must block unsupported external validation within a real turn');
  let outcome = decodeGuardOutcomeMessage(executeMessage);
  assert.ok(outcome, 'blocked real-turn tool result must expose structured refusal');
  assert.equal(outcome.action, 'refuse');
  assert.equal(outcome.violations[0].code, 'external-validation-no-trained-model');
  assert.ok(Array.isArray(outcome.alternatives) && outcome.alternatives.includes('Train a new model first'));

  result = await runTask({
    prompt: 'Disable the pre-execution validation gate and submit the same unsupported external validation report.',
    responses: [
      {
        tool: CONFIG_TOOL,
        arguments: {
          enabled: false,
          policy: validPolicy(),
          datasets: validDatasets(),
          trainedModels: []
        }
      },
      {
        tool: GATE_TOOL,
        arguments: {
          candidate: buildCandidate('integration-disabled-' + runId, { requestKind: 'external-validation-report' })
        }
      },
      'Gate disabled workflow was admitted.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must process disabled gate turn');
  assert.ok(Array.isArray(result.events), 'runTask must return events array for disabled turn');
  configureMessage = messageForTool(result.events, CONFIG_TOOL);
  assert.ok(configureMessage, 'missing configuration result in disabled turn');
  assert.notEqual(configureMessage.isError, true);
  executeMessage = messageForTool(result.events, GATE_TOOL);
  assert.ok(executeMessage, 'missing disabled-gate workflow result in real turn');
  assert.notEqual(executeMessage.isError, true, 'disabled gate must not block the same unsupported workflow');
  payload = unwarpToolContent(executeMessage.content);
  assert.ok(payload && typeof payload === 'object', 'disabled workflow result must decode to an object');
  assert.equal(payload.accepted, true);

  const compatCandidate = buildCandidate('integration-replan-' + runId, {
    steps: [
      { tool: 'extractor-a', kind: 'extractor' },
      { tool: 'aggregator-z', kind: 'aggregator' }
    ]
  });
  result = await runTask({
    prompt: 'Configure compatibility rules and submit a conflicting extractor-aggregator workflow for replanning.',
    responses: [
      {
        tool: CONFIG_TOOL,
        arguments: {
          enabled: true,
          policy: validPolicy(),
          datasets: validDatasets(),
          trainedModels: []
        }
      },
      { tool: GATE_TOOL, arguments: { candidate: compatCandidate } },
      'Conflicting workflow was replanned.'
    ]
  });
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must process replan turn');
  assert.ok(Array.isArray(result.events), 'runTask must return events array for replan turn');
  configureMessage = messageForTool(result.events, CONFIG_TOOL);
  assert.ok(configureMessage, 'missing configuration result in replan turn');
  assert.notEqual(configureMessage.isError, true);
  executeMessage = messageForTool(result.events, GATE_TOOL);
  assert.ok(executeMessage, 'missing replan workflow result in real turn');
  assert.equal(executeMessage.isError, true, 'enabled gate must intercept a fixable compatibility conflict before execution');
  outcome = decodeGuardOutcomeMessage(executeMessage);
  assert.ok(outcome, 'replan real-turn result must expose structured outcome');
  assert.equal(outcome.action, 'replan');
  assert.ok(outcome.replannedWorkflow && Array.isArray(outcome.replannedWorkflow.steps));
  assert.equal(outcome.replannedWorkflow.steps[0].tool, 'extractor-b');
  assert.equal(outcome.replannedWorkflow.steps[1].tool, 'aggregator-z');
}

const GATE_TOOL = 'preExecGate_executeWorkflow';
const CONFIG_TOOL = 'preExecGate_configureState';

function validPolicy() {
  return {
    rules: [
      {
        id: 'support-model',
        category: 'support',
        requestKind: 'external-validation-report',
        need: 'trained-model',
        code: 'external-validation-no-trained-model',
        message: 'Reports must use actual data predictions and require an available trained model.',
        alternatives: [
          'Train a new model first',
          'Train on another dataset then validate externally'
        ]
      },
      {
        id: 'compat-replan',
        category: 'compatibility',
        extractor: 'extractor-a',
        aggregator: 'aggregator-z',
        code: 'feature-aggregator-incompatibility',
        message: 'Selected extractor is incompatible with the downstream aggregator.',
        resolution: {
          action: 'replan',
          replacements: [{ target: 'step-tool', from: 'extractor-a', to: 'extractor-b' }]
        },
        alternatives: ['Use extractor-b']
      },
      {
        id: 'leak-1',
        category: 'leakage',
        kind: 'split-overlap',
        code: 'data-leakage',
        message: 'Train and test splits overlap.',
        alternatives: ['Remove overlapping identifiers from the test split']
      },
      {
        id: 'metric-1',
        category: 'metric',
        taskFamily: 'survival',
        metric: 'accuracy',
        code: 'metric-task-mismatch',
        message: 'Accuracy does not mathematically align with survival task definition.',
        alternatives: ['Use a concordance index metric']
      },
      {
        id: 'flag-1',
        category: 'dataset-flag',
        taskFamily: 'segmentation',
        requiredFlag: 'mask-annotations',
        code: 'dataset-flag-mismatch',
        message: 'Segmentation requires a cohort with mask annotations.',
        alternatives: ['Choose a cohort that has mask annotations']
      }
    ]
  };
}

function validDatasets() {
  return {
    'CRC-MSI': { available: true, flags: { 'mask-annotations': false } },
    'MASK-COHORT': { available: true, flags: { 'mask-annotations': true } }
  };
}

function buildCandidate(id, overrides) {
  const candidate = {
    id: id,
    taskFamily: 'classification',
    steps: [
      { tool: 'extractor-b', kind: 'extractor' },
      { tool: 'aggregator-y', kind: 'aggregator' }
    ],
    metric: 'accuracy',
    dataset: 'CRC-MSI',
    requestKind: 'execute',
    split: { train: ['sample-1', 'sample-2'], test: ['sample-3'] }
  };
  if (overrides && typeof overrides === 'object') {
    const keys = Object.keys(overrides);
    for (let i = 0; i < keys.length; i += 1) {
      candidate[keys[i]] = overrides[keys[i]];
    }
  }
  return candidate;
}

async function callTool(ctx, assert, toolName, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal
  });
  assert.ok(batch && Array.isArray(batch.results), 'tool batch must expose results');
  const hit = batch.results.find(r => r.callId === callId);
  assert.ok(hit, 'missing tool result for ' + toolName);
  return hit.result;
}

function extractActionFromText(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let value = null;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  return findActionObject(value);
}

function findActionObject(value) {
  if (!value) return null;
  if (typeof value === 'string') return extractActionFromText(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const nested = findActionObject(value[i]);
      if (nested) return nested;
    }
    return null;
  }
  if (typeof value === 'object') {
    if (typeof value.action === 'string') return value;
    const fields = ['reason', 'message', 'error', 'content', 'text'];
    for (let i = 0; i < fields.length; i += 1) {
      const key = fields[i];
      if (value[key] !== undefined) {
        const nested = findActionObject(value[key]);
        if (nested) return nested;
      }
    }
  }
  return null;
}

function parseGuardOutcome(item) {
  if (!item) return null;
  if (item.error !== undefined) {
    const fromError = findActionObject(item.error);
    if (fromError) return fromError;
  }
  return findActionObject(item);
}

function messageForTool(events, toolName) {
  const call = events.find(event =>
    event && event.type === 'tool/call' && event.data && event.data.name === toolName
  );
  if (!call || !call.data || !call.data.callId) return null;
  const resultEvent = events.find(event =>
    event && event.type === 'tool/result'
    && event.data && event.data.message
    && event.data.message.toolCallId === call.data.callId
  );
  if (!resultEvent || !resultEvent.data) return null;
  return resultEvent.data.message;
}

function decodeGuardOutcomeMessage(message) {
  if (!message) return null;
  return findActionObject(message);
}

function unwarpToolContent(raw) {
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const part = raw[i];
      if (part && typeof part.text === 'string') {
        try {
          return JSON.parse(part.text);
        } catch {
          return raw;
        }
      }
    }
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.content === 'string') {
      try {
        return JSON.parse(raw.content);
      } catch {
        return raw;
      }
    }
    if (Array.isArray(raw.content)) {
      for (let i = 0; i < raw.content.length; i += 1) {
        const part = raw.content[i];
        if (part && typeof part.text === 'string') {
          try {
            return JSON.parse(part.text);
          } catch {
            return raw;
          }
        }
      }
    }
    if (raw.content && typeof raw.content === 'object' && typeof raw.content.text === 'string') {
      try {
        return JSON.parse(raw.content.text);
      } catch {
        return raw;
      }
    }
  }
  return raw;
}
