// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  normalizeSequence,
  parseDotBracket,
  extractConstraints,
  selectTemplate,
  validateFeasibility,
  planDesign,
  geometricSanity,
  secondaryStructureRecall,
  prioritizeCandidates,
} from './index.mjs';

const CLEAN_COORDS = [[0, 0, 0], [5, 0, 0], [10, 0, 0], [15, 0, 0], [20, 0, 0], [25, 0, 0]];

function resolveService(ctx) {
  if (!ctx) return undefined;
  if (typeof ctx.reflect?.get === 'function') {
    const viaReflect = ctx.reflect.get('rhoPlannerExecutor');
    if (viaReflect) return viaReflect;
  }
  return ctx.rhoPlannerExecutor;
}

test('exports name and inject', () => {
  assert.equal(name, 'rho-planner-executor');
  assert.deepEqual(inject, ['agents']);
});

test('normalizeSequence uppercases and converts T to U', () => {
  assert.equal(normalizeSequence('acgt'), 'ACGU');
  assert.throws(() => normalizeSequence(''), RangeError);
  assert.throws(() => normalizeSequence('ACX'), RangeError);
  assert.throws(() => normalizeSequence(42), TypeError);
});

test('parseDotBracket returns pairs', () => {
  const r = parseDotBracket('((..))');
  assert.equal(r.length, 6);
  assert.deepEqual(r.pairs, [[0, 5], [1, 4]]);
  assert.throws(() => parseDotBracket('(()'), RangeError);
  assert.throws(() => parseDotBracket('())'), RangeError);
  assert.throws(() => parseDotBracket('(x)'), RangeError);
});

test('extractConstraints parses length, motif, structure, subsequence', () => {
  const c = extractConstraints('design 50-80 nt scaffold motif: ACGU structure: ((..)) target: GGCC');
  assert.deepEqual(c.lengthRange, [50, 80]);
  assert.deepEqual(c.motifs, ['ACGU']);
  assert.equal(c.structure.length, 6);
  assert.equal(c.structure.pairCount, 2);
  assert.equal(c.targetSubsequence, 'GGCC');
  assert.throws(() => extractConstraints(''), TypeError);
  assert.throws(() => extractConstraints('80-50 nt'), RangeError);
});

test('extractConstraints rejects any invalid dot-bracket character in the whole token', () => {
  // A valid prefix must not hide a trailing invalid character.
  assert.throws(() => extractConstraints('design 3-12 nt scaffold structure: (.)x'), RangeError);
  assert.throws(() => extractConstraints('design 3-12 nt scaffold structure: (x)'), RangeError);
  assert.throws(() => extractConstraints('design 3-12 nt scaffold structure: ((..)))'), RangeError);
  assert.throws(() => planDesign('design 3-12 nt scaffold structure: (x)'), RangeError);
  const ok = extractConstraints('design 6-30 nt scaffold structure: ((..))');
  assert.equal(ok.structure.dbn, '((..))');
});

test('selectTemplate picks keyword match and falls back', () => {
  const a = selectTemplate('please scaffold this motif');
  assert.equal(a.template.id, 'scaffold-motif');
  const b = selectTemplate('something unrelated entirely');
  assert.equal(b.template.id, 'generic-design');
  assert.throws(() => selectTemplate('x', []), TypeError);
});

test('validateFeasibility flags motif exceeding length', () => {
  const r = validateFeasibility({ lengthRange: [5, 6], motifs: ['ACGUACGU'], structure: null, targetSubsequence: null });
  assert.equal(r.feasible, false);
  assert.ok(r.issues.some((i) => i.code === 'motif-exceeds-length'));
  const ok = validateFeasibility({ lengthRange: [10, 20], motifs: ['ACGU'], structure: null, targetSubsequence: null });
  assert.equal(ok.feasible, true);
});

test('planDesign blocks infeasible goals', () => {
  const p = planDesign('design 5-6 nt scaffold motif: ACGUACGU');
  assert.equal(p.blocked, true);
  assert.deepEqual(p.steps, ['extractConstraints', 'selectModalities', 'validateFeasibility']);
  const q = planDesign('design 20-40 nt scaffold motif: ACGU');
  assert.equal(q.blocked, false);
  assert.ok(q.steps.includes('prioritize'));
});

test('geometricSanity detects bad adjacent distances', () => {
  const good = geometricSanity({ sequence: 'AAA', coords: [[0, 0, 0], [5, 0, 0], [10, 0, 0]] });
  assert.equal(good.ok, true);
  assert.equal(good.score, 1);
  const bad = geometricSanity({ sequence: 'AAA', coords: [[0, 0, 0], [1, 0, 0], [2, 0, 0]] });
  assert.equal(bad.ok, false);
  assert.ok(bad.score < 1);
  const mismatch = geometricSanity({ sequence: 'AAA', coords: [[0, 0, 0]] });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.issues[0].code, 'coords-length-mismatch');
});

test('geometricSanity reports an integer clash count for non-adjacent overlaps', () => {
  const clean = geometricSanity({ sequence: 'ACGUAC', coords: CLEAN_COORDS });
  assert.equal(clean.ok, true);
  assert.equal(clean.clashCount, 0);
  assert.equal(Number.isInteger(clean.clashCount), true);

  const clash = geometricSanity({
    sequence: 'ACGUAC',
    coords: [[0, 0, 0], [5, 0, 0], [8, 0, 0], [8, 3, 0], [4, 3, 0], [0.5, 0.7, 0]],
  });
  assert.equal(clash.ok, false);
  assert.ok(Number.isInteger(clash.clashCount) && clash.clashCount >= 1);
  assert.ok(clash.issues.some((i) => i.code === 'atom-clash'));

  // Adjacent nucleotides are excluded from clash counting: the broken chain
  // has only adjacent overlaps and must report zero clashes.
  const broken = geometricSanity({ sequence: 'ACGUAC', coords: [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0], [4, 0, 0], [5, 0, 0]] });
  assert.equal(broken.clashCount, 0);
  assert.equal(broken.ok, false);
});

