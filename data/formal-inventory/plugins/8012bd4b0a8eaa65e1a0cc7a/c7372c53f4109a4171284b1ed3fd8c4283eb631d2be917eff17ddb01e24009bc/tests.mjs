// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  normalizeConfig,
  tokenize,
  isCandidateSentence,
  scoreRelevance,
  classifySentence,
  buildPatientProfile,
  aggregateAssessments,
  mapWithConcurrency,
  createPipelineOrchestrator,
  apply,
} from './index.mjs';

const PROFILE_INPUT = {
  birthDate: '1940-01-01',
  notes: [
    {
      date: '2020-06-01',
      sentences: [
        'patient is forgetful and confused about memory',
        'routine blood pressure check completed',
      ],
    },
    {
      date: '2010-06-01',
      sentences: [
        'daughter and wife are concerned and worried about patient who changed family',
      ],
    },
  ],
};

test('exports name and inject', () => {
  assert.equal(typeof name, 'string');
  assert.ok(name.length > 0);
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig rejects invalid values', () => {
  assert.throws(() => normalizeConfig({ relevanceThreshold: 2 }), RangeError);
  assert.throws(() => normalizeConfig({ maxConcurrency: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ stageTimeoutMs: -1 }), RangeError);
  assert.throws(() => normalizeConfig({ stageTimeoutMs: 0 }), RangeError);
  assert.throws(() => normalizeConfig({ stageTimeoutMs: 'later' }), TypeError);
  assert.throws(() => normalizeConfig({ maxRetries: -1 }), TypeError);
  assert.throws(() => normalizeConfig({ minSentenceTokens: 10, maxSentenceTokens: 5 }), RangeError);
  assert.throws(() => normalizeConfig('nope'), TypeError);
});

test('normalizeConfig fills defaults', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(cfg.maxConcurrency, 4);
  assert.equal(cfg.relevanceThreshold, 0.5);
  assert.equal(cfg.minSentenceTokens, 3);
  assert.equal(cfg.maxSentenceTokens, 125);
  assert.ok(cfg.stageTimeoutMs >= 1);
});

test('tokenize lowercases and splits', () => {
  assert.deepEqual(tokenize('Memory Loss, 2020!'), ['memory', 'loss', '2020']);
  assert.deepEqual(tokenize('   '), []);
  assert.throws(() => tokenize(42), TypeError);
});

test('isCandidateSentence filters short, numeric, and long sentences', () => {
  assert.equal(isCandidateSentence('patient reports memory loss', undefined), true);
  assert.equal(isCandidateSentence('a b', undefined), false);
  assert.equal(isCandidateSentence('123 456 789', undefined), false);
  const long = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ');
  assert.equal(isCandidateSentence(long, undefined), false);
  assert.throws(() => isCandidateSentence(null, undefined), TypeError);
});

test('scoreRelevance is bounded and monotone in hits', () => {
  const low = scoreRelevance('routine visit today');
  const high = scoreRelevance('patient is forgetful and confused with memory problems');
  assert.ok(low >= 0 && low <= 1);
  assert.ok(high >= 0 && high <= 1);
  assert.ok(high > low);
});

test('classifySentence assigns a category for relevant text', () => {
  const result = classifySentence('daughter noticed patient is forgetful and confused about medications', undefined);
  assert.equal(result.relevant, true);
  assert.ok(result.category !== null);
  assert.ok(Object.prototype.hasOwnProperty.call(result.scores, 'cognitive_impairment'));
});

test('classifySentence marks irrelevant text as not relevant', () => {
  const result = classifySentence('routine blood pressure check completed', undefined);
  assert.equal(result.relevant, false);
  assert.equal(result.category, null);
});

test('buildPatientProfile orders entries chronologically and computes age', () => {
  const profile = buildPatientProfile({
    birthDate: '1940-01-01',
    notes: [
      { date: '2020-01-01', sentences: ['patient is forgetful and confused about memory'] },
      { date: '2015-01-01', sentences: ['family noticed patient is forgetful and confused'] },
    ],
  }, undefined);
  assert.equal(profile.entries.length, 2);
  assert.ok(profile.entries[0].ageYears < profile.entries[1].ageYears);
  assert.equal(profile.entries[0].date, '2015-01-01');
  assert.ok(profile.totalRelevant === 2);
  assert.ok(['cognitive_impairment', 'notice_concern_by_others'].includes(profile.entries[0].category));
});

