function unwrapToolResult(raw) {
  if (Array.isArray(raw) && typeof raw[0]?.text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && typeof raw.content[0]?.text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function collectPromptText(assembled) {
  if (!assembled || typeof assembled !== 'object') {
    return '';
  }
  const parts = [];
  const add = (value) => {
    if (typeof value === 'string') {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        add(entry);
      }
      return;
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') {
        parts.push(value.text);
        return;
      }
      if (typeof value.content === 'string') {
        parts.push(value.content);
        return;
      }
      for (const child of Object.values(value)) {
        if (typeof child === 'string') {
          parts.push(child);
        } else if (child && typeof child === 'object' && (typeof child.text === 'string' || typeof child.content === 'string')) {
          add(child);
        }
      }
    }
  };
  add(assembled.sections);
  add(assembled.contexts);
  add(assembled.variables);
  return parts.join(String.fromCharCode(10));
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }

  const runId = globalThis.crypto.randomUUID();
  const toolName = 'artifactStateSwitchControl';
  const firstId = `rc-${runId}-tv-first`;
  const secondId = `rc-${runId}-tv-second`;
  const radioId = `rc-${runId}-radio`;
  const photoId = `rc-${runId}-photo`;
  const genericRotId = `rc-${runId}-generic-rot`;
  const photoRotId = `rc-${runId}-photo-rot`;
  const extraId = (index) => `rc-${runId}-extra-${index}`;

  const initialArtifacts = [
    { id: firstId, type: 'generic_nostalgic', description: 'synthetic first state', vector: [1, 0, 0] },
    { id: secondId, type: 'generic_nostalgic', description: 'synthetic second state', vector: [0.8, 0.6, 0] },
    { id: radioId, type: 'generic_nostalgic', description: 'synthetic radio', vector: [0.9, 0.1, 0] },
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo', vector: [0, 1, 0] },
    ...Array.from({ length: 5 }, (_, index) => ({
      id: extraId(index),
      type: 'generic_nostalgic',
      description: `synthetic extra ${index}`,
      vector: [1, index + 1, 0],
    })),
  ];
  const initialPairs = [{ modelId: `rc-${runId}-tv-model`, firstArtifactId: firstId, secondArtifactId: secondId }];
  const rotationArtifacts = [
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo cue', vector: [0, 1, 0] },
    { id: genericRotId, type: 'generic_nostalgic', description: 'synthetic generic cue', vector: [1, 0, 0] },
    { id: photoRotId, type: 'personal_photo', description: 'synthetic personal photo cue b', vector: [0.1, 0.9, 0] },
  ];

  const callTool = async (args) => {
    const callId = `call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, `tool call missing: ${callId}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  const assemble = async () => collectPromptText(await ctx.systemPrompt.assemble({}));

  await callTool({ action: 'reset' });
  try {
    const textBefore = await assemble();
    assert.ok(!textBefore.includes('[artifact-state-switch-control]'), 'state section should be empty before init');
    assert.ok(!textBefore.includes('current_artifact:'), 'no artifact state before init');

    const initModel = await callTool({
      action: 'init',
      currentArtifactId: firstId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
      shownArtifactIds: [firstId],
    });
    assert.equal(initModel.ok, true);
    assert.equal(initModel.currentArtifactId, firstId);
    assert.equal(initModel.roundsOnCurrent, 0);
    assert.deepEqual(initModel.shownArtifactIds, [firstId]);
    assert.deepEqual(initModel.typeHistory, ['generic_nostalgic']);
    const textAfterInit = await assemble();
    assert.ok(textAfterInit.includes(`current_artifact: ${firstId}`), 'initial current state not injected');
    assert.ok(textAfterInit.includes('pending_round: none'), 'init should not inject pending round');

    const modelReady = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic first-state utterance',
      latestUtteranceVector: [1, 0],
    });
    assert.equal(modelReady.ok, true);
    assert.equal(modelReady.branch, 'model_second');
    assert.equal(modelReady.isModelFirstState, true);
    assert.equal(modelReady.roundsOnCurrent, 1);
    assert.equal(modelReady.introduceRequired, false);
    assert.equal(modelReady.typeMustAlternate, false);
    assert.equal(modelReady.requiredNextType, null);
    assert.equal(modelReady.switchRequired, false);
    assert.equal(modelReady.candidates.length, 1);
    assert.equal(modelReady.candidates[0].id, secondId);
    assert.equal(modelReady.candidates[0].isModelState, true);
    const textModelReady = await assemble();
    assert.ok(textModelReady.includes('candidate_branch: model_second'), 'model branch not injected');
    assert.ok(textModelReady.includes(`- ${secondId} |`), 'second state candidate not injected');
    assert.ok(!textModelReady.includes(`- ${radioId} |`), 'cosine candidate leaked into model branch');

    const modelSwitched = await callTool({ action: 'select', decision: 'switch', nextArtifactId: secondId });
    assert.equal(modelSwitched.ok, true);
    assert.equal(modelSwitched.decision, 'switch');
    assert.equal(modelSwitched.previousArtifactId, firstId);
    assert.equal(modelSwitched.currentArtifactId, secondId);
    assert.equal(modelSwitched.roundsOnCurrent, 0);
    assert.equal(modelSwitched.artifactType, 'generic_nostalgic');
    const textModelSwitched = await assemble();
    assert.ok(textModelSwitched.includes(`current_artifact: ${secondId}`), 'updated current state not injected');
    assert.ok(!textModelSwitched.includes(`current_artifact: ${firstId}`), 'old current state still injected');
    assert.ok(textModelSwitched.includes('pending_round: none'), 'pending cleared after switch');

    const afterModelSwitch = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic after model switch',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(afterModelSwitch.ok, true);
    assert.equal(afterModelSwitch.branch, 'cosine_top5');
    assert.equal(afterModelSwitch.roundsOnCurrent, 1);
    assert.deepEqual(afterModelSwitch.candidates.map((item) => item.id), [radioId, extraId(0), extraId(1), extraId(2), extraId(3)]);
    assert.ok(!afterModelSwitch.candidates.some((item) => item.id === firstId || item.id === secondId), 'shown model states not filtered');
    const keptModel = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(keptModel.ok, true);
    assert.equal(keptModel.decision, 'keep');
    assert.equal(keptModel.currentArtifactId, secondId);
    assert.equal(keptModel.roundsOnCurrent, 1);
    assert.ok((await assemble()).includes('pending_round: none'), 'pending cleared after keep');

    const initCos = await callTool({
      action: 'init',
      currentArtifactId: photoId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
      shownArtifactIds: [photoId, secondId],
    });
    assert.equal(initCos.ok, true);
    const cosReady = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic cosine utterance',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(cosReady.ok, true);
    assert.equal(cosReady.branch, 'cosine_top5');
    assert.equal(cosReady.isModelFirstState, false);
    assert.equal(cosReady.roundsOnCurrent, 1);
    assert.equal(cosReady.introduceRequired, false);
    assert.equal(cosReady.typeMustAlternate, false);
    assert.equal(cosReady.requiredNextType, null);
    assert.equal(cosReady.switchRequired, false);
    const expectedCosIds = [firstId, radioId, extraId(0), extraId(1), extraId(2)];
    assert.equal(cosReady.candidates.length, 5);
    assert.deepEqual(cosReady.candidates.map((item) => item.id), expectedCosIds);
    assert.ok(!cosReady.candidates.some((item) => item.id === photoId || item.id === secondId), 'current or shown artifact not filtered');
    assert.ok(Math.abs(cosReady.candidates[0].score - 1) < 1e-9, 'top candidate cosine score should be 1');
    for (let index = 1; index < cosReady.candidates.length; index += 1) {
      assert.ok(cosReady.candidates[index - 1].score >= cosReady.candidates[index].score, 'candidate scores must be non-increasing');
    }
    const textCosReady = await assemble();
    assert.ok(textCosReady.includes('candidate_branch: cosine_top5'), 'cosine branch not injected');
    for (const id of expectedCosIds) {
      assert.ok(textCosReady.includes(`- ${id} |`), `cosine candidate not injected: ${id}`);
    }
    assert.ok(!textCosReady.includes(`- ${secondId} |`), 'shown artifact injected as cosine candidate');
    assert.ok(!textCosReady.includes(`- ${photoId} |`), 'current artifact injected as cosine candidate');
    assert.ok(!textCosReady.includes(`- ${extraId(3)} |`), 'sixth ranked artifact injected');
    const cosKept = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(cosKept.ok, true);
    assert.equal(cosKept.currentArtifactId, photoId);
    assert.equal(cosKept.roundsOnCurrent, 1);
    assert.ok((await assemble()).includes('pending_round: none'), 'cosine keep did not clear pending');

    const initMismatch = await callTool({
      action: 'init',
      currentArtifactId: photoId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
      shownArtifactIds: [photoId],
    });
    assert.equal(initMismatch.ok, true);
    const mismatch = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic mismatch utterance',
      latestUtteranceVector: [1, 0],
    });
    assert.equal(mismatch.ok, false);
    assert.ok(String(mismatch.reason).includes('equal length'), mismatch.reason);
    const textMismatch = await assemble();
    assert.ok(textMismatch.includes(`current_artifact: ${photoId}`), 'failed prepare changed current artifact');
    assert.ok(textMismatch.includes('pending_round: none'), 'failed prepare created pending round');

    const initRot = await callTool({
      action: 'init',
      currentArtifactId: photoId,
      artiFacts: rotationArtifacts,
      modelStatePairs: [],
      shownArtifactIds: [photoId],
      roundsOnCurrent: 3,
    });
    assert.equal(initRot.ok, true);
    const rotReady = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic fourth round',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(rotReady.ok, true);
    assert.equal(rotReady.branch, 'cosine_top5');
    assert.equal(rotReady.roundsOnCurrent, 4);
    assert.equal(rotReady.introduceRequired, true);
    assert.equal(rotReady.typeMustAlternate, true);
    assert.equal(rotReady.requiredNextType, 'generic_nostalgic');
    assert.equal(rotReady.switchRequired, true);
    assert.deepEqual(rotReady.decisionOptions, ['switch']);
    assert.deepEqual(rotReady.candidates.map((item) => item.id), [genericRotId]);
    assert.equal(rotReady.candidates[0].type, 'generic_nostalgic');
    const textRot = await assemble();
    assert.ok(textRot.includes('introduce_new_artifact_required: true'), 'introduction constraint not injected');
    assert.ok(textRot.includes('required_next_type: generic_nostalgic'), 'alternation type not injected');
    assert.ok(textRot.includes('switch_required: true'), 'switch required not injected');
    assert.ok(textRot.includes(`- ${genericRotId} |`), 'filtered candidate not injected');
    assert.ok(!textRot.includes(`- ${photoRotId} |`), 'non-alternating candidate not filtered');

    const keepRejected = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(keepRejected.ok, false);
    assert.equal(keepRejected.reason, 'introduce_new_artifact_required');
    assert.equal(keepRejected.roundsOnCurrent, 4);
    assert.ok((await assemble()).includes('switch_required: true'), 'rejected keep removed switch requirement');
    const wrongPick = await callTool({ action: 'select', decision: 'switch', nextArtifactId: photoRotId });
    assert.equal(wrongPick.ok, false);
    assert.equal(wrongPick.reason, 'next_artifact_not_in_candidates');

    const switchedRot = await callTool({ action: 'select', decision: 'switch', nextArtifactId: genericRotId });
    assert.equal(switchedRot.ok, true);
    assert.equal(switchedRot.decision, 'switch');
    assert.equal(switchedRot.previousArtifactId, photoId);
    assert.equal(switchedRot.currentArtifactId, genericRotId);
    assert.equal(switchedRot.artifactType, 'generic_nostalgic');
    assert.equal(switchedRot.roundsOnCurrent, 0);
    const textAfterRotSwitch = await assemble();
    assert.ok(textAfterRotSwitch.includes(`current_artifact: ${genericRotId}`), 'rotation switch not injected');
    assert.ok(textAfterRotSwitch.includes('current_type: generic_nostalgic'), 'rotation current type not injected');
    assert.ok(textAfterRotSwitch.includes('pending_round: none'), 'rotation switch did not clear pending');

    for (let round = 1; round <= 3; round += 1) {
      const roundReady = await callTool({
        action: 'prepare',
        latestUtterance: `synthetic post rotation round ${round}`,
        latestUtteranceVector: [1, 0, 0],
      });
      assert.equal(roundReady.ok, true);
      assert.equal(roundReady.roundsOnCurrent, round);
      assert.equal(roundReady.introduceRequired, false);
      assert.deepEqual(roundReady.candidates.map((item) => item.id), [photoRotId]);
      assert.ok(!roundReady.candidates.some((item) => item.id === photoId || item.id === genericRotId), 'shown rotation artifacts not filtered');
      const keptRound = await callTool({ action: 'select', decision: 'keep' });
      assert.equal(keptRound.ok, true);
    }

    const rotRound4 = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic fifth round after rotation',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(rotRound4.ok, true);
    assert.equal(rotRound4.roundsOnCurrent, 4);
    assert.equal(rotRound4.introduceRequired, true);
    assert.equal(rotRound4.typeMustAlternate, true);
    assert.equal(rotRound4.requiredNextType, 'personal_photo');
    assert.equal(rotRound4.switchRequired, true);
    assert.deepEqual(rotRound4.candidates.map((item) => item.id), [photoRotId]);
    assert.equal(rotRound4.candidates[0].type, 'personal_photo');
    const textRotRound4 = await assemble();
    assert.ok(textRotRound4.includes('required_next_type: personal_photo'), 'reverse alternation type not injected');
    const switchedBack = await callTool({ action: 'select', decision: 'switch', nextArtifactId: photoRotId });
    assert.equal(switchedBack.ok, true);
    assert.equal(switchedBack.currentArtifactId, photoRotId);
    assert.equal(switchedBack.artifactType, 'personal_photo');
    assert.equal(switchedBack.roundsOnCurrent, 0);
    const textAfterBack = await assemble();
    assert.ok(textAfterBack.includes(`current_artifact: ${photoRotId}`), 'reverse rotation switch not injected');
    assert.ok(textAfterBack.includes('current_type: personal_photo'), 'reverse rotation current type not injected');

    const initModel4 = await callTool({
      action: 'init',
      currentArtifactId: firstId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
      shownArtifactIds: [firstId],
      roundsOnCurrent: 3,
    });
    assert.equal(initModel4.ok, true);
    const modelReady4 = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic fourth round on model first state',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(modelReady4.ok, true);
    assert.equal(modelReady4.branch, 'model_second');
    assert.equal(modelReady4.roundsOnCurrent, 4);
    assert.equal(modelReady4.introduceRequired, true);
    assert.equal(modelReady4.modelSecondStatePriority, true);
    assert.equal(modelReady4.typeMustAlternate, false);
    assert.equal(modelReady4.requiredNextType, null);
    assert.equal(modelReady4.switchRequired, true);
    assert.deepEqual(modelReady4.candidates.map((item) => item.id), [secondId]);

    const initRound5 = await callTool({
      action: 'init',
      currentArtifactId: photoId,
      artiFacts: rotationArtifacts,
      modelStatePairs: [],
      shownArtifactIds: [photoId],
      roundsOnCurrent: 4,
    });
    assert.equal(initRound5.ok, true);
    const round5Ready = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic fifth round',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(round5Ready.ok, true);
    assert.equal(round5Ready.roundsOnCurrent, 5);
    assert.equal(round5Ready.introduceRequired, true);
    assert.equal(round5Ready.typeMustAlternate, true);
    assert.equal(round5Ready.requiredNextType, 'generic_nostalgic');
    assert.equal(round5Ready.switchRequired, true);
    assert.deepEqual(round5Ready.candidates.map((item) => item.id), [genericRotId]);

    const invalidInit = await callTool({
      action: 'init',
      currentArtifactId: `${firstId}-missing`,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
    });
    assert.equal(invalidInit.ok, false);
    assert.ok(String(invalidInit.reason).includes('currentArtifactId not found'), invalidInit.reason);

    await callTool({ action: 'reset' });
    const textReset = await assemble();
    assert.ok(!textReset.includes('[artifact-state-switch-control]'), 'state section leaked after reset');
    assert.ok(!textReset.includes('current_artifact:'), 'current state leaked after reset');
    assert.ok(!textReset.includes('candidate_branch:'), 'candidate leaked after reset');
    assert.ok(!textReset.includes('introduce_new_artifact_required:'), 'constraint leaked after reset');
    const noStateSelect = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(noStateSelect.ok, false);
    assert.equal(noStateSelect.reason, 'no_state');
    const noStatePrepare = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic no state utterance',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(noStatePrepare.ok, false);
    assert.equal(noStatePrepare.reason, 'no_state');

    const initUntriggered = await callTool({
      action: 'init',
      currentArtifactId: firstId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
    });
    assert.equal(initUntriggered.ok, true);
    const untriggeredSelect = await callTool({ action: 'select', decision: 'switch', nextArtifactId: secondId });
    assert.equal(untriggeredSelect.ok, false);
    assert.equal(untriggeredSelect.reason, 'no_pending_round');
  } finally {
    await callTool({ action: 'reset' });
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  assert.equal(typeof runTask, 'function', 'runTask helper required');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper required');

  const runId = globalThis.crypto.randomUUID();
  const toolName = 'artifactStateSwitchControl';
  const firstId = `ic-${runId}-tv-first`;
  const secondId = `ic-${runId}-tv-second`;
  const radioId = `ic-${runId}-radio`;
  const photoId = `ic-${runId}-photo`;
  const genericRotId = `ic-${runId}-generic-rot`;
  const photoRotId = `ic-${runId}-photo-rot`;
  const probeValues = [`probe-switch-a-${runId}`, `probe-switch-b-${runId}`];
  const commonPrompt = [
    'Synthetic host switching business task.',
    'Trigger context for comparison: the current artifact may be a 3D model first state with a corresponding second state; otherwise candidate retrieval would use cosine similarity top-5; the artifact is at conversational round 4, requiring a new artifact alternating between personal photos and generic nostalgic objects.',
    'Execute the requested harmless host probe operations in order and complete.',
  ].join(' ');

  const initialArtifacts = [
    { id: firstId, type: 'generic_nostalgic', description: 'synthetic first state', vector: [1, 0, 0] },
    { id: secondId, type: 'generic_nostalgic', description: 'synthetic second state', vector: [0.8, 0.6, 0] },
    { id: radioId, type: 'generic_nostalgic', description: 'synthetic radio', vector: [0.9, 0.1, 0] },
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo', vector: [0, 1, 0] },
  ];
  const initialPairs = [{ modelId: `ic-${runId}-tv-model`, firstArtifactId: firstId, secondArtifactId: secondId }];
  const rotationArtifacts = [
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo cue', vector: [0, 1, 0] },
    { id: genericRotId, type: 'generic_nostalgic', description: 'synthetic generic cue', vector: [1, 0, 0] },
    { id: photoRotId, type: 'personal_photo', description: 'synthetic personal photo cue b', vector: [0.1, 0.9, 0] },
  ];

  const result = await runTask({
    prompt: commonPrompt,
    responses: [
      { tool: toolName, arguments: { action: 'init', currentArtifactId: firstId, artiFacts: initialArtifacts, modelStatePairs: initialPairs, shownArtifactIds: [firstId] } },
      { tool: toolName, arguments: { action: 'prepare', latestUtterance: 'synthetic first state', latestUtteranceVector: [1, 0] } },
      { tool: toolName, arguments: { action: 'select', decision: 'switch', nextArtifactId: secondId } },
      { tool: toolName, arguments: { action: 'reset' } },
      { tool: toolName, arguments: { action: 'init', currentArtifactId: photoId, artiFacts: rotationArtifacts, modelStatePairs: [], shownArtifactIds: [photoId], roundsOnCurrent: 3 } },
      { tool: toolName, arguments: { action: 'prepare', latestUtterance: 'synthetic fourth round', latestUtteranceVector: [1, 0, 0] } },
      { tool: toolName, arguments: { action: 'select', decision: 'switch', nextArtifactId: genericRotId } },
      { tool: toolName, arguments: { action: 'reset' } },
      { tool: '__med_probe__', arguments: { value: probeValues[0] } },
      { tool: '__med_probe__', arguments: { value: probeValues[1] } },
      '简短完成确认',
    ],
  });
  assert.ok(result.requests.length >= 2, 'expected tool-call loop requests');

  const requestTexts = result.requests.map((request) => JSON.stringify(request));
  assert.ok(!requestTexts[0].includes('[artifact-state-switch-control]'), 'state injected before any init');
  assert.ok(!requestTexts[0].includes('current_artifact:'), 'artifact state injected before any init');
  assert.ok(requestTexts.some((text) => text.includes(`current_artifact: ${firstId}`) && !text.includes(`current_artifact: ${secondId}`)), 'initial model state not injected');
  assert.ok(requestTexts.some((text) => text.includes('candidate_branch: model_second') && text.includes(`- ${secondId} |`) && !text.includes(`- ${radioId} |`)), 'model second-state branch not injected');
  assert.ok(requestTexts.some((text) => text.includes(`current_artifact: ${secondId}`) && !text.includes(`current_artifact: ${firstId}`)), 'switched model state not injected');
  assert.ok(requestTexts.some((text) => text.includes('introduce_new_artifact_required: true') && text.includes('required_next_type: generic_nostalgic') && text.includes(`- ${genericRotId} |`) && !text.includes(`- ${photoRotId} |`)), 'rotation constraint and filtered candidate not injected');
  assert.ok(requestTexts.some((text) => text.includes(`current_artifact: ${genericRotId}`) && text.includes('current_type: generic_nostalgic')), 'rotation switch not injected');
  const lastRequestText = requestTexts[requestTexts.length - 1];
  assert.ok(!lastRequestText.includes('[artifact-state-switch-control]'), 'state still injected after final reset');
  assert.ok(!lastRequestText.includes('candidate_branch:'), 'candidate still injected after final reset');
  assert.ok(!lastRequestText.includes('introduce_new_artifact_required:'), 'constraint still injected after final reset');
  assert.ok(!lastRequestText.includes('current_artifact:'), 'current state still injected after final reset');

  const pluginCalls = result.events.filter((event) => event.type === 'tool/call' && event.data.name === toolName);
  assert.equal(pluginCalls.length, 8, `expected 8 artifact tool calls, got ${pluginCalls.length}`);
  const actions = pluginCalls.map((call) => ({
    action: JSON.parse(call.data.arguments).action,
  }).action);
  assert.deepEqual(actions, ['init', 'prepare', 'select', 'reset', 'init', 'prepare', 'select', 'reset']);

  const payloadFor = (call, label) => {
    assert.ok(call?.data?.callId, `missing callId for ${label}`);
    const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `tool result missing for ${label}`);
    assert.notEqual(message.isError, true, `tool result errored for ${label}`);
    return unwrapToolResult(message.content);
  };

  const initModelPayload = payloadFor(pluginCalls[0], 'init-model');
  assert.equal(initModelPayload.ok, true);
  assert.equal(initModelPayload.currentArtifactId, firstId);
  const modelPreparePayload = payloadFor(pluginCalls[1], 'prepare-model');
  assert.equal(modelPreparePayload.ok, true);
  assert.equal(modelPreparePayload.branch, 'model_second');
  assert.equal(modelPreparePayload.isModelFirstState, true);
  assert.equal(modelPreparePayload.roundsOnCurrent, 1);
  assert.equal(modelPreparePayload.introduceRequired, false);
  assert.equal(modelPreparePayload.candidates.length, 1);
  assert.equal(modelPreparePayload.candidates[0].id, secondId);
  const modelSelectPayload = payloadFor(pluginCalls[2], 'select-model');
  assert.equal(modelSelectPayload.ok, true);
  assert.equal(modelSelectPayload.decision, 'switch');
  assert.equal(modelSelectPayload.currentArtifactId, secondId);
  assert.equal(modelSelectPayload.roundsOnCurrent, 0);
  const firstResetPayload = payloadFor(pluginCalls[3], 'reset-first');
  assert.equal(firstResetPayload.ok, true);
  assert.equal(firstResetPayload.cleared, true);
  const initRotPayload = payloadFor(pluginCalls[4], 'init-rotation');
  assert.equal(initRotPayload.ok, true);
  assert.equal(initRotPayload.currentArtifactId, photoId);
  assert.equal(initRotPayload.roundsOnCurrent, 3);
  const rotationPreparePayload = payloadFor(pluginCalls[5], 'prepare-rotation');
  assert.equal(rotationPreparePayload.ok, true);
  assert.equal(rotationPreparePayload.branch, 'cosine_top5');
  assert.equal(rotationPreparePayload.isModelFirstState, false);
  assert.equal(rotationPreparePayload.roundsOnCurrent, 4);
  assert.equal(rotationPreparePayload.introduceRequired, true);
  assert.equal(rotationPreparePayload.typeMustAlternate, true);
  assert.equal(rotationPreparePayload.requiredNextType, 'generic_nostalgic');
  assert.equal(rotationPreparePayload.switchRequired, true);
  assert.deepEqual(rotationPreparePayload.decisionOptions, ['switch']);
  assert.deepEqual(rotationPreparePayload.candidates.map((item) => item.id), [genericRotId]);
  const rotationSelectPayload = payloadFor(pluginCalls[6], 'select-rotation');
  assert.equal(rotationSelectPayload.ok, true);
  assert.equal(rotationSelectPayload.decision, 'switch');
  assert.equal(rotationSelectPayload.currentArtifactId, genericRotId);
  assert.equal(rotationSelectPayload.roundsOnCurrent, 0);
  assert.equal(rotationSelectPayload.artifactType, 'generic_nostalgic');
  const secondResetPayload = payloadFor(pluginCalls[7], 'reset-second');
  assert.equal(secondResetPayload.ok, true);
  assert.equal(secondResetPayload.cleared, true);

  assert.ok(result.probeTool, 'enabled probe tool name missing');
  const enabledProbeCalls = result.events.filter((event) => event.type === 'tool/call' && event.data.name === result.probeTool);
  assert.equal(enabledProbeCalls.length, 2, `expected 2 enabled probe calls, got ${enabledProbeCalls.length}`);
  for (let index = 0; index < enabledProbeCalls.length; index += 1) {
    const call = enabledProbeCalls[index];
    assert.ok(call?.data?.callId, `enabled probe callId missing at ${index}`);
    assert.equal(JSON.parse(call.data.arguments).value, probeValues[index]);
    const message = result.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `enabled probe result missing at ${index}`);
    assert.notEqual(message.isError, true, 'enabled probe errored');
    assert.equal(unwrapToolResult(message.content).observation, probeValues[index]);
  }

  const baseline = await runBaselineTask({
    prompt: commonPrompt,
    responses: [
      { tool: '__med_probe__', arguments: { value: probeValues[0] } },
      { tool: '__med_probe__', arguments: { value: probeValues[1] } },
      '基线完成确认',
    ],
  });
  assert.ok(baseline.requests.length >= 2, 'baseline loop missing');
  assert.ok(baseline.probeTool, 'baseline probe tool name missing');

  const baselineRequestTexts = baseline.requests.map((request) => JSON.stringify(request));
  assert.ok(baselineRequestTexts[0].includes('Synthetic host switching business task.'), 'baseline did not receive shared task prompt');
  const forbiddenMarkers = [
    toolName,
    '[artifact-state-switch-control]',
    'current_artifact:',
    'is_model_first_state:',
    'rounds_on_current:',
    'candidate_branch:',
    'introduce_new_artifact_required:',
    'required_next_type:',
    'type_must_alternate:',
    'switch_required:',
    'pending_round:',
    'model_second_state_priority:',
  ];
  for (const text of baselineRequestTexts) {
    for (const marker of forbiddenMarkers) {
      assert.ok(!text.includes(marker), `disabled baseline injected plugin marker: ${marker}`);
    }
  }
  const baselineToolCalls = baseline.events.filter((event) => event.type === 'tool/call');
  assert.equal(baselineToolCalls.length, 2, `expected 2 baseline host probe calls, got ${baselineToolCalls.length}`);
  assert.ok(baselineToolCalls.every((call) => call.data.name === baseline.probeTool), 'baseline executed unexpected host tool');
  for (let index = 0; index < baselineToolCalls.length; index += 1) {
    const call = baselineToolCalls[index];
    assert.ok(call?.data?.callId, `baseline probe callId missing at ${index}`);
    assert.equal(JSON.parse(call.data.arguments).value, probeValues[index]);
    const message = baseline.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId)?.data?.message;
    assert.ok(message, `baseline probe result missing at ${index}`);
    assert.notEqual(message.isError, true, 'baseline probe errored');
    assert.equal(unwrapToolResult(message.content).observation, probeValues[index]);
  }
  const baselinePluginCalls = baseline.events.filter((event) => event.type === 'tool/call' && event.data.name === toolName);
  assert.equal(baselinePluginCalls.length, 0, 'disabled baseline exposed artifact control tool');
}
