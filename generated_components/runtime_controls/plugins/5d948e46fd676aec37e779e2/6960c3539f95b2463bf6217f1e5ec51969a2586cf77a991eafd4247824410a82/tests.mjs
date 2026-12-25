// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { name, inject, calibrateFormat, standardizeOutput, runPostprocess } from './index.mjs';

const formatSchema = {
  allowedLabels: ['YES', 'NO'],
  rules: [
    { regex: '\\byes\\b', flags: 'i', output: 'YES' },
    { regex: '\\bno\\b', flags: 'i', output: 'NO' }
  ]
};

const normSpec = {
  rules: [
    { regex: '\\s+', flags: 'g', replacement: ' ' },
    { regex: '^\\s+|\\s+$', flags: 'g', replacement: '' }
  ]
};

function uniqueId() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return nodeRandomUUID();
}

test('plugin-exports', () => {
  assert.equal(name, 'postprocess-format-dedup-switch');
  assert.deepStrictEqual(inject, []);
});

test('positive', () => {
  const map = new Map();
  const first = runPostprocess({
    sessionId: 'unit-positive',
    inputKey: 'Q-1',
    draft: 'The conclusion is yes.',
    formatSwitch: true,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, map);
  assert.equal(first.deliveryText, 'YES');
  assert.equal(first.formatApplied, true);
  assert.equal(first.dedupApplied, true);
  assert.equal(first.dedupHit, false);
  assert.equal(first.mapWrite, true);
  assert.deepStrictEqual(first.errors, []);
  assert.deepStrictEqual(Array.from(map.entries()), [['Q-1', 'YES']]);

  const second = runPostprocess({
    sessionId: 'unit-positive',
    inputKey: 'Q-1',
    draft: 'The conclusion is no.',
    formatSwitch: true,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, map);
  assert.equal(second.deliveryText, 'YES');
  assert.equal(second.formatApplied, true);
  assert.equal(second.dedupApplied, true);
  assert.equal(second.dedupHit, true);
  assert.equal(second.mapWrite, false);
  assert.deepStrictEqual(Array.from(map.entries()), [['Q-1', 'YES']]);
});

test('negative', () => {
  const fresh = new Map();
  const draft = 'The conclusion is yes.';
  const freshResult = runPostprocess({
    sessionId: 'unit-negative-a',
    inputKey: 'Q-1',
    draft,
    formatSwitch: false,
    dedupSwitch: false,
    answerSchema: formatSchema,
    standardize: normSpec
  }, fresh);
  assert.equal(freshResult.deliveryText, draft);
  assert.equal(freshResult.formatApplied, false);
  assert.equal(freshResult.dedupApplied, false);
  assert.equal(freshResult.dedupHit, false);
  assert.equal(freshResult.mapWrite, false);
  assert.deepStrictEqual(freshResult.errors, []);
  assert.equal(fresh.size, 0);

  const seeded = new Map([['Q-1', 'YES']]);
  const seededResult = runPostprocess({
    sessionId: 'unit-negative-b',
    inputKey: 'Q-1',
    draft,
    formatSwitch: false,
    dedupSwitch: false,
    answerSchema: formatSchema,
    standardize: normSpec
  }, seeded);
  assert.equal(seededResult.deliveryText, draft);
  assert.equal(seededResult.formatApplied, false);
  assert.equal(seededResult.dedupApplied, false);
  assert.equal(seededResult.dedupHit, false);
  assert.deepStrictEqual(Array.from(seeded.entries()), [['Q-1', 'YES']]);
});

test('format-calibration-guards', () => {
  let res = calibrateFormat('The answer is yes.', formatSchema);
  assert.equal(res.text, 'YES');
  assert.equal(res.applied, true);
  assert.equal(res.reason, 'matched');

  res = calibrateFormat('The evidence is inconclusive.', formatSchema);
  assert.equal(res.text, 'The evidence is inconclusive.');
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'no-match');

  res = calibrateFormat('yes or no', formatSchema);
  assert.equal(res.text, 'yes or no');
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'ambiguous');

  res = calibrateFormat('maybe', { allowedLabels: ['YES'], rules: [{ regex: 'maybe', output: 'MAYBE' }] });
  assert.equal(res.text, 'maybe');
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'invalid-output');

  res = calibrateFormat('answer is beta', { allowedPatterns: [{ regex: 'A|B' }], rules: [{ regex: 'beta', output: 'B' }] });
  assert.equal(res.text, 'B');
  assert.equal(res.applied, true);

  res = calibrateFormat('x', { allowedLabels: ['YES'], rules: [{ regex: '(', output: 'YES' }] });
  assert.equal(res.text, 'x');
  assert.equal(res.applied, false);
  assert.equal(res.reason, 'invalid-schema');
  assert.ok(res.errors.length > 0);

  res = calibrateFormat('x', undefined);
  assert.equal(res.text, 'x');
  assert.equal(res.applied, false);
  assert.deepStrictEqual(res.errors, ['missing:answerSchema']);
});

