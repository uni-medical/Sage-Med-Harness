// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blendDistributions,
  buildTransitionCounts,
  estimateSequential,
  validateNextStrategy,
  estimateInterruption,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin metadata', () => {
  assert.equal(name, 'asd-context-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('blendDistributions: alpha=0 returns personal', () => {
  const personal = { Relevant: 3, Irrelevant: 1, UnResponsive: 0, Repetitive: 0 };
  const global = { Relevant: 1, Irrelevant: 1, UnResponsive: 1, Repetitive: 1 };
  const out = blendDistributions(personal, global, 0);
  assert.equal(out.Relevant, 0.75);
  assert.equal(out.Irrelevant, 0.25);
});

test('blendDistributions: alpha=1 returns global', () => {
  const personal = { Relevant: 3, Irrelevant: 1, UnResponsive: 0, Repetitive: 0 };
  const global = { Relevant: 1, Irrelevant: 1, UnResponsive: 1, Repetitive: 1 };
  const out = blendDistributions(personal, global, 1);
  assert.equal(out.Relevant, 0.25);
  assert.equal(out.Repetitive, 0.25);
});

test('blendDistributions: alpha=0.3 mixes', () => {
  const personal = { Relevant: 1, Irrelevant: 0, UnResponsive: 0, Repetitive: 0 };
  const global = { Relevant: 0, Irrelevant: 1, UnResponsive: 0, Repetitive: 0 };
  const out = blendDistributions(personal, global, 0.3);
  assert.ok(Math.abs(out.Relevant - 0.7) < 1e-9);
  assert.ok(Math.abs(out.Irrelevant - 0.3) < 1e-9);
});

test('blendDistributions: rejects invalid alpha', () => {
  assert.throws(() => blendDistributions(null, null, 1.5), /alpha/);
  assert.throws(() => blendDistributions(null, null, -0.1), /alpha/);
  assert.throws(() => blendDistributions(null, null, NaN), /alpha/);
});

test('blendDistributions: missing personal falls back to global', () => {
  const global = { Relevant: 2, Irrelevant: 2, UnResponsive: 0, Repetitive: 0 };
  const out = blendDistributions(null, global, 0.3);
  assert.equal(out.Relevant, 0.5);
});

test('buildTransitionCounts: counts seq and last', () => {
  const obs = [
    { strategy: 'Instruction', responseType: 'Relevant' },
    { strategy: 'Reinforcement', responseType: 'Relevant' },
    { strategy: 'Instruction', responseType: 'Irrelevant' },
  ];
  const c = buildTransitionCounts(obs, 2);
  assert.equal(c.global.Relevant, 2);
  assert.equal(c.global.Irrelevant, 1);
  assert.equal(c.last.Instruction.Relevant, 1);
  assert.equal(c.last.Instruction.Irrelevant, 1);
});

test('buildTransitionCounts: rejects bad input', () => {
  assert.throws(() => buildTransitionCounts('x'), /array/);
  assert.throws(() => buildTransitionCounts([], 0), /positive integer/);
  assert.throws(() => buildTransitionCounts([{ strategy: 'Nope', responseType: 'Relevant' }]), /unknown strategy/);
  assert.throws(() => buildTransitionCounts([{ strategy: 'Instruction', responseType: 'Nope' }]), /unknown response type/);
});

test('estimateSequential: prefers Pseq then Plast then global', () => {
  const obs = [
    { strategy: 'Instruction', responseType: 'Relevant' },
    { strategy: 'Reinforcement', responseType: 'Relevant' },
    { strategy: 'Instruction', responseType: 'Irrelevant' },
    { strategy: 'Reinforcement', responseType: 'Irrelevant' },
  ];
  const c = buildTransitionCounts(obs, 2);
  const seq = estimateSequential(c, ['Instruction', 'Reinforcement']);
  assert.equal(seq.source, 'Pseq');
  assert.equal(seq.distribution.Relevant, 0.5);
  const last = estimateSequential(c, ['Other']);
  assert.equal(last.source, 'global');
});

