// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectSkillRoute, runSkillRoute, toolName } from './index.mjs';

const BASE_REGISTRY = {
  skills: [
    {
      name: 'HarmoINR',
      toolName: 'tool_harmo_inr',
      supportedDataRegimes: ['paired'],
      requiresSubjectMatchedSourceTarget: true,
      requiresSubjectLevelCorrespondence: true,
      requiresTrainingData: true
    },
    {
      name: 'IGUANe',
      toolName: 'tool_iguane',
      supportedDataRegimes: ['unpaired'],
      requiresSubjectMatchedSourceTarget: false,
      requiresSubjectLevelCorrespondence: false,
      requiresTrainingData: true
    },
    {
      name: 'WhiteStripe',
      toolName: 'tool_white_stripe',
      supportedDataRegimes: ['few-shot'],
      requiresSubjectMatchedSourceTarget: false,
      requiresSubjectLevelCorrespondence: false,
      requiresTrainingData: false
    }
  ]
};

function makeInput(options = {}) {
  const task = { id: 'synthetic-task', dataRegime: 'few-shot', ...(options.task ?? {}) };
  const precheck = {
    passed: true,
    subjectMatchedSourceTargetScansAvailable: false,
    subjectLevelCorrespondenceRequired: false,
    fewShotOrLimitedData: true,
    trainingDataAvailable: false,
    ...(options.precheck ?? {})
  };
  return { task, precheck, registry: options.registry ?? BASE_REGISTRY };
}