test('standardization-guards', () => {
  let res = standardizeOutput('  a   b  ', normSpec);
  assert.equal(res.text, 'a b');
  assert.equal(res.applied, true);

  res = standardizeOutput('abc', undefined);
  assert.equal(res.text, 'abc');
  assert.equal(res.applied, false);
  assert.deepStrictEqual(res.errors, ['missing:standardize']);

  res = standardizeOutput('abc', { rules: [] });
  assert.equal(res.text, 'abc');
  assert.equal(res.applied, false);
  assert.ok(res.errors.length > 0);

  res = standardizeOutput('abc', { rules: [{ regex: 'a', flags: 'g', replacement: 'X' }, { regex: '(', replacement: '' }] });
  assert.equal(res.text, 'abc');
  assert.equal(res.applied, false);
  assert.ok(res.errors.length > 0);

  res = standardizeOutput('a-a', { rules: [{ regex: 'a', flags: 'g', replacement: 'X' }] });
  assert.equal(res.text, 'X-X');
  assert.equal(res.applied, true);
});

test('dedup-and-input-guards', () => {
  const map = new Map();
  const first = runPostprocess({
    sessionId: 'unit-dedup',
    inputKey: 'K-1',
    draft: '  raw   answer  ',
    formatSwitch: false,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, map);
  assert.equal(first.deliveryText, 'raw answer');
  assert.equal(first.formatApplied, false);
  assert.equal(first.dedupApplied, true);
  assert.equal(first.mapWrite, true);
  const second = runPostprocess({
    sessionId: 'unit-dedup',
    inputKey: 'K-1',
    draft: 'different',
    formatSwitch: false,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, map);
  assert.equal(second.deliveryText, 'raw answer');
  assert.equal(second.dedupHit, true);
  assert.equal(second.mapWrite, false);

  const mapMissingKey = new Map();
  const missingKey = runPostprocess({
    sessionId: 'unit-missing-key',
    draft: 'yes',
    formatSwitch: true,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, mapMissingKey);
  assert.equal(missingKey.deliveryText, 'YES');
  assert.equal(missingKey.formatApplied, true);
  assert.equal(missingKey.dedupApplied, false);
  assert.ok(missingKey.errors.includes('missing:inputKey'));
  assert.equal(mapMissingKey.size, 0);

  const mapNoSchema = new Map();
  const noSchema = runPostprocess({
    sessionId: 'unit-no-schema',
    inputKey: 'K-2',
    draft: '  hmm  ',
    formatSwitch: true,
    dedupSwitch: true,
    standardize: normSpec
  }, mapNoSchema);
  assert.equal(noSchema.deliveryText, 'hmm');
  assert.equal(noSchema.formatApplied, false);
  assert.equal(noSchema.dedupApplied, true);
  assert.ok(noSchema.errors.includes('missing:answerSchema'));
  assert.deepStrictEqual(Array.from(mapNoSchema.entries()), [['K-2', 'hmm']]);

  const mapNoStd = new Map();
  const noStd = runPostprocess({
    sessionId: 'unit-no-std',
    inputKey: 'K-3',
    draft: '  yes  ',
    formatSwitch: true,
    dedupSwitch: true,
    answerSchema: formatSchema
  }, mapNoStd);
  assert.equal(noStd.deliveryText, 'YES');
  assert.equal(noStd.dedupApplied, false);
  assert.ok(noStd.errors.includes('missing:standardize'));
  assert.equal(mapNoStd.size, 0);

  const noSession = runPostprocess({
    inputKey: 'K-4',
    draft: 'yes',
    formatSwitch: true,
    dedupSwitch: true,
    answerSchema: formatSchema,
    standardize: normSpec
  }, new Map());
  assert.equal(noSession.deliveryText, 'YES');
  assert.equal(noSession.dedupApplied, false);
  assert.ok(noSession.errors.includes('missing:sessionId'));

  const invalidSwitch = runPostprocess({
    sessionId: 'unit-invalid-switch',
    draft: 'yes',
    formatSwitch: 'true',
    dedupSwitch: false,
    answerSchema: formatSchema
  }, new Map());
  assert.equal(invalidSwitch.deliveryText, 'yes');
  assert.equal(invalidSwitch.formatApplied, false);
  assert.ok(invalidSwitch.errors.includes('invalid:formatSwitch'));

  const invalidDraft = runPostprocess({ draft: 42, formatSwitch: true, dedupSwitch: true }, new Map());
  assert.equal(invalidDraft.deliveryText, null);
  assert.deepStrictEqual(invalidDraft.errors, ['invalid:draft']);
});

export async function runtimeCheck(ctx, assert) {
  const svc = ctx.reflect.get('postprocessFormatDedup');
  assert.ok(svc && typeof svc.processDelivery === 'function', 'postprocess service must be registered');
  assert.ok(typeof svc.readOutputMap === 'function', 'readOutputMap must be registered');
  assert.ok(typeof svc.clearSession === 'function', 'clearSession must be registered');
  const sids = [];
  const newSid = (tag) => {
    const id = 'pp-' + tag + '-' + uniqueId();
    sids.push(id);
    return id;
  };
  try {
    const sidFormat = newSid('format');
    const formatOnly = svc.processDelivery({
      sessionId: sidFormat,
      draft: 'The conclusion is yes.',
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: formatSchema,
      inputKey: 'K-1',
      standardize: normSpec
    });
    assert.equal(formatOnly.deliveryText, 'YES', 'format switch must recalibrate draft');
    assert.equal(formatOnly.formatApplied, true, 'format calibration must report applied');
    assert.equal(formatOnly.dedupApplied, false, 'dedup must stay off');
    assert.deepEqual(svc.readOutputMap(sidFormat), [], 'dedup off must not write mapping');

    const sidOff = newSid('off');
    const draft = 'The conclusion is yes.';
    const off = svc.processDelivery({
      sessionId: sidOff,
      draft,
      formatSwitch: false,
      dedupSwitch: false,
      answerSchema: formatSchema,
      inputKey: 'K-1',
      standardize: normSpec
    });
    assert.equal(off.deliveryText, draft, 'both switches off must pass draft through');
    assert.equal(off.formatApplied, false, 'format off must not map');
    assert.equal(off.dedupApplied, false, 'dedup off must not rewrite');
    assert.deepEqual(svc.readOutputMap(sidOff), [], 'both off must not write mapping');

    const sidDedup = newSid('dedup');
    const d1 = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: '  Repeat   Value  ',
      formatSwitch: false,
      dedupSwitch: true,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(d1.deliveryText, 'Repeat Value', 'dedup miss must standardize and deliver');
    assert.equal(d1.dedupApplied, true, 'dedup miss must apply');
    assert.equal(d1.mapWrite, true, 'dedup miss must write mapping');
    assert.deepEqual(svc.readOutputMap(sidDedup), [['Q-1', 'Repeat Value']], 'mapping must be observable');
    const d2 = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: 'Another   draft',
      formatSwitch: false,
      dedupSwitch: true,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(d2.deliveryText, 'Repeat Value', 'dedup hit must repeat first standardized text');
    assert.equal(d2.dedupHit, true, 'dedup hit must be reported');

    const sidBoth = newSid('both');
    const b1 = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'B-1',
      draft: 'I select yes.',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(b1.deliveryText, 'YES', 'both on must format then standardize');
    assert.deepEqual(svc.readOutputMap(sidBoth), [['B-1', 'YES']], 'both on must write formatted mapping');
    const b2 = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'B-1',
      draft: 'I select no.',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(b2.deliveryText, 'YES', 'both on dedup hit must override new draft');
    assert.equal(b2.dedupHit, true, 'both on dedup hit must be reported');

    const offWithExisting = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: 'Unmapped   different   draft',
      formatSwitch: false,
      dedupSwitch: false,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(offWithExisting.deliveryText, 'Unmapped   different   draft', 'dedup off must not read existing mapping');
    assert.deepEqual(svc.readOutputMap(sidDedup), [['Q-1', 'Repeat Value']], 'dedup off must not change mapping');

    const sidInvalid = newSid('invalid');
    const invalid = svc.processDelivery({
      sessionId: sidInvalid,
      draft: 'yes',
      formatSwitch: 'on',
      dedupSwitch: false,
      answerSchema: formatSchema,
      standardize: normSpec
    });
    assert.equal(invalid.deliveryText, 'yes', 'invalid switch must fail closed');
    assert.ok(Array.isArray(invalid.errors) && invalid.errors.includes('invalid:formatSwitch'), 'invalid switch must be reported');
  } finally {
    for (const sid of sids) svc.clearSession(sid);
  }
}
