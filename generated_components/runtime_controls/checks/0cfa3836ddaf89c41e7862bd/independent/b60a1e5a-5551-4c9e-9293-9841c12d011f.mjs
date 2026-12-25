function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolNameOf(def) {
  if (typeof def === 'string') return def;
  if (!isObject(def)) return null;
  if (typeof def.name === 'string') return def.name;
  if (typeof def.toolName === 'string') return def.toolName;
  if (isObject(def.tool) && typeof def.tool.name === 'string') return def.tool.name;
  return null;
}

async function callToolEnvelope(ctx, assert, name, args) {
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name,
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  assert.ok(isObject(batch) && Array.isArray(batch.results), 'tool batch must contain results for ' + name);
  const hit = batch.results.find((item) => isObject(item) && item.callId === callId);
  assert.ok(hit, 'missing tool result for ' + name);
  assert.ok(isObject(hit.result), 'missing tool result envelope for ' + name);
  return hit.result;
}

async function callToolValue(ctx, assert, name, args) {
  const item = await callToolEnvelope(ctx, assert, name, args);
  const message = isObject(item.error) && typeof item.error.message === 'string' ? item.error.message : 'unexpected tool error for ' + name;
  assert.equal(item.isError, false, message);
  assert.ok(isObject(item.value), 'tool ' + name + ' must return an object value');
  return item.value;
}

function findResultMessage(result, assert, callId) {
  const event = result.events.find((item) => isObject(item) && item.type === 'tool/result' && isObject(item.data) && isObject(item.data.message) && item.data.message.toolCallId === callId);
  assert.ok(event, 'missing tool/result event for call ' + callId);
  return event.data.message;
}