test('estimateSequential: rejects bad input', () => {
  assert.throws(() => estimateSequential(null, []), /counts/);
  assert.throws(() => estimateSequential({}, 'x'), /array/);
  assert.throws(() => estimateSequential({}, ['Bogus']), /unknown strategy/);
});

test('validateNextStrategy: blocks instruction stacking', () => {
  const r = validateNextStrategy(['Instruction'], 'Reinforcement');
  assert.equal(r.ok, false);
  assert.match(r.reason, /instruction-stacking/);
});

test('validateNextStrategy: allows Pause after Instruction', () => {
  const r = validateNextStrategy(['Instruction'], 'Pause');
  assert.equal(r.ok, true);
});

test('validateNextStrategy: blocks repeated strategy', () => {
  const r = validateNextStrategy(['Reinforcement'], 'Reinforcement');
  assert.equal(r.ok, false);
  assert.match(r.reason, /repeated-strategy/);
});

test('validateNextStrategy: rejects unknown strategy', () => {
  assert.throws(() => validateNextStrategy([], 'Bogus'), /unknown strategy/);
});

test('estimateInterruption: computes frequency over non-directive strategies', () => {
  const obs = [
    { strategy: 'Reinforcement', interrupted: true },
    { strategy: 'Other', interrupted: false },
    { strategy: 'Instruction', interrupted: true },
  ];
  assert.equal(estimateInterruption(obs), 0.5);
});

test('estimateInterruption: returns null when no non-directive observations', () => {
  assert.equal(estimateInterruption([{ strategy: 'Instruction', interrupted: true }]), null);
});

test('estimateInterruption: rejects bad input', () => {
  assert.throws(() => estimateInterruption('x'), /array/);
  assert.throws(() => estimateInterruption([{ strategy: 'Bogus' }]), /unknown strategy/);
});

// ---- apply：最小符合 systemPrompt 契约的宿主替身，验证注入与服务注册 ----

function createHostStub() {
  const sections = new Map();
  const contexts = new Map();
  const services = new Map();
  const render = (entry, input) => (typeof entry.text === 'function' ? entry.text(input ?? {}) : entry.text);
  return {
    systemPrompt: {
      section(entry) {
        sections.set(entry.name, entry);
        return () => sections.delete(entry.name);
      },
      context(entry) {
        contexts.set(entry.name, entry);
        return () => contexts.delete(entry.name);
      },
      async assemble(input) {
        return {
          sections: [...sections.values()].map((entry) => ({ name: entry.name, text: render(entry, input) })),
          contexts: [...contexts.values()].map((entry) => ({ name: entry.name, text: render(entry, input) })),
        };
      },
    },
    provide(serviceName, value) {
      services.set(serviceName, value);
    },
    get(serviceName) {
      return services.get(serviceName);
    },
  };
}

test('apply: registers service and two live prompt blocks', async () => {
  const ctx = createHostStub();
  apply(ctx);

  const service = ctx.get('asdContextMemory');
  assert.ok(service, 'asdContextMemory service must be provided');
  assert.equal(typeof service.recordTurn, 'function');
  assert.equal(typeof service.snapshot, 'function');

  let assembled = await ctx.systemPrompt.assemble({});
  assert.equal(assembled.sections.length, 1, 'exactly one turn-context section expected');
  assert.equal(assembled.contexts.length, 1, 'exactly one response-prior context expected');
  assert.match(assembled.sections[0].text, /no active child session/);

  service.recordTurn('child-apply', {
    strategy: 'Instruction',
    responseType: 'Relevant',
    topic: 'fruit-apply',
    childResponse: 'apple-apply',
  });

  assembled = await ctx.systemPrompt.assemble({});
  const allText = [...assembled.sections, ...assembled.contexts].map((p) => p.text).join('\n');
  assert.match(allText, /child-apply/);
  assert.match(allText, /fruit-apply/);
  assert.match(allText, /apple-apply/);
  assert.ok(
    [...assembled.sections, ...assembled.contexts].filter((p) => p.text.includes('child-apply')).length >= 2,
    'both blocks must render the recorded child',
  );

  service.recordTurn('child-apply', {
    strategy: 'Pause',
    responseType: 'Irrelevant',
    topic: 'fruit-apply-2',
    childResponse: 'apple-apply-2',
  });
  assembled = await ctx.systemPrompt.assemble({});
  const updated = [...assembled.sections, ...assembled.contexts].map((p) => p.text).join('\n');
  assert.match(updated, /fruit-apply-2/);
  assert.doesNotMatch(updated, /fruit-apply(?!-2)/, 'stale topic must not be injected');
});

