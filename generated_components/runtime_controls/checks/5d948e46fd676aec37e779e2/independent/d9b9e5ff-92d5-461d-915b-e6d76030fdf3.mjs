export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const svc = ctx.reflect.get('postprocessFormatDedup');
  assert.ok(svc && typeof svc.processDelivery === 'function', 'postprocessFormatDedup.processDelivery must be registered');
  assert.ok(typeof svc.readOutputMap === 'function', 'postprocessFormatDedup.readOutputMap must be registered');
  assert.ok(typeof svc.clearSession === 'function', 'postprocessFormatDedup.clearSession must be registered');

  const sids = [];
  function sid(tag) {
    const id = 'pp-' + tag + '-' + globalThis.crypto.randomUUID();
    sids.push(id);
    return id;
  }

  try {
    const sidFormat = sid('format');
    const draftYes = 'The conclusion is yes.';
    const formatOnly = svc.processDelivery({
      sessionId: sidFormat,
      inputKey: 'K-F1',
      draft: draftYes,
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(formatOnly.deliveryText, 'YES', 'format switch must map natural-language yes to allowed label');
    assert.equal(formatOnly.formatApplied, true, 'format calibration must report applied');
    assert.equal(formatOnly.dedupApplied, false, 'dedup must remain off when switch is false');
    assert.equal(formatOnly.mapWrite, false, 'dedup off must not write mapping');
    assert.equal(formatOnly.errors.length, 0, 'valid format-only input must not report errors');
    assert.equal(svc.readOutputMap(sidFormat).length, 0, 'dedup off must not create a mapping entry');

    const sidPattern = sid('pattern');
    const patternResult = svc.processDelivery({
      sessionId: sidPattern,
      inputKey: 'K-P1',
      draft: 'answer is beta',
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: patternSchema(),
      standardize: spaceSpec()
    });
    assert.equal(patternResult.deliveryText, 'B', 'format switch must map matched conclusion into allowed answer pattern');
    assert.equal(patternResult.formatApplied, true, 'allowedPattern mapping must report applied');
    assert.equal(patternResult.errors.length, 0, 'valid allowedPattern mapping must not report errors');

    const sidNoMatch = sid('nomatch');
    const noMatchDraft = 'The conclusion is unclear.';
    const noMatch = svc.processDelivery({
      sessionId: sidNoMatch,
      inputKey: 'K-N1',
      draft: noMatchDraft,
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(noMatch.deliveryText, noMatchDraft, 'unmatched draft must pass through unchanged');
    assert.equal(noMatch.formatApplied, false, 'unmatched draft must not be marked applied');
    assert.equal(noMatch.errors.length, 0, 'no-match is not a schema error');

    const sidAmbig = sid('ambig');
    const ambigDraft = 'yes or no';
    const ambig = svc.processDelivery({
      sessionId: sidAmbig,
      inputKey: 'K-A1',
      draft: ambigDraft,
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(ambig.deliveryText, ambigDraft, 'ambiguous multi-rule match must pass through unchanged');
    assert.equal(ambig.formatApplied, false, 'ambiguous match must not be applied');

    const sidInvalidOut = sid('invalidout');
    const invalidOutDraft = 'maybe';
    const invalidOutSchema = {
      allowedLabels: ['YES'],
      rules: [{ regex: 'maybe', flags: 'i', output: 'MAYBE' }]
    };
    const invalidOut = svc.processDelivery({
      sessionId: sidInvalidOut,
      inputKey: 'K-O1',
      draft: invalidOutDraft,
      formatSwitch: true,
      dedupSwitch: false,
      answerSchema: invalidOutSchema,
      standardize: spaceSpec()
    });
    assert.equal(invalidOut.deliveryText, invalidOutDraft, 'mapped output outside allowed schema must not replace draft');
    assert.equal(invalidOut.formatApplied, false, 'invalid mapped output must not be applied');

    const sidNoSchema = sid('noschema');
    const noSchemaDraft = 'The conclusion is yes.';
    const noSchema = svc.processDelivery({
      sessionId: sidNoSchema,
      inputKey: 'K-S1',
      draft: noSchemaDraft,
      formatSwitch: true,
      dedupSwitch: false,
      standardize: spaceSpec()
    });
    assert.equal(noSchema.deliveryText, noSchemaDraft, 'missing answerSchema must keep draft unchanged');
    assert.equal(noSchema.formatApplied, false, 'missing answerSchema must disable format calibration');
    assert.ok(noSchema.errors.length > 0, 'missing answerSchema must report an error');

    const sidDedup = sid('dedup');
    const firstDedup = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: '  Repeat   Value  ',
      formatSwitch: false,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(firstDedup.deliveryText, 'Repeat Value', 'dedup miss must standardize and deliver');
    assert.equal(firstDedup.formatApplied, false, 'format switch off must not format');
    assert.equal(firstDedup.dedupApplied, true, 'dedup miss must apply standardization');
    assert.equal(firstDedup.dedupHit, false, 'first input key must be a dedup miss');
    assert.equal(firstDedup.mapWrite, true, 'successful standardization must write mapping');
    assert.equal(mapValue(svc.readOutputMap(sidDedup), 'Q-1', assert), 'Repeat Value', 'mapping must store standardized text');

    const secondDedup = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: 'Another   draft',
      formatSwitch: false,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(secondDedup.deliveryText, 'Repeat Value', 'dedup hit must repeat first standardized output');
    assert.equal(secondDedup.dedupApplied, true, 'dedup hit must report applied');
    assert.equal(secondDedup.dedupHit, true, 'repeated input key must hit the session mapping');
    assert.equal(secondDedup.mapWrite, false, 'dedup hit must not overwrite mapping');
    assert.equal(mapValue(svc.readOutputMap(sidDedup), 'Q-1', assert), 'Repeat Value', 'dedup hit must preserve stored mapping');

    const offWithExistingDraft = 'Unmapped   different   draft';
    const offWithExisting = svc.processDelivery({
      sessionId: sidDedup,
      inputKey: 'Q-1',
      draft: offWithExistingDraft,
      formatSwitch: false,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(offWithExisting.deliveryText, offWithExistingDraft, 'both switches off must pass draft through even when mapping exists');
    assert.equal(offWithExisting.dedupApplied, false, 'dedup off must not read existing mapping');
    assert.equal(offWithExisting.dedupHit, false, 'dedup off must not report a hit');
    assert.equal(mapValue(svc.readOutputMap(sidDedup), 'Q-1', assert), 'Repeat Value', 'dedup off must not modify existing mapping');

    svc.clearSession(sidDedup);
    assert.equal(svc.readOutputMap(sidDedup).length, 0, 'clearSession must remove the session mapping');

    const sidIndependent = sid('independent');
    const missingSchemaWithDedup = svc.processDelivery({
      sessionId: sidIndependent,
      inputKey: 'K-I1',
      draft: '  hmm  ',
      formatSwitch: true,
      dedupSwitch: true,
      standardize: spaceSpec()
    });
    assert.equal(missingSchemaWithDedup.deliveryText, 'hmm', 'dedup must still standardize when format schema is missing');
    assert.equal(missingSchemaWithDedup.formatApplied, false, 'missing schema must disable format only');
    assert.equal(missingSchemaWithDedup.dedupApplied, true, 'dedup must remain independently active');
    assert.equal(missingSchemaWithDedup.mapWrite, true, 'dedup standardization must write mapping');
    assert.ok(missingSchemaWithDedup.errors.length > 0, 'missing schema must still be reported');
    assert.equal(mapValue(svc.readOutputMap(sidIndependent), 'K-I1', assert), 'hmm', 'dedup mapping must store the standardized text');

    const sidNoStd = sid('nostd');
    const noStd = svc.processDelivery({
      sessionId: sidNoStd,
      inputKey: 'K-T1',
      draft: '  yes  ',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema()
    });
    assert.equal(noStd.deliveryText, 'YES', 'format must still apply when standardize is missing');
    assert.equal(noStd.formatApplied, true, 'format application must be independent of dedup configuration');
    assert.equal(noStd.dedupApplied, false, 'missing standardize must disable dedup');
    assert.equal(noStd.mapWrite, false, 'missing standardize must not write mapping');
    assert.ok(noStd.errors.length > 0, 'missing standardize must be reported');
    assert.equal(svc.readOutputMap(sidNoStd).length, 0, 'missing standardize must not create mapping');

    const sidBoth = sid('both');
    const bothFirst = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'B-1',
      draft: '  I select yes.  ',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(bothFirst.deliveryText, 'YES', 'both switches on must format then standardize');
    assert.equal(bothFirst.formatApplied, true, 'both switches on must report format applied');
    assert.equal(bothFirst.dedupApplied, true, 'both switches on must report dedup applied');
    assert.equal(mapValue(svc.readOutputMap(sidBoth), 'B-1', assert), 'YES', 'both switches on must store formatted text');

    const bothSecond = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'B-1',
      draft: 'I select no.',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(bothSecond.deliveryText, 'YES', 'dedup hit must override a later conflicting formatted draft');
    assert.equal(bothSecond.dedupHit, true, 'repeated input with both switches on must hit mapping');

    const sidOff = sid('off');
    const offDraft = 'The conclusion is yes.';
    const bothOff = svc.processDelivery({
      sessionId: sidOff,
      inputKey: 'K-OFF1',
      draft: offDraft,
      formatSwitch: false,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(bothOff.deliveryText, offDraft, 'both switches off must deliver Analyst draft unchanged');
    assert.equal(bothOff.formatApplied, false, 'both switches off must not format');
    assert.equal(bothOff.dedupApplied, false, 'both switches off must not standardize');
    assert.equal(bothOff.mapWrite, false, 'both switches off must not write mapping');
    assert.equal(bothOff.errors.length, 0, 'both switches off with valid config must not report errors');
    assert.equal(svc.readOutputMap(sidOff).length, 0, 'both switches off must not create mapping');

    const sidBadSwitch = sid('badswitch');
    const badSwitch = svc.processDelivery({
      sessionId: sidBadSwitch,
      inputKey: 'K-BAD1',
      draft: 'yes',
      formatSwitch: 'on',
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(badSwitch.deliveryText, 'yes', 'invalid format switch must fail closed and keep draft');
    assert.equal(badSwitch.formatApplied, false, 'invalid format switch must not apply format');
    assert.ok(badSwitch.errors.length > 0, 'invalid format switch must be reported');

    const noSession = svc.processDelivery({
      inputKey: 'K-NS1',
      draft: 'yes',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(noSession.deliveryText, 'YES', 'format must still apply when sessionId is missing');
    assert.equal(noSession.formatApplied, true, 'format must not depend on sessionId');
    assert.equal(noSession.dedupApplied, false, 'missing sessionId must disable dedup');
    assert.ok(noSession.errors.length > 0, 'missing sessionId must be reported');

    const sidNoKey = sid('nokey');
    const noKey = svc.processDelivery({
      sessionId: sidNoKey,
      draft: 'yes',
      formatSwitch: false,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(noKey.deliveryText, 'yes', 'missing inputKey must keep draft unchanged when format is off');
    assert.equal(noKey.dedupApplied, false, 'missing inputKey must disable dedup');
    assert.equal(noKey.mapWrite, false, 'missing inputKey must not write mapping');
    assert.ok(noKey.errors.length > 0, 'missing inputKey must be reported');
    assert.equal(svc.readOutputMap(sidNoKey).length, 0, 'missing inputKey must not create mapping');
  } finally {
    for (const item of sids) {
      svc.clearSession(item);
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'evaluationFeedback') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const taskResult = await runTask({
    prompt: '请基于当前上下文仅回复“简短完成确认”，不要调用任何工具。',
    responses: ['简短完成确认']
  });
  assert.ok(taskResult && Array.isArray(taskResult.requests), 'runTask must return requests array');
  assert.ok(taskResult.requests.length >= 1, 'runTask must produce at least one model request');

  const svc = ctx.reflect.get('postprocessFormatDedup');
  assert.ok(svc && typeof svc.processDelivery === 'function', 'postprocessFormatDedup.processDelivery must be available in integrated host');
  assert.ok(typeof svc.readOutputMap === 'function', 'postprocessFormatDedup.readOutputMap must be available in integrated host');
  assert.ok(typeof svc.clearSession === 'function', 'postprocessFormatDedup.clearSession must be available in integrated host');

  const sids = [];
  function sid(tag) {
    const id = 'ppi-' + tag + '-' + globalThis.crypto.randomUUID();
    sids.push(id);
    return id;
  }

  try {
    const sidBoth = sid('both');
    const first = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'INT-1',
      draft: '  I select yes.  ',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(first.deliveryText, 'YES', 'integrated format+dedup must calibrate draft into allowed label');
    assert.equal(first.formatApplied, true, 'integrated format calibration must be observable');
    assert.equal(first.dedupApplied, true, 'integrated dedup must be observable');
    assert.equal(first.dedupHit, false, 'first integrated input key must be a dedup miss');
    assert.equal(first.mapWrite, true, 'integrated dedup miss must execute the mapping write');
    assert.equal(mapValue(svc.readOutputMap(sidBoth), 'INT-1', assert), 'YES', 'integrated dedup must persist session mapping');

    const second = svc.processDelivery({
      sessionId: sidBoth,
      inputKey: 'INT-1',
      draft: 'I select no.',
      formatSwitch: true,
      dedupSwitch: true,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(second.deliveryText, 'YES', 'integrated repeated input must deliver the stored standardized output');
    assert.equal(second.dedupHit, true, 'integrated repeated input must hit the mapping');
    assert.equal(second.mapWrite, false, 'integrated dedup hit must not execute the mapping write');
    assert.equal(mapValue(svc.readOutputMap(sidBoth), 'INT-1', assert), 'YES', 'integrated dedup hit must preserve stored session mapping');

    const sidOff = sid('off');
    const offDraft = 'The conclusion is yes.';
    const off = svc.processDelivery({
      sessionId: sidOff,
      inputKey: 'INT-OFF1',
      draft: offDraft,
      formatSwitch: false,
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(off.deliveryText, offDraft, 'integrated switches off must pass through draft unchanged');
    assert.equal(off.formatApplied, false, 'integrated format off must not map');
    assert.equal(off.dedupApplied, false, 'integrated dedup off must not standardize');
    assert.equal(svc.readOutputMap(sidOff).length, 0, 'integrated switches off must not write mapping');

    const sidBad = sid('bad');
    const bad = svc.processDelivery({
      sessionId: sidBad,
      inputKey: 'INT-BAD1',
      draft: 'yes',
      formatSwitch: 'true',
      dedupSwitch: false,
      answerSchema: yesNoSchema(),
      standardize: spaceSpec()
    });
    assert.equal(bad.deliveryText, 'yes', 'integrated invalid switch must fail closed');
    assert.equal(bad.formatApplied, false, 'integrated invalid switch must not apply format');
    assert.ok(bad.errors.length > 0, 'integrated invalid switch must be reported');
  } finally {
    for (const item of sids) {
      svc.clearSession(item);
    }
  }
}

function yesNoSchema() {
  return {
    allowedLabels: ['YES', 'NO'],
    rules: [
      { regex: '\\byes\\b', flags: 'i', output: 'YES' },
      { regex: '\\bno\\b', flags: 'i', output: 'NO' }
    ]
  };
}

function patternSchema() {
  return {
    allowedPatterns: [{ regex: 'A|B' }],
    rules: [
      { regex: '\\bbeta\\b', flags: 'i', output: 'B' }
    ]
  };
}

function spaceSpec() {
  return {
    rules: [
      { regex: '\\s+', flags: 'g', replacement: ' ' },
      { regex: '^\\s+|\\s+$', flags: 'g', replacement: '' }
    ]
  };
}

function mapValue(entries, key, assert) {
  assert.ok(Array.isArray(entries), 'readOutputMap must return an array');
  for (const entry of entries) {
    if (Array.isArray(entry) && entry[0] === key) {
      return entry[1];
    }
  }
  return undefined;
}
