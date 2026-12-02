// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeConfig,
  similarity,
  memoryStrength,
  categoryUtility,
  scoreSkill,
  retrieveSkills,
  gateTrajectory,
  bufferPriority,
  analyzeTrajectory,
  qualityGate,
  noveltyGate,
  mutateSkill,
  learningRate,
  contribution,
  updateUtility,
  updateCategoryBaseline,
  govern,
  detectLoop,
  pinFindings,
  trimHistory,
  renderSkillBlock,
  renderContextBlock,
} from './index.mjs';

const baseSkill = (over = {}) => ({
  id: 's1',
  key: 'sepsis workup',
  content: 'When lactate is elevated, order blood cultures before antibiotics.',
  branch: 'general',
  utility: 0.5,
  categoryUtility: {},
  usageCount: 0,
  adoptionCount: 0,
  status: 'active',
  lastReinforcedWindow: 0,
  ...over,
});

test('exports name and inject', () => {
  assert.equal(name, 'skemex-skill-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('normalizeConfig clamps and defaults', () => {
  const cfg = normalizeConfig({ topK: 0, windowSize: -3, capacity: { general: 0 } });
  assert.equal(cfg.topK, 1);
  assert.equal(cfg.windowSize, 1);
  assert.equal(cfg.capacity.general, 1);
  assert.equal(cfg.lambdaSim, 0.4);
});

test('similarity is bounded and symmetric', () => {
  assert.equal(similarity('', 'abc'), 0);
  assert.equal(similarity('abc', 'abc'), 1);
  const a = similarity('sepsis lactate', 'lactate cultures');
  const b = similarity('lactate cultures', 'sepsis lactate');
  assert.ok(Math.abs(a - b) < 1e-12);
  assert.ok(a > 0 && a < 1);
});

test('memoryStrength decays with age', () => {
  const fresh = memoryStrength({ lastReinforcedWindow: 10 }, 10, 10);
  const old = memoryStrength({ lastReinforcedWindow: 0 }, 10, 10);
  assert.equal(fresh, 1);
  assert.ok(old < fresh);
  assert.ok(old > 0);
});

test('categoryUtility uses category table only for general branch', () => {
  const skill = baseSkill({ categoryUtility: { dd: { utility: 0.9, samples: 5 } } });
  assert.equal(categoryUtility(skill, 'dd', {}), 0.9);
  assert.equal(categoryUtility(skill, 'tp', {}), 0.5);
  const taskSkill = baseSkill({ branch: 'task_level', utility: 0.7, categoryUtility: { dd: { utility: 0.1, samples: 9 } } });
  assert.equal(categoryUtility(taskSkill, 'dd', {}), 0.7);
});

test('scoreSkill combines channels and mature bonus', () => {
  const skill = baseSkill({ status: 'mature' });
  const scored = scoreSkill(skill, 'sepsis workup', 'dd', 0, {});
  assert.ok(scored.score > 0);
  const plain = scoreSkill(baseSkill(), 'sepsis workup', 'dd', 0, {});
  assert.ok(scored.score > plain.score);
});

test('retrieveSkills respects topK and branch balance', () => {
  const skills = [
    baseSkill({ id: 'g1', key: 'sepsis workup', content: 'sepsis workup lactate cultures' }),
    baseSkill({ id: 'g2', key: 'sepsis workup', content: 'sepsis workup lactate cultures' }),
    baseSkill({ id: 't1', branch: 'task_level', key: 'sepsis workup', content: 'sepsis workup lactate cultures' }),
    baseSkill({ id: 'a1', branch: 'action_level', key: 'sepsis workup', content: 'sepsis workup lactate cultures' }),
  ];
  const picked = retrieveSkills(skills, 'sepsis workup', 'dd', 0, { topK: 3 });
  assert.equal(picked.length, 3);
  const branches = new Set(picked.map((item) => item.skill.branch));
  assert.equal(branches.size, 3);
});

test('retrieveSkills filters below minSimilarity', () => {
  const skills = [baseSkill({ key: 'unrelated', content: 'unrelated content' })];
  assert.equal(retrieveSkills(skills, 'sepsis workup', 'dd', 0, {}).length, 0);
});

test('gateTrajectory rejects trivial and repetitive traces', () => {
  assert.equal(gateTrajectory({ reward: 1, steps: [{ tool: 'a', input: {} }] }, {}).keep, false);
  const loop = { reward: 0, steps: [
    { tool: 'a', input: { q: 1 } },
    { tool: 'a', input: { q: 1 } },
    { tool: 'a', input: { q: 1 } },
  ] };
  assert.equal(gateTrajectory(loop, {}).reason, 'mechanical-repetition');
  assert.equal(gateTrajectory({ infrastructureError: true }, {}).keep, false);
  assert.equal(gateTrajectory({ reward: 0, steps: [{ tool: 'a', input: {} }, { tool: 'b', input: {} }] }, {}).keep, true);
});

test('bufferPriority penalises over-represented categories', () => {
  const traj = { steps: [{}, {}, {}], injectedSkills: ['x'], category: 'dd' };
  const low = bufferPriority(traj, { dd: 0 }, {});
  const high = bufferPriority(traj, { dd: 10 }, {});
  assert.ok(low > high);
});

test('analyzeTrajectory maps adoption to intent', () => {
  const analysis = analyzeTrajectory({
    injectedSkills: ['s1'],
    adoption: { s1: 'ADOPTED_POSITIVE' },
    candidateSkill: { key: 'k', content: 'c', branch: 'general' },
  });
  assert.equal(analysis.intent, 'CREATE');
  assert.equal(analysis.branch, 'general');
  const none = analyzeTrajectory({ injectedSkills: [], adoption: {} });
  assert.equal(none.intent, 'NONE');
  const bootstrap = analyzeTrajectory({
    injectedSkills: [],
    adoption: {},
    candidateSkill: { key: 'k', content: 'c', branch: 'task_level' },
  });
  assert.equal(bootstrap.intent, 'CREATE', 'candidate skill must CREATE without prior adoption (empty-library bootstrap)');
  assert.equal(bootstrap.branch, 'task_level');
  const patch = analyzeTrajectory({
    injectedSkills: ['s1'],
    adoption: { s1: 'ADOPTED_NEGATIVE' },
    patchTargetId: 's1',
    patchContent: 'add step',
  });
  assert.equal(patch.intent, 'PATCH');
  assert.throws(() => analyzeTrajectory(null), TypeError);
});

test('qualityGate rejects vague drafts', () => {
  assert.equal(qualityGate({ key: '', content: 'x', branch: 'general' }).pass, false);
  assert.equal(qualityGate({ key: 'k', content: 'short', branch: 'general' }).pass, false);
  assert.equal(qualityGate({ key: 'k', content: 'a sufficiently long actionable step', branch: 'general' }).pass, true);
});

test('noveltyGate redirects overlapping drafts to patch', () => {
  const existing = [baseSkill({ id: 'e1' })];
  const draft = { key: 'sepsis workup', content: 'When lactate is elevated, order blood cultures before antibiotics.', branch: 'general' };
  const result = noveltyGate(draft, existing, {});
  assert.equal(result.pass, false);
  assert.equal(result.patchTargetId, 'e1');
});

test('mutateSkill handles NONE and PATCH', () => {
  assert.equal(mutateSkill({ intent: 'NONE' }, {}).action, 'NONE');
  const patched = mutateSkill({ intent: 'PATCH', patchTargetId: 'e1' }, { patchContent: 'add step' });
  assert.equal(patched.action, 'PATCH');
  assert.equal(patched.patchTargetId, 'e1');
  assert.throws(() => mutateSkill({ intent: 'BAD' }, {}), TypeError);
});

test('learningRate warms up then decays', () => {
  const start = learningRate(0, {});
  const peak = learningRate(5, {});
  const late = learningRate(25, {});
  assert.ok(start < peak);
  assert.ok(late < peak);
  assert.ok(late >= 0.05);
});

test('contribution signs follow adoption status', () => {
  assert.equal(contribution('IGNORED', 0.5, 0.5, {}), 0);
  assert.ok(contribution('ADOPTED_POSITIVE', 0.5, 0.5, {}) > 0);
  assert.ok(contribution('ADOPTED_NEGATIVE', 0.5, 0.5, {}) < 0);
  assert.throws(() => contribution('BAD', 0, 0, {}), TypeError);
});

test('updateUtility clips to [0,1]', () => {
  const up = updateUtility(baseSkill({ utility: 0.95 }), [{ status: 'ADOPTED_POSITIVE', advantage: 1 }], {});
  assert.ok(up.utility <= 1);
  const down = updateUtility(baseSkill({ utility: 0.05 }), [{ status: 'ADOPTED_NEGATIVE', advantage: -1 }], {});
  assert.ok(down.utility >= 0);
  const empty = updateUtility(baseSkill(), [], {});
  assert.equal(empty.delta, 0);
});

test('updateCategoryBaseline moves toward reward', () => {
  const up = updateCategoryBaseline(0.5, 1, 0, {});
  assert.ok(up.baseline > 0.5);
  assert.equal(up.samples, 1);
  const down = updateCategoryBaseline(0.5, 0, 0, {});
  assert.ok(down.baseline < 0.5);
});

test('govern merges, deprecates, matures and caps', () => {
  const skills = [
    baseSkill({ id: 'a', utility: 0.9, usageCount: 20 }),
    baseSkill({ id: 'b', utility: 0.1 }),
    baseSkill({ id: 'c', utility: 0.6, key: 'other', content: 'other content here' }),
  ];
  const out = govern(skills, 1, { capacity: { general: 1, task_level: 1, action_level: 1 } });
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'mature');
});

