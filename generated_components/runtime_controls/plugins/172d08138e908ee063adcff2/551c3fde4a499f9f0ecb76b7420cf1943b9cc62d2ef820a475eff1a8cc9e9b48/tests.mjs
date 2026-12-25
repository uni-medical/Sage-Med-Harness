// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { retrieve, applyTerminalUpdate, isEligible, scoreItem, apply, name, inject, MEMORY_TYPES } from './index.mjs';

const randomUUID = () => globalThis.crypto.randomUUID();

const baseM = () => ([
  { id: 'g1', memory_type: 'safeguard', routing_category: 'leakage', applicability_scope: 'cohort', risk_tags: ['leakage'], confidence: 0.9, guidance: 'train-only split' },
  { id: 'g2', memory_type: 'safeguard', routing_category: 'leakage', applicability_scope: 'cohort', risk_tags: ['leakage'], confidence: 0.4, guidance: 'old safeguard' },
  { id: 'w1', memory_type: 'workflow', routing_category: 'pred', applicability_scope: 'full', task_family: 'pred', confidence: 0.7, guidance: 'temporal workflow' },
  { id: 'd1', memory_type: 'dataset_anchor', routing_category: 'id', applicability_scope: 'full', dataset_signature: 'DS-A', confidence: 0.8, guidance: 'id column' },
  { id: 'c1', memory_type: 'code_snippet', routing_category: 'cohort', applicability_scope: 'full', schema_tags: ['cohort'], confidence: 0.6, guidance: 'cohort filter' },
]);
const cA = { task_family: 'pred', dataset_signature: 'DS-A', schema_tags: ['cohort'], risk_tags: ['leakage'], seen_failure_modes: [] };

// ── 纯逻辑：资格门控 ──
test('gate workflow requires task family', () => {
  const w = baseM()[2];
  assert.equal(isEligible(w, { task_family: 'pred' }), true);
  assert.equal(isEligible(w, { task_family: 'other' }), false);
});
test('gate dataset anchor requires exact match', () => {
  const d = baseM()[3];
  assert.equal(isEligible(d, { dataset_signature: 'DS-A' }), true);
  assert.equal(isEligible(d, { dataset_signature: 'DS-B' }), false);
});
test('gate safeguard requires risk overlap', () => {
  const g = baseM()[0];
  assert.equal(isEligible(g, { risk_tags: ['leakage', 'split'] }), true);
  assert.equal(isEligible(g, { risk_tags: ['other'] }), false);
});
test('gate code snippet requires schema overlap', () => {
  const c = baseM()[4];
  assert.equal(isEligible(c, { schema_tags: ['cohort', 'x'] }), true);
  assert.equal(isEligible(c, { schema_tags: ['y'] }), false);
});
test('score bounded in [0,1] with uniform weights', () => {
  const s = scoreItem({ memory_type: 'workflow', task_family: 'pred', dataset_signature: 'DS-A', schema_tags: ['a'], risk_tags: ['r'], confidence: 1 }, { task_family: 'pred', dataset_signature: 'DS-A', schema_tags: ['a'], risk_tags: ['r'] });
  assert.equal(s, 1);
});
test('conflict resolution keeps only highest scoring in same (type, route, scope)', () => {
  const ri = retrieve(baseM(), cA);
  const ids = ri.map((x) => x.id);
  assert.ok(ids.includes('g1'));
  assert.equal(ids.includes('g2'), false);
});
test('per-type budget and global budget cap', () => {
  const m = [];
  for (let i = 0; i < 3; i++) m.push({ id: 'g' + i, memory_type: 'safeguard', routing_category: 'r' + i, applicability_scope: 's', risk_tags: ['r'], confidence: 0.5 });
  const ri = retrieve(m, { risk_tags: ['r'] });
  assert.equal(ri.length, 2);
});
test('positive', () => {
  const ri = retrieve(baseM(), cA);
  assert.equal(ri.length, 4);
});
test('negative', () => {
  const ri = retrieve([], cA);
  assert.equal(ri.length, 0);
});
test('terminal delete then update then writeback gated by outcome', () => {
  const res = applyTerminalUpdate(baseM(), {
    Dt: ['g2'], Ut: [{ id: 'g1', action: 'strengthen', confidence: 0.95 }], outcome: 'failed',
    Enew: [{ id: 'g3', memory_type: 'safeguard', routing_category: 'x', applicability_scope: 's', risk_tags: ['r'], confidence: 0.5 }, { id: 'w9', memory_type: 'workflow', routing_category: 'x', applicability_scope: 's', task_family: 'pred', confidence: 0.5 }],
  });
  assert.equal(res.memores.find((x) => x.id === 'g2'), undefined);
  assert.equal(res.memores.find((x) => x.id === 'g1').confidence, 0.95);
  assert.ok(res.added.find((x) => x.id === 'g3'));
  assert.equal(res.added.find((x) => x.id === 'w9'), undefined);
});
test('not being selected is not deletion grounds', () => {
  const res1 = applyTerminalUpdate(baseM(), { Dt: [], Ut: [], outcome: 'success', Enew: [] });
  assert.equal(res1.memores.length, baseM().length);
});
test('recovered allows limited procedural writeback', () => {
  const res = applyTerminalUpdate(baseM(), { Dt: [], Ut: [], outcome: 'recovered', Enew: [{ id: 'w9', memory_type: 'workflow', routing_category: 'x', applicability_scope: 's', task_family: 'pred', confidence: 0.5 }] });
  assert.ok(res.added.find((x) => x.id === 'w9'));
});