test('positive', async () => {
  const calls = [];
  const input = makeInput({
    task: { id: 'task-positive', dataRegime: 'few-shot' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: true,
      trainingDataAvailable: false
    }
  });
  const result = await runSkillRoute(input, async (call) => {
    calls.push(call);
    return { isError: false, value: { harmonized: true, marker: 'synthetic-output' } };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'tool_white_stripe');
  assert.equal(calls[0].arguments.task.id, 'task-positive');
  assert.equal(result.routed, true);
  assert.equal(result.invoked, true);
  assert.equal(result.observation.type, 'structured-observation');
  assert.equal(result.observation.skillName, 'WhiteStripe');
  assert.equal(result.observation.result.marker, 'synthetic-output');
  assert.equal(result.reason, null);
});

test('negative', async () => {
  const calls = [];
  const input = makeInput({
    task: { id: 'task-negative', dataRegime: 'paired' },
    precheck: {
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    }
  });
  const result = await runSkillRoute(input, async (call) => {
    calls.push(call);
    return { isError: false, value: {} };
  });
  assert.equal(calls.length, 0);
  assert.equal(result.routed, false);
  assert.equal(result.invoked, false);
  assert.equal(result.reason, 'no_eligible_skill');
  const harmo = result.unmetRequirements.find((entry) => entry.skill === 'HarmoINR');
  assert.ok(harmo);
  assert.ok(harmo.reasons.includes('subject_matched_source_target_scans_unavailable'));
  assert.ok(harmo.reasons.includes('subject_level_correspondence_unavailable'));
});

test('unpaired without subject-level correspondence selects IGUANe', async () => {
  const calls = [];
  const input = makeInput({
    task: { id: 'task-unpaired', dataRegime: 'unpaired' },
    precheck: {
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    }
  });
  const result = await runSkillRoute(input, async (call) => {
    calls.push(call);
    return { isError: false, value: { translated: true } };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'tool_iguane');
  assert.equal(result.route.skillName, 'IGUANe');
  assert.equal(result.invoked, true);
});

test('few-shot excludes training-dependent skill even when training data is available', async () => {
  const calls = [];
  const registry = {
    skills: [
      ...BASE_REGISTRY.skills,
      {
        name: 'TrainingDependentFewShot',
        toolName: 'tool_training_fewshot',
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: true
      }
    ]
  };
  const input = makeInput({
    task: { id: 'fewshot-training', dataRegime: 'few-shot' },
    precheck: { trainingDataAvailable: true, fewShotOrLimitedData: true },
    registry
  });
  const result = await runSkillRoute(input, async (call) => {
    calls.push(call);
    return { isError: false, value: { normalized: true } };
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'tool_white_stripe');
  assert.equal(result.route.skillName, 'WhiteStripe');
});

test('subject-level correspondence requirement blocks IGUANe', async () => {
  const input = makeInput({
    task: { id: 'unpaired-corr-required', dataRegime: 'unpaired' },
    precheck: {
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    }
  });
  const result = await runSkillRoute(input, async () => {
    throw new Error('must not invoke');
  });
  assert.equal(result.routed, false);
  assert.equal(result.invoked, false);
  assert.equal(result.reason, 'no_eligible_skill');
});

test('precheck failure prevents route and invocation', async () => {
  const input = makeInput({ precheck: { passed: false } });
  const selection = selectSkillRoute(input);
  assert.equal(selection.ok, false);
  assert.equal(selection.reason, 'precheck_not_passed');
  const result = await runSkillRoute(input, async () => {
    throw new Error('must not invoke');
  });
  assert.equal(result.routed, false);
  assert.equal(result.invoked, false);
  assert.equal(result.reason, 'precheck_not_passed');
});

test('ambiguous eligible skills are rejected', () => {
  const second = { ...BASE_REGISTRY.skills[2], name: 'WhiteStripeAlt', toolName: 'tool_white_stripe_alt' };
  const registry = { skills: [BASE_REGISTRY.skills[2], second] };
  const selection = selectSkillRoute(makeInput({ registry }));
  assert.equal(selection.ok, false);
  assert.equal(selection.reason, 'ambiguous_skill_candidates');
});

test('missing registry requirement produces invalid_input', () => {
  const registry = {
    skills: [
      {
        name: 'WhiteStripe',
        toolName: 'tool_white_stripe',
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false
      }
    ]
  };
  const selection = selectSkillRoute(makeInput({ registry }));
  assert.equal(selection.ok, false);
  assert.equal(selection.reason, 'invalid_input');
});

test('skill interface error is not fabricated as observation', async () => {
  const input = makeInput({ task: { id: 'skill-error', dataRegime: 'few-shot' } });
  const result = await runSkillRoute(input, async () => ({ isError: true, error: { message: 'synthetic-failure' } }));
  assert.equal(result.routed, true);
  assert.equal(result.invoked, false);
  assert.equal(result.reason, 'skill_invocation_failed');
  assert.equal(result.observation, null);
  assert.ok(result.diagnostic.includes('synthetic-failure'));
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const compact = tag.split('-').join('');
  const skillToolName = `pcr_probe_skill_${compact}`;
  let calls = 0;
  ctx.tools.register({
    name: skillToolName,
    description: 'pcr runtimeCheck synthetic skill probe',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'object' },
        precheck: { type: 'object' }
      },
      required: ['task', 'precheck']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => {
      calls += 1;
      return {
        probe: true,
        tag,
        taskId: args?.task?.id ?? null,
        dataRegime: args?.task?.dataRegime ?? null
      };
    }
  });
  const probeRegistry = {
    skills: [
      {
        name: 'HarmoINR',
        toolName: skillToolName,
        supportedDataRegimes: ['paired'],
        requiresSubjectMatchedSourceTarget: true,
        requiresSubjectLevelCorrespondence: true,
        requiresTrainingData: true
      },
      {
        name: 'IGUANe',
        toolName: skillToolName,
        supportedDataRegimes: ['unpaired'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: true
      },
      {
        name: 'WhiteStripe',
        toolName: skillToolName,
        supportedDataRegimes: ['few-shot'],
        requiresSubjectMatchedSourceTarget: false,
        requiresSubjectLevelCorrespondence: false,
        requiresTrainingData: false
      }
    ]
  };
  const callRoute = async (routeInput) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(routeInput) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'routing tool result is missing');
    return hit.result;
  };
  const positiveInput = {
    task: { id: `pcr-pos-${tag}`, dataRegime: 'few-shot' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: false,
      fewShotOrLimitedData: true,
      trainingDataAvailable: false
    },
    registry: probeRegistry
  };
  const positive = await callRoute(positiveInput);
  assert.equal(positive.isError, false, positive.error?.message);
  assert.equal(positive.value.routed, true);
  assert.equal(positive.value.invoked, true);
  assert.equal(positive.value.route.skillName, 'WhiteStripe');
  assert.equal(positive.value.observation.type, 'structured-observation');
  assert.equal(positive.value.observation.skillName, 'WhiteStripe');
  assert.equal(positive.value.observation.result.probe, true);
  assert.equal(positive.value.observation.result.tag, tag);
  assert.equal(calls, 1);
  const negativeInput = {
    task: { id: `pcr-neg-${tag}`, dataRegime: 'paired' },
    precheck: {
      passed: true,
      subjectMatchedSourceTargetScansAvailable: false,
      subjectLevelCorrespondenceRequired: true,
      fewShotOrLimitedData: false,
      trainingDataAvailable: true
    },
    registry: probeRegistry
  };
  const negative = await callRoute(negativeInput);
  assert.equal(negative.isError, false, negative.error?.message);
  assert.equal(negative.value.routed, false);
  assert.equal(negative.value.invoked, false);
  assert.equal(negative.value.reason, 'no_eligible_skill');
  assert.equal(calls, 1);
}