test('detectLoop finds repeated signatures', () => {
  const steps = [
    { tool: 'a', input: { q: 1 } },
    { tool: 'a', input: { q: 1 } },
    { tool: 'a', input: { q: 1 } },
  ];
  assert.deepEqual(detectLoop(steps, {}), { tool: 'a', input: { q: 1 } });
  assert.equal(detectLoop([{ tool: 'a', input: {} }], {}), null);
});

test('pinFindings and trimHistory behave', () => {
  const steps = Array.from({ length: 6 }, (_, i) => ({ tool: 't', observation: `obs-${i}` }));
  assert.equal(pinFindings(steps, {}).length, 5);
  const long = Array.from({ length: 10 }, (_, i) => ({ tool: 't', observation: 'x'.repeat(1000) }));
  const trimmed = trimHistory(long, { historyBudgetChars: 100 });
  assert.equal(trimmed.trimmed, true);
  assert.equal(trimmed.steps.length, 10);
});

test('pinned findings keep the confirmed observation prefix in context', () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ tool: `t-${i}`, observation: `confirmed-${i}-${'x'.repeat(1500)}` }));
  const pinned = pinFindings(steps, {});
  assert.equal(pinned.length, 5);
  const block = renderContextBlock({ pinned, trimmed: false }, {});
  assert.ok(block.includes('Pinned Confirmed Findings'));
  assert.ok(block.includes(`confirmed-0-${'x'.repeat(191)}`), 'pinned confirmed finding must keep its observation prefix');
  assert.ok(block.length < 2000, 'pinned findings must stay bounded');
});

