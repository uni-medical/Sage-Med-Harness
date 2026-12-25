function appendText(value, parts, depth) {
  if (typeof value === 'string') {
    parts.push(value);
    return;
  }
  if (depth > 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      appendText(item, parts, depth + 1);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      appendText(value[key], parts, depth + 1);
    }
  }
}

function textOf(value) {
  const parts = [];
  appendText(value, parts, 0);
  return parts.join('\n');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const control = ctx.reflect.get('topSimilarityDocInjection');
  assert.ok(control, 'topSimilarityDocInjection service is not mounted');
  assert.equal(typeof control.configure, 'function', 'configure service method must be a function');
  assert.equal(typeof control.setInputText, 'function', 'setInputText service method must be a function');
  assert.equal(typeof control.setDocs, 'function', 'setDocs service method must be a function');
  assert.equal(typeof control.setEnabled, 'function', 'setEnabled service method must be a function');
  assert.equal(typeof control.getState, 'function', 'getState service method must be a function');
  assert.equal(typeof control.clear, 'function', 'clear service method must be a function');

  const token = globalThis.crypto.randomUUID();
  const promptAlpha = 'PROMPT-ALPHA-' + token;
  const promptBeta = 'PROMPT-BETA-' + token;
  const docAlpha = {
    id: 'DOC-A-' + token,
    content: 'FULL-DOC-A-' + token + ': full alpha calculation instructions end.'
  };
  const docBeta = {
    id: 'DOC-B-' + token,
    content: 'FULL-DOC-B-' + token + ': full beta calculation instructions end.'
  };
  const docGamma = {
    id: 'DOC-G-' + token,
    content: 'FULL-DOC-G-' + token + ': full gamma calculation instructions end.'
  };
  const docDelta = {
    id: 'DOC-D-' + token,
    content: 'FULL-DOC-D-' + token + ': full delta calculation instructions end.'
  };

  const embedCalls = [];
  const embed = async (texts) => {
    assert.ok(Array.isArray(texts), 'embedding backend must receive an array of texts');
    embedCalls.push(texts.slice());
    return texts.map((text) => {
      if (text === promptAlpha) return [1, 0];
      if (text === promptBeta) return [0, 1];
      if (text === docAlpha.content) return [10, 0];
      if (text === docBeta.content) return [1, 1];
      if (text === docGamma.content) return [0, 10];
      if (text === docDelta.content) return [1, 1];
      throw new Error('unexpected embedding input');
    });
  };

  try {
    control.clear();

    let state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [docAlpha, docBeta],
      embed
    });
    assert.equal(state.status, 'ranked', state.reason ?? 'expected ranked state');
    assert.equal(state.enabled, true, 'control must be enabled');
    assert.equal(state.hasInputText, true, 'synthetic prompt must be observed');
    assert.equal(state.documentCount, 2, 'both candidate documents must be observed');
    assert.equal(state.hasEmbed, true, 'host embedding backend must be observed');
    assert.equal(state.selected?.id, docAlpha.id, 'wrong top document selected');
    assert.equal(state.selected?.content, docAlpha.content, 'selected document must keep full content');
    // prompt [1,0] vs doc [10,0]: dot 10 / (1 * 10) = 1
    assert.ok(
      Math.abs(state.selected.similarity - 1) < 1e-12,
      'expected cosine similarity 1 for [1,0] against [10,0]'
    );
    assert.equal(state.ranking.length, 2, 'ranking must include every candidate document');
    assert.equal(state.ranking[0].id, docAlpha.id, 'ranking must sort top document first');
    assert.equal(state.ranking[1].id, docBeta.id, 'ranking must sort lower document second');
    // prompt [1,0] vs doc [1,1]: dot 1 / (1 * sqrt(2)) = 1 / sqrt(2)
    assert.ok(
      Math.abs(state.ranking[1].similarity - 1 / Math.sqrt(2)) < 1e-12,
      'expected cosine similarity 1/sqrt(2) for [1,0] against [1,1]'
    );
    assert.equal(embedCalls.length, 1, 'embedding backend must be invoked once for ranking');
    assert.equal(embedCalls[0].length, 3, 'embedding backend must receive prompt plus both documents');
    assert.equal(embedCalls[0][0], promptAlpha, 'embedding backend first text must be the prompt');
    assert.equal(embedCalls[0][1], docAlpha.content, 'embedding backend must receive first full document');
    assert.equal(embedCalls[0][2], docBeta.content, 'embedding backend must receive second full document');

    let promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(promptText.includes(docAlpha.content), 'full top document content was not injected');
    assert.ok(!promptText.includes(docBeta.content), 'non-top document must not be injected');

    state = await control.setInputText(promptBeta);
    assert.equal(state.status, 'ranked', state.reason ?? 'expected ranked state after input change');
    assert.equal(state.selected?.id, docBeta.id, 'top document did not change with input');
    assert.equal(state.selected?.content, docBeta.content, 'changed selection must keep full content');
    // prompt [0,1] vs doc [1,1]: dot 1 / (1 * sqrt(2)) = 1 / sqrt(2)
    assert.ok(
      Math.abs(state.selected.similarity - 1 / Math.sqrt(2)) < 1e-12,
      'expected cosine similarity 1/sqrt(2) for [0,1] against [1,1]'
    );
    assert.equal(embedCalls.length, 2, 'input change must recompute embeddings');
    assert.equal(embedCalls[1][0], promptBeta, 'recomputed embedding must use new prompt');
    assert.equal(embedCalls[1][1], docAlpha.content, 'recomputed embedding must include first document');
    assert.equal(embedCalls[1][2], docBeta.content, 'recomputed embedding must include second document');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(promptText.includes(docBeta.content), 'new top document full content was not injected');
    assert.ok(!promptText.includes(docAlpha.content), 'previous document must be replaced, not merged');

    state = await control.setDocs([docGamma, docDelta]);
    assert.equal(state.status, 'ranked', state.reason ?? 'expected ranked state after document change');
    assert.equal(state.selected?.id, docGamma.id, 'top document did not change with document set');
    assert.equal(state.selected?.content, docGamma.content, 'changed document selection must keep full content');
    // prompt [0,1] vs doc [0,10]: dot 10 / (1 * 10) = 1
    assert.ok(
      Math.abs(state.selected.similarity - 1) < 1e-12,
      'expected cosine similarity 1 for [0,1] against [0,10]'
    );
    assert.equal(embedCalls.length, 3, 'document change must recompute embeddings');
    assert.equal(embedCalls[2][0], promptBeta, 'document-change embedding must use current prompt');
    assert.equal(embedCalls[2][1], docGamma.content, 'document-change embedding must use new first document');
    assert.equal(embedCalls[2][2], docDelta.content, 'document-change embedding must use new second document');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(promptText.includes(docGamma.content), 'new top document full content was not injected');
    assert.ok(!promptText.includes(docDelta.content), 'lower-ranked new document must not be injected');
    assert.ok(!promptText.includes(docAlpha.content), 'removed old document must not remain injected');
    assert.ok(!promptText.includes(docBeta.content), 'removed old document must not remain injected');

    state = await control.setEnabled(false);
    assert.equal(state.enabled, false, 'control must be disabled');
    assert.equal(state.status, 'disabled', 'disabled control must report disabled status');
    assert.equal(state.selected, null, 'disabled control must clear selection');
    const callsBeforeDisabled = embedCalls.length;
    state = await control.setInputText(promptAlpha);
    assert.equal(state.status, 'disabled', 'disabled control must stay disabled after prompt update');
    assert.equal(embedCalls.length, callsBeforeDisabled, 'disabled control must not call embed backend');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docGamma.content), 'disabled control must not inject current document');
    assert.ok(!promptText.includes(docDelta.content), 'disabled control must not inject any candidate document');
    assert.ok(!promptText.includes(docAlpha.content), 'disabled control must not inject old document');
    assert.ok(!promptText.includes(docBeta.content), 'disabled control must not inject old document');

    state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [docAlpha, docBeta],
      embed: null
    });
    assert.equal(state.status, 'no-backend', 'missing host backend must stop retrieval');
    assert.equal(state.selected, null, 'missing backend must not select a document');
    assert.ok(/backend/i.test(state.reason ?? ''), 'missing backend should explain failure');
    assert.equal(embedCalls.length, callsBeforeDisabled, 'missing backend must not fall back to any embedding');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docAlpha.content), 'missing backend must not inject a document');
    assert.ok(!promptText.includes(docBeta.content), 'missing backend must not inject a document');

    state = await control.configure({
      enabled: true,
      inputText: '   ',
      docs: [docAlpha, docBeta],
      embed
    });
    assert.equal(state.status, 'no-prompt', 'blank prompt must stop retrieval');
    assert.equal(state.hasInputText, false, 'blank prompt must be treated as absent');
    assert.equal(state.selected, null, 'blank prompt must not select a document');
    assert.equal(embedCalls.length, callsBeforeDisabled, 'blank prompt must not call embed backend');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docAlpha.content), 'blank prompt must not inject a document');
    assert.ok(!promptText.includes(docBeta.content), 'blank prompt must not inject a document');

    state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [],
      embed
    });
    assert.equal(state.status, 'no-docs', 'empty document set must stop retrieval');
    assert.equal(state.documentCount, 0, 'empty document set must report zero documents');
    assert.equal(state.selected, null, 'empty document set must not select a document');
    assert.equal(embedCalls.length, callsBeforeDisabled, 'empty document set must not call embed backend');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docAlpha.content), 'empty document set must not inject a document');

    const tieDocOne = { id: 'TIE-ONE-' + token, content: 'FULL-TIE-ONE-' + token + ' full' };
    const tieDocTwo = { id: 'TIE-TWO-' + token, content: 'FULL-TIE-TWO-' + token + ' full' };
    const tieCalls = [];
    const tieEmbed = async (texts) => {
      tieCalls.push(texts.slice());
      return texts.map((text) => {
        if (text === promptAlpha) return [1, 0];
        if (text === tieDocOne.content) return [2, 0];
        if (text === tieDocTwo.content) return [5, 0];
        throw new Error('unexpected tie embedding input');
      });
    };
    state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [tieDocOne, tieDocTwo],
      embed: tieEmbed
    });
    assert.equal(state.status, 'tie', 'equal highest cosine similarity must be reported as tie');
    assert.equal(state.selected, null, 'tie at highest similarity must not select a document');
    assert.equal(state.ranking.length, 2, 'tie ranking must still contain both documents');
    assert.ok(Math.abs(state.ranking[0].similarity - 1) < 1e-12, 'tie document cosine must be 1');
    assert.ok(Math.abs(state.ranking[1].similarity - 1) < 1e-12, 'tie document cosine must be 1');
    assert.equal(tieCalls.length, 1, 'tie check must invoke host embedding backend once');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(tieDocOne.content), 'tie must not inject either tied document');
    assert.ok(!promptText.includes(tieDocTwo.content), 'tie must not inject either tied document');

    const invalidA = { id: 'DUP-' + token, content: 'FULL-INVALID-A-' + token };
    const invalidB = { id: 'DUP-' + token, content: 'FULL-INVALID-B-' + token };
    const callsBeforeInvalid = embedCalls.length;
    state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [invalidA, invalidB],
      embed
    });
    assert.equal(state.status, 'error', 'duplicate document id must be rejected');
    assert.ok(/unique/i.test(state.reason ?? ''), 'duplicate document id rejection must mention uniqueness');
    assert.equal(state.selected, null, 'invalid document set must not select a document');
    assert.equal(embedCalls.length, callsBeforeInvalid, 'invalid document set must not call embed backend');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(invalidA.content), 'rejected document must not be injected');
    assert.ok(!promptText.includes(invalidB.content), 'rejected document must not be injected');

    const malformedEmbed = async () => [[1, 0]];
    state = await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs: [docAlpha],
      embed: malformedEmbed
    });
    assert.equal(state.status, 'error', 'malformed embedding result must fail closed');
    assert.ok(
      /one vector/i.test(state.reason ?? ''),
      'malformed embedding result rejection must explain vector count mismatch'
    );
    assert.equal(state.selected, null, 'malformed embedding result must not select a document');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docAlpha.content), 'malformed embedding result must not inject a document');

    const cleared = control.clear();
    assert.equal(cleared.status, 'disabled', 'clear must reset control to disabled');
    assert.equal(control.getState().selected, null, 'clear must erase selected document');
    promptText = textOf(await ctx.systemPrompt.assemble({}));
    assert.ok(!promptText.includes(docAlpha.content), 'clear must remove injected alpha document');
    assert.ok(!promptText.includes(docBeta.content), 'clear must remove injected beta document');
    assert.ok(!promptText.includes(docGamma.content), 'clear must remove injected gamma document');
    assert.ok(!promptText.includes(docDelta.content), 'clear must remove injected delta document');
  } finally {
    if (typeof control?.clear === 'function') {
      control.clear();
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const control = ctx.reflect.get('topSimilarityDocInjection');
  assert.ok(control, 'topSimilarityDocInjection service is not mounted');

  const token = globalThis.crypto.randomUUID();
  const promptAlpha = 'TURN-PROMPT-' + token;
  const docAlpha = {
    id: 'TURN-DOC-A-' + token,
    content: 'TURN-FULL-DOC-A-' + token + ': complete alpha turn instructions.'
  };
  const docBeta = {
    id: 'TURN-DOC-B-' + token,
    content: 'TURN-FULL-DOC-B-' + token + ': complete beta turn instructions.'
  };
  const docs = [docAlpha, docBeta];
  const embedCalls = [];
  const embed = async (texts) => {
    assert.ok(Array.isArray(texts), 'embedding backend must receive an array of texts during turn');
    embedCalls.push(texts.slice());
    return texts.map((text) => {
      if (text === promptAlpha) return [1, 0];
      if (text === docAlpha.content) return [10, 0];
      if (text === docBeta.content) return [1, 1];
      throw new Error('unexpected embedding input during turn');
    });
  };

  try {
    control.clear();
    await control.configure({
      enabled: false,
      inputText: promptAlpha,
      docs,
      embed
    });

    const disabledResult = await runTask({
      prompt: 'Reply with a short confirmation.',
      responses: ['confirmed']
    });
    assert.ok(disabledResult.requests.length >= 1, 'disabled turn must produce a request');
    assert.equal(embedCalls.length, 0, 'disabled control must not call embed backend during turn');
    const disabledText = textOf(disabledResult.requests[0].messages);
    assert.ok(!disabledText.includes(docAlpha.content), 'disabled turn must not inject top document');
    assert.ok(!disabledText.includes(docBeta.content), 'disabled turn must not inject any document');

    await control.configure({
      enabled: true,
      inputText: promptAlpha,
      docs,
      embed
    });
    assert.equal(embedCalls.length, 1, 'enabled configure must invoke host embedding backend once');
    assert.equal(embedCalls[0].length, 3, 'embedding backend must receive prompt plus both documents');
    assert.equal(embedCalls[0][0], promptAlpha, 'embedding backend first text must be current prompt');
    assert.equal(embedCalls[0][1], docAlpha.content, 'embedding backend must receive first full document');
    assert.equal(embedCalls[0][2], docBeta.content, 'embedding backend must receive second full document');

    const enabledResult = await runTask({
      prompt: 'Reply with a short confirmation.',
      responses: ['confirmed']
    });
    assert.ok(enabledResult.requests.length >= 1, 'enabled turn must produce a request');
    const enabledText = textOf(enabledResult.requests[0].messages);
    assert.ok(enabledText.includes(docAlpha.content), 'enabled turn must inject full top document content');
    assert.ok(!enabledText.includes(docBeta.content), 'enabled turn must not inject lower-ranked document');
  } finally {
    if (typeof control?.clear === 'function') {
      control.clear();
    }
  }
}
