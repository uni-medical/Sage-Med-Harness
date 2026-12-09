// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  listRoles,
  resolveFramework,
  planDiscussion,
  validatePlan,
  nextSpeaker,
  buildRolePrompt,
  summarizeTranscript,
  ROLE_IDS,
  FRAMEWORKS,
  MAX_AGENTS,
  MIN_AGENTS,
  PREFIX,
} from './index.mjs';

test('exports plugin metadata', () => {
  assert.equal(name, 'cognitive-bias-orchestrator');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('listRoles returns five distinct roles with duties', () => {
  const roles = listRoles();
  assert.equal(roles.length, 5);
  const ids = roles.map((r) => r.id);
  assert.equal(new Set(ids).size, 5);
  for (const role of roles) {
    assert.ok(role.duty.length > 0);
    assert.ok(Array.isArray(role.biasFocus));
  }
});

test('resolveFramework returns expected role sets', () => {
  assert.deepEqual(resolveFramework('3'), [ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.RECORDER]);
  assert.deepEqual(resolveFramework('4'), [ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.EXPERT, ROLE_IDS.RECORDER]);
  assert.deepEqual(resolveFramework('4-C'), [ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.SENIOR, ROLE_IDS.RECORDER]);
  assert.throws(() => resolveFramework('5'), RangeError);
  assert.throws(() => resolveFramework(undefined), RangeError);
});

test('planDiscussion produces five ordered phases for each framework', () => {
  for (const framework of Object.keys(FRAMEWORKS)) {
    const plan = planDiscussion({ framework });
    assert.equal(plan.framework, framework);
    assert.equal(plan.phases.length, 5);
    assert.deepEqual(plan.phases.map((p) => p.phase), ['initial', 'critique', 'expertise-or-bias', 'summary', 'reconsider']);
    assert.equal(plan.phases[0].speaker, ROLE_IDS.INITIAL);
    assert.equal(plan.phases[1].speaker, ROLE_IDS.DEVIL);
    assert.equal(plan.phases[3].speaker, ROLE_IDS.RECORDER);
    assert.equal(plan.phases[4].speaker, ROLE_IDS.INITIAL);
    assert.equal(plan.roles.length, framework === '3' ? 3 : 4);
    assert.equal(validatePlan(plan).ok, true);
  }
});

test('planDiscussion routes the middle phase by framework', () => {
  assert.equal(planDiscussion({ framework: '4-C' }).phases[2].speaker, ROLE_IDS.SENIOR);
  assert.equal(planDiscussion({ framework: '4' }).phases[2].speaker, ROLE_IDS.EXPERT);
  assert.equal(planDiscussion({ framework: '3' }).phases[2].speaker, ROLE_IDS.DEVIL);
});

test('planDiscussion defaults to 4-C and rejects unknown frameworks', () => {
  assert.equal(planDiscussion().framework, '4-C');
  assert.throws(() => planDiscussion({ framework: '6' }), RangeError);
});

test('validatePlan rejects too many or too few roles', () => {
  const base = planDiscussion({ framework: '4-C' });
  const tooMany = { ...base, roles: [...base.roles, ROLE_IDS.EXPERT] };
  const tooFew = { ...base, roles: [ROLE_IDS.INITIAL, ROLE_IDS.RECORDER] };
  assert.equal(validatePlan(tooMany).ok, false);
  assert.equal(validatePlan(tooFew).ok, false);
  assert.ok(validatePlan(tooMany).errors.some((e) => e.includes('outside supported range')));
  assert.equal(MAX_AGENTS, 4);
  assert.equal(MIN_AGENTS, 3);
});

test('validatePlan rejects duplicate, unknown, and conflicting roles', () => {
  const base = planDiscussion({ framework: '4-C' });
  assert.equal(validatePlan({ ...base, roles: [ROLE_IDS.INITIAL, ROLE_IDS.INITIAL, ROLE_IDS.RECORDER] }).ok, false);
  assert.equal(validatePlan({ ...base, roles: [ROLE_IDS.INITIAL, 'ghost', ROLE_IDS.RECORDER] }).ok, false);
  const conflict = { ...base, roles: [ROLE_IDS.INITIAL, ROLE_IDS.DEVIL, ROLE_IDS.EXPERT, ROLE_IDS.SENIOR, ROLE_IDS.RECORDER] };
  assert.equal(validatePlan(conflict).ok, false);
});

test('validatePlan rejects malformed input', () => {
  assert.equal(validatePlan(null).ok, false);
  assert.equal(validatePlan({}).ok, false);
  assert.equal(validatePlan({ roles: 'x', phases: [] }).ok, false);
});

test('validatePlan reads the phase name carried by each phase entry', () => {
  const base = planDiscussion({ framework: '4-C' });
  assert.deepEqual(base.phases.map((p) => p.phase), ['initial', 'critique', 'expertise-or-bias', 'summary', 'reconsider']);

  const scrambled = base.phases.map((p, i) => (i === 2 ? { ...p, phase: 'critique' } : p));
  const scrambledCheck = validatePlan({ ...base, phases: scrambled });
  assert.equal(scrambledCheck.ok, false, 'a phase out of order must not validate');
  assert.ok(scrambledCheck.errors.some((e) => e.includes('phase 2 must be expertise-or-bias')));

  const missingSpeaker = base.phases.map((p, i) => (i === 0 ? { phase: p.phase } : p));
  assert.equal(validatePlan({ ...base, phases: missingSpeaker }).ok, false, 'a phase without a speaker must not validate');

  const unknownSpeaker = base.phases.map((p, i) => (i === 1 ? { ...p, speaker: 'ghost' } : p));
  assert.equal(validatePlan({ ...base, phases: unknownSpeaker }).ok, false, 'a phase with an unknown speaker must not validate');
});

test('nextSpeaker walks phases then returns null', () => {
  const plan = planDiscussion({ framework: '4' });
  assert.equal(nextSpeaker(plan, 0), ROLE_IDS.INITIAL);
  assert.equal(nextSpeaker(plan, 2), ROLE_IDS.EXPERT);
  assert.equal(nextSpeaker(plan, 4), ROLE_IDS.INITIAL);
  assert.equal(nextSpeaker(plan, 5), null);
  assert.throws(() => nextSpeaker(plan, -1), RangeError);
  assert.throws(() => nextSpeaker(plan, 1.5), RangeError);
  assert.throws(() => nextSpeaker(null, 0), TypeError);
});

test('buildRolePrompt includes role duty and adaptation disclaimer', () => {
  const prompt = buildRolePrompt(ROLE_IDS.SENIOR);
  assert.ok(prompt.includes(PREFIX));
  assert.ok(prompt.includes('Senior Doctor'));
  assert.ok(prompt.includes('premature closure'));
  assert.ok(prompt.includes('not a reproduction'));
  assert.ok(!prompt.includes('Case material'));
});

test('buildRolePrompt appends case summary and rejects bad input', () => {
  const prompt = buildRolePrompt(ROLE_IDS.DEVIL, { caseSummary: 'dyspnea and cough' });
  assert.ok(prompt.includes('Case material: dyspnea and cough'));
  assert.throws(() => buildRolePrompt('nobody'), RangeError);
  assert.throws(() => buildRolePrompt(ROLE_IDS.DEVIL, { caseSummary: '   ' }), TypeError);
});

test('summarizeTranscript counts turns and detects silent roles', () => {
  const summary = summarizeTranscript([
    { role: ROLE_IDS.INITIAL, text: 'abcd' },
    { role: ROLE_IDS.DEVIL, text: 'ef' },
    { role: ROLE_IDS.INITIAL, text: 'gh' },
  ]);
  assert.equal(summary.turns, 3);
  assert.deepEqual(summary.speakers, [ROLE_IDS.INITIAL, ROLE_IDS.DEVIL]);
  assert.equal(summary.charactersByRole[ROLE_IDS.INITIAL], 6);
  assert.ok(summary.silentRoles.includes(ROLE_IDS.RECORDER));
  assert.ok(!summary.silentRoles.includes(ROLE_IDS.DEVIL));
});

test('summarizeTranscript rejects invalid entries', () => {
  assert.throws(() => summarizeTranscript('x'), TypeError);
  assert.throws(() => summarizeTranscript([null]), TypeError);
  assert.throws(() => summarizeTranscript([{ role: 'ghost', text: 'a' }]), RangeError);
  assert.throws(() => summarizeTranscript([{ role: ROLE_IDS.INITIAL, text: '' }]), TypeError);
});

/**
 * 真实宿主自检：宿主已经安装本插件，因此通过 ctx.reflect.get 读取注册在
 * 该插件 fiber 上的服务实例（旧宿主可能把服务直接挂在 ctx 上，作为兼容回退），
 * 不重新 apply，也不伪造 ctx。
 */
export async function runtimeCheck(ctx, assert, meta = {}) {
  const entryId = meta.entryId;
  assert.ok(ctx, 'runtime ctx required');

  const viaReflect = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(PREFIX) : undefined;
  const service = viaReflect || ctx[PREFIX];
  assert.ok(service, `service ${PREFIX} must be provided by the plugin`);
  assert.equal(typeof service.planDiscussion, 'function');
  assert.equal(typeof service.buildRolePrompt, 'function');
  assert.equal(typeof service.validatePlan, 'function');

  const plan = service.planDiscussion({ framework: '4-C' });
  assert.equal(plan.phases.length, 5);
  assert.equal(plan.phases[2].speaker, ROLE_IDS.SENIOR);
  assert.equal(service.validatePlan(plan).ok, true);

  const four = service.planDiscussion({ framework: '4' });
  assert.equal(four.phases[2].speaker, ROLE_IDS.EXPERT);

  const three = service.planDiscussion({ framework: '3' });
  assert.equal(three.phases[2].speaker, ROLE_IDS.DEVIL);
  assert.notEqual(three.phases[2].speaker, plan.phases[2].speaker);

  assert.equal(service.nextSpeaker(plan, 2), ROLE_IDS.SENIOR);
  assert.equal(service.nextSpeaker(plan, 5), null);
  assert.equal(service.validatePlan({ ...plan, roles: [...plan.roles, ROLE_IDS.EXPERT] }).ok, false);

  let rejected = false;
  try {
    service.planDiscussion({ framework: '5' });
  } catch (err) {
    rejected = err instanceof RangeError;
  }
  assert.equal(rejected, true, 'unknown framework must be rejected');

  const prompt = service.buildRolePrompt(ROLE_IDS.DEVIL);
  assert.ok(prompt.includes(PREFIX));

  if (ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function') {
    const assembled = await ctx.systemPrompt.assemble({});
    const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
    const found = sections.find((s) => s && s.name === `${PREFIX}.protocol`);
    assert.ok(found, 'protocol section must appear in assembled prompt');
    assert.equal(typeof found.text, 'string');
    assert.ok(found.text.includes('Multi-role clinical discussion protocol'));
    assert.match(found.text, /at most 4 speaking roles/i);
    assert.ok(found.text.includes('Ke et al.'));
  }

  if (entryId) {
    assert.equal(typeof entryId, 'string');
  }
  return { ok: true, entryId: entryId || null };
}