test('renderSkillBlock and renderContextBlock produce text', () => {
  const block = renderSkillBlock([{ skill: baseSkill() }], {});
  assert.ok(block.includes('skemexSkillMemory'));
  assert.ok(block.includes('s1'));
  const ctxBlock = renderContextBlock({ category: 'dd', retrieved: [{ skill: baseSkill() }], pinned: ['lactate 4'], trimmed: true }, {});
  assert.ok(ctxBlock.includes('Task category: dd'));
  assert.ok(ctxBlock.includes('Pinned Confirmed Findings'));
  assert.ok(ctxBlock.includes('Context trim notice'));
});

test('apply registers service and context on a fake ctx', () => {
  const provided = {};
  const contexts = [];
  const fakeCtx = {
    provide(key, value) { provided[key] = value; },
    systemPrompt: { context(entry) { contexts.push(entry); } },
  };
  const service = apply(fakeCtx, { windowSize: 2 });
  assert.ok(provided.skemexSkillMemoryService);
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'skemexSkillMemory-context');
  const ids = service.beginEpisode('sess-1', 'sepsis workup', 'dd');
  assert.deepEqual(ids, []);
  service.recordStep('sess-1', { tool: 'a', input: {}, observation: 'lactate 4' });
  const text = contexts[0].text({ agent: { id: 'sess-1' }, scope: { id: 'sess-1' } });
  assert.ok(text.includes('Task category: dd'));
  assert.ok(contexts[0].text({ session: { id: 'sess-1' } }).includes('Task category: dd'), 'session fallback must keep working');
  assert.equal(contexts[0].text({}), '');
  assert.equal(contexts[0].text({ agent: { id: 'other' } }), '', 'identity must be taken from the assembling agent');
});

test('apply closes window and creates skill from informative trajectory', () => {
  const fakeCtx = { provide() {}, systemPrompt: { context() {} } };
  const service = apply(fakeCtx, { windowSize: 1, bufferCapacity: 5 });
  service.beginEpisode('s1', 'sepsis workup', 'dd');
  service.recordStep('s1', { tool: 'a', input: { q: 1 }, observation: 'lactate 4' });
  service.recordStep('s1', { tool: 'b', input: { q: 2 }, observation: 'cultures sent' });
  service.recordStep('s1', { tool: 'c', input: { q: 3 }, observation: 'antibiotics given' });
  const result = service.endEpisode('s1', {
    reward: 1,
    adoption: {},
    candidateSkill: { key: 'sepsis bundle', content: 'When lactate is high, draw cultures then give antibiotics.', branch: 'general' },
  });
  assert.equal(result.windowClosed, true);
  assert.equal(result.created.length, 1);
  assert.equal(service.getSkills().length, 1);
});

test('apply rejects invalid episode input', () => {
  const fakeCtx = { provide() {}, systemPrompt: { context() {} } };
  const service = apply(fakeCtx, {});
  assert.throws(() => service.beginEpisode('', 'q', 'dd'), TypeError);
  assert.throws(() => service.beginEpisode('s', '', 'dd'), TypeError);
});

