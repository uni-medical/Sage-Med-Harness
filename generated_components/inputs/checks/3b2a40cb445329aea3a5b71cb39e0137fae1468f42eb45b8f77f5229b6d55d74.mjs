export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'contextMemory') {
    const gate = ctx.reflect.get('rgeGate');
    assert.ok(gate, 'rgeGate service must be available');
    assert.equal(typeof gate.update, 'function', 'rgeGate.update must be a function');
    assert.equal(typeof gate.getAnswerInput, 'function', 'rgeGate.getAnswerInput must be a function');
    assert.equal(typeof gate.reset, 'function', 'rgeGate.reset must be a function');

    const tag = 'rge-rt-' + globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
    const sessionId = 'session-' + tag;
    const rawA = 'RAW_' + tag + '_A';
    const rawB = 'RAW_' + tag + '_B';
    const rawC = 'RAW_' + tag + '_C';
    const rawD = 'RAW_' + tag + '_D';
    const summaryA = 'SUMMARY_' + tag + '_A';
    const summaryB = 'SUMMARY_' + tag + '_B';
    const summaryC = 'SUMMARY_' + tag + '_C';

    // 独立预期：按 rank 升序为 a(1)、b(2)、c(3)、d(4)；只有 a、b 为 relevant=true 且有非空摘要，故门控输出应为 a、b。
    const candidates = [
      { id: tag + '-b', rank: 2, text: rawB },
      { id: tag + '-a', rank: 1, text: rawA },
      { id: tag + '-c', rank: 3, text: rawC },
      { id: tag + '-d', rank: 4, text: rawD },
    ];
    const judgments = [
      { id: tag + '-a', relevant: true, score: 0.9, summary: summaryA },
      { id: tag + '-b', relevant: true, score: 0.8, summary: summaryB },
      { id: tag + '-c', relevant: false, score: 0.1, summary: summaryC },
    ];

    try {
      gate.reset();
      gate.reset(sessionId);
      assert.equal(gate.getAnswerInput(), '', 'default answer context must start empty after reset');

      const update = gate.update({ candidates, judgments });
      assert.equal(update.mode, 'gated', 'active gating must run by default');
      assert.equal(update.selected.map((item) => item.id).join(','), tag + '-a,' + tag + '-b');
      assert.ok(update.answerInput.includes(summaryA), 'top ranked relevant summary must be present');
      assert.ok(update.answerInput.includes(summaryB), 'second ranked relevant summary must be present');
      assert.ok(update.answerInput.indexOf(summaryA) < update.answerInput.indexOf(summaryB), 'summaries must follow rank order');
      assert.ok(!update.answerInput.includes(rawA), 'raw top chunk must not enter answer context');
      assert.ok(!update.answerInput.includes(rawB), 'raw second chunk must not enter answer context');
      assert.ok(!update.answerInput.includes(rawC), 'raw irrelevant chunk must not enter answer context');
      assert.ok(!update.answerInput.includes(summaryC), 'irrelevant summary must not enter answer context');
      assert.ok(!update.answerInput.includes(rawD), 'candidate without judgment must not enter answer context');
      assert.equal(gate.getAnswerInput(), update.answerInput, 'default getAnswerInput must reflect update');
      assert.equal(gate.getAnswerInput(sessionId), '', 'session slot must remain empty before its own update');

      const assembled = await ctx.systemPrompt.assemble({});
      const assembledText = JSON.stringify(assembled);
      assert.ok(assembledText.includes(summaryA), 'assembled system prompt must include gated summary A');
      assert.ok(assembledText.includes(summaryB), 'assembled system prompt must include gated summary B');
      assert.ok(!assembledText.includes(rawA), 'raw chunk A must not enter assembled prompt');
      assert.ok(!assembledText.includes(rawB), 'raw chunk B must not enter assembled prompt');
      assert.ok(!assembledText.includes(rawC), 'raw chunk C must not enter assembled prompt');
      assert.ok(!assembledText.includes(rawD), 'raw chunk D must not enter assembled prompt');
      assert.ok(!assembledText.includes(summaryC), 'irrelevant summary C must not enter assembled prompt');

      const rawOther = 'RAW_' + tag + '_OTHER';
      const otherSummary = 'SUMMARY_' + tag + '_OTHER';
      const sessionUpdate = gate.update({
        sessionId,
        candidates: [{ id: tag + '-o', rank: 1, text: rawOther }],
        judgments: [{ id: tag + '-o', relevant: true, summary: otherSummary }],
      });
      assert.equal(sessionUpdate.mode, 'gated');
      assert.ok(sessionUpdate.answerInput.includes(otherSummary));
      assert.ok(!sessionUpdate.answerInput.includes(summaryA), 'other session state must not bleed into this session update');
      assert.equal(gate.getAnswerInput(sessionId), sessionUpdate.answerInput);
      const defaultAnswer = gate.getAnswerInput();
      assert.ok(defaultAnswer.includes(summaryA), 'default slot must retain its own state');
      assert.ok(!defaultAnswer.includes(otherSummary), 'session state must not leak into default slot');

      const assembledAfter = await ctx.systemPrompt.assemble({});
      const afterText = JSON.stringify(assembledAfter);
      assert.ok(afterText.includes(summaryA), 'default assembled prompt must retain default gated summary');
      assert.ok(!afterText.includes(otherSummary), 'session state must not leak into default assembled prompt');
      assert.ok(!afterText.includes(rawOther), 'raw session chunk must not leak into default assembled prompt');

      let rejected = false;
      try {
        gate.update({
          sessionId,
          candidates: [
            { id: tag + '-dup', rank: 1, text: rawA },
            { id: tag + '-dup', rank: 2, text: rawB },
          ],
          judgments: [],
        });
      } catch (error) {
        rejected = true;
      }
      assert.equal(rejected, true, 'duplicate candidate ids must be rejected');
      assert.equal(gate.getAnswerInput(sessionId), sessionUpdate.answerInput, 'rejected update must not replace session state');
      assert.equal(gate.getAnswerInput(), defaultAnswer, 'rejected update must not replace default state');

      gate.reset(sessionId);
      assert.equal(gate.getAnswerInput(sessionId), '', 'reset must clear the requested session');
      assert.equal(gate.getAnswerInput(), defaultAnswer, 'session reset must leave default slot intact');
    } finally {
      gate.reset();
      gate.reset(sessionId);
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'contextMemory') {
    assert.equal(typeof runTask, 'function', 'runTask must be provided');
    const gate = ctx.reflect.get('rgeGate');
    assert.ok(gate, 'rgeGate service must be available');
    assert.equal(typeof gate.update, 'function', 'rgeGate.update must be a function');
    assert.equal(typeof gate.reset, 'function', 'rgeGate.reset must be a function');

    const tag = 'rge-int-' + globalThis.crypto.randomUUID().split('-').join('').slice(0, 12);
    const rawA = 'RAW_' + tag + '_A';
    const rawB = 'RAW_' + tag + '_B';
    const rawC = 'RAW_' + tag + '_C';
    const summaryA = 'SUMMARY_' + tag + '_A';
    const summaryB = 'SUMMARY_' + tag + '_B';
    const summaryC = 'SUMMARY_' + tag + '_C';

    // 独立预期：rank a(1) 在 b(2) 前；c(3) 为 relevant=false，因此真实回合只应看到摘要 a、b。
    const candidates = [
      { id: tag + '-b', rank: 2, text: rawB },
      { id: tag + '-a', rank: 1, text: rawA },
      { id: tag + '-c', rank: 3, text: rawC },
    ];
    const judgments = [
      { id: tag + '-a', relevant: true, score: 0.9, summary: summaryA },
      { id: tag + '-b', relevant: true, score: 0.8, summary: summaryB },
      { id: tag + '-c', relevant: false, score: 0.1, summary: summaryC },
    ];

    const installedRefs = [];
    const collectSessionRefs = (agent) => {
      const refs = [];
      if (typeof agent === 'string' && agent.length > 0) {
        refs.push({ sessionId: agent });
      }
      if (agent && typeof agent === 'object') {
        if (typeof agent.id === 'string' && agent.id.length > 0) {
          refs.push({ sessionId: agent.id });
        }
        if (typeof agent.sessionId === 'string' && agent.sessionId.length > 0) {
          refs.push({ sessionId: agent.sessionId });
        }
        if (typeof agent.session === 'string' && agent.session.length > 0) {
          refs.push({ sessionId: agent.session });
        }
        if (agent.session && typeof agent.session === 'object') {
          refs.push({ session: agent.session });
        }
      }
      return refs;
    };

    try {
      gate.reset();
      const update = gate.update({ candidates, judgments });
      assert.equal(update.mode, 'gated', 'gating must be active for real turn');
      assert.equal(update.selected.map((item) => item.id).join(','), tag + '-a,' + tag + '-b');
      assert.ok(update.answerInput.includes(summaryA));
      assert.ok(update.answerInput.includes(summaryB));
      assert.ok(!update.answerInput.includes(rawA));

      let rejected = false;
      try {
        gate.update({
          candidates: [
            { id: tag + '-dup', rank: 1, text: rawA },
            { id: tag + '-dup', rank: 2, text: rawB },
          ],
          judgments: [],
        });
      } catch (error) {
        rejected = true;
      }
      assert.equal(rejected, true, 'duplicate candidate ids must be rejected before a real turn');
      assert.equal(gate.getAnswerInput(), update.answerInput, 'rejected update must preserve current default state');

      gate.reset();
      const result = await runTask({
        prompt: 'Answer the task using the relevance-gated evidence for ' + tag + '.',
        responses: ['Completed task ' + tag + '.'],
        before(agent) {
          const refs = collectSessionRefs(agent);
          for (const ref of refs) {
            installedRefs.push(ref);
            const sessionUpdate = gate.update({ ...ref, candidates, judgments });
            assert.equal(sessionUpdate.mode, 'gated');
            assert.ok(sessionUpdate.answerInput.includes(summaryA), 'session-scoped state must include gated summary A');
            assert.ok(sessionUpdate.answerInput.includes(summaryB), 'session-scoped state must include gated summary B');
            assert.ok(!sessionUpdate.answerInput.includes(rawA), 'session-scoped state must exclude raw chunk A');
          }
        },
      });

      assert.ok(result, 'runTask must return a result');
      assert.ok(Array.isArray(result.requests), 'runTask result.requests must be an array');
      assert.ok(result.requests.length >= 1, 'runTask must produce at least one request');
      const first = result.requests[0];
      assert.ok(first && first.messages, 'first request must include messages');
      const firstText = JSON.stringify(first.messages);
      assert.ok(firstText.includes(summaryA), 'real turn request must include top ranked gated summary A');
      assert.ok(firstText.includes(summaryB), 'real turn request must include second ranked gated summary B');
      assert.ok(firstText.indexOf(summaryA) < firstText.indexOf(summaryB), 'real turn gated summaries must follow rank order');
      assert.ok(!firstText.includes(rawA), 'real turn must not receive raw chunk A');
      assert.ok(!firstText.includes(rawB), 'real turn must not receive raw chunk B');
      assert.ok(!firstText.includes(rawC), 'real turn must not receive raw irrelevant chunk C');
      assert.ok(!firstText.includes(summaryC), 'real turn must not receive irrelevant summary C');
    } finally {
      for (const ref of installedRefs) {
        gate.reset(ref);
      }
      gate.reset();
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
