// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  createExperience,
  summarizeExperience,
  createSkill,
  createSkillLibrary,
  assessCondition,
  assessSkill,
  renderStateText,
} from './index.mjs';

const SERVICE_NAME = 'drugharnessContextMemoryService';
const SECTION_NAME = 'drugharnessContextMemory:experience';
const CONTEXT_NAME = 'drugharnessContextMemory:state';

function fakeHost() {
  const sections = [];
  const contexts = [];
  const provided = new Map();
  const ctx = {
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    provide: (key, value) => provided.set(key, value),
  };
  return { ctx, sections, contexts, provided };
}

function occurrences(text, needle) {
  if (typeof text !== 'string' || typeof needle !== 'string' || needle === '') return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

function makeMarker(tag) {
  return `${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

test('plugin declares name and systemPrompt injection', () => {
  assert.equal(name, 'drugharness-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('createExperience keeps trace kinds separate and rejects bad kinds', () => {
  const exp = createExperience({
    objective: 'raise QED',
    constraints: ['keep scaffold'],
    publicInputs: { smiles: 'CCO' },
    trace: [
      { kind: 'observation', action: 'run rdkit', content: { qed: 0.5 } },
      { kind: 'interpretation', action: 'judge', content: 'promising' },
      { kind: 'evaluation', action: 'score', content: { gain: 0.1 } },
    ],
    deliverable: { smiles: 'CCCO' },
    feedback: { success: true },
  });
  assert.equal(exp.trace.length, 3);
  assert.deepEqual(exp.trace.map((t) => t.kind), ['observation', 'interpretation', 'evaluation']);
  assert.throws(() => createExperience({ objective: 'x', trace: [{ kind: 'guess', action: 'a' }] }), /kind/);
  assert.throws(() => createExperience({ objective: '' }), /objective/);
});

test('summarizeExperience counts evidence kinds', () => {
  const exp = createExperience({
    objective: 'o',
    trace: [
      { kind: 'observation', action: 'a' },
      { kind: 'observation', action: 'b' },
      { kind: 'evaluation', action: 'c' },
    ],
  });
  const s = summarizeExperience(exp);
  assert.equal(s.steps, 3);
  assert.deepEqual(s.counts, { observation: 2, interpretation: 0, evaluation: 1 });
  assert.equal(s.hasDeliverable, false);
});

test('createSkill validates conditions and ops', () => {
  const skill = createSkill({
    name: 'diversity-first',
    description: 'expand structural sources',
    body: 'when properties met but diversity low, expand sources',
    conditions: [{ key: 'diversity', op: 'lt', value: 0.3 }],
    recommendedAction: 'expand structural sources',
    limits: ['only when properties already met'],
    resources: ['ref:paper-3.2'],
  });
  assert.equal(skill.conditions[0].op, 'lt');
  assert.throws(() => createSkill({ name: 'x', description: 'y', body: 'z', conditions: [{ key: 'k', op: 'bogus' }] }), /op/);
  assert.throws(() => createSkill({ name: 'x', description: 'y', body: '' }), /body/);
});

test('skill library versions are immutable and ordered', () => {
  const lib = createSkillLibrary();
  const v1 = lib.publish({ name: 's', description: 'd1', body: 'b1' });
  const v2 = lib.publish({ name: 's', description: 'd2', body: 'b2' });
  assert.notEqual(v1, v2);
  assert.equal(lib.latest('s'), v2);
  assert.deepEqual(lib.listVersions('s'), [v1, v2]);
  assert.equal(lib.get(v1).skill.body, 'b1');
  assert.equal(lib.get(v2).skill.body, 'b2');
  assert.throws(() => lib.get('missing@1'), /unknown skill version/);
});

test('assessCondition returns supported, contradicted, unknown', () => {
  assert.equal(assessCondition({ key: 'qed', op: 'gt', value: 0.5 }, { qed: 0.7 }), 'supported');
  assert.equal(assessCondition({ key: 'qed', op: 'gt', value: 0.5 }, { qed: 0.2 }), 'contradicted');
  assert.equal(assessCondition({ key: 'qed', op: 'gt', value: 0.5 }, {}), 'unknown');
  assert.equal(assessCondition({ key: 'qed', op: 'gt', value: 0.5 }, { qed: null }), 'unknown');
  assert.equal(assessCondition({ key: 'tags', op: 'includes', value: 'x' }, { tags: ['x', 'y'] }), 'supported');
  assert.equal(assessCondition({ key: 'tags', op: 'includes', value: 'z' }, { tags: ['x'] }), 'contradicted');
  assert.equal(assessCondition({ key: 'k', op: 'exists' }, { k: 0 }), 'supported');
  assert.throws(() => assessCondition({ key: 'k', op: 'nope' }, {}), /unsupported/);
});

test('assessSkill aggregates conditions and gates recommendation', () => {
  const skill = createSkill({
    name: 's',
    description: 'd',
    body: 'b',
    conditions: [
      { key: 'propsMet', op: 'eq', value: true },
      { key: 'diversity', op: 'lt', value: 0.3 },
    ],
    recommendedAction: 'expand sources',
  });
  const supported = assessSkill(skill, { propsMet: true, diversity: 0.1 });
  assert.equal(supported.overall, 'supported');
  assert.equal(supported.recommendedAction, 'expand sources');
  const contradicted = assessSkill(skill, { propsMet: true, diversity: 0.9 });
  assert.equal(contradicted.overall, 'contradicted');
  assert.equal(contradicted.recommendedAction, null);
  const unknown = assessSkill(skill, { propsMet: true });
  assert.equal(unknown.overall, 'unknown');
  assert.equal(unknown.needsMoreInformation, true);
});

test('renderStateText reflects bound version and assessment without echoing frozen ids in the library listing', () => {
  const text = renderStateText({
    experiences: [{ id: 'e1', objective: 'o', steps: 2, counts: { observation: 1, interpretation: 1, evaluation: 0 }, hasDeliverable: true, hasFeedback: false }],
    skillVersions: [{ versionId: 's@1', name: 's', description: 'd' }],
    boundSkillVersionId: 's@1',
    boundSkill: { name: 's', body: 'b', recommendedAction: 'act', limits: ['l'], resources: ['r'] },
    assessment: { overall: 'supported', conditions: [{ label: 'c', assessment: 'supported' }], recommendedAction: 'act' },
  });
  assert.match(text, /Experiences recorded: 1/);
  assert.match(text, /Bound skill version \(frozen for this task\): s@1/);
  assert.match(text, /recommendation applies: act/);
  assert.equal(occurrences(text, 's@1'), 1, 'the bound id appears once, not also in the historical listing');
});

test('apply registers one prefixed section and one dynamic context', () => {
  const { ctx, sections, contexts, provided } = fakeHost();
  const service = apply(ctx, {});
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SECTION_NAME);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, CONTEXT_NAME);
  assert.equal(typeof contexts[0].text, 'function');
  assert.ok(provided.has(SERVICE_NAME));
  const before = contexts[0].text();
  service.recordExperience({ objective: 'new task', trace: [{ kind: 'observation', action: 'a' }] });
  const after = contexts[0].text();
  assert.notEqual(before, after);
  assert.match(after, /new task/);
});

test('apply rejects missing systemPrompt', () => {
  assert.throws(() => apply({}, {}), /systemPrompt/);
});

test('service summarize and visible-state updates stay consistent', () => {
  const { ctx, provided } = fakeHost();
  apply(ctx, {});
  const service = provided.get(SERVICE_NAME);
  assert.ok(service);
  const id = service.recordExperience({
    objective: 'summarize me',
    trace: [
      { kind: 'observation', action: 'a' },
      { kind: 'interpretation', action: 'b' },
    ],
  });
  assert.deepEqual(service.summarize(id), {
    id,
    objective: 'summarize me',
    steps: 2,
    counts: { observation: 1, interpretation: 1, evaluation: 0 },
    hasDeliverable: false,
    hasFeedback: false,
    skillVersionId: null,
  });
  assert.throws(() => service.summarize('missing'), /unknown experience/);

  service.updateVisibleState({ diversity: 0.9, propsMet: true });
  assert.deepEqual(service.visibleState(), { diversity: 0.9, propsMet: true });
  service.updateVisibleState({ diversity: undefined });
  assert.deepEqual(service.visibleState(), { propsMet: true }, 'an explicit undefined removes the visible value');
  assert.throws(() => service.updateVisibleState(null), /visible state/);
});

// Host-level self-check: runs inside an already-loaded real DSH profile.
// The live instance is authoritative; never call apply() again on the host ctx,
// because that would register the service, section, and context a second time.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtime ctx required');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'systemPrompt.assemble required');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get required');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service.recordExperience === 'function',
    `the loaded entry must expose the live service ${SERVICE_NAME}`,
  );
  assert.equal(typeof service.summarize, 'function', 'the service summarizes one recorded experience');
  assert.equal(typeof service.bindSkillVersion, 'function', 'the service binds one frozen skill version');

  const assembleMemory = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    const sections = assembly.sections.filter((section) => section.name === SECTION_NAME);
    const contexts = assembly.contexts.filter((context) => context.name === CONTEXT_NAME);
    return {
      sectionCount: sections.length,
      contextCount: contexts.length,
      sectionText: sections.map((section) => section.text).join('\n'),
      contextText: contexts.map((context) => context.text).join('\n'),
    };
  };

  const initial = await assembleMemory();
  assert.equal(initial.sectionCount, 1, 'exactly one prefixed experience section is registered');
  assert.equal(initial.contextCount, 1, 'exactly one prefixed dynamic state context is registered');
  assert.match(initial.sectionText, /observation/);
  assert.match(initial.sectionText, /interpretation/);
  assert.match(initial.sectionText, /evaluation/);
  assert.match(initial.contextText, /Experiences recorded:/);

  const tag = makeMarker('runtime');
  const objective = `runtime-check objective ${tag}`;
  const expId = service.recordExperience({
    objective,
    constraints: ['keep scaffold'],
    publicInputs: { smiles: 'CCO' },
    trace: [
      { kind: 'observation', action: 'compute', content: { qed: 0.42 } },
      { kind: 'observation', action: 'dock', content: { score: -7.1 } },
      { kind: 'interpretation', action: 'judge', content: 'promising' },
      { kind: 'evaluation', action: 'score deliverable', content: { gain: 0.1 } },
    ],
    deliverable: { smiles: 'CCCO' },
    feedback: { success: true },
  });
  const stored = service.getExperience(expId);
  assert.equal(stored.objective, objective);
  assert.deepEqual(stored.trace.map((entry) => entry.kind), ['observation', 'observation', 'interpretation', 'evaluation']);
  const summary = service.summarize(expId);
  assert.equal(summary.steps, 4);
  assert.deepEqual(summary.counts, { observation: 2, interpretation: 1, evaluation: 1 });
  assert.equal(summary.hasDeliverable, true);
  assert.equal(summary.hasFeedback, true);

  const skillName = makeMarker('skill');
  const bodyV1 = makeMarker('BODY-V1');
  const bodyV2 = makeMarker('BODY-V2');
  const actionV1 = makeMarker('ACTION-V1');
  const actionV2 = makeMarker('ACTION-V2');
  const v1 = service.publishSkill({
    name: skillName,
    description: `${skillName}-desc-v1`,
    body: bodyV1,
    conditions: [{ key: 'diversity', op: 'lt', value: 0.3 }],
    recommendedAction: actionV1,
    limits: ['only when properties are already met'],
    resources: ['ref:runtime-v1'],
  });
  const v2 = service.publishSkill({
    name: skillName,
    description: `${skillName}-desc-v2`,
    body: bodyV2,
    conditions: [{ key: 'diversity', op: 'gte', value: 0.5 }],
    recommendedAction: actionV2,
    limits: ['only for broad exploration'],
    resources: ['ref:runtime-v2'],
  });
  assert.notEqual(v1, v2, 'each publication creates a distinct immutable version id');
  assert.deepEqual(service.listSkillVersions(skillName), [v1, v2], 'both revisions stay ordered and addressable');
  assert.equal(service.getSkillVersion(v1).skill.body, bodyV1);
  assert.equal(service.getSkillVersion(v2).skill.body, bodyV2);

  service.bindSkillVersion(v1);
  assert.equal(service.boundSkillVersion(), v1);
  service.updateVisibleState({ diversity: 0.1 });
  const supported = service.assessBoundSkill();
  assert.equal(supported.overall, 'supported');
  assert.equal(supported.recommendedAction, actionV1);
  assert.equal(supported.needsMoreInformation, false);

  const supportedPrompt = await assembleMemory();
  assert.notEqual(supportedPrompt.contextText, initial.contextText, 'the dynamic context re-renders after state changes');
  assert.equal(occurrences(supportedPrompt.contextText, objective), 1, 'the recorded objective appears once');
  assert.equal(
    occurrences(supportedPrompt.contextText, 'steps=4, obs=2, interp=1, eval=1, deliverable=true, feedback=true'),
    1,
    'the assembled context reports the actual evidence counts',
  );
  assert.equal(occurrences(supportedPrompt.contextText, v1), 1, 'the bound version id appears once');
  assert.ok(supportedPrompt.contextText.includes(bodyV1), 'the bound body is model-visible');
  assert.ok(!supportedPrompt.contextText.includes(bodyV2), 'an unbound revision body does not leak');
  assert.equal(occurrences(supportedPrompt.contextText, `recommendation applies: ${actionV1}`), 1);

  service.updateVisibleState({ diversity: 0.9 });
  const contradicted = service.assessBoundSkill();
  assert.equal(contradicted.overall, 'contradicted');
  assert.equal(contradicted.recommendedAction, null);
  const contradictedPrompt = await assembleMemory();
  assert.equal(occurrences(contradictedPrompt.contextText, 'Condition assessment: contradicted'), 1);
  assert.ok(contradictedPrompt.contextText.includes('recommendation does not apply'));
  assert.equal(occurrences(contradictedPrompt.contextText, `recommendation applies: ${actionV1}`), 0);

  service.updateVisibleState({ diversity: undefined });
  const unknown = service.assessBoundSkill();
  assert.equal(unknown.overall, 'unknown', 'a cleared visible value yields unknown, not a stale contradicted result');
  assert.equal(unknown.needsMoreInformation, true);
  const unknownPrompt = await assembleMemory();
  assert.equal(occurrences(unknownPrompt.contextText, 'Condition assessment: unknown'), 1);
  assert.ok(unknownPrompt.contextText.includes('critical condition unknown'));

  service.bindSkillVersion(v2);
  service.updateVisibleState({ diversity: 0.1 });
  const v2Assessment = service.assessBoundSkill();
  assert.equal(v2Assessment.overall, 'contradicted', 'the rebound version is evaluated with its own conditions');
  const v2Prompt = await assembleMemory();
  assert.ok(v2Prompt.contextText.includes(bodyV2), 'the rebound body is rendered');
  assert.equal(occurrences(v2Prompt.contextText, v1), 0, 'the old version is no longer the frozen block');

  assert.throws(() => service.recordExperience({ objective: '' }), /objective/);
  assert.throws(() => service.recordExperience({ objective: 'bad trace', trace: [{ kind: 'guess', action: 'a' }] }), /kind/);
  assert.throws(() => service.publishSkill({ name: 'bad', description: 'd', body: 'b', conditions: [{ key: 'k', op: 'bogus' }] }), /op/);
  assert.throws(() => service.updateVisibleState(null), /visible state/);
  assert.throws(() => service.bindSkillVersion('missing@999'), /unknown skill version/);
  assert.equal(service.boundSkillVersion(), v2, 'a rejected bind leaves the previous frozen version intact');

  const snapshot = service.snapshot();
  assert.equal(snapshot.boundSkillVersionId, v2);
  assert.equal(snapshot.assessment.overall, 'contradicted');
  assert.ok(snapshot.experiences.some((experience) => experience.id === expId && experience.objective === objective));
}