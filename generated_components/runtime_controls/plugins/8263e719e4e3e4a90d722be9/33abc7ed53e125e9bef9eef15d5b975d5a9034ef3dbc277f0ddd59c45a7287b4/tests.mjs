// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import * as artifactModule from './index.mjs';

const {
  applyArtifactSelection,
  buildArtifactPromptText,
  createArtifactState,
  prepareArtifactRound,
  retrieveArtifactCandidates,
} = artifactModule;

const cosSimilarity = Object.values(artifactModule).find(
  (value) => typeof value === 'function' && /^cos/i.test(value.name),
);
assert.ok(typeof cosSimilarity === 'function', 'cosine similarity export missing');

const TV_DB = [
  { id: 'tv-1', type: 'generic_nostalgic', description: 'old television', vector: [1, 0, 0] },
  { id: 'tv-2', type: 'generic_nostalgic', description: 'television side detail', vector: [0.8, 0.6, 0] },
  { id: 'photo-a', type: 'personal_photo', description: 'family photo', vector: [0, 1, 0] },
  { id: 'radio-a', type: 'generic_nostalgic', description: 'old radio', vector: [0.6, 0.8, 0] },
];
const TV_PAIRS = [{ modelId: 'tv', firstArtifactId: 'tv-1', secondArtifactId: 'tv-2' }];

const TOP_DB = [
  { id: 'p-cur', type: 'personal_photo', description: 'current photo', vector: [0, 1, 0] },
  { id: 'p-shown', type: 'personal_photo', description: 'shown photo', vector: [1, 0, 0] },
  { id: 'a', type: 'generic_nostalgic', description: 'artifact a', vector: [1, 0, 0] },
  { id: 'b', type: 'generic_nostalgic', description: 'artifact b', vector: [1, 1, 0] },
  { id: 'c', type: 'generic_nostalgic', description: 'artifact c', vector: [1, 2, 0] },
  { id: 'd', type: 'generic_nostalgic', description: 'artifact d', vector: [1, 3, 0] },
  { id: 'e', type: 'generic_nostalgic', description: 'artifact e', vector: [1, 4, 0] },
  { id: 'f', type: 'generic_nostalgic', description: 'artifact f', vector: [1, 5, 0] },
];

const ROT_DB = [
  { id: 'p-cur', type: 'personal_photo', description: 'current photo', vector: [0, 1, 0] },
  { id: 'p-next', type: 'personal_photo', description: 'next photo', vector: [0.1, 0.9, 0] },
  { id: 'g1', type: 'generic_nostalgic', description: 'generic one', vector: [1, 0, 0] },
  { id: 'g2', type: 'generic_nostalgic', description: 'generic two', vector: [0.8, 0.6, 0] },
  { id: 'g3', type: 'generic_nostalgic', description: 'generic three', vector: [0.6, 0.8, 0] },
];

const G_DB = [
  { id: 'g-cur', type: 'generic_nostalgic', description: 'current generic', vector: [1, 0, 0] },
  { id: 'g-other', type: 'generic_nostalgic', description: 'other generic', vector: [0.8, 0.6, 0] },
  { id: 'p1', type: 'personal_photo', description: 'photo one', vector: [0.1, 0.9, 0] },
  { id: 'p2', type: 'personal_photo', description: 'photo two', vector: [0.2, 0.8, 0] },
];