test('buildPatientProfile rejects malformed input', () => {
  assert.throws(() => buildPatientProfile({ birthDate: 'not-a-date', notes: [] }, undefined), TypeError);
  assert.throws(() => buildPatientProfile({ birthDate: '1940-01-01', notes: 'x' }, undefined), TypeError);
  assert.throws(() => buildPatientProfile({ birthDate: '1940-01-01', notes: [{ date: '2020-01-01', sentences: [1] }] }, undefined), TypeError);
});

test('aggregateAssessments returns insufficient_evidence for empty input', () => {
  const result = aggregateAssessments([], { totalRelevant: 0 }, undefined);
  assert.equal(result.decision, 'insufficient_evidence');
  assert.equal(result.risk, 0);
});

test('aggregateAssessments weights and thresholds', () => {
  const high = aggregateAssessments([
    { role: 'neurologist', risk: 0.9 },
    { role: 'psychiatrist', risk: 0.8 },
  ], { totalRelevant: 4 }, undefined);
  assert.equal(high.decision, 'elevated_risk');
  const low = aggregateAssessments([
    { role: 'neurologist', risk: 0.1 },
    { role: 'psychiatrist', risk: 0.2 },
  ], { totalRelevant: 0 }, undefined);
  assert.equal(low.decision, 'not_elevated');
  assert.throws(() => aggregateAssessments([{ role: 'x', risk: 2 }], {}, undefined), RangeError);
  assert.throws(() => aggregateAssessments([{ role: '', risk: 0.5 }], {}, undefined), TypeError);
});

test('mapWithConcurrency preserves order and respects limit', async () => {
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return n * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10]);
  assert.ok(peak <= 2);
  await assert.rejects(() => mapWithConcurrency([], 0, async () => 1), RangeError);
});

test('orchestrator runs three stages and records them', async () => {
  const orchestrator = createPipelineOrchestrator({ maxConcurrency: 2 });
  const result = await orchestrator.run({
    profileInput: {
      birthDate: '1940-01-01',
      notes: [{ date: '2020-01-01', sentences: ['patient is forgetful and confused about memory'] }],
    },
    specialists: [
      { role: 'neurologist', assess: async () => ({ risk: 0.8 }) },
      { role: 'psychiatrist', assess: async () => ({ risk: 0.6 }) },
    ],
    synthesizer: async ({ assessments }) => ({ count: assessments.length }),
  });
  assert.equal(result.assessments.length, 2);
  assert.equal(result.synthesis.count, 2);
  assert.ok(['elevated_risk', 'not_elevated'].includes(result.final.decision));
  const runs = orchestrator.getRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed');
  assert.deepEqual(runs[0].stages.map((s) => s.stage), ['extract', 'specialists', 'synthesis']);
});

test('orchestrator rejects missing specialists and synthesizer', async () => {
  const orchestrator = createPipelineOrchestrator();
  await assert.rejects(() => orchestrator.run({ profileInput: {}, specialists: [], synthesizer: async () => ({}) }), TypeError);
  await assert.rejects(() => orchestrator.run({ profileInput: {}, specialists: [{ role: 'x', assess: async () => ({ risk: 0.1 }) }] }), TypeError);
});

test('orchestrator retries failing specialist', async () => {
  const orchestrator = createPipelineOrchestrator({ maxRetries: 1 });
  let attempts = 0;
  const result = await orchestrator.run({
    profileInput: { birthDate: '1940-01-01', notes: [] },
    specialists: [{
      role: 'neurologist',
      assess: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient');
        return { risk: 0.5 };
      },
    }],
    synthesizer: async () => ({ ok: true }),
  });
  assert.equal(attempts, 2);
  assert.equal(result.assessments.length, 1);
});

test('orchestrator degrades when a specialist permanently fails', async () => {
  const orchestrator = createPipelineOrchestrator({ maxRetries: 1 });
  let failures = 0;
  const result = await orchestrator.run({
    profileInput: PROFILE_INPUT,
    specialists: [
      { role: 'neurologist', assess: async () => ({ risk: 0.8 }) },
      {
        role: 'psychiatrist',
        assess: async () => {
          failures += 1;
          throw new Error('assessment unavailable');
        },
      },
    ],
    synthesizer: async ({ assessments }) => ({ reviewed: assessments.length }),
  });
  assert.equal(failures, 2);
  assert.equal(result.assessments.length, 1);
  assert.equal(result.assessments[0].role, 'neurologist');
  assert.equal(result.synthesis.reviewed, 1);
  assert.ok(result.final.contributingRoles.includes('neurologist'));
  assert.notEqual(result.final.decision, 'insufficient_evidence');
  const record = orchestrator.getRuns().at(-1);
  assert.equal(record.status, 'degraded');
  const text = JSON.stringify(record).toLowerCase();
  assert.match(text, /degrad|partial|fail|error/);
  assert.ok(text.includes('psychiatrist'));
});

