function candidateById(candidates, paperId) {
  if (!Array.isArray(candidates)) return undefined;
  return candidates.find((candidate) => candidate && candidate.paperId === paperId);
}

function unwrap(raw) {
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

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const signal = new AbortController().signal;

  const definitions = ctx.tools.definitions();
  assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
  assert.ok(
    definitions.some((definition) => definition && definition.name === 'medCitationGraph'),
    'medCitationGraph must be registered as a tool'
  );

  const seedA = 'rt-seed-a-' + nonce;
  const seedB = 'rt-seed-b-' + nonce;
  const citerA = 'rt-citer-a-' + nonce;
  const citeeA = 'rt-citee-a-' + nonce;
  const shared = 'rt-shared-' + nonce;
  const far = 'rt-far-' + nonce;
  const newCiter = 'rt-new-citer-' + nonce;

  const seedCallId = 'call-seed-' + nonce;
  const seedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: seedCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({
        action: 'seed',
        relevantChunks: [
          { chunkId: 'chunk-a-' + nonce, paperId: seedA },
          { chunkId: 'chunk-b-' + nonce, paperId: seedB }
        ],
        citationEdges: [
          { from: citerA, to: seedA, fromDoi: 'doi-citer-' + nonce },
          { from: seedA, to: citeeA, toDoi: 'doi-citee-' + nonce },
          { from: seedA, to: shared, toDoi: 'doi-shared-' + nonce },
          { from: shared, to: seedB },
          { from: citeeA, to: far },
          { from: seedA, to: seedB }
        ]
      })
    }],
    signal
  });
  const seedHit = seedBatch.results.find((entry) => entry.callId === seedCallId);
  assert.ok(seedHit, 'seed result exists');
  const seedItem = seedHit.result;
  assert.equal(seedItem.isError, false, seedItem.error?.message);
  const seedValue = seedItem.value;
  assert.equal(seedValue.active, true);
  assert.equal(seedValue.didExpand, false);
  assert.equal(seedValue.addedCount, 0);
  assert.equal(seedValue.pending, true, 'seed queues expansion until a later expand or turn/end');
  assert.equal(candidateById(seedValue.candidates, citerA), undefined, 'seed must not read graph yet');
  assert.equal(candidateById(seedValue.candidates, citeeA), undefined, 'seed must not read graph yet');

  const firstReadCallId = 'call-read1-' + nonce;
  const firstReadBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: firstReadCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({ action: 'read' })
    }],
    signal
  });
  const firstReadHit = firstReadBatch.results.find((entry) => entry.callId === firstReadCallId);
  assert.ok(firstReadHit, 'first read result exists');
  const firstReadItem = firstReadHit.result;
  assert.equal(firstReadItem.isError, false, firstReadItem.error?.message);
  const firstReadValue = firstReadItem.value;
  assert.equal(firstReadValue.active, true);
  assert.equal(firstReadValue.didExpand, false);
  assert.equal(firstReadValue.pending, true);
  assert.equal(candidateById(firstReadValue.candidates, citerA), undefined);

  const expandCallId = 'call-expand-' + nonce;
  const expandBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: expandCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({ action: 'expand' })
    }],
    signal
  });
  const expandHit = expandBatch.results.find((entry) => entry.callId === expandCallId);
  assert.ok(expandHit, 'expand result exists');
  const expandItem = expandHit.result;
  assert.equal(expandItem.isError, false, expandItem.error?.message);
  const expandValue = expandItem.value;
  assert.equal(expandValue.active, true);
  assert.equal(expandValue.didExpand, true);
  assert.equal(expandValue.pending, false);
  // One-hop neighbors of seeds: citerA (citer), citeeA (citee), shared (citee+citer merged) = 3 additions.
  assert.equal(expandValue.addedCount, 3);

  const citerCandidate = candidateById(expandValue.candidates, citerA);
  assert.ok(citerCandidate, 'citer candidate present');
  assert.equal(citerCandidate.citer, true);
  assert.equal(citerCandidate.citee, false);
  assert.equal(citerCandidate.doi, 'doi-citer-' + nonce);

  const citeeCandidate = candidateById(expandValue.candidates, citeeA);
  assert.ok(citeeCandidate, 'citee candidate present');
  assert.equal(citeeCandidate.citee, true);
  assert.equal(citeeCandidate.citer, false);
  assert.equal(citeeCandidate.doi, 'doi-citee-' + nonce);

  const sharedCandidate = candidateById(expandValue.candidates, shared);
  assert.ok(sharedCandidate, 'merged candidate present');
  assert.equal(sharedCandidate.citer, true);
  assert.equal(sharedCandidate.citee, true);
  assert.equal(sharedCandidate.doi, 'doi-shared-' + nonce);

  assert.equal(candidateById(expandValue.candidates, far), undefined, 'strict one-hop traversal excludes second hop');
  assert.equal(candidateById(expandValue.candidates, seedA), undefined, 'seed paper itself is not added as a neighbor');

  const secondReadCallId = 'call-read2-' + nonce;
  const secondReadBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: secondReadCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({ action: 'read' })
    }],
    signal
  });
  const secondReadHit = secondReadBatch.results.find((entry) => entry.callId === secondReadCallId);
  assert.ok(secondReadHit, 'second read result exists');
  const secondReadItem = secondReadHit.result;
  assert.equal(secondReadItem.isError, false, secondReadItem.error?.message);
  const secondReadValue = secondReadItem.value;
  assert.equal(secondReadValue.pending, false);
  assert.ok(candidateById(secondReadValue.candidates, citerA), 'expanded candidate persisted in session state');
  assert.ok(candidateById(secondReadValue.candidates, shared), 'merged candidate persisted in session state');
  assert.equal(candidateById(secondReadValue.candidates, far), undefined);

  const noSeedCallId = 'call-no-seed-' + nonce;
  const noSeedBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: noSeedCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({
        action: 'expand',
        relevantChunks: [],
        citationEdges: [{ from: newCiter, to: seedA, fromDoi: 'doi-new-' + nonce }]
      })
    }],
    signal
  });
  const noSeedHit = noSeedBatch.results.find((entry) => entry.callId === noSeedCallId);
  assert.ok(noSeedHit, 'no-seed result exists');
  const noSeedItem = noSeedHit.result;
  assert.equal(noSeedItem.isError, false, noSeedItem.error?.message);
  const noSeedValue = noSeedItem.value;
  assert.equal(noSeedValue.active, true);
  assert.equal(noSeedValue.didExpand, false);
  assert.equal(noSeedValue.addedCount, 0);
  assert.equal(noSeedValue.pending, false);
  assert.ok(candidateById(noSeedValue.candidates, citerA), 'existing candidates remain when not triggered');
  assert.ok(candidateById(noSeedValue.candidates, citeeA), 'existing candidates remain when not triggered');
  assert.ok(candidateById(noSeedValue.candidates, shared), 'existing candidates remain when not triggered');
  assert.equal(candidateById(noSeedValue.candidates, newCiter), undefined, 'no valid seed must not expand the graph');

  const invalidCallId = 'call-invalid-' + nonce;
  const invalidBatch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: invalidCallId,
      name: 'medCitationGraph',
      arguments: JSON.stringify({
        action: 'expand',
        relevantChunks: [{ chunkId: 'missing-paper-' + nonce }],
        citationEdges: []
      })
    }],
    signal
  });
  const invalidHit = invalidBatch.results.find((entry) => entry.callId === invalidCallId);
  assert.ok(invalidHit, 'invalid input result exists');
  const invalidItem = invalidHit.result;
  assert.equal(invalidItem.isError, true, 'chunk missing paperId must be rejected');
  assert.ok(invalidItem.error, 'validation error payload exists');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'orchestration') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const nonce = globalThis.crypto.randomUUID();
  const seed = 'int-seed-' + nonce;
  const citer = 'int-citer-' + nonce;
  const citee = 'int-citee-' + nonce;
  const far = 'int-far-' + nonce;

  const result = await runTask({
    prompt: 'Use medCitationGraph to expand the synthetic citation graph for the supplied relevant chunk, then finish.',
    responses: [
      {
        tool: 'medCitationGraph',
        arguments: {
          action: 'expand',
          relevantChunks: [{ chunkId: 'int-chunk-' + nonce, paperId: seed }],
          citationEdges: [
            { from: citer, to: seed, fromDoi: 'doi-citer-' + nonce },
            { from: seed, to: citee, toDoi: 'doi-citee-' + nonce },
            { from: citee, to: far }
          ]
        }
      },
      'Synthetic citation graph expansion completed.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
  assert.ok(result.requests.length >= 2, 'runTask must complete the tool call and final response');

  const call = result.events.find(
    (entry) => entry && entry.type === 'tool/call' && entry.data && entry.data.name === 'medCitationGraph'
  );
  assert.ok(call, 'medCitationGraph tool call event recorded');
  assert.ok(call.data.callId, 'tool call event has callId');

  const message = result.events.find(
    (entry) =>
      entry &&
      entry.type === 'tool/result' &&
      entry.data &&
      entry.data.message &&
      entry.data.message.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool result event recorded for the call');
  assert.notEqual(message.isError, true);

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result decodes to a business object');
  assert.equal(payload.active, true);
  assert.equal(payload.didExpand, true);
  assert.equal(payload.pending, false);
  // Sole seed has exactly two direct one-hop neighbors: citer (citer->seed) and citee (seed->citee);
  // far is a second hop and must not be added.
  assert.equal(payload.addedCount, 2);

  const citerCandidate = candidateById(payload.candidates, citer);
  assert.ok(citerCandidate, 'citer candidate present in runTask result');
  assert.equal(citerCandidate.citer, true);
  assert.equal(citerCandidate.citee, false);
  assert.equal(citerCandidate.doi, 'doi-citer-' + nonce);

  const citeeCandidate = candidateById(payload.candidates, citee);
  assert.ok(citeeCandidate, 'citee candidate present in runTask result');
  assert.equal(citeeCandidate.citee, true);
  assert.equal(citeeCandidate.citer, false);
  assert.equal(citeeCandidate.doi, 'doi-citee-' + nonce);

  assert.equal(candidateById(payload.candidates, far), undefined, 'second-hop paper must not be added');
}
