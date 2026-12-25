const HISTORY_START = '[medDedupeHistoryImages history start]';
const HISTORY_END = '[medDedupeHistoryImages history end]';
const CURRENT_START = '[medDedupeHistoryImages current images start]';
const CURRENT_END = '[medDedupeHistoryImages current images end]';

function stringify(value) {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch (_error) {
    return String(value);
  }
}

function extractBlock(assert, text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, 'missing marker ' + startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, 'missing marker ' + endMarker);
  return text.slice(start + startMarker.length, end);
}

function agentSessionId(agent) {
  if (!agent || typeof agent !== 'object') return null;
  if (agent.session && typeof agent.session.id === 'string' && agent.session.id.length > 0) {
    return agent.session.id;
  }
  if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) {
    return agent.sessionId;
  }
  if (typeof agent.id === 'string' && agent.id.length > 0) {
    return agent.id;
  }
  return null;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = await ctx.reflect.get('medDedupeHistoryImages');
  assert.ok(
    service &&
      typeof service.update === 'function' &&
      typeof service.get === 'function' &&
      typeof service.clear === 'function' &&
      typeof service.clearAll === 'function',
    'medDedupeHistoryImages service must expose update, get, clear and clearAll'
  );

  const token = String(globalThis.crypto.randomUUID());
  const duplicate = 'ENC_DUP_CHECK_' + token;
  const historicalOnly = 'ENC_OLD_CHECK_' + token;
  const currentOnly = 'ENC_CUR_CHECK_' + token;
  const questionText = 'QUESTION_TEXT_CHECK_' + token;
  const answerText = 'ANSWER_TEXT_CHECK_' + token;
  const followText = 'FOLLOW_TEXT_CHECK_' + token;

  try {
    service.clearAll();
    assert.equal(service.get({}), null, 'default slot must start empty');

    const history = [
      { role: 'user', text: questionText, images: [duplicate, historicalOnly], meta: { id: 'm1-' + token } },
      { role: 'model', text: answerText, images: [duplicate] },
      { role: 'user', text: followText, images: [duplicate] }
    ];
    const currentImages = [duplicate, currentOnly];
    const prunedExpected = [
      { role: 'user', text: questionText, images: [historicalOnly], meta: { id: 'm1-' + token } },
      { role: 'model', text: answerText, images: [] },
      { role: 'user', text: followText, images: [] }
    ];
    const negativeExpected = [
      { role: 'user', text: questionText, images: [duplicate, historicalOnly], meta: { id: 'm1-' + token } },
      { role: 'model', text: answerText, images: [duplicate] },
      { role: 'user', text: followText, images: [duplicate] }
    ];

    const positive = service.update({
      history,
      currentQuestionImages: currentImages,
      isPathChatPlus: true,
      memoryRequiresPrune: true
    });
    assert.equal(positive.applied, true, 'positive update must apply pruning');
    assert.equal(positive.removedCount, 3, 'all three historical duplicate occurrences must be pruned');
    assert.deepEqual(positive.history, prunedExpected, 'pruned history must keep text, roles, order, extra fields and non-duplicate images');
    assert.deepEqual(positive.currentQuestionImages, [duplicate, currentOnly], 'current question images must be preserved');
    assert.deepEqual(history[0].images, [duplicate, historicalOnly], 'input history must not be mutated');

    const positiveAssembled = stringify(await ctx.systemPrompt.assemble({}));
    const positiveHistoryBlock = extractBlock(assert, positiveAssembled, HISTORY_START, HISTORY_END);
    const positiveCurrentBlock = extractBlock(assert, positiveAssembled, CURRENT_START, CURRENT_END);
    assert.ok(positiveHistoryBlock.includes(questionText), 'positive assembly must retain question text');
    assert.ok(positiveHistoryBlock.includes(answerText), 'positive assembly must retain answer text');
    assert.ok(positiveHistoryBlock.includes(followText), 'positive assembly must retain follow-up text');
    assert.ok(positiveHistoryBlock.includes(historicalOnly), 'positive assembly must retain non-duplicate historical image');
    assert.ok(!positiveHistoryBlock.includes(duplicate), 'positive assembly must remove duplicate historical image');
    assert.ok(positiveCurrentBlock.includes(duplicate), 'positive assembly must retain duplicate image in current question');
    assert.ok(positiveCurrentBlock.includes(currentOnly), 'positive assembly must retain other current images');

    const base = {
      history: [{ role: 'user', text: 'base-' + token }],
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    };
    assert.throws(() => service.update({
      history: base.history,
      currentQuestionImages: base.currentQuestionImages,
      memoryRequiresPrune: true
    }), /isPathChatPlus/);
    assert.throws(() => service.update({
      history: base.history,
      currentQuestionImages: base.currentQuestionImages,
      isPathChatPlus: true
    }), /memoryRequiresPrune/);
    assert.throws(() => service.update({
      history: base.history,
      currentQuestionImages: base.currentQuestionImages,
      isPathChatPlus: true,
      memoryRequiresPrune: 'yes'
    }), /memoryRequiresPrune/);
    assert.throws(() => service.update({
      history: 'not-an-array',
      currentQuestionImages: [],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /history/);
    assert.throws(() => service.update({
      history: [{ role: '', text: 'bad-role' }],
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /role/);
    assert.throws(() => service.update({
      history: [{ role: 'user', text: 'bad-image', images: [42] }],
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /images/);
    assert.throws(() => service.update({
      history: base.history,
      currentQuestionImages: 'not-an-array',
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /currentQuestionImages/);
    assert.throws(() => service.update({
      history: base.history,
      currentQuestionImages: [''],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /currentQuestionImages/);
    assert.throws(() => service.update({
      sessionId: '',
      history: base.history,
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    }), /sessionId/);
    assert.throws(() => service.update(null), /input/);

    const stillPositive = service.get({});
    assert.ok(stillPositive !== null, 'invalid updates must not clear the valid stored state');
    assert.equal(stillPositive.applied, true, 'invalid updates must not alter stored positive state');
    assert.deepEqual(stillPositive.history, prunedExpected, 'stored positive history must remain pruned');

    const negativeVariants = [
      {
        label: 'isPathChatPlus false',
        input: {
          history,
          currentQuestionImages: currentImages,
          isPathChatPlus: false,
          memoryRequiresPrune: true
        }
      },
      {
        label: 'memoryRequiresPrune false',
        input: {
          history,
          currentQuestionImages: currentImages,
          isPathChatPlus: true,
          memoryRequiresPrune: false
        }
      }
    ];
    for (const variant of negativeVariants) {
      const result = service.update(variant.input);
      assert.equal(result.applied, false, variant.label + ': pruning must not apply');
      assert.equal(result.removedCount, 0, variant.label + ': no images may be removed');
      assert.deepEqual(result.history, negativeExpected, variant.label + ': historical duplicate images must remain');
      const assembled = stringify(await ctx.systemPrompt.assemble({}));
      const historyBlock = extractBlock(assert, assembled, HISTORY_START, HISTORY_END);
      const currentBlock = extractBlock(assert, assembled, CURRENT_START, CURRENT_END);
      assert.ok(historyBlock.includes(duplicate), variant.label + ': duplicate historical image must remain in assembly');
      assert.ok(historyBlock.includes(historicalOnly), variant.label + ': other historical image must remain');
      assert.ok(historyBlock.includes(questionText), variant.label + ': question text must remain');
      assert.ok(historyBlock.includes(answerText), variant.label + ': answer text must remain');
      assert.ok(currentBlock.includes(duplicate), variant.label + ': current duplicate image must remain');
      assert.ok(currentBlock.includes(currentOnly), variant.label + ': current other image must remain');
    }

    const noDuplicateHistory = [
      { role: 'user', text: questionText, images: [historicalOnly] },
      { role: 'model', text: answerText, images: [] }
    ];
    const noDuplicate = service.update({
      history: noDuplicateHistory,
      currentQuestionImages: [duplicate, currentOnly],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    });
    assert.equal(noDuplicate.applied, false, 'without historical duplicate, pruning must not apply');
    assert.equal(noDuplicate.removedCount, 0, 'without historical duplicate, removed count must be zero');
    assert.deepEqual(noDuplicate.history, noDuplicateHistory, 'without historical duplicate, history must remain unchanged');
    const noDuplicateAssembled = stringify(await ctx.systemPrompt.assemble({}));
    const noDuplicateHistoryBlock = extractBlock(assert, noDuplicateAssembled, HISTORY_START, HISTORY_END);
    assert.ok(noDuplicateHistoryBlock.includes(historicalOnly), 'non-duplicate historical image must remain');
    assert.ok(!noDuplicateHistoryBlock.includes(duplicate), 'duplicate image must not appear in history when only present in current question');

    service.clearAll();
    const sessionA = 'session-A-' + token;
    const sessionB = 'session-B-' + token;
    const sharedSessionHistory = [{ role: 'user', text: 'session-text-' + token, images: [duplicate] }];
    const sessionResultA = service.update({
      sessionId: sessionA,
      history: sharedSessionHistory,
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    });
    const sessionResultB = service.update({
      sessionId: sessionB,
      history: sharedSessionHistory,
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: false
    });
    const defaultSessionResult = service.update({
      history: sharedSessionHistory,
      currentQuestionImages: [duplicate],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    });
    assert.equal(sessionResultA.applied, true, 'session A must apply');
    assert.equal(sessionResultB.applied, false, 'session B must not apply');
    assert.equal(defaultSessionResult.applied, true, 'default slot must apply');
    assert.equal(service.get({ sessionId: sessionA }).applied, true, 'session A state must be isolated');
    assert.deepEqual(service.get({ sessionId: sessionA }).history[0].images, [], 'session A history must be pruned');
    assert.equal(service.get({ sessionId: sessionB }).applied, false, 'session B state must be isolated');
    assert.deepEqual(service.get({ sessionId: sessionB }).history[0].images, [duplicate], 'session B history must keep image');
    assert.equal(service.get({ sessionId: 'missing-' + token }), null, 'missing session must have no state');

    const assembledA = stringify(await ctx.systemPrompt.assemble({ sessionId: sessionA }));
    const historyBlockA = extractBlock(assert, assembledA, HISTORY_START, HISTORY_END);
    assert.ok(!historyBlockA.includes(duplicate), 'assembly for session A must render pruned history');
    assert.ok(historyBlockA.includes('session-text-' + token), 'assembly for session A must retain text');

    const assembledB = stringify(await ctx.systemPrompt.assemble({ sessionId: sessionB }));
    const historyBlockB = extractBlock(assert, assembledB, HISTORY_START, HISTORY_END);
    assert.ok(historyBlockB.includes(duplicate), 'assembly for session B must render unpruned history');

    const assembledDefault = stringify(await ctx.systemPrompt.assemble({}));
    const historyBlockDefault = extractBlock(assert, assembledDefault, HISTORY_START, HISTORY_END);
    assert.ok(!historyBlockDefault.includes(duplicate), 'assembly without session must render isolated default slot');
    assert.ok(historyBlockDefault.includes('session-text-' + token), 'assembly without session must retain default text');

    service.clear({ sessionId: sessionA });
    assert.equal(service.get({ sessionId: sessionA }), null, 'clear must remove the requested session');
    assert.ok(service.get({ sessionId: sessionB }) !== null, 'clear must not remove other sessions');
    assert.ok(service.get({}) !== null, 'clear must not remove default slot when targeting a session');

    service.clear({});
    assert.equal(service.get({}), null, 'clear with default key must remove default slot');
    assert.ok(service.get({ sessionId: sessionB }) !== null, 'clear default must not remove session B');

    const assembledAfterDefaultClear = stringify(await ctx.systemPrompt.assemble({}));
    assert.ok(!assembledAfterDefaultClear.includes(HISTORY_START), 'assembly with empty default slot must not render history block');

    service.clearAll();
    assert.equal(service.get({ sessionId: sessionB }), null, 'clearAll must clear remaining session state');
    assert.equal(service.get({}), null, 'clearAll must clear default state');
  } finally {
    try {
      service.clearAll();
    } catch (_error) {}
  }
}

const HOSTORY_START = HISTORY_START;

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = await ctx.reflect.get('medDedupeHistoryImages');
  assert.ok(
    service && typeof service.update === 'function' && typeof service.clearAll === 'function',
    'medDedupeHistoryImages service must be available in integration'
  );

  const token = String(globalThis.crypto.randomUUID());
  const duplicate = 'ENC_INT_DUP_' + token;
  const historicalOnly = 'ENC_INT_OLD_' + token;
  const currentOnly = 'ENC_INT_CUR_' + token;
  const questionText = 'INT_QUESTION_' + token;
  const answerText = 'INT_ANSWER_' + token;

  try {
    service.clearAll();

    const positiveHistory = [
      { role: 'user', text: questionText, images: [duplicate, historicalOnly] },
      { role: 'model', text: answerText, images: [duplicate] }
    ];
    const positiveInput = {
      history: positiveHistory,
      currentQuestionImages: [duplicate, currentOnly],
      isPathChatPlus: true,
      memoryRequiresPrune: true
    };

    const positiveResult = await runTask({
      prompt: 'Respond to this integration verification request ' + token + '.',
      responses: ['Integration verification complete ' + token + '.'],
      before(agent) {
        const sessionId = agentSessionId(agent);
        if (sessionId !== null) {
          service.update({
            sessionId,
            history: positiveInput.history,
            currentQuestionImages: positiveInput.currentQuestionImages,
            isPathChatPlus: positiveInput.isPathChatPlus,
            memoryRequiresPrune: positiveInput.memoryRequiresPrune
          });
        }
        service.update({
          history: positiveInput.history,
          currentQuestionImages: positiveInput.currentQuestionImages,
          isPathChatPlus: positiveInput.isPathChatPlus,
          memoryRequiresPrune: positiveInput.memoryRequiresPrune
        });
      }
    });

    assert.ok(positiveResult && Array.isArray(positiveResult.requests), 'runTask must return requests');
    assert.ok(positiveResult.requests.length >= 1, 'positive runTask must issue at least one request');
    const positiveRequestText = stringify(positiveResult.requests[0].messages);
    const positiveHistoryBlock = extractBlock(assert, positiveRequestText, HISTORY_START, HISTORY_END);
    const positiveCurrentBlock = extractBlock(assert, positiveRequestText, CURRENT_START, CURRENT_END);
    assert.ok(positiveHistoryBlock.includes(questionText), 'real request must retain question text');
    assert.ok(positiveHistoryBlock.includes(answerText), 'real request must retain answer text');
    assert.ok(positiveHistoryBlock.includes(historicalOnly), 'real request must retain non-duplicate historical image');
    assert.ok(!positiveHistoryBlock.includes(duplicate), 'real request must prune duplicate historical image');
    assert.ok(positiveCurrentBlock.includes(duplicate), 'real request must retain duplicate current image');
    assert.ok(positiveCurrentBlock.includes(currentOnly), 'real request must retain other current image');

    const duplicateB = 'ENC_INT_DUP_B_' + token;
    const currentOnlyB = 'ENC_INT_CUR_B_' + token;
    const questionTextB = 'INT_QUESTION_B_' + token;
    const negativeHistory = [
      { role: 'user', text: questionTextB, images: [duplicateB] },
      { role: 'model', text: 'INT_ANSWER_B_' + token, images: [] }
    ];
    const negativeInput = {
      history: negativeHistory,
      currentQuestionImages: [duplicateB, currentOnlyB],
      isPathChatPlus: true,
      memoryRequiresPrune: false
    };

    const negativeResult = await runTask({
      prompt: 'Respond to control integration request ' + token + '.',
      responses: ['Control verification complete ' + token + '.'],
      before(agent) {
        const sessionId = agentSessionId(agent);
        if (sessionId !== null) {
          service.update({
            sessionId,
            history: negativeInput.history,
            currentQuestionImages: negativeInput.currentQuestionImages,
            isPathChatPlus: negativeInput.isPathChatPlus,
            memoryRequiresPrune: negativeInput.memoryRequiresPrune
          });
        }
        service.update({
          history: negativeInput.history,
          currentQuestionImages: negativeInput.currentQuestionImages,
          isPathChatPlus: negativeInput.isPathChatPlus,
          memoryRequiresPrune: negativeInput.memoryRequiresPrune
        });
      }
    });

    assert.ok(negativeResult && Array.isArray(negativeResult.requests), 'control runTask must return requests');
    assert.ok(negativeResult.requests.length >= 1, 'control runTask must issue at least one request');
    const negativeRequestText = stringify(negativeResult.requests[0].messages);
    const negativeHistoryBlock = extractBlock(assert, negativeRequestText, HISTORY_START, HISTORY_END);
    const negativeCurrentBlock = extractBlock(assert, negativeRequestText, CURRENT_START, CURRENT_END);
    assert.ok(negativeHistoryBlock.includes(questionTextB), 'control request must retain question text');
    assert.ok(negativeHistoryBlock.includes(duplicateB), 'control request must keep duplicate historical image');
    assert.ok(negativeCurrentBlock.includes(duplicateB), 'control request must retain current duplicate image');
    assert.ok(negativeCurrentBlock.includes(currentOnlyB), 'control request must retain other current image');
  } finally {
    try {
      service.clearAll();
    } catch (_error) {}
  }
}