test('orchestrator diagnoses repeated specialist calls beyond maxRepeatedCalls', async () => {
  const orchestrator = createPipelineOrchestrator({ maxRepeatedCalls: 2 });
  let executed = 0;
  await assert.rejects(
    () => orchestrator.run({
      profileInput: PROFILE_INPUT,
      specialists: Array.from({ length: 3 }, () => ({
        role: 'neurologist',
        assess: async () => {
          executed += 1;
          return { risk: 0.5 };
        },
      })),
      synthesizer: async () => ({ reviewed: 0 }),
    }),
    RangeError,
  );
  assert.equal(executed, 0, 'the repeated-call defect must be diagnosed before execution');
  const record = orchestrator.getRuns().at(-1);
  assert.equal(record.status, 'failed');
  const text = JSON.stringify(record).toLowerCase();
  assert.match(text, /repeat|duplicate/);
  assert.ok(text.includes('neurologist'));
});

test('orchestrator records stage timeouts instead of leaving the run running', async () => {
  const orchestrator = createPipelineOrchestrator({ stageTimeoutMs: 80, maxRetries: 0 });
  await assert.rejects(() => orchestrator.run({
    profileInput: PROFILE_INPUT,
    specialists: [{ role: 'neurologist', assess: () => new Promise(() => {}) }],
    synthesizer: async () => ({ reviewed: 0 }),
  }));
  const record = orchestrator.getRuns().at(-1);
  assert.notEqual(record.status, 'running');
  assert.match(JSON.stringify(record).toLowerCase(), /timeout|timed out/);
});

test('orchestrator records synthesis failures as failed', async () => {
  const orchestrator = createPipelineOrchestrator({ maxRetries: 1 });
  await assert.rejects(() => orchestrator.run({
    profileInput: PROFILE_INPUT,
    specialists: [{ role: 'neurologist', assess: async () => ({ risk: 0.3 }) }],
    synthesizer: async () => {
      throw new Error('synthesis boom');
    },
  }), /synthesis boom/);
  const record = orchestrator.getRuns().at(-1);
  assert.match(String(record.status).toLowerCase(), /fail|error/);
  assert.match(JSON.stringify(record).toLowerCase(), /synthesis/);
});

test('apply registers prefixed service and prompt section', () => {
  const provided = {};
  const sections = [];
  const ctx = {
    provide: (key, value) => { provided[key] = value; },
    systemPrompt: { section: (s) => sections.push(s) },
  };
  const orchestrator = apply(ctx, { maxConcurrency: 1 });
  assert.ok(provided.careAdPipelineOrchestrator);
  assert.equal(provided.careAdPipelineOrchestrator, orchestrator);
  assert.equal(sections.length, 1);
  assert.ok(sections[0].name.startsWith('careAdPipeline'));
  assert.equal(typeof sections[0].text, 'string');
  assert.match(sections[0].text, /stage 1/i);
  assert.match(sections[0].text, /stage 2/i);
  assert.match(sections[0].text, /stage 3/i);
});

test('apply reuses an already registered orchestrator instead of double-providing', () => {
  const provided = {};
  let sections = 0;
  const ctx = {
    provide: (key, value) => {
      if (key in provided) throw new Error(`service "${key}" has been registered`);
      provided[key] = value;
    },
    systemPrompt: { section: () => { sections += 1; } },
    reflect: { get: (key) => provided[key] },
  };
  const first = apply(ctx, { maxConcurrency: 1 });
  const second = apply(ctx, { maxConcurrency: 2 });
  assert.equal(second, first);
  assert.equal(sections, 1);
  assert.equal(provided.careAdPipelineOrchestrator, first);
});

