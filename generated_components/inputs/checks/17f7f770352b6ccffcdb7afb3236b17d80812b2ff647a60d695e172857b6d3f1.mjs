function hasProp(obj, key) {
  if (obj === null || typeof obj !== 'object') return false;
  return Object.keys(obj).includes(key);
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medRetrySchemaFailureOnce');
  assert.ok(service, 'medRetrySchemaFailureOnce service must be provided');
  assert.equal(typeof service.processModelOutput, 'function', 'processModelOutput must be a function');
  assert.equal(typeof service.clearSession, 'function', 'clearSession must be a function');

  const schema = {
    type: 'object',
    required: ['answer'],
    properties: { answer: { type: 'integer' } },
    additionalProperties: false
  };
  // 独立预期：answer 必须是整数。{ answer: 4 }、{ answer: 7 }、{ answer: 12 } 通过；
  // 'bad' / 'still-bad' 等字符串不通过。原文规定本地且可设温度的调用在 schema 失败时
  // 仅重试一次、温度 0.2；重试仍失败或抛错则保留缺失且不得填充替代值。

  const sessionIds = [];
  function newSessionId() {
    const id = 'med-check-' + globalThis.crypto.randomUUID();
    sessionIds.push(id);
    return id;
  }
  function newStepId() {
    return 'step-' + globalThis.crypto.randomUUID();
  }

  try {
    // 正常路径：输出已通过 schema，不发起重试
    const sValid = newSessionId();
    const stepValid = newStepId();
    const validOutput = { answer: 4 };
    let validRetryCalls = 0;
    const valid = await service.processModelOutput({
      sessionId: sValid,
      stepId: stepValid,
      isLocal: true,
      canSetTemperature: true,
      output: validOutput,
      schema,
      invokeRetry: async () => {
        validRetryCalls += 1;
        return { answer: 5 };
      },
    });
    assert.equal(validRetryCalls, 0, 'valid output must not trigger retry');
    assert.equal(valid.status, 'accepted');
    assert.equal(valid.retried, false);
    assert.equal(valid.applied, false);
    assert.deepEqual(valid.value, validOutput);

    // 正常路径：schema 失败 -> 恰好一次 temperature=0.2 的重试，重试通过则采纳
    const sRetryOk = newSessionId();
    const stepRetryOk = newStepId();
    const retryOptions = [];
    const retryOutput = { answer: 7 };
    const retryOk = await service.processModelOutput({
      sessionId: sRetryOk,
      stepId: stepRetryOk,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async (options) => {
        retryOptions.push(options);
        return retryOutput;
      },
    });
    assert.equal(retryOptions.length, 1, 'schema failure must retry exactly once');
    assert.equal(retryOptions[0].temperature, 0.2, 'retry temperature must be 0.2');
    assert.equal(retryOptions[0].sessionId, sRetryOk);
    assert.equal(retryOptions[0].stepId, stepRetryOk);
    assert.equal(retryOk.status, 'accepted');
    assert.equal(retryOk.retried, true);
    assert.equal(retryOk.applied, true);
    assert.equal(retryOk.temperature, 0.2);
    assert.deepEqual(retryOk.value, retryOutput);
    assert.notEqual(retryOk.missing, true);

    // 同一 sessionId + stepId 再次提交，不应再次重试
    let duplicateCalls = 0;
    const duplicate = await service.processModelOutput({
      sessionId: sRetryOk,
      stepId: stepRetryOk,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        duplicateCalls += 1;
        return { answer: 99 };
      },
    });
    assert.equal(duplicateCalls, 0, 'already handled step must not retry again');
    assert.equal(duplicate.cached, true);
    assert.equal(duplicate.status, 'accepted');
    assert.deepEqual(duplicate.value, retryOutput);

    // 边界路径：重试输出仍未通过 schema -> missing，无替代值，且不循环重试
    const sRetryFail = newSessionId();
    const stepRetryFail = newStepId();
    const failTemps = [];
    const retryFail = await service.processModelOutput({
      sessionId: sRetryFail,
      stepId: stepRetryFail,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async (options) => {
        failTemps.push(options.temperature);
        return { answer: 'still-bad' };
      },
    });
    assert.equal(failTemps.length, 1, 'failed retry must happen exactly once');
    assert.equal(failTemps[0], 0.2);
    assert.equal(retryFail.status, 'missing');
    assert.equal(retryFail.missing, true);
    assert.equal(retryFail.retried, true);
    assert.equal(retryFail.applied, true);
    assert.equal(retryFail.temperature, 0.2);
    assert.ok(!hasProp(retryFail, 'value'), 'missing result must not carry substitute value');

    let retryFailAgainCalls = 0;
    const retryFailAgain = await service.processModelOutput({
      sessionId: sRetryFail,
      stepId: stepRetryFail,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        retryFailAgainCalls += 1;
        return { answer: 1 };
      },
    });
    assert.equal(retryFailAgainCalls, 0, 'second failure must not trigger another retry');
    assert.equal(retryFailAgain.cached, true);
    assert.equal(retryFailAgain.status, 'missing');
    assert.equal(retryFailAgain.missing, true);
    assert.ok(!hasProp(retryFailAgain, 'value'));

    // 边界路径：重试回调抛错 -> 该步骤记为 missing
    const sThrow = newSessionId();
    const stepThrow = newStepId();
    let throwCalls = 0;
    const thrownRetry = await service.processModelOutput({
      sessionId: sThrow,
      stepId: stepThrow,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        throwCalls += 1;
        throw new Error('local model unavailable');
      },
    });
    assert.equal(throwCalls, 1);
    assert.equal(thrownRetry.status, 'missing');
    assert.equal(thrownRetry.missing, true);
    assert.equal(thrownRetry.applied, true);
    assert.equal(thrownRetry.retried, true);
    assert.ok(!hasProp(thrownRetry, 'value'));

    // 负向对照：非本地或不能显式设温的调用，不发起重试
    const sHosted = newSessionId();
    const stepHosted = newStepId();
    let hostedCalls = 0;
    const hosted = await service.processModelOutput({
      sessionId: sHosted,
      stepId: stepHosted,
      isLocal: false,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        hostedCalls += 1;
        return { answer: 1 };
      },
    });
    assert.equal(hostedCalls, 0, 'hosted call must not be retried');
    assert.equal(hosted.status, 'unhandled');
    assert.equal(hosted.applied, false);
    assert.equal(hosted.retried, false);
    assert.ok(!hasProp(hosted, 'value'));

    const sNoTemp = newSessionId();
    const stepNoTemp = newStepId();
    let noTempCalls = 0;
    const noTemp = await service.processModelOutput({
      sessionId: sNoTemp,
      stepId: stepNoTemp,
      isLocal: true,
      canSetTemperature: false,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        noTempCalls += 1;
        return { answer: 1 };
      },
    });
    assert.equal(noTempCalls, 0, 'call without temperature control must not be retried');
    assert.equal(noTemp.status, 'unhandled');

    // 状态按 sessionId 与 stepId 隔离，clearSession 只清该 session
    const sIsoA = newSessionId();
    const sIsoB = newSessionId();
    const sharedStep = newStepId();
    let isoACalls = 0;
    let isoBCalls = 0;
    const isoA = await service.processModelOutput({
      sessionId: sIsoA,
      stepId: sharedStep,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async (options) => {
        isoACalls += 1;
        assert.equal(options.temperature, 0.2);
        return { answer: 1 };
      },
    });
    const isoB = await service.processModelOutput({
      sessionId: sIsoB,
      stepId: sharedStep,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async (options) => {
        isoBCalls += 1;
        assert.equal(options.temperature, 0.2);
        return { answer: 2 };
      },
    });
    assert.equal(isoACalls, 1);
    assert.equal(isoBCalls, 1);
    assert.deepEqual(isoA.value, { answer: 1 });
    assert.deepEqual(isoB.value, { answer: 2 });

    service.clearSession(sIsoA);
    let isoACallsAfterClear = 0;
    const isoAAfterClear = await service.processModelOutput({
      sessionId: sIsoA,
      stepId: sharedStep,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        isoACallsAfterClear += 1;
        return { answer: 3 };
      },
    });
    assert.equal(isoACallsAfterClear, 1, 'cleared session state must allow a fresh retry');
    assert.deepEqual(isoAAfterClear.value, { answer: 3 });

    let isoBCallsAfterClear = 0;
    const isoBAfterClear = await service.processModelOutput({
      sessionId: sIsoB,
      stepId: sharedStep,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        isoBCallsAfterClear += 1;
        return { answer: 4 };
      },
    });
    assert.equal(isoBCallsAfterClear, 0, 'other session state must remain isolated');
    assert.equal(isoBAfterClear.cached, true);
    assert.deepEqual(isoBAfterClear.value, { answer: 2 });

    // 拒绝/非法输入路径
    let threw = null;
    try {
      await service.processModelOutput({
        sessionId: '',
        stepId: newStepId(),
        isLocal: true,
        canSetTemperature: true,
        output: { answer: 1 },
        schema,
        invokeRetry: async () => ({ answer: 1 }),
      });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw instanceof Error, 'empty sessionId must be rejected');
    if (threw instanceof Error) {
      assert.ok(threw.message.includes('sessionId'), 'rejection must mention sessionId');
    }

    threw = null;
    try {
      await service.processModelOutput({
        sessionId: newSessionId(),
        stepId: newStepId(),
        isLocal: true,
        canSetTemperature: true,
        schema,
        invokeRetry: async () => ({ answer: 1 }),
      });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw instanceof Error, 'missing output must be rejected');

    threw = null;
    try {
      await service.processModelOutput({
        sessionId: newSessionId(),
        stepId: newStepId(),
        isLocal: true,
        canSetTemperature: true,
        output: { answer: 1 },
        schema: { $ref: '#/x' },
        invokeRetry: async () => ({ answer: 1 }),
      });
    } catch (error) {
      threw = error;
    }
    assert.ok(threw instanceof Error, 'unsupported schema keyword must be rejected');
    if (threw instanceof Error) {
      assert.ok(threw.message.includes('Unsupported schema keyword'), 'rejection must mention unsupported schema keyword');
    }
  } finally {
    for (const id of sessionIds) {
      try {
        service.clearSession(id);
      } catch (_error) {
        // 清理尽力而为
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const service = ctx.reflect.get('medRetrySchemaFailureOnce');
  assert.ok(service, 'medRetrySchemaFailureOnce service must be available');
  assert.equal(typeof service.processModelOutput, 'function');
  assert.equal(typeof service.clearSession, 'function');

  const turnResult = await runTask({ prompt: '请用一句话确认该步骤已经完成。', responses: ['已完成。'] });
  assert.ok(turnResult, 'runTask must return a result');
  assert.ok(Array.isArray(turnResult.requests), 'runTask result must carry requests');
  assert.ok(turnResult.requests.length >= 1, 'a real agent turn must issue at least one model request');

  const schema = {
    type: 'object',
    required: ['answer'],
    properties: { answer: { type: 'integer' } },
    additionalProperties: false
  };
  // 独立预期：整数 answer 通过 schema，'not-an-integer' / 'bad' / 'still-bad' 失败；
  // 首次失败仅允许一次 temperature=0.2 的本地重试，重试再失败则保持 missing 且无替代值。
  const sessionId = 'med-integ-' + globalThis.crypto.randomUUID();
  const stepAccepted = 'step-' + globalThis.crypto.randomUUID();
  const stepMissing = 'step-' + globalThis.crypto.randomUUID();
  const stepHosted = 'step-' + globalThis.crypto.randomUUID();
  const retryTemps = [];
  try {
    const accepted = await service.processModelOutput({
      sessionId,
      stepId: stepAccepted,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'not-an-integer' },
      schema,
      invokeRetry: async (options) => {
        retryTemps.push(options.temperature);
        return { answer: 12 };
      },
    });
    assert.equal(retryTemps.length, 1, 'schema failure must retry exactly once in the live host');
    assert.equal(retryTemps[0], 0.2, 'live retry temperature must be 0.2');
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.retried, true);
    assert.deepEqual(accepted.value, { answer: 12 });

    const missingTemps = [];
    const missing = await service.processModelOutput({
      sessionId,
      stepId: stepMissing,
      isLocal: true,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async (options) => {
        missingTemps.push(options.temperature);
        return { answer: 'still-bad' };
      },
    });
    assert.equal(missingTemps.length, 1, 'failed retry must happen exactly once');
    assert.equal(missingTemps[0], 0.2);
    assert.equal(missing.status, 'missing');
    assert.equal(missing.missing, true);
    assert.ok(!hasProp(missing, 'value'), 'missing step must not be filled with substitute content');

    let hostedCalls = 0;
    const hosted = await service.processModelOutput({
      sessionId,
      stepId: stepHosted,
      isLocal: false,
      canSetTemperature: true,
      output: { answer: 'bad' },
      schema,
      invokeRetry: async () => {
        hostedCalls += 1;
        return { answer: 1 };
      },
    });
    assert.equal(hostedCalls, 0, 'hosted model call must not be retried');
    assert.equal(hosted.status, 'unhandled');
  } finally {
    try {
      service.clearSession(sessionId);
    } catch (_error) {
      // 清理尽力而为
    }
  }
}