export async function runtimeCheck(ctx, assert, meta) {
  // 原生契约阶段会以空 meta 调用本函数；身份/角色字段只能作为可选断言，不能作为前置条件。
  const options = meta && typeof meta === 'object' ? meta : {};
  if (options.role !== undefined) {
    assert.equal(options.role, 'contextMemory', 'this entry declares harness.role=contextMemory');
  }

  let service;
  try {
    service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('skemexSkillMemoryService') : undefined;
  } catch {
    service = undefined;
  }
  if (!service) service = ctx.skemexSkillMemoryService;
  assert.ok(service && typeof service === 'object', 'skemexSkillMemoryService must be provided by the installed plugin');
  for (const method of ['beginEpisode', 'recordStep', 'endEpisode', 'closeWindow', 'renderFor', 'getSkills']) {
    assert.equal(typeof service[method], 'function', `service must expose ${method}()`);
  }

  assert.deepEqual(service.getSkills(), [], 'a fresh profile starts with an empty skill library');
  assert.equal(service.renderFor('runtime-unknown-session'), '', 'no episode must render nothing');

  const handle = await ctx.agents.create({ sessionId: globalThis.crypto.randomUUID(), meta: { cwd: process.cwd() } });
  try {
    const sessionId = handle.agent.id;
    const ids = service.beginEpisode(sessionId, 'sepsis workup lactate', 'differential_diagnosis');
    assert.ok(Array.isArray(ids), 'beginEpisode must return the retrieved skill ids');
    assert.equal(ids.length, 0, 'an empty library must retrieve nothing');

    const repeated = { tool: 'sepsis_search', input: { q: 'sepsis' }, observation: 'lactate 4.2 mmol/L' };
    service.recordStep(sessionId, repeated);
    service.recordStep(sessionId, repeated);
    const third = service.recordStep(sessionId, repeated);
    assert.ok(third.loopWarning, 'three identical actions must raise a loop warning');

    const rendered = service.renderFor(sessionId);
    assert.ok(rendered.includes('differential_diagnosis'), 'episode rendering must include the routed category');
    assert.ok(rendered.includes('Loop warning'), 'the loop warning must be rendered for the current session');
    assert.equal(service.renderFor('runtime-unknown-session'), '', 'other sessions must not render content');

    const assembly = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent });
    const text = [...(assembly.sections || []), ...(assembly.contexts || [])]
      .map((entry) => (entry && typeof entry.text === 'string' ? entry.text : ''))
      .join('\n');
    assert.ok(text.length > 0, 'real prompt assembly must produce text');
    assert.ok(text.includes(rendered), 'real prompt assembly must include the block for the assembling agent');

    // 空库引导：轨迹本身（门控 + 候选技能 + 质量/新颖性门）必须足以 CREATE，不依赖正向采纳。
    service.beginEpisode(sessionId, 'sepsis workup lactate', 'differential_diagnosis');
    service.recordStep(sessionId, { tool: 'chart_read', input: { section: 'vitals' }, observation: 'fever 38.9C, MAP 62' });
    service.recordStep(sessionId, { tool: 'lab_read', input: { panel: 'lactate' }, observation: 'lactate 4.2 mmol/L' });
    const ended = service.endEpisode(sessionId, {
      reward: 0.9,
      adoption: {},
      candidateSkill: {
        key: 'sepsis bundle ordering',
        content: 'When lactate exceeds 2 mmol/L, obtain blood cultures before antibiotics and reassess perfusion.',
        branch: 'general',
      },
    });
    assert.equal(ended.gate.keep, true, 'an informative trajectory must pass the gate');
    const closed = service.closeWindow();
    assert.equal(closed.windowClosed, true, 'closing a window with a buffered trajectory must distill');
    assert.equal(closed.created.length, 1, 'an empty library must bootstrap its first skill without prior adoption');
    assert.equal(service.getSkills().length, 1, 'the created skill must be stored');
    assert.equal(service.getSkills()[0].utility, 0.5, 'a new skill starts at the default utility');

    const again = service.beginEpisode(sessionId, 'sepsis bundle ordering lactate', 'differential_diagnosis');
    assert.equal(again.length, 1, 'the created skill must be retrievable for a related query');
    assert.ok(service.renderFor(sessionId).includes('sepsis bundle ordering'), 'the retrieved skill must render');

    assert.throws(() => service.beginEpisode('', 'q', 'dd'), TypeError, 'empty sessionId must be rejected');
    assert.throws(() => service.beginEpisode(sessionId, '', 'dd'), TypeError, 'empty query must be rejected');
  } finally {
    try {
      handle.agent.cancel({ kind: 'user' });
    } catch {}
    await handle.dispose();
  }
}