// ---------------------------------------------------------------------------
// Native runtime contract: runs against the live host context, which already
// has this plugin applied. It must not re-apply the plugin (that would raise a
// duplicate service error) and must observe real service behavior.
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'ctx must be provided');
  assert.equal(typeof ctx.reflect?.get, 'function', 'the live ctx must expose reflect.get');

  const orchestrator = ctx.reflect.get('careAdPipelineOrchestrator');
  assert.ok(orchestrator, 'the live ctx must expose the careAdPipelineOrchestrator service');
  assert.equal(typeof orchestrator.run, 'function', 'the service must expose run()');
  assert.equal(typeof orchestrator.getRuns, 'function', 'the service must expose getRuns()');
  assert.ok(orchestrator.config, 'the service must expose its effective config');

  const result = await orchestrator.run({
    profileInput: {
      birthDate: '1940-01-01',
      notes: [
        { date: '2018-06-01', sentences: ['daughter noticed patient is forgetful and confused about memory'] },
        { date: '2021-06-01', sentences: ['patient needs help with finances and medications'] },
      ],
    },
    specialists: [
      { role: 'neurologist', assess: async ({ profile }) => ({ risk: profile.totalRelevant > 0 ? 0.8 : 0.1 }) },
      { role: 'psychiatrist', assess: async () => ({ risk: 0.6 }) },
    ],
    synthesizer: async ({ assessments }) => ({ reviewed: assessments.length }),
  });

  assert.ok(result.profile.totalRelevant >= 1, 'extract stage must find relevant evidence');
  assert.equal(result.profile.entries[0].date, '2018-06-01', 'profile entries must be chronological');
  assert.equal(result.assessments.length, 2, 'both specialists must run');
  assert.equal(result.synthesis.reviewed, 2, 'synthesis must see all assessments');
  assert.ok(['elevated_risk', 'not_elevated'].includes(result.final.decision), 'final decision must be produced');

  const runs = orchestrator.getRuns();
  assert.equal(runs.length, 1, 'run must be recorded');
  assert.equal(runs[0].status, 'completed', 'run must complete');
  assert.deepEqual(runs[0].stages.map((s) => s.stage), ['extract', 'specialists', 'synthesis']);

  // A transient specialist failure must be retried with the same input.
  let attempts = 0;
  const retried = await orchestrator.run({
    profileInput: PROFILE_INPUT,
    specialists: [{
      role: 'neurologist',
      assess: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient failure');
        return { risk: 0.6 };
      },
    }],
    synthesizer: async ({ assessments }) => ({ reviewed: assessments.length }),
  });
  assert.equal(attempts, 2, 'a transient failure must be retried');
  assert.equal(retried.assessments.length, 1, 'retry must yield an assessment');

  // A permanent specialist failure must degrade rather than abort.
  const degraded = await orchestrator.run({
    profileInput: PROFILE_INPUT,
    specialists: [
      { role: 'neurologist', assess: async () => ({ risk: 0.8 }) },
      {
        role: 'psychiatrist',
        assess: async () => {
          throw new Error('assessment unavailable');
        },
      },
    ],
    synthesizer: async ({ assessments }) => ({ reviewed: assessments.length }),
  });
  assert.equal(degraded.assessments.length, 1, 'surviving assessments must be kept');
  assert.ok(degraded.final.contributingRoles.includes('neurologist'), 'the survivor must contribute');
  const degradedText = JSON.stringify(orchestrator.getRuns().at(-1)).toLowerCase();
  assert.match(degradedText, /degrad|partial|fail|error/);
  assert.ok(degradedText.includes('psychiatrist'));

  // Repeated roles beyond the configured budget must be diagnosed.
  const repeated = Array.from({ length: orchestrator.config.maxRepeatedCalls + 1 }, () => ({
    role: 'neurologist',
    assess: async () => ({ risk: 0.5 }),
  }));
  try {
    await orchestrator.run({
      profileInput: PROFILE_INPUT,
      specialists: repeated,
      synthesizer: async () => ({ reviewed: 0 }),
    });
  } catch {
    // rejection is acceptable; the observable diagnosis is what matters
  }
  const repeatedText = JSON.stringify(orchestrator.getRuns().at(-1)).toLowerCase();
  assert.match(repeatedText, /repeat|duplicate/, 'repeated calls must be diagnosed');
  assert.ok(repeatedText.includes('neurologist'), 'the diagnosis must name the role');

  // Empty specialist boundary: rejected before any pipeline stage runs.
  let rejected = false;
  try {
    await orchestrator.run({ profileInput: {}, specialists: [], synthesizer: async () => ({}) });
  } catch (error) {
    rejected = error instanceof TypeError;
  }
  assert.equal(rejected, true, 'empty specialists must be rejected');

  // A timed-out specialist must settle and be recorded, never left running.
  const originalTimeout = orchestrator.config.stageTimeoutMs;
  orchestrator.config.stageTimeoutMs = 80;
  try {
    try {
      await orchestrator.run({
        profileInput: PROFILE_INPUT,
        specialists: [{ role: 'neurologist', assess: () => new Promise(() => {}) }],
        synthesizer: async () => ({ reviewed: 0 }),
      });
    } catch {
      // rejection is acceptable; the record must settle
    }
    const timeoutRecord = orchestrator.getRuns().at(-1);
    assert.notEqual(String(timeoutRecord.status).toLowerCase(), 'running', 'a timed-out run must not stay running');
    assert.match(JSON.stringify(timeoutRecord).toLowerCase(), /timeout|timed out/);
  } finally {
    orchestrator.config.stageTimeoutMs = originalTimeout;
  }
}