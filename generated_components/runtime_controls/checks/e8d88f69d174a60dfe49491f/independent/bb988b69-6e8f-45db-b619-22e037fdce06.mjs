function makeFeedbackRecords(prefix) {
  // Scores are chosen explicitly: 0.2, 0.9, 0.5, 0.1, 0.8, 0.3, 0.7, 0.4.
  // Descending order gives f2(.9), f5(.8), f7(.7), f3(.5), f8(.4), f6(.3), f1(.2), f4(.1).
  // Therefore top 3 = f2,f5,f7 and bottom 3 = f6,f1,f4; f3 and f8 must be excluded.
  const scores = [0.2, 0.9, 0.5, 0.1, 0.8, 0.3, 0.7, 0.4];
  const records = [];
  for (let index = 0; index < scores.length; index += 1) {
    records.push({
      id: prefix + '-f' + (index + 1),
      code: '// ' + prefix + '-code-' + (index + 1) + '\nfunction synthetic_' + (index + 1) + '() { return ' + (index + 1) + '; }',
      score: scores[index]
    });
  }
  return records;
}

function scopeCandidates(agent) {
  const scopes = ['default'];
  function add(value) {
    if (typeof value === 'string' && value.trim().length > 0 && !scopes.includes(value)) {
      scopes.push(value);
    }
  }
  add(agent?.sessionId);
  add(agent?.session?.id);
  add(agent?.agent?.session?.id);
  add(agent?.id);
  return scopes;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const control = ctx.reflect.get('medFbkControl');
  assert.ok(control, 'medFbkControl service is unavailable');
  assert.equal(typeof control.replaceBank, 'function', 'medFbkControl.replaceBank is unavailable');
  assert.equal(typeof control.setIteration, 'function', 'medFbkControl.setIteration is unavailable');
  assert.equal(typeof control.setEnabled, 'function', 'medFbkControl.setEnabled is unavailable');
  assert.equal(typeof control.reset, 'function', 'medFbkControl.reset is unavailable');

  const token = globalThis.crypto.randomUUID();
  const records = makeFeedbackRecords(token);
  // Selected indexes above: top f2,f5,f7 (indexes 1,4,6) and bottom f6,f1,f4 (indexes 5,0,3).
  const selectedIndexes = [1, 4, 6, 5, 0, 3];
  const excludedIndexes = [2, 7];

  const readPrompt = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));

  control.reset();
  try {
    const invalid = control.replaceBank([
      { id: 'dup-' + token, code: 'function dupA() {}', score: 1 },
      { id: 'dup-' + token, code: 'function dupB() {}', score: 2 }
    ]);
    assert.equal(invalid.ok, false, 'duplicate function bank ids must be rejected');
    assert.ok(typeof invalid.reason === 'string' && invalid.reason.length > 0, 'rejected bank must include a reason');

    const replaced = control.replaceBank(records);
    assert.equal(replaced.ok, true, 'valid function bank must be accepted');
    assert.equal(replaced.count, records.length, 'valid function bank count must match');

    control.setIteration(2);
    control.setEnabled(false);
    const disabledText = await readPrompt();
    assert.equal(disabledText.includes(token), false, 'disabled Function Bank must not inject feedback');

    control.setIteration(1);
    control.setEnabled(true);
    const firstIterationText = await readPrompt();
    assert.equal(firstIterationText.includes(token), false, 'first iteration must not inject feedback');

    control.setIteration(2);
    const enabledText = await readPrompt();
    for (const index of selectedIndexes) {
      assert.equal(enabledText.includes(token + '-f' + (index + 1)), true, 'selected function id must be injected');
      assert.equal(enabledText.includes(token + '-code-' + (index + 1)), true, 'selected function code must be injected');
    }
    for (const index of excludedIndexes) {
      assert.equal(enabledText.includes(token + '-f' + (index + 1)), false, 'unselected function id must not be injected');
      assert.equal(enabledText.includes(token + '-code-' + (index + 1)), false, 'unselected function code must not be injected');
    }

    control.setEnabled(false);
    const disabledAgainText = await readPrompt();
    assert.equal(disabledAgainText.includes(token), false, 'disabling Function Bank must suppress feedback injection');

    control.setEnabled(true);
    control.setIteration(2);
    const shortBank = control.replaceBank(records.slice(0, 5));
    assert.equal(shortBank.ok, true, 'short valid bank must be accepted');
    const shortBankText = await readPrompt();
    assert.equal(shortBankText.includes(token), false, 'bank with fewer than six functions must not inject feedback');
  } finally {
    control.reset();
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  assert.equal(typeof runTask, 'function', 'runTask is unavailable');
  const control = ctx.reflect.get('medFbkControl');
  assert.ok(control, 'medFbkControl service is unavailable');

  const runBaseToken = globalThis.crypto.randomUUID();

  async function runCase(enabled, suffix) {
    const caseToken = runBaseToken + '-' + suffix;
    const records = makeFeedbackRecords(caseToken);
    const selectedIndexes = [1, 4, 6, 5, 0, 3];
    const excludedIndexes = [2, 7];
    const touchedScopes = new Set();

    try {
      const result = await runTask({
        prompt: 'Answer with a short confirmation using the injected context.',
        responses: ['Done.'],
        before: (agent) => {
          const scopes = scopeCandidates(agent);
          for (const scope of scopes) {
            touchedScopes.add(scope);
            control.replaceBank(records, scope);
            control.setIteration(2, scope);
            control.setEnabled(enabled, scope);
          }
        }
      });

      assert.ok(Array.isArray(result?.requests) && result.requests.length >= 1, 'runTask must produce at least one request');
      const requestText = JSON.stringify(result.requests);

      if (enabled) {
        for (const index of selectedIndexes) {
          assert.equal(requestText.includes(caseToken + '-f' + (index + 1)), true, 'enabled turn must include selected function id');
          assert.equal(requestText.includes(caseToken + '-code-' + (index + 1)), true, 'enabled turn must include selected function code');
        }
        for (const index of excludedIndexes) {
          assert.equal(requestText.includes(caseToken + '-f' + (index + 1)), false, 'enabled turn must exclude unselected function id');
          assert.equal(requestText.includes(caseToken + '-code-' + (index + 1)), false, 'enabled turn must exclude unselected function code');
        }
      } else {
        assert.equal(requestText.includes(caseToken), false, 'disabled turn must not include Function Bank feedback');
      }
    } finally {
      for (const scope of touchedScopes) {
        control.reset(scope);
      }
      control.reset();
    }
  }

  await runCase(false, 'off');
  await runCase(true, 'on');
}
