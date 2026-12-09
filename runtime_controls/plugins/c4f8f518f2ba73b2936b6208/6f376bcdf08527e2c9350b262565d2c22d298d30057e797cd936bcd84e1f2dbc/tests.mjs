// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateFingerprint,
  buildCorrectionPrompt,
  classifyPatch,
  isHotspotCandidate,
  DEFAULT_GATES,
  evaluateDesignGates,
  compositeScore,
  sequenceIdentity,
  mmrSelect,
  calibrationVerdict,
  crossValidate,
  evaluateRequest,
} from './index.mjs';

const goodDesign = {
  dockRmsd: 3.0,
  foldRmsd: 1.2,
  binderPlddt: 0.86,
  iptm: 0.72,
  interfacePae: 8.5,
  epitopeRecall: 0.8,
  hotspotEngagement: 0.9,
  minContactDistance: 2.4,
};

/* ---------------- fingerprint 校验 ---------------- */

test('validateFingerprint accepts a complete fingerprint', () => {
  const r = validateFingerprint({
    key_findings: ['a'],
    evidence: [],
    protein_pairs: ['IL6/IL6R'],
    pdb_codes: ['1ALU'],
    context_hook: 'cytokine storm',
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('validateFingerprint reports every field problem', () => {
  const r = validateFingerprint({ key_findings: [], context_hook: '' });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.startsWith('key_findings: expected at least 1')));
  assert.ok(r.errors.some((e) => e.startsWith('context_hook: expected length >= 1')));
  assert.ok(r.errors.some((e) => e.startsWith('evidence: missing')));
});

test('validateFingerprint rejects non-object payloads', () => {
  const r = validateFingerprint(null);
  assert.equal(r.ok, false);
  assert.ok(r.errors[0].startsWith('root:'));
});

test('buildCorrectionPrompt lists each error for the model', () => {
  const prompt = buildCorrectionPrompt(['a: missing', 'b: wrong type']);
  assert.ok(prompt.includes('- a: missing'));
  assert.ok(prompt.includes('- b: wrong type'));
  assert.equal(buildCorrectionPrompt([]), '');
});

/* ---------------- patch 分级 ---------------- */

test('classifyPatch applies the published thresholds', () => {
  assert.equal(classifyPatch({ hydrophobicFraction: 0.5, spreadAngstrom: 10, residueCount: 3 }), 'Excellent');
  assert.equal(classifyPatch({ hydrophobicFraction: 0.49, spreadAngstrom: 10, residueCount: 3 }), 'Good');
  assert.equal(classifyPatch({ hydrophobicFraction: 0.3, spreadAngstrom: 15, residueCount: 1 }), 'Good');
  assert.equal(classifyPatch({ hydrophobicFraction: 0.2, spreadAngstrom: 40, residueCount: 1 }), 'marginal');
  assert.equal(classifyPatch({ hydrophobicFraction: 0.19, spreadAngstrom: 1, residueCount: 1 }), 'poor');
});

test('classifyPatch rejects out-of-range inputs', () => {
  assert.throws(() => classifyPatch({ hydrophobicFraction: 2, spreadAngstrom: 1, residueCount: 3 }), RangeError);
  assert.throws(() => classifyPatch({ hydrophobicFraction: 0.2, spreadAngstrom: -1, residueCount: 3 }), RangeError);
  assert.throws(() => classifyPatch({ hydrophobicFraction: NaN, spreadAngstrom: 1, residueCount: 1 }), TypeError);
});

test('isHotspotCandidate uses the strict -2.0 kcal/mol cutoff', () => {
  assert.equal(isHotspotCandidate(-2.1), true);
  assert.equal(isHotspotCandidate(-2.0), false);
  assert.equal(isHotspotCandidate(-0.4), false);
  assert.throws(() => isHotspotCandidate('x'), TypeError);
});

/* ---------------- 设计硬门限 ---------------- */

test('evaluateDesignGates passes a design exactly inside the gates', () => {
  const r = evaluateDesignGates({ ...goodDesign, dockRmsd: 5.0, foldRmsd: 2.0, binderPlddt: 0.75, iptm: 0.5, interfacePae: 15, epitopeRecall: 0.5, hotspotEngagement: 0.75, minContactDistance: 1.8 });
  assert.equal(r.pass, true);
  assert.deepEqual(r.failures, []);
});

test('evaluateDesignGates flags each violated gate', () => {
  const r = evaluateDesignGates({
    ...goodDesign,
    dockRmsd: 5.1,
    foldRmsd: 2.1,
    binderPlddt: 0.74,
    iptm: 0.49,
    interfacePae: 15.1,
    epitopeRecall: 0.49,
    hotspotEngagement: 0.74,
    minContactDistance: 1.79,
  });
  assert.equal(r.pass, false);
  assert.equal(r.failures.length, 8);
});

test('evaluateDesignGates treats missing metrics as failures', () => {
  const r = evaluateDesignGates({ dockRmsd: 1 });
  assert.equal(r.pass, false);
  assert.ok(r.failures.some((f) => f.startsWith('iptm: missing')));
});

test('compositeScore combines z, iptm and ipsae', () => {
  assert.equal(compositeScore({ compositeZ: 1, iptm: 0.5, ipsae: 0.25 }), 1.75);
  assert.equal(compositeScore({}), 0);
  assert.throws(() => compositeScore(null), TypeError);
});

/* ---------------- 相似度与多样性 ---------------- */

test('sequenceIdentity is positional and bounded', () => {
  assert.equal(sequenceIdentity('ACDE', 'ACDE'), 1);
  assert.equal(sequenceIdentity('ACDE', 'ACDF'), 0.75);
  assert.equal(sequenceIdentity('AC', 'ACDE'), 0.5);
  assert.equal(sequenceIdentity('', ''), 1);
  assert.throws(() => sequenceIdentity(1, 'A'), TypeError);
});

test('mmrSelect drops near-duplicates and keeps the best score first', () => {
  const { picked, dropped } = mmrSelect(
    [
      { id: 'a', sequence: 'ACDEFGHIKL', score: 0.9 },
      { id: 'b', sequence: 'ACDEFGHIKL', score: 0.8 },
      { id: 'c', sequence: 'WWWWWWWWWW', score: 0.7 },
    ],
    { lambda: 0.5, maxSimilarity: 0.7 },
  );
  assert.equal(picked[0].id, 'a');
  assert.ok(picked.some((p) => p.id === 'c'));
  assert.ok(dropped.some((d) => d.id === 'b'));
});

test('mmrSelect keeps candidates at exactly the 0.7 identity boundary', () => {
  const { picked, dropped } = mmrSelect([
    { id: 'q', sequence: 'AAAAAAAAAA', score: 0.95 },
    { id: 'p', sequence: 'AAAAAAABBB', score: 0.9 },
  ]);
  assert.equal(sequenceIdentity('AAAAAAAAAA', 'AAAAAAABBB'), 0.7);
  assert.deepEqual(picked.map((c) => c.id), ['q', 'p']);
  assert.equal(dropped.length, 0);
});

test('mmrSelect validates parameters', () => {
  assert.throws(() => mmrSelect('x'), TypeError);
  assert.throws(() => mmrSelect([], { lambda: 2 }), RangeError);
  assert.throws(() => mmrSelect([], { maxSimilarity: -1 }), RangeError);
});

/* ---------------- calibration ---------------- */

test('calibrationVerdict returns STOP with zero hits', () => {
  const v = calibrationVerdict({ hits: 0, pessimisticGpuHours: 10 });
  assert.equal(v.verdict, 'STOP');
});

test('calibrationVerdict scales up when hits and budget allow', () => {
  const v = calibrationVerdict({ hits: 10, pessimisticGpuHours: 60, budgetGpuHours: 120 });
  assert.equal(v.verdict, 'SCALE_UP');
  assert.equal(v.aim, 50);
});

test('calibrationVerdict partially scales when budget is exceeded up to 1.5x', () => {
  const v = calibrationVerdict({ hits: 10, pessimisticGpuHours: 150, budgetGpuHours: 120 });
  assert.equal(v.verdict, 'SCALE_UP_PARTIAL');
  assert.ok(v.aim > 0 && v.aim < 50);
});

test('calibrationVerdict iterates when fewer than 5 hits', () => {
  const v = calibrationVerdict({ hits: 4, pessimisticGpuHours: 10, budgetGpuHours: 120 });
  assert.equal(v.verdict, 'ITERATE');
});

test('calibrationVerdict raises the iPTM target on a high hit rate', () => {
  const v = calibrationVerdict({ hits: 10, pessimisticGpuHours: 60, budgetGpuHours: 120, iptmHitRate: 0.8 });
  assert.equal(v.iptmTarget, 0.85);
});

test('calibrationVerdict rejects illegal numbers', () => {
  assert.throws(() => calibrationVerdict({ hits: -1, pessimisticGpuHours: 1 }), RangeError);
  assert.throws(() => calibrationVerdict({ hits: 1, pessimisticGpuHours: NaN }), RangeError);
});

/* ---------------- 交叉验证 ---------------- */

test('crossValidate counts designs passing every model', () => {
  const r = crossValidate(
    [
      { id: 'd1', byModel: { boltz: goodDesign, protenix: goodDesign } },
      { id: 'd2', byModel: { boltz: goodDesign, protenix: { ...goodDesign, iptm: 0.1 } } },
      { id: 'd3', byModel: { boltz: goodDesign } },
    ],
    ['boltz', 'protenix'],
  );
  assert.equal(r.total, 3);
  assert.equal(r.consistent, 1);
  assert.equal(r.perDesign[2].results.protenix.pass, false);
});

test('crossValidate rejects empty model list', () => {
  assert.throws(() => crossValidate([], []), TypeError);
});

/* ---------------- 模型可见算子分派（纯函数层） ---------------- */

test('evaluateRequest dispatches every model-visible mechanism', () => {
  const fingerprint = evaluateRequest({ kind: 'fingerprint', fingerprint: { key_findings: ['x'], evidence: [], protein_pairs: [], pdb_codes: [], context_hook: 'h' } });
  assert.equal(fingerprint.ok, true);
  assert.equal(fingerprint.correction, '');

  assert.deepEqual(evaluateRequest({ kind: 'patch', hydrophobicFraction: 0.6, spreadAngstrom: 5, residueCount: 4 }), { rating: 'Excellent' });
  assert.equal(evaluateRequest({ kind: 'hotspot', epsilonKcalPerMol: -2.5 }).candidate, true);
  assert.equal(evaluateRequest({ kind: 'hotspot', epsilonKcalPerMol: -1.5 }).candidate, false);

  const gates = evaluateRequest({ kind: 'gates', design: { ...goodDesign, iptm: 0.1 } });
  assert.equal(gates.pass, false);
  assert.equal(gates.failures.length, 1);

  assert.equal(evaluateRequest({ kind: 'score', design: { compositeZ: 1, iptm: 0.5, ipsae: 0.25 } }).score, 1.75);

  const diversity = evaluateRequest({
    kind: 'diversity',
    candidates: [
      { id: 'a', sequence: 'ACDEFGHIKL', score: 0.9 },
      { id: 'b', sequence: 'ACDEFGHIKL', score: 0.8 },
    ],
  });
  assert.equal(diversity.picked.length, 1);
  assert.equal(diversity.dropped.length, 1);

  const calibration = evaluateRequest({ kind: 'calibration', hits: 10, pessimisticGpuHours: 60 });
  assert.equal(calibration.verdict, 'SCALE_UP');

  const cross = evaluateRequest({ kind: 'cross_validation', designs: [{ id: 'd1', byModel: { boltz: goodDesign } }], models: ['boltz'] });
  assert.equal(cross.consistent, 1);
  assert.equal(cross.total, 1);
});

test('evaluateRequest rejects unknown kinds and unusable arguments', () => {
  assert.throws(() => evaluateRequest({ kind: 'not_a_mechanism' }), /unknown kind|kind/i);
  assert.throws(() => evaluateRequest({}), /kind/i);
  assert.throws(() => evaluateRequest(null), /kind|object/i);
  assert.throws(() => evaluateRequest({ kind: 'patch', hydrophobicFraction: 'x', spreadAngstrom: 1, residueCount: 1 }), /hydrophobicFraction/);
  assert.throws(() => evaluateRequest({ kind: 'diversity', candidates: 'nope' }), /candidates/);
  assert.throws(() => evaluateRequest({ kind: 'cross_validation', designs: [], models: [] }), /models/i);
});

test('evaluateRequest records validation and gate telemetry only when asked', () => {
  const counters = {
    validationFailures: 0,
    gateEvaluations: 0,
    gatePasses: 0,
    recordValidation(result) {
      if (!result.ok) counters.validationFailures += 1;
    },
    recordGate(result) {
      counters.gateEvaluations += 1;
      if (result.pass) counters.gatePasses += 1;
    },
  };
  evaluateRequest({ kind: 'fingerprint', fingerprint: { key_findings: 'x' } }, counters);
  assert.equal(counters.validationFailures, 1);
  evaluateRequest({ kind: 'fingerprint', fingerprint: { key_findings: ['x'], evidence: [], protein_pairs: [], pdb_codes: [], context_hook: 'h' } }, counters);
  assert.equal(counters.validationFailures, 1);
  evaluateRequest({ kind: 'gates', design: goodDesign }, counters);
  evaluateRequest({ kind: 'gates', design: { ...goodDesign, iptm: 0.1 } }, counters);
  assert.equal(counters.gateEvaluations, 2);
  assert.equal(counters.gatePasses, 1);
  // 未提供 telemetry 时不得崩溃（纯函数调用路径）
  assert.equal(evaluateRequest({ kind: 'gates', design: goodDesign }).pass, true);
});

/* ---------------- 宿主运行时自检：使用已安装实例，不重复 apply ---------------- */

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get('lptEvalService');
  assert.ok(service, 'the installed plugin must provide lptEvalService');
  assert.equal(typeof service.snapshot, 'function');
  assert.equal(typeof service.summary, 'function');

  const definition = ctx.tools.get('lpt_evaluate');
  assert.ok(definition, 'lpt_evaluate must be registered as a model-visible tool');
  assert.equal(typeof definition.execute, 'function');

  let seq = 0;
  const call = async (args) => {
    seq += 1;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `lpt-selftest-${seq}`, name: 'lpt_evaluate', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.equal(batch.results.length, 1);
    return batch.results[0].result;
  };

  const before = service.snapshot();

  const invalid = await call({ kind: 'fingerprint', fingerprint: { key_findings: 'x', context_hook: '' } });
  assert.equal(invalid.isError, false);
  assert.equal(invalid.value.ok, false);
  assert.ok(invalid.value.errors.length >= 2);
  assert.ok(invalid.value.correction.includes('key_findings'));
  assert.equal(service.snapshot().validationFailures, before.validationFailures + 1);

  const gateBefore = service.snapshot();
  const passing = await call({ kind: 'gates', design: { ...goodDesign, dockRmsd: 5.0, iptm: 0.5 } });
  assert.equal(passing.isError, false);
  assert.equal(passing.value.pass, true);
  const failing = await call({ kind: 'gates', design: { ...goodDesign, iptm: 0.49, dockRmsd: 5.1 } });
  assert.equal(failing.value.pass, false);
  assert.equal(failing.value.failures.length, 2);
  const gateAfter = service.snapshot();
  assert.equal(gateAfter.gateEvaluations - gateBefore.gateEvaluations, 2);
  assert.equal(gateAfter.gatePasses - gateBefore.gatePasses, 1);

  const scored = await call({ kind: 'score', design: { compositeZ: 1.2, iptm: 0.8, ipsae: 0.6 } });
  assert.ok(Math.abs(scored.value.score - 2.6) < 1e-9);

  const unknown = await call({ kind: 'not_a_mechanism' });
  assert.equal(unknown.isError, true);

  const summary = service.summary();
  assert.ok(summary.includes('tool failures'), 'summary must expose tool failure telemetry');
  assert.ok(summary.includes('gate pass rate'));

  const assembled = await ctx.systemPrompt.assemble({});
  const entry = (assembled.contexts ?? []).find((c) => c.name === 'lptEvalSummary');
  assert.ok(entry, 'lptEvalSummary context must be part of the assembled prompt');
  assert.ok(String(entry.text).trim().startsWith('[lptEval]'), 'summary text must carry the lptEval prefix');
}