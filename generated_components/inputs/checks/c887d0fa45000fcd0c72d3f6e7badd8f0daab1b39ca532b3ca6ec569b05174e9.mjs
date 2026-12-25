export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const base = 'stam-permissions-runtime-' + globalThis.crypto.randomUUID();
    const gate = ctx.reflect.get('stamPermGate');
    assert.ok(gate && typeof gate.setControl === 'function', 'stamPermGate service is not available');
    assert.ok(typeof gate.setDeletionPolicy === 'function', 'stamPermGate.setDeletionPolicy is missing');
    assert.ok(typeof gate.setQuestionAuthorization === 'function', 'stamPermGate.setQuestionAuthorization is missing');
    assert.ok(typeof gate.getConfiguration === 'function', 'stamPermGate.getConfiguration is missing');
    assert.ok(typeof gate.evaluateDeletion === 'function', 'stamPermGate.evaluateDeletion is missing');
    assert.ok(typeof gate.evaluateVisibility === 'function', 'stamPermGate.evaluateVisibility is missing');

    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    const toolNames = definitions.map((definition) => definition && definition.name);
    assert.ok(toolNames.includes('stam-perm-permanent-deletion'), 'permanent deletion gate tool is not registered');
    assert.ok(toolNames.includes('stam-perm-source-access'), 'source access gate tool is not registered');

    const original = gate.getConfiguration();
    const threshold = 0.75;
    const protectedClasses = ['never-forget', 'uncertain'];
    const qAuthorized = base + '-q-authorized';
    const qMissing = base + '-q-missing';
    const noteA = base + '-note-a';
    const noteB = base + '-note-b';
    const futureNote = base + '-note-future';

    const callTool = async (toolName, args, suffix) => {
      const callId = base + '-call-' + suffix;
      const batch = await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: callId,
          name: toolName,
          arguments: JSON.stringify(args)
        }],
        signal: new AbortController().signal
      });
      const hit = batch && Array.isArray(batch.results)
        ? batch.results.find((entry) => entry && entry.callId === callId)
        : null;
      assert.ok(hit, 'missing tool result for ' + callId);
      return hit.result;
    };

    const errorText = (item) => {
      if (!item || !item.error) return '';
      return String(item.error.message ?? item.error);
    };

    try {
      gate.setControl('deletion', true);
      gate.setControl('visibility', true);
      gate.setDeletionPolicy({ threshold, protectedClasses });
      const configured = gate.getConfiguration();
      assert.equal(configured_deletionThresholdBugSafe(configured), threshold);
      assert.ok(configured.protectedClasses.includes('never-forget'), 'protected class never-forget was not stored');
      assert.ok(configured.protectedClasses.includes('uncertain'), 'protected class uncertain was not stored');
      gate.setQuestionAuthorization(qAuthorized, [noteA, noteB]);

      const allowedDeletion = await callTool('stam-perm-permanent-deletion', {
        candidateId: base + '-candidate-allowed',
        score: 0.9,
        protectionClass: 'safe-to-forget',
        updaterProposedDelete: false
      }, 'deletion-allowed');
      assert.equal(allowedDeletion.isError, false, errorText(allowedDeletion) || 'allowed deletion path failed');
      assert.equal(allowedDeletion.value.allowed, true);
      assert.equal(allowedDeletion.value.gate, 'deletion');
      assert.equal(allowedDeletion.value.retained, null);

      const belowThreshold = await callTool('stam-perm-permanent-deletion', {
        candidateId: base + '-candidate-below',
        score: 0.749,
        protectionClass: 'safe-to-forget'
      }, 'deletion-below');
      assert.equal(belowThreshold.isError, true, 'below-threshold deletion must be intercepted');
      assert.ok(errorText(belowThreshold).includes('below calibrated threshold'), errorText(belowThreshold));
      const belowDecision = gate.evaluateDeletion({
        candidateId: base + '-candidate-below',
        score: 0.749,
        protectionClass: 'safe-to-forget'
      });
      assert.equal(belowDecision.allowed, false);
      assert.deepEqual(belowDecision.retained, {
        store: 'HISTORY',
        candidateId: base + '-candidate-below'
      });

      const protectedDeletion = await callTool('stam-perm-permanent-deletion', {
        candidateId: base + '-candidate-protected',
        score: 0.9,
        protectionClass: 'never-forget'
      }, 'deletion-protected');
      assert.equal(protectedDeletion.isError, true, 'protected-class deletion must be intercepted');
      assert.ok(errorText(protectedDeletion).includes('protected class never-forget'), errorText(protectedDeletion));

      const readAllowed = await callTool('stam-perm-source-access', {
        questionId: qAuthorized,
        candidateId: base + '-memory-read-allowed',
        action: 'read',
        evidenceNoteIds: [noteA]
      }, 'read-allowed');
      assert.equal(readAllowed.isError, false, errorText(readAllowed) || 'authorized read failed');
      assert.equal(readAllowed.value.allowed, true);
      assert.equal(readAllowed.value.gate, 'visibility');
      assert.equal(readAllowed.value.retained, null);

      const stateAllowed = await callTool('stam-perm-source-access', {
        questionId: qAuthorized,
        candidateId: base + '-memory-state-allowed',
        action: 'state-change',
        evidenceNoteIds: [noteA, noteB]
      }, 'state-allowed');
      assert.equal(stateAllowed.isError, false, errorText(stateAllowed) || 'visible state change failed');
      assert.equal(stateAllowed.value.allowed, true);

      const readDenied = await callTool('stam-perm-source-access', {
        questionId: qAuthorized,
        candidateId: base + '-memory-read-future',
        action: 'read',
        evidenceNoteIds: [futureNote]
      }, 'read-future');
      assert.equal(readDenied.isError, true, 'unauthorized future note read must be rejected');
      assert.ok(errorText(readDenied).includes('not authorized or visible'), errorText(readDenied));

      const stateDenied = await callTool('stam-perm-source-access', {
        questionId: qAuthorized,
        candidateId: base + '-memory-state-future',
        action: 'state-change',
        evidenceNoteIds: [noteA, futureNote]
      }, 'state-future');
      assert.equal(stateDenied.isError, true, 'state change from invisible successor must be rejected');
      assert.ok(errorText(stateDenied).includes('not authorized or visible'), errorText(stateDenied));
      const invisibleDecision = gate.evaluateVisibility({
        questionId: qAuthorized,
        candidateId: base + '-memory-state-future',
        action: 'state-change',
        evidenceNoteIds: [noteA, futureNote]
      });
      assert.equal(invisibleDecision.allowed, false);
      assert.equal(invisibleDecision.retained.accessed, false);
      assert.equal(invisibleDecision.retained.stateChanged, false);

      const missingAuthorization = await callTool('stam-perm-source-access', {
        questionId: qMissing,
        candidateId: base + '-memory-missing-auth',
        action: 'read',
        evidenceNoteIds: [noteA]
      }, 'missing-auth');
      assert.equal(missingAuthorization.isError, true, 'missing authorization set must fail closed');
      assert.ok(errorText(missingAuthorization).includes('missing authorization set'), errorText(missingAuthorization));

      gate.setControl('visibility', false);
      const unrestrictedRead = await callTool('stam-perm-source-access', {
        questionId: qMissing,
        candidateId: base + '-memory-visibility-off',
        action: 'read',
        evidenceNoteIds: [futureNote]
      }, 'visibility-off');
      assert.equal(unrestrictedRead.isError, false, errorText(unrestrictedRead) || 'visibility-off path failed');
      assert.equal(unrestrictedRead.value.allowed, true);
      assert.ok(String(unrestrictedRead.value.reason).includes('visibility gate disabled'), String(unrestrictedRead.value.reason));

      const deletionIndependentOfVisibility = await callTool('stam-perm-permanent-deletion', {
        candidateId: base + '-candidate-visibility-off',
        score: 0.2,
        protectionClass: 'safe-to-forget'
      }, 'deletion-during-visibility-off');
      assert.equal(deletionIndependentOfVisibility.isError, true, 'deletion gate must remain active when visibility gate is off');
      assert.ok(errorText(deletionIndependentOfVisibility).includes('below calibrated threshold'), errorText(deletionIndependentOfVisibility));

      gate.setControl('visibility', true);
      gate.setControl('deletion', false);
      const deletionOff = await callTool('stam-perm-permanent-deletion', {
        candidateId: base + '-candidate-deletion-off',
        score: 0.9,
        protectionClass: 'safe-to-forget'
      }, 'deletion-off');
      assert.equal(deletionOff.isError, true, 'deletion gate off must retain candidate in HOSTORY');
      assert.ok(errorText(deletionOff).includes('deletion gate disabled'), errorText(deletionOff));

      const visibilityIndependentOfDeletion = await callTool('stam-perm-source-access', {
        questionId: qAuthorized,
        candidateId: base + '-memory-deletion-off',
        action: 'read',
        evidenceNoteIds: [futureNote]
      }, 'visibility-during-deletion-off');
      assert.equal(visibilityIndependentOfDeletion.isError, true, 'visibility gate must remain active when deletion gate is off');
      assert.ok(errorText(visibilityIndependentOfDeletion).includes('not authorized or visible'), errorText(visibilityIndependentOfDeletion));
    } finally {
      try {
        gate.setControl('deletion', original && typeof original.deletionGateEnabled === 'boolean' ? original.deletionGateEnabled : true);
        gate.setControl('visibility', original && typeof original.visibilityGateEnabled === 'boolean' ? original.visibilityGateEnabled : true);
      } catch (error) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

function configured_deletionThresholdBugSafe(configuration) {
  return configuration ? configuration.deletionThreshold : undefined;
}

function unwarp(raw) {
  if (Array.isArray(raw) && raw.length > 0 && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch (error) { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (error) { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch (error) { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content.length > 0 && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch (error) { return raw; }
  }
  return raw;
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const base = 'stam-permissions-integration-' + globalThis.crypto.randomUUID();
    const gate = ctx.reflect.get('stamPermGate');
    assert.ok(gate && typeof gate.setControl === 'function', 'stamPermGate service is not available');
    const original = gate.getConfiguration();
    const threshold = 0.65;
    const qAuthorized = base + '-question';
    const noteAuthorized = base + '-note-authorized';
    const futureNote = base + '-note-future';

    try {
      gate.setControl('deletion', true);
      gate.setControl('visibility', true);
      gate.setDeletionPolicy({ threshold, protectedClasses: ['never-forget', 'uncertain'] });
      gate.setQuestionAuthorization(qAuthorized, [noteAuthorized]);

      const allowedCandidateId = base + '-candidate-allowed';
      const result = await runTask({
        prompt: 'Use the STAM permissions gate tool to evaluate whether the archived memory candidate may be permanently removed, then confirm completion.',
        responses: [
          {
            tool: 'stam-perm-permanent-deletion',
            arguments: {
              candidateId: allowedCandidateId,
              score: 0.9,
              protectionClass: 'safe-to-forget',
              updaterProposedDelete: false
            }
          },
          'Completed the permissions gate check.'
        ]
      });
      assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'expected at least two model requests for the tool turn');
      assert.ok(Array.isArray(result.events), 'runTask result must include events');

      const call = result.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'stam-perm-permanent-deletion');
      assert.ok(call && call.data && call.data.callId, 'permanent deletion tool call event is missing');
      const decodedCallArguments = JSON.parse(call.data.arguments);
      assert.equal(decodedCallArguments.candidateId, allowedCandidateId);
      assert.equal(decodedCallArguments.protectionClass, 'safe-to-forget');
      assert.equal(decodedCallArguments.updaterProposedDelete, false);

      const messageEvent = result.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId);
      assert.ok(messageEvent && messageEvent.data.message, 'permanent deletion tool result event is missing');
      const message = messageEvent.data.message;
      assert.notEqual(message.isError, true);
      const payload = unwarp(message.content);
      assert.equal(payload.allowed, true);
      assert.equal(payload.gate, 'deletion');
      assert.equal(payload.retained, null);

      const deniedCandidateId = base + '-state-denied';
      const deniedResult = await runTask({
        prompt: 'Use the STAM permissions gate tool to check a state transition supported by an unauthorized future note, then confirm completion.',
        responses: [
          {
            tool: 'stam-perm-source-access',
            arguments: {
              questionId: qAuthorized,
              candidateId: deniedCandidateId,
              action: 'state-change',
              evidenceNoteIds: [noteAuthorized, futureNote]
            }
          },
          'Completed the permissions gate check.'
        ]
      });
      assert.ok(deniedResult && Array.isArray(deniedResult.requests) && deniedResult.requests.length >= 2, 'expected at least two model requests for the denied tool turn');
      assert.ok(Array.isArray(deniedResult.events), 'runTask denied result must include events');

      const deniedCall = deniedResult.events.find((event) => event.type === 'tool/call' && event.data && event.data.name === 'stam-perm-source-access');
      assert.ok(deniedCall && deniedCall.data && deniedCall.data.callId, 'source access tool call event is missing');
      const deniedArguments = JSON.parse(deniedCall.data.arguments);
      assert.equal(deniedArguments.questionId, qAuthorized);
      assert.equal(deniedArguments.candidateId, deniedCandidateId);
      assert.equal(deniedArguments.action, 'state-change');
      assert.deepEqual(deniedArguments.evidenceNoteIds, [noteAuthorized, futureNote]);

      const deniedMessageEvent = deniedResult.events.find((event) => event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === deniedCall.data.callId);
      assert.ok(deniedMessageEvent && deniedMessageEvent.data.message, 'source access tool result event is missing');
      const deniedMessage = deniedMessageEvent.data.message;
      assert.equal(deniedMessage.isError, true);
      let deniedText = '';
      if (deniedMessage.error) {
        deniedText = String(deniedMessage.error.message ?? deniedMessage.error);
      } else {
        const decodedDeniedContent = unwarp(deniedMessage.content);
        deniedText = typeof decodedDeniedContent === 'string' ? decodedDeniedContent : JSON.stringify(decodedDeniedContent);
      }
      assert.ok(deniedText.includes('not authorized or visible'), deniedText);
    } finally {
      try {
        gate.setControl('deletion', original && typeof original.deletionGateEnabled === 'boolean' ? original.deletionGateEnabled : true);
        gate.setControl('visibility', original && typeof original.visibilityGateEnabled === 'boolean' ? original.visibilityGateEnabled : true);
      } catch (error) {}
    }
  } else {
    assert.fail('unexpected role: ' + role);
  }
}