function decodeToolContent(raw) {
  let value = raw;
  if (Array.isArray(value) && value.length > 0 && isObject(value[0]) && typeof value[0].text === 'string') {
    value = value[0].text;
  } else if (isObject(value) && Array.isArray(value.content) && value.content.length > 0 && isObject(value.content[0]) && typeof value.content[0].text === 'string') {
    value = value.content[0].text;
  } else if (isObject(value) && typeof value.content === 'string') {
    value = value.content;
  } else if (isObject(value) && typeof value.text === 'string') {
    value = value.text;
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (err) {
      return raw;
    }
  }
  return value;
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'evaluationFeedback') {
    const tag = globalThis.crypto.randomUUID();
    const defs = await ctx.tools.definitions();
    assert.ok(Array.isArray(defs), 'ctx.tools.definitions must return an array');
    const names = [];
    for (const def of defs) {
      const name = toolNameOf(def);
      if (typeof name === 'string' && name.length > 0) names.push(name);
    }
    assert.ok(names.includes('eyeGuardApply'), 'eyeGuardApply must be registered');
    assert.ok(names.includes('eyeGuardGate'), 'eyeGuardGate must be registered');

    let service = null;
    try {
      service = await ctx.reflect.get('eyeGuardControl');
      assert.ok(isObject(service), 'eyeGuardControl service must be available');
      assert.equal(typeof service.read, 'function', 'eyeGuardControl.read must be a function');
      assert.equal(typeof service.gate, 'function', 'eyeGuardControl.gate must be a function');
      assert.equal(typeof service.clear, 'function', 'eyeGuardControl.clear must be a function');

      // Malformed synthetic state must be rejected as a tool error, not silently treated as no-op.
      const invalidItem = await callToolEnvelope(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'bad-' + tag,
          draft: { claim: 'synthetic-invalid-' + tag, value: 0 },
          uncertain: true,
          guardEnabled: true,
          availableTools: { analysis: 'not-an-array-' + tag }
        }
      });
      assert.equal(invalidItem.isError, true, 'malformed availableTools must produce a tool error');

      // No trigger: guard enabled but nothing to verify, so no calls and pass-through.
      const readyDraft = { claim: 'synthetic-ready-' + tag, value: 7 };
      const readyValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'ready-' + tag,
          draft: readyDraft,
          uncertain: false,
          conflick: false,
          misleadingFeature: false,
          suggestedConclusion: false,
          guardEnabled: true,
          availableTools: {
            analysis: [{ name: 'eyeGuardGate', arguments: {} }],
            artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
            crossVerification: [
              { name: 'eyeGuardGate', arguments: {} },
              { name: 'eyeGuardApply', arguments: { state: { draftId: 'nested-ready-' + tag, draft: { claim: 'nested-ready-' + tag, value: 1 }, guardEnabled: false, availableTools: {} } } }
            ]
          }
        }
      });
      assert.equal(readyValue.status, 'no-guard-needed');
      assert.equal(readyValue.guardEnabled, true);
      assert.equal(readyValue.guardActive, false);
      assert.equal(readyValue.toolCallCount, 0);
      assert.equal(readyValue.verificationRecords.length, 0);
      assert.equal(readyValue.unverified, false);
      assert.equal(readyValue.notResolved, false);
      assert.equal(readyValue.change.changed, false);
      assert.equal(readyValue.revizedOutput.claim, readyDraft.claim);
      assert.equal(readyValue.acceptedFeatureOrSuggestion, null);
      const readyGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(readyGate.allowed, true);
      assert.equal(readyGate.reason, 'pass-through');
      assert.equal(readyGate.unverified, false);
      assert.equal(readyGate.evaluation.status, 'no-guard-needed');
      assert.equal(service.read().status, 'no-guard-needed');
      assert.equal(service.gate().reason, 'pass-through');

      // Disabled switch: triggers exist, but no verification call may be made and draft stays unverified.
      const disabledDraft = { claim: 'synthetic-disabled-' + tag, value: 11 };
      const disabledValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'disabled-' + tag,
          draft: disabledDraft,
          uncertain: true,
          conflick: true,
          misleadingFeature: true,
          suggestedConclusion: 'synthetic-suggested-' + tag,
          guardEnabled: false,
          availableTools: {
            analysis: [{ name: 'eyeGuardGate', arguments: {} }],
            retrieval: [{ name: 'eyeGuardGate', arguments: {} }],
            artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
            crossVerification: [
              { name: 'eyeGuardGate', arguments: {} },
              { name: 'eyeGuardApply', arguments: { state: { draftId: 'nested-disabled-' + tag, draft: { claim: 'nested-disabled-' + tag, value: 2 }, guardEnabled: false, availableTools: {} } } }
            ]
          }
        }
      });
      assert.equal(disabledValue.guardEnabled, false);
      assert.equal(disabledValue.guardActive, false);
      assert.equal(disabledValue.status, 'disabled');
      assert.equal(disabledValue.toolCallCount, 0);
      assert.equal(disabledValue.verificationRecords.length, 0);
      assert.equal(disabledValue.uncertainConflictRecord.verified, false);
      assert.equal(disabledValue.artifactSegmentationRecord.completed, false);
      assert.equal(disabledValue.artifactSegmentationRecord.skippedBySwitch, true);
      assert.equal(disabledValue.crossVerificationRecord.passed, false);
      assert.equal(disabledValue.crossVerificationRecord.toolCount, 0);
      assert.equal(disabledValue.crossVerificationRecord.skippedBySwitch, true);
      assert.equal(disabledValue.acceptedFeatureOrSuggestion, false);
      assert.equal(disabledValue.unverified, true);
      assert.equal(disabledValue.notResolved, false);
      assert.equal(disabledValue.change.changed, false);
      assert.equal(disabledValue.revizedOutput.claim, disabledDraft.claim);
      const disabledGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(disabledGate.allowed, true);
      assert.equal(disabledGate.reason, 'guard-disabled');
      assert.equal(disabledGate.unverified, true);
      assert.equal(disabledGate.evaluation.status, 'disabled');
      assert.equal(service.read().status, 'disabled');
      assert.equal(service.gate().reason, 'guard-disabled');

      // Enabled uncertain state: one registered analysis tool is actually invoked and verifies the draft.
      const enabledDraft = { claim: 'synthetic-enabled-' + tag, value: 13 };
      const enabledValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'enabled-' + tag,
          draft: enabledDraft,
          uncertain: true,
          conflick: false,
          misleadingFeature: false,
          suggestedConclusion: false,
          guardEnabled: true,
          availableTools: {
            analysis: [{
              name: 'eyeGuardApply',
              arguments: { state: { draftId: 'nested-enabled-' + tag, draft: { claim: 'nested-enabled-' + tag, value: 3 }, guardEnabled: false, availableTools: {} } }
            }]
          }
        }
      });
      assert.equal(enabledValue.guardEnabled, true);
      assert.equal(enabledValue.guardActive, true);
      assert.equal(enabledValue.status, 'guarded');
      assert.equal(enabledValue.toolCallCount, 1);
      assert.equal(enabledValue.verificationRecords.length, 1);
      assert.equal(enabledValue.verificationRecords[0].group, 'uncertainConflict');
      assert.equal(enabledValue.verificationRecords[0].tool, 'eyeGuardApply');
      assert.equal(enabledValue.verificationRecords[0].ok, true);
      assert.equal(enabledValue.uncertainConflictRecord.verified, true);
      assert.equal(enabledValue.uncertainConflictRecord.explicitFailed, false);
      assert.equal(enabledValue.artifactSegmentationRecord, null);
      assert.equal(enabledValue.crossVerificationRecord, null);
      assert.equal(enabledValue.notResolved, false);
      assert.equal(enabledValue.unverified, false);
      assert.equal(enabledValue.change.changed, false);
      assert.equal(enabledValue.revizedOutput.claim, enabledDraft.claim);
      assert.equal(enabledValue.acceptedFeatureOrSuggestion, null);
      const enabledGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(enabledGate.allowed, true);
      assert.equal(enabledGate.reason, 'verification-complete');
      assert.equal(enabledGate.unverified, false);
      assert.equal(enabledGate.evaluation.status, 'guarded');
      assert.equal(service.read().status, 'guarded');
      assert.equal(service.gate().reason, 'verification-complete');

      // Conflict alone follows the same verification path through a retrieval tool.
      const conflictDraft = { claim: 'synthetic-conflict-' + tag, value: 17 };
      const conflictValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'conflict-' + tag,
          draft: conflictDraft,
          uncertain: false,
          conflick: true,
          misleadingFeature: false,
          suggestedConclusion: false,
          guardEnabled: true,
          availableTools: {
            retrieval: [{ name: 'eyeGuardGate', arguments: {} }]
          }
        }
      });
      assert.equal(conflictValue.flags.uncertainOrConflict, true);
      assert.equal(conflictValue.status, 'guarded');
      assert.equal(conflictValue.toolCallCount, 1);
      assert.equal(conflictValue.verificationRecords[0].tool, 'eyeGuardGate');
      assert.equal(conflictValue.uncertainConflictRecord.verified, true);
      assert.equal(conflictValue.notResolved, false);
      assert.equal(conflictValue.unverified, false);
      const conflictGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(conflictGate.allowed, true);
      assert.equal(conflictGate.reason, 'verification-complete');

      // Triggered but unregistered candidate tool: fail closed with zero calls, no fake success.
      const missingDraft = { claim: 'synthetic-missing-' + tag, value: 19 };
      const missingValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'missing-' + tag,
          draft: missingDraft,
          uncertain: true,
          conflick: false,
          misleadingFeature: false,
          suggestedConclusion: false,
          guardEnabled: true,
          availableTools: {
            analysis: [{ name: 'unregistered-' + tag, arguments: { probe: tag } }]
          }
        }
      });
      assert.equal(missingValue.guardActive, true);
      assert.equal(missingValue.status, 'guarded-unresolved');
      assert.equal(missingValue.toolCallCount, 0);
      assert.equal(missingValue.verificationRecords.length, 0);
      assert.equal(missingValue.uncertainConflictRecord.verified, false);
      assert.ok(missingValue.notResolvedReasons.includes('missing:analysisOrRetrieval'));
      assert.equal(missingValue.notResolved, true);
      assert.equal(missingValue.unverified, true);
      assert.equal(missingValue.change.changed, false);
      assert.equal(missingValue.revizedOutput.claim, missingDraft.claim);
      assert.ok(missingValue.rejected.some((item) => isObject(item) && item.reason === 'not-registered' && item.name === 'unregistered-' + tag));
      const missingGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(missingGate.allowed, false);
      assert.equal(missingGate.reason, 'verification-unresolved');
      assert.equal(missingGate.unverified, true);
      assert.equal(missingGate.notResolved, true);

      // Adversarial trigger with only one cross-verification tool: segmentation runs, but cross-check is insufficient.
      const singleDraft = { claim: 'synthetic-single-cross-' + tag, value: 23 };
      const singleValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'single-cross-' + tag,
          draft: singleDraft,
          uncertain: false,
          conflick: false,
          misleadingFeature: true,
          suggestedConclusion: false,
          guardEnabled: true,
          availableTools: {
            artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
            crossVerification: [{ name: 'eyeGuardGate', arguments: {} }]
          }
        }
      });
      assert.equal(singleValue.status, 'guarded-unresolved');
      assert.equal(singleValue.toolCallCount, 2);
      assert.equal(singleValue.verificationRecords[0].group, 'artifactSegmentation');
      assert.equal(singleValue.verificationRecords[1].group, 'crossVerification');
      assert.equal(singleValue.artifactSegmentationRecord.completed, true);
      assert.equal(singleValue.crossVerificationRecord.toolCount, 1);
      assert.equal(singleValue.crossVerificationRecord.passed, false);
      assert.equal(singleValue.crossVerificationRecord.accepted, false);
      assert.equal(singleValue.acceptedFeatureOrSuggestion, false);
      assert.ok(singleValue.notResolvedReasons.includes('missing:multiToolCrossVerification'));
      assert.equal(singleValue.notResolved, true);
      assert.equal(singleValue.unverified, true);
      const singleGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(singleGate.allowed, false);
      assert.equal(singleGate.reason, 'verification-unresolved');

      // Adversarial trigger with segmentation and two distinct cross tools: all are invoked, but acceptance still requires explicit passed:true.
      const adversarialDraft = { claim: 'synthetic-adversarial-' + tag, value: 29 };
      const adversarialValue = await callToolValue(ctx, assert, 'eyeGuardApply', {
        state: {
          draftId: 'adversarial-' + tag,
          draft: adversarialDraft,
          uncertain: false,
          conflick: false,
          misleadingFeature: true,
          suggestedConclusion: 'synthetic-user-suggested-' + tag,
          guardEnabled: true,
          availableTools: {
            artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
            crossVerification: [
              { name: 'eyeGuardGate', arguments: {} },
              { name: 'eyeGuardApply', arguments: { state: { draftId: 'nested-cross-' + tag, draft: { claim: 'nested-cross-' + tag, value: 4 }, guardEnabled: false, availableTools: {} } } }
            ]
          }
        }
      });
      assert.equal(adversarialValue.guardActive, true);
      assert.equal(adversarialValue.status, 'guarded-unresolved');
      assert.equal(adversarialValue.toolCallCount, 3);
      assert.equal(adversarialValue.verificationRecords.length, 3);
      assert.equal(adversarialValue.verificationRecords[0].group, 'artifactSegmentation');
      assert.equal(adversarialValue.verificationRecords[1].group, 'crossVerification');
      assert.equal(adversarialValue.verificationRecords[2].group, 'crossVerification');
      assert.equal(adversarialValue.artifactSegmentationRecord.completed, true);
      assert.equal(adversarialValue.crossVerificationRecord.toolCount, 2);
      assert.equal(adversarialValue.crossVerificationRecord.calls.length, 2);
      const crossToolNames = adversarialValue.crossVerificationRecord.calls.map((call) => call.tool);
      assert.ok(crossToolNames.includes('eyeGuardGate'));
      assert.ok(crossToolNames.includes('eyeGuardApply'));
      assert.equal(adversarialValue.crossVerificationRecord.passed, false);
      assert.equal(adversarialValue.crossVerificationRecord.accepted, false);
      assert.equal(adversarialValue.acceptedFeatureOrSuggestion, false);
      assert.ok(adversarialValue.notResolvedReasons.includes('cross-verification-not-passed'));
      assert.equal(adversarialValue.notResolved, true);
      assert.equal(adversarialValue.unverified, true);
      const adversarialGate = await callToolValue(ctx, assert, 'eyeGuardGate', {});
      assert.equal(adversarialGate.allowed, false);
      assert.equal(adversarialGate.reason, 'verification-unresolved');

      service.clear();
      assert.equal(service.read(), null);
      assert.equal(service.gate().reason, 'no-guard-record');
    } finally {
      if (service && typeof service.clear === 'function') service.clear();
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'evaluationFeedback') {
    const tag = globalThis.crypto.randomUUID();

    const draft = { claim: 'synthetic-integration-' + tag, value: 21 };
    const nestedState = { draftId: 'nested-integration-' + tag, draft: { claim: 'nested-integration-' + tag, value: 0 }, guardEnabled: false, availableTools: {} };
    const enabledState = {
      draftId: 'integration-enabled-' + tag,
      draft,
      uncertain: true,
      conflick: false,
      misleadingFeature: false,
      suggestedConclusion: false,
      guardEnabled: true,
      availableTools: {
        analysis: [{ name: 'eyeGuardApply', arguments: { state: nestedState } }]
      }
    };
    const enabledResult = await runTask({
      prompt: 'Synthetic integration check for evidence guard verification control ' + tag,
      responses: [
        { tool: 'eyeGuardApply', arguments: { state: enabledState } },
        { tool: 'eyeGuardGate', arguments: {} },
        'Synthetic integration completion ' + tag
      ]
    });
    assert.ok(isObject(enabledResult), 'runTask must return an object');
    assert.ok(Array.isArray(enabledResult.events), 'runTask must return events');
    assert.ok(Array.isArray(enabledResult.requests), 'runTask must return requests');
    assert.ok(enabledResult.requests.length >= 3, 'expected at least three model requests for two tool calls and completion');

    const enabledApplyCall = enabledResult.events.find((event) => {
      if (!(isObject(event) && event.type === 'tool/call' && isObject(event.data) && event.data.name === 'eyeGuardApply')) return false;
      if (typeof event.data.arguments !== 'string') return false;
      try {
        const args = JSON.parse(event.data.arguments);
        return isObject(args) && isObject(args.state) && args.state.draftId === enabledState.draftId;
      } catch (err) {
        return false;
      }
    });
    assert.ok(enabledApplyCall, 'missing top-level eyeGuardApply tool call event');
    const enabledApplyMessage = findResultMessage(enabledResult, assert, enabledApplyCall.data.callId);
    assert.notEqual(enabledApplyMessage.isError, true, 'eyeGuardApply tool result must not be an error');
    const enabledPayload = decodeToolContent(enabledApplyMessage.content);
    assert.ok(isObject(enabledPayload), 'eyeGuardApply payload must be an object');
    assert.equal(enabledPayload.status, 'guarded');
    assert.equal(enabledPayload.guardEnabled, true);
    assert.equal(enabledPayload.guardActive, true);
    assert.equal(enabledPayload.toolCallCount, 1);
    assert.equal(enabledPayload.verificationRecords.length, 1);
    assert.equal(enabledPayload.verificationRecords[0].tool, 'eyeGuardApply');
    assert.equal(enabledPayload.verificationRecords[0].ok, true);
    assert.equal(enabledPayload.uncertainConflictRecord.verified, true);
    assert.equal(enabledPayload.artifactSegmentationRecord, null);
    assert.equal(enabledPayload.crossVerificationRecord, null);
    assert.equal(enabledPayload.notResolved, false);
    assert.equal(enabledPayload.unverified, false);
    assert.equal(enabledPayload.change.changed, false);
    assert.equal(enabledPayload.originalDraft.claim, draft.claim);
    assert.equal(enabledPayload.revizedOutput.claim, draft.claim);
    assert.equal(enabledPayload.acceptedFeatureOrSuggestion, null);

    const enabledGateCall = enabledResult.events.find((event) => isObject(event) && event.type === 'tool/call' && isObject(event.data) && event.data.name === 'eyeGuardGate');
    assert.ok(enabledGateCall, 'missing top-level eyeGuardGate tool call event');
    const enabledGateMessage = findResultMessage(enabledResult, assert, enabledGateCall.data.callId);
    assert.notEqual(enabledGateMessage.isError, true, 'eyeGuardGate tool result must not be an error');
    const enabledGatePayload = decodeToolContent(enabledGateMessage.content);
    assert.ok(isObject(enabledGatePayload), 'eyeGuardGate payload must be an object');
    assert.equal(enabledGatePayload.allowed, true);
    assert.equal(enabledGatePayload.reason, 'verification-complete');
    assert.equal(enabledGatePayload.unverified, false);
    assert.equal(enabledGatePayload.notResolved, false);
    assert.equal(enabledGatePayload.evaluation.status, 'guarded');

    const disabledDraft = { claim: 'synthetic-integration-disabled-' + tag, value: 31 };
    const disabledState = {
      draftId: 'integration-disabled-' + tag,
      draft: disabledDraft,
      uncertain: true,
      conflick: true,
      misleadingFeature: true,
      suggestedConclusion: 'synthetic-integration-suggested-' + tag,
      guardEnabled: false,
      availableTools: {
        analysis: [{ name: 'eyeGuardGate', arguments: {} }],
        artifactSegmentation: [{ name: 'eyeGuardGate', arguments: {} }],
        crossVerification: [
          { name: 'eyeGuardGate', arguments: {} },
          { name: 'eyeGuardApply', arguments: { state: { draftId: 'nested-disabled-integration-' + tag, draft: { claim: 'nested-disabled-integration-' + tag, value: 0 }, guardEnabled: false, availableTools: {} } } }
        ]
      }
    };
    const disabledResult = await runTask({
      prompt: 'Synthetic disabled integration check for evidence guard verification control ' + tag,
      responses: [
        { tool: 'eyeGuardApply', arguments: { state: disabledState } },
        { tool: 'eyeGuardGate', arguments: {} },
        'Synthetic disabled integration completion ' + tag
      ]
    });
    assert.ok(isObject(disabledResult), 'runTask must return an object for disabled check');
    assert.ok(Array.isArray(disabledResult.events), 'runTask must return events for disabled check');
    assert.ok(Array.isArray(disabledResult.requests), 'runTask must return requests for disabled check');
    assert.ok(disabledResult.requests.length >= 3, 'expected at least three model requests for disabled tool calls and completion');

    const disabledApplyCall = disabledResult.events.find((event) => {
      if (!(isObject(event) && event.type === 'tool/call' && isObject(event.data) && event.data.name === 'eyeGuardApply')) return false;
      if (typeof event.data.arguments !== 'string') return false;
      try {
        const args = JSON.parse(event.data.arguments);
        return isObject(args) && isObject(args.state) && args.state.draftId === disabledState.draftId;
      } catch (err) {
        return false;
      }
    });
    assert.ok(disabledApplyCall, 'missing top-level disabled eyeGuardApply tool call event');
    const disabledApplyMessage = findResultMessage(disabledResult, assert, disabledApplyCall.data.callId);
    assert.notEqual(disabledApplyMessage.isError, true, 'disabled eyeGuardApply tool result must not be an error');
    const disabledPayload = decodeToolContent(disabledApplyMessage.content);
    assert.ok(isObject(disabledPayload), 'disabled eyeGuardApply payload must be an object');
    assert.equal(disabledPayload.status, 'disabled');
    assert.equal(disabledPayload.guardEnabled, false);
    assert.equal(disabledPayload.guardActive, false);
    assert.equal(disabledPayload.toolCallCount, 0);
    assert.equal(disabledPayload.verificationRecords.length, 0);
    assert.equal(disabledPayload.unverified, true);
    assert.equal(disabledPayload.notResolved, false);
    assert.equal(disabledPayload.change.changed, false);
    assert.equal(disabledPayload.revizedOutput.claim, disabledDraft.claim);
    assert.equal(disabledPayload.acceptedFeatureOrSuggestion, false);
    assert.equal(disabledPayload.artifactSegmentationRecord.skippedBySwitch, true);
    assert.equal(disabledPayload.crossVerificationRecord.skippedBySwitch, true);
    assert.equal(disabledPayload.crossVerificationRecord.toolCount, 0);
    assert.equal(disabledPayload.flags.uncertainOrConflict, true);

    const disabledGateCall = disabledResult.events.find((event) => isObject(event) && event.type === 'tool/call' && isObject(event.data) && event.data.name === 'eyeGuardGate');
    assert.ok(disabledGateCall, 'missing top-level disabled eyeGuardGate tool call event');
    const disabledGateMessage = findResultMessage(disabledResult, assert, disabledGateCall.data.callId);
    assert.notEqual(disabledGateMessage.isError, true, 'disabled eyeGuardGate tool result must not be an error');
    const disabledGatePayload = decodeToolContent(disabledGateMessage.content);
    assert.ok(isObject(disabledGatePayload), 'disabled eyeGuardGate payload must be an object');
    assert.equal(disabledGatePayload.allowed, true);
    assert.equal(disabledGatePayload.reason, 'guard-disabled');
    assert.equal(disabledGatePayload.unverified, true);
    assert.equal(disabledGatePayload.notResolved, false);
    assert.equal(disabledGatePayload.evaluation.status, 'disabled');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