test('positive', () => {
  const state0 = createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
  });
  const prepared1 = prepareArtifactRound({
    state: state0,
    latestUtterance: 'tell me about this television',
    latestUtteranceVector: [0, 0, 1],
  });
  assert.equal(prepared1.result.ok, true);
  assert.equal(prepared1.result.branch, 'model_second');
  assert.equal(prepared1.result.isModelFirstState, true);
  assert.equal(prepared1.result.roundsOnCurrent, 1);
  assert.equal(prepared1.result.introduceRequired, false);
  assert.equal(prepared1.result.candidates.length, 1);
  assert.equal(prepared1.result.candidates[0].id, 'tv-2');
  const prompt1 = buildArtifactPromptText(prepared1.state);
  assert.ok(prompt1.includes('candidate_branch: model_second'));
  assert.ok(prompt1.includes('- tv-2 | generic_nostalgic'));
  const switched1 = applyArtifactSelection({
    state: prepared1.state,
    decision: 'switch',
    nextArtifactId: 'tv-2',
  });
  assert.equal(switched1.result.ok, true);
  assert.equal(switched1.state.currentArtifactId, 'tv-2');
  assert.equal(switched1.state.roundsOnCurrent, 0);
  assert.ok(switched1.state.shownArtifactIds.includes('tv-2'));
  const prompt2 = buildArtifactPromptText(switched1.state);
  assert.ok(prompt2.includes('current_artifact: tv-2'));
  assert.ok(!prompt2.includes('current_artifact: tv-1'));

  const rotState = createArtifactState({
    currentArtifactId: 'p-cur',
    artiFacts: ROT_DB,
    modelStatePairs: [],
    roundsOnCurrent: 3,
    shownArtifactIds: ['p-cur'],
  });
  const rotPrepared = prepareArtifactRound({
    state: rotState,
    latestUtterance: 'fourth synthetic round',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(rotPrepared.result.roundsOnCurrent, 4);
  assert.equal(rotPrepared.result.introduceRequired, true);
  assert.equal(rotPrepared.result.typeMustAlternate, true);
  assert.equal(rotPrepared.result.requiredNextType, 'generic_nostalgic');
  assert.equal(rotPrepared.result.switchRequired, true);
  assert.deepEqual(rotPrepared.result.candidates.map((item) => item.id), ['g1', 'g2', 'g3']);
  const keepRejected = applyArtifactSelection({ state: rotPrepared.state, decision: 'keep' });
  assert.equal(keepRejected.result.ok, false);
  assert.equal(keepRejected.result.reason, 'introduce_new_artifact_required');
  const pickRejected = applyArtifactSelection({
    state: rotPrepared.state,
    decision: 'switch',
    nextArtifactId: 'p-next',
  });
  assert.equal(pickRejected.result.ok, false);
  assert.equal(pickRejected.result.reason, 'next_artifact_not_in_candidates');
  const switched2 = applyArtifactSelection({
    state: rotPrepared.state,
    decision: 'switch',
    nextArtifactId: 'g1',
  });
  assert.equal(switched2.result.ok, true);
  assert.equal(switched2.state.currentArtifactId, 'g1');
  assert.equal(switched2.state.roundsOnCurrent, 0);
  assert.deepEqual(switched2.state.typeHistory, ['personal_photo', 'generic_nostalgic']);
  assert.ok(buildArtifactPromptText(switched2.state).includes('current_artifact: g1'));
});
test('negative', () => {
  assert.equal(buildArtifactPromptText(null), '');
  const noState = applyArtifactSelection({ state: null, decision: 'keep' });
  assert.equal(noState.result.ok, false);
  assert.equal(noState.result.reason, 'no_state');
  assert.equal(noState.state, null);
  const noPending = createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
  });
  const untriqgeredSelect = applyArtifactSelection({
    state: noPending,
    decision: 'switch',
    nextArtifactId: 'tv-2',
  });
  const untriggeredSelect = applyArtifactSelection({
    state: noPending,
    decision: 'switch',
    nextArtifactId: 'tv-2',
  });
  assert.equal(untriqgeredSelect.result.ok, false);
  assert.equal(untriqgeredSelect.result.reason, 'no_pending_round');
  const emptyText = buildArtifactPromptText(null);
  assert.ok(!emptyText.includes('candidate_branch:'));
  assert.ok(!emptyText.includes('introduce_new_artifact_required:'));
  const preWindowState = createArtifactState({
    currentArtifactId: 'p-cur',
    artiFacts: ROT_DB,
    modelStatePairs: [],
  });
  const preWindow = prepareArtifactRound({
    state: preWindowState,
    latestUtterance: 'first round',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(preWindow.result.introduceRequired, false);
  assert.equal(preWindow.result.typeMustAlternate, false);
  assert.equal(preWindow.result.requiredNextType, null);
  assert.equal(preWindow.result.switchRequired, false);
  assert.ok(preWindow.result.candidates.some((item) => item.type === 'personal_photo'));
  assert.ok(preWindow.result.candidates.some((item) => item.type === 'generic_nostalgic'));
});
test('cosine similarity', () => {
  assert.equal(cosSimilarity([1, 0, 0], [1, 0, 0]), 1);
  assert.equal(cosSimilarity([1, 0, 0], [0, 1, 0]), 0);
  assert.equal(cosSimilarity([1, 0, 0], [-1, 0, 0]), -1);
  assert.throws(() => cosSimilarity([1, 0], [1, 0, 0]), /equal length/);
  assert.throws(() => cosSimilarity([0, 0, 0], [1, 0, 0]), /non-zero norm/);
});
test('cosine top5 filters shown before ranking', () => {
  const result = retrieveArtifactCandidates({
    currentArtifactId: 'p-cur',
    artiFacts: TOP_DB,
    modelStatePairs: [],
    latestUtteranceVector: [1, 0, 0],
    shownArtifactIds: ['p-cur', 'p-shown'],
  });
  assert.equal(result.branch, 'cosine_top5');
  assert.equal(result.candidates.length, 5);
  assert.deepEqual(result.candidates.map((item) => item.id), ['a', 'b', 'c', 'd', 'e']);
  assert.ok(!result.candidates.some((item) => item.id === 'p-shown'));
  assert.ok(!result.candidates.some((item) => item.id === 'p-cur'));
});
test('3D first state branch does not need a vector', () => {
  const result = retrieveArtifactCandidates({
    currentArtifactId: 'tv-1',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
    shownArtifactIds: ['tv-1'],
  });
  assert.equal(result.branch, 'model_second');
  assert.deepEqual(result.candidates.map((item) => item.id), ['tv-2']);
});
test('rotation window boundaries and alternation direction', () => {
  const state3 = createArtifactState({
    currentArtifactId: 'p-cur',
    artiFacts: ROT_DB,
    modelStatePairs: [],
    roundsOnCurrent: 2,
    shownArtifactIds: ['p-cur'],
  });
  const prepared3 = prepareArtifactRound({
    state: state3,
    latestUtterance: 'third',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(prepared3.result.roundsOnCurrent, 3);
  assert.equal(prepared3.result.introduceRequired, false);

  const state5 = createArtifactState({
    currentArtifactId: 'p-cur',
    artiFacts: ROT_DB,
    modelStatePairs: [],
    roundsOnCurrent: 4,
    shownArtifactIds: ['p-cur'],
  });
  const prepared5 = prepareArtifactRound({
    state: state5,
    latestUtterance: 'fifth',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(prepared5.result.roundsOnCurrent, 5);
  assert.equal(prepared5.result.introduceRequired, true);
  assert.equal(prepared5.result.requiredNextType, 'generic_nostalgic');

  const state6 = createArtifactState({
    currentArtifactId: 'p-cur',
    artiFacts: ROT_DB,
    modelStatePairs: [],
    roundsOnCurrent: 5,
    shownArtifactIds: ['p-cur'],
  });
  const prepared6 = prepareArtifactRound({
    state: state6,
    latestUtterance: 'sixth',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(prepared6.result.roundsOnCurrent, 6);
  assert.equal(prepared6.result.introduceRequired, false);

  const genericState = createArtifactState({
    currentArtifactId: 'g-cur',
    artiFacts: G_DB,
    modelStatePairs: [],
    roundsOnCurrent: 3,
    shownArtifactIds: ['g-cur'],
  });
  const genericPrepared = prepareArtifactRound({
    state: genericState,
    latestUtterance: 'fourth generic round',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(genericPrepared.result.requiredNextType, 'personal_photo');
  assert.equal(genericPrepared.result.candidates.length, 2);
  assert.ok(genericPrepared.result.candidates.every((item) => item.type === 'personal_photo'));
});
test('selection and state updates', () => {
  const state0 = createArtifactState({
    currentArtifactId: 'photo-a',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
  });
  const prepared1 = prepareArtifactRound({
    state: state0,
    latestUtterance: 'first synthetic utterance',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(prepared1.result.branch, 'cosine_top5');
  assert.deepEqual(prepared1.result.candidates.map((item) => item.id), ['tv-1', 'tv-2', 'radio-a']);
  const keptResult = applyArtifactSelection({
    state: prepared1.state,
    decision: 'keep',
  });
  assert.equal(keptResult.result.ok, true);
  assert.equal(keptResult.state.currentArtifactId, 'photo-a');
  assert.equal(keptResult.state.roundsOnCurrent, 1);
  assert.equal(keptResult.state.pending, null);
  const prepared2 = prepareArtifactRound({
    state: keptResult.state,
    latestUtterance: 'second synthetic utterance',
    latestUtteranceVector: [1, 0, 0],
  });
  assert.equal(prepared2.result.roundsOnCurrent, 2);
  const switched = applyArtifactSelection({
    state: prepared2.state,
    decision: 'switch',
    nextArtifactId: 'tv-1',
  });
  assert.equal(switched.result.ok, true);
  assert.equal(switched.state.currentArtifactId, 'tv-1');
  assert.equal(switched.state.roundsOnCurrent, 0);
  assert.ok(switched.state.shownArtifactIds.includes('tv-1'));
  const modelNext = prepareArtifactRound({ state: switched.state });
  assert.equal(modelNext.result.branch, 'model_second');
  assert.equal(modelNext.result.candidates[0].id, 'tv-2');
});
test('invalid synthetic inputs are rejected', () => {
  assert.throws(() => createArtifactState({
    currentArtifactId: 'missing',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
  }), /currentArtifactId not found/);
  assert.throws(() => createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: [{ ...TV_DB[0], type: 'unknown_type' }],
    modelStatePairs: [],
  }), /unsupported artifact type/);
  assert.throws(() => createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: [TV_DB[0], { ...TV_DB[1], id: 'tv-1' }],
    modelStatePairs: TV_PAIRS,
  }), /must be unique/);
  assert.throws(() => createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: [{ ...TV_DB[0], vector: [1, NaN, 0] }],
    modelStatePairs: [],
  }), /finite numbers/);
  assert.throws(() => createArtifactState({
    currentArtifactId: 'tv-1',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
    roundsOnCurrent: -1,
  }), /non-negative integer/);
  assert.throws(() => retrieveArtifactCandidates({
    currentArtifactId: 'photo-a',
    artiFacts: TV_DB,
    modelStatePairs: TV_PAIRS,
    latestUtteranceVector: [1, 0],
    shownArtifactIds: [],
  }), /equal length/);
  assert.throws(() => applyArtifactSelection({
    state: null,
    decision: 'maybe',
  }), /decision must be keep or switch/);
});

function extractAssembledText(assembled) {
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
      for (const item of value) {
        add(item);
      }
      return;
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') {
        parts.push(value.text);
      } else if (typeof value.content === 'string') {
        parts.push(value.content);
      } else {
        for (const child of Object.values(value)) {
          if (typeof child === 'string') {
            parts.push(child);
          } else if (child && typeof child === 'object' && (typeof child.text === 'string' || typeof child.content === 'string')) {
            add(child);
          }
        }
      }
    }
  };
  add(assembled.sections);
  add(assembled.contexts);
  add(assembled.variables);
  return parts.join(String.fromCharCode(10));
}

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const firstId = `rc-${runId}-tv-first`;
  const secondId = `rc-${runId}-tv-second`;
  const radioId = `rc-${runId}-radio`;
  const photoId = `rc-${runId}-photo`;
  const genericRotId = `rc-${runId}-generic-rot`;
  const photoRotId = `rc-${runId}-photo-rot`;

  const initialArtifacts = [
    { id: firstId, type: 'generic_nostalgic', description: 'synthetic first state', vector: [1, 0, 0] },
    { id: secondId, type: 'generic_nostalgic', description: 'synthetic second state', vector: [0.8, 0.6, 0] },
    { id: radioId, type: 'generic_nostalgic', description: 'synthetic radio', vector: [0.9, 0.1, 0] },
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo', vector: [0, 1, 0] },
  ];
  const initialPairs = [{
    modelId: `rc-${runId}-tv-model`,
    firstArtifactId: firstId,
    secondArtifactId: secondId,
  }];
  const rotationArtifacts = [
    { id: photoId, type: 'personal_photo', description: 'synthetic personal photo cue', vector: [0, 1, 0] },
    { id: genericRotId, type: 'generic_nostalgic', description: 'synthetic generic cue', vector: [1, 0, 0] },
    { id: photoRotId, type: 'personal_photo', description: 'synthetic personal photo cue b', vector: [0.1, 0.9, 0] },
  ];

  const callTool = async (args) => {
    const callId = `call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: 'artifactStateSwitchControl',
        arguments: JSON.stringify(args),
      }],
      signal: new AbortController().signal,
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch missing results');
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, `tool call missing: ${callId}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };

  await callTool({ action: 'reset' });
  try {
    const initResult = await callTool({
      action: 'init',
      currentArtifactId: firstId,
      artiFacts: initialArtifacts,
      modelStatePairs: initialPairs,
      shownArtifactIds: [firstId],
    });
    assert.equal(initResult.ok, true);
    const textAfterInit = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfterInit.includes(`current_artifact: ${firstId}`), 'initial state not injected');

    const prepared1 = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic utterance',
      latestUtteranceVector: [0, 0, 1],
    });
    assert.equal(prepared1.ok, true);
    assert.equal(prepared1.branch, 'model_second');
    assert.equal(prepared1.isModelFirstState, true);
    assert.equal(prepared1.introduceRequired, false);
    assert.equal(prepared1.candidates.length, 1);
    assert.equal(prepared1.candidates[0].id, secondId);
    const textAfterPrepare = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfterPrepare.includes('candidate_branch: model_second'), 'branch not injected');
    assert.ok(textAfterPrepare.includes(`- ${secondId} |`), 'second state candidate not injected');
    assert.ok(!textAfterPrepare.includes(`- ${radioId} |`), 'cosine candidate leaked into model branch');

    const switched1 = await callTool({
      action: 'select',
      decision: 'switch',
      nextArtifactId: secondId,
    });
    assert.equal(switched1.ok, true);
    assert.equal(switched1.decision, 'switch');
    assert.equal(switched1.currentArtifactId, secondId);
    assert.equal(switched1.roundsOnCurrent, 0);
    const textAfterSwitch = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfterSwitch.includes(`current_artifact: ${secondId}`), 'updated current state not injected');
    assert.ok(!textAfterSwitch.includes(`current_artifact: ${firstId}`), 'old current state still injected');

    const initRot = await callTool({
      action: 'init',
      currentArtifactId: photoId,
      artiFacts: rotationArtifacts,
      modelStatePairs: [],
      shownArtifactIds: [photoId],
      roundsOnCurrent: 3,
    });
    assert.equal(initRot.ok, true);
    const preparedRot = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic fourth round',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(preparedRot.ok, true);
    assert.equal(preparedRot.roundsOnCurrent, 4);
    assert.equal(preparedRot.introduceRequired, true);
    assert.equal(preparedRot.typeMustAlternate, true);
    assert.equal(preparedRot.requiredNextType, 'generic_nostalgic');
    assert.equal(preparedRot.candidates.length, 1);
    assert.equal(preparedRot.candidates[0].id, genericRotId);
    const textAfterRot = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfterRot.includes('introduce_new_artifact_required: true'), 'introduction constraint not injected');
    assert.ok(textAfterRot.includes('required_next_type: generic_nostalgic'), 'alternation type not injected');

    const keepAttempt = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(keepAttempt.ok, false);
    assert.equal(keepAttempt.reason, 'introduce_new_artifact_required');
    const switchedRot = await callTool({
      action: 'select',
      decision: 'switch',
      nextArtifactId: genericRotId,
    });
    assert.equal(switchedRot.ok, true);
    assert.equal(switchedRot.currentArtifactId, genericRotId);
    const textAfterRotSwitch = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(textAfterRotSwitch.includes(`current_artifact: ${genericRotId}`), 'rotation switch not injected');

    const resetResult = await callTool({ action: 'reset' });
    assert.equal(resetResult.ok, true);
    const textAfterReset = extractAssembledText(await ctx.systemPrompt.assemble({}));
    assert.ok(!textAfterReset.includes('current_artifact:'), 'state leaked after reset');
    assert.ok(!textAfterReset.includes('candidate_branch:'), 'candidate leaked after reset');
    assert.ok(!textAfterReset.includes('introduce_new_artifact_required:'), 'constraint leaked after reset');
    const noStateSelect = await callTool({ action: 'select', decision: 'keep' });
    assert.equal(noStateSelect.ok, false);
    assert.equal(noStateSelect.reason, 'no_state');
    const noStatePrepare = await callTool({
      action: 'prepare',
      latestUtterance: 'synthetic utterance',
      latestUtteranceVector: [1, 0, 0],
    });
    assert.equal(noStatePrepare.ok, false);
    assert.equal(noStatePrepare.reason, 'no_state');
  } finally {
    await callTool({ action: 'reset' });
  }
}