// ── 真实宿主挂载（最小 stub ctx） ──
test('positive (paired): host section reflects Ri after state update', async () => {
  const sections = [];
  let provided = null;
  const ctx = { systemPrompt: { section: (def) => { sections.push(def); return () => {}; } }, effect: () => {}, provide: (_n, api) => { provided = api; } };
  apply(ctx, { initialMemores: baseM() });
  assert.ok(provided, 'plugin provides its service');
  const sdef = sections[0];
  assert.equal(await sdef.text(), '', 'no plan context before task profile is set');
  provided.setTaskProfile(cA);
  const text = await sdef.text();
  assert.ok(text.includes('train-only split'), 'selected safeguard appears in plan context');
  assert.ok(text.includes('temporal workflow'), 'selected workflow appears in plan context');
  assert.equal(text.includes('old safeguard'), false, 'competing lower-scoring safeguard is excluded');
});
test('apply returns void and uses host section', () => {
  const sections = [];
  const ctx = { systemPrompt: { section: (def) => { sections.push(def); return () => {}; } }, effect: () => {}, provide: () => {} };
  const r = apply(ctx, { initialMemores: baseM() });
  assert.equal(r, undefined);
  assert.equal(sections.length, 1);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get(name) : undefined;
  assert.ok(svc, 'plugin service not provided');
  const tag = 'rt-' + randomUUID();
  svc.setMemories([
    { id: tag + '-g1', memory_type: 'safeguard', routing_category: tag + 'r', applicability_scope: 's', risk_tags: [tag + 'rk'], confidence: 0.9, guidance: tag + ' safety guard' },
    { id: tag + '-w1', memory_type: 'workflow', routing_category: tag + 'p', applicability_scope: 's', task_family: tag + 'tf', confidence: 0.7, guidance: tag + ' workflow' },
  ]);
  svc.setTaskProfile({ task_family: tag + 'tf', dataset_signature: tag + 'D', schema_tags: [], risk_tags: [tag + 'rk'], seen_failure_modes: [] });
  const asm = await ctx.systemPrompt.assemble({});
  const allText = JSON.stringify(asm && (asm.sections || [])) + '\n' + JSON.stringify(asm && (asm.contexts || []));
  assert.ok(allText.includes(tag + ' safety guard'), 'expected safeguard in assembled prompt');
  const update = svc.applyTerminalUpdate({
    Dt: [tag + '-g1'], Ut: [], outcome: 'success',
    Enew: [{ id: tag + '-w2', memory_type: 'workflow', routing_category: tag + 'q', applicability_scope: 's', task_family: tag + 'tf', confidence: 0.6, guidance: tag + ' new workflow' }],
  });
  assert.equal(update.memores.find((x) => x.id === tag + '-g1'), undefined);
  const asm2 = await ctx.systemPrompt.assemble({});
  const all2 = JSON.stringify(asm2 && (asm2.sections || []));
  assert.ok(all2.includes(tag + ' new workflow'), 'expected newly written workflow in assembled prompt');
  assert.equal(all2.includes(tag + ' safety guard'), false, 'retired safeguard disappears from assembled prompt');
}