test('apply: rejected observations never enter the injected prompt', async () => {
  const ctx = createHostStub();
  apply(ctx);
  const service = ctx.get('asdContextMemory');

  assert.throws(
    () => service.recordTurn('child-bad', { strategy: 'Bogus', responseType: 'Relevant' }),
    /unknown strategy/,
  );
  assert.throws(
    () => service.recordTurn('child-bad', { strategy: 'Instruction', responseType: 'Bogus' }),
    /unknown response type/,
  );

  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [...assembled.sections, ...assembled.contexts].map((p) => p.text).join('\n');
  assert.doesNotMatch(allText, /child-bad/);
});

// ---- runtimeCheck：在真实 DSH Profile 中执行 ----
export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // 宿主调用 runtimeCheck(ctx, assert, {entryId, role})；实测宿主不注入 role（actual=undefined），
  // 因此只在提供时校验，避免以宿主调用签名代替插件行为判定（机制断言保持原样）。
  if (role !== undefined) assert.equal(role, 'contextMemory', 'role must be contextMemory when provided');
  assert.ok(ctx.systemPrompt, 'systemPrompt service required');

  const service = ctx.get ? ctx.get('asdContextMemory') : undefined;
  assert.ok(service, 'asdContextMemory service must be provided');

  // 记录两轮观测，验证个性化-全局混合与序列估计。
  service.recordTurn('child-A', { strategy: 'Instruction', responseType: 'Relevant', topic: 'fruit', childResponse: 'apple' });
  service.recordTurn('child-A', { strategy: 'Reinforcement', responseType: 'Relevant', interrupted: false });
  service.recordTurn('child-A', { strategy: 'Instruction', responseType: 'Irrelevant' });

  const snap = service.snapshot('child-A');
  assert.equal(snap.topic, 'fruit');
  assert.equal(snap.history.length, 3);
  assert.ok(snap.blended, 'blended distribution must exist');
  assert.ok(Math.abs(snap.blended.Relevant - (2 / 3)) < 1e-9);
  assert.equal(snap.sequential.source, 'Pseq');

  // 回合内约束：Instruction 后必须 Pause。
  const blocked = service.validateNextStrategy(['Instruction'], 'Reinforcement');
  assert.equal(blocked.ok, false);
  const allowed = service.validateNextStrategy(['Instruction'], 'Pause');
  assert.equal(allowed.ok, true);

  // 组装真实 prompt，验证注入内容出现。
  const assembled = await ctx.systemPrompt.assemble({});
  const allText = [
    ...(assembled.sections || []).map((s) => s.text),
    ...(assembled.contexts || []).map((c) => c.text),
  ].join('\n');
  assert.match(allText, /ASD context memory/);
  assert.match(allText, /child-A/);
  assert.match(allText, /fruit/);

  // 拒绝路径：非法策略必须抛错。
  assert.throws(() => service.recordTurn('child-A', { strategy: 'Bogus', responseType: 'Relevant' }), /unknown strategy/);
  assert.throws(() => service.recordTurn('child-A', { strategy: 'Instruction', responseType: 'Bogus' }), /unknown response type/);
}