test('secondaryStructureRecall computes pair recall', () => {
  const r = secondaryStructureRecall({ dbn: '((..))' }, '((..))');
  assert.equal(r.recall, 1);
  const half = secondaryStructureRecall({ dbn: '(....)' }, '((..))');
  assert.equal(half.matched, 1);
  assert.equal(half.referencePairs, 2);
  assert.equal(half.recall, 0.5);
  const mismatch = secondaryStructureRecall({ dbn: '(.)' }, '((..))');
  assert.equal(mismatch.lengthMismatch, true);
  assert.equal(mismatch.recall, 0);
});

test('prioritizeCandidates ranks by composite and marks unverified tertiary', () => {
  const spec = { constraints: { structure: { dbn: '((..))' } } };
  const cands = [
    { id: 'a', sequence: 'AAAAAA', dbn: '(....)', coords: CLEAN_COORDS },
    { id: 'b', sequence: 'AAAAAA', dbn: '((..))', coords: CLEAN_COORDS },
  ];
  const ranked = prioritizeCandidates(cands, spec);
  assert.equal(ranked[0].id, 'b');
  assert.equal(ranked[0].secondary.recall, 1);
  assert.equal(ranked[0].tertiary.verified, false);
  assert.ok(ranked[0].failures.includes('tertiary-unverified'));
  const withScorer = prioritizeCandidates(cands, spec, { tertiaryScorer: (c) => (c.id === 'a' ? 1 : 0) });
  assert.equal(withScorer[0].tertiary.verified, true);
});

test('apply registers prefixed service and rejects bad ctx', () => {
  const provided = {};
  const ctx = { provide: (k, v) => { provided[k] = v; }, effect: (fn) => fn() };
  const svc = apply(ctx, {});
  assert.ok(provided.rhoPlannerExecutor);
  assert.equal(typeof svc.plan, 'function');
  assert.throws(() => apply(null), TypeError);
});

export async function runtimeCheck(ctx, assert, options = {}) {
  const { entryId, role } = options || {};
  // The host's native-contract phase may pass no options; assert the declared
  // role only when the host supplies one, without weakening service assertions.
  if (typeof role === 'string' && role.length > 0) {
    assert.equal(role, 'orchestration', 'harness role must stay orchestration');
  }
  if (typeof entryId === 'string' && entryId.length > 0) {
    assert.ok(entryId.startsWith('dsh-plugin:'), 'entry id must be a real plugin entry id');
  }
  assert.ok(ctx, 'ctx required');
  const svc = resolveService(ctx);
  assert.ok(svc, 'service rhoPlannerExecutor must be provided by plugin');
  for (const method of ['plan', 'prioritize', 'extractConstraints', 'validateFeasibility', 'geometricSanity', 'secondaryStructureRecall']) {
    assert.equal(typeof svc[method], 'function', `rhoPlannerExecutor.${method} must be a function`);
  }
  // 长度区间 [6,30] 覆盖配对串长度 6，因此可行；结构长度落在区间外属真实冲突（见下方 blocked 用例）。
  const plan = svc.plan('design 6-30 nt scaffold motif: ACGU structure: ((..))');
  assert.equal(plan.blocked, false);
  assert.equal(plan.templateId, 'scaffold-motif');
  assert.ok(plan.steps.includes('prioritize'));
  const blocked = svc.plan('design 5-6 nt scaffold motif: ACGUACGU');
  assert.equal(blocked.blocked, true);
  assert.ok(blocked.feasibility.issues.length > 0);
  const outsideRange = svc.plan('design 10-20 nt scaffold structure: ((..))');
  assert.equal(outsideRange.blocked, true);
  assert.ok(outsideRange.feasibility.issues.some((issue) => issue.code === 'structure-length-outside-range'));
  const ranked = svc.prioritize(
    [
      { id: 'x', sequence: 'AAAAAA', dbn: '(....)', coords: CLEAN_COORDS },
      { id: 'y', sequence: 'AAAAAA', dbn: '((..))', coords: CLEAN_COORDS },
    ],
    { constraints: { structure: { dbn: '((..))' } } },
  );
  assert.equal(ranked[0].id, 'y');
  assert.ok(ranked[0].composite > ranked[1].composite);
  const clash = svc.geometricSanity({
    sequence: 'ACGUAC',
    coords: [[0, 0, 0], [5, 0, 0], [8, 0, 0], [8, 3, 0], [4, 3, 0], [0.5, 0.7, 0]],
  });
  assert.equal(clash.ok, false);
  assert.ok(Number.isInteger(clash.clashCount) && clash.clashCount >= 1);
  assert.ok(clash.issues.some((issue) => issue.code === 'atom-clash'));
  assert.throws(() => svc.plan('design 3-12 nt scaffold structure: (x)'), RangeError);
  assert.throws(() => svc.plan(''), TypeError);
  assert.throws(() => svc.prioritize('not-array', {}), TypeError);
  if (ctx.agents !== undefined && ctx.agents !== null) {
    assert.equal(typeof ctx.agents.create, 'function', 'native AgentFactory must be preserved');
  }
}