// Independent acceptance module for topo-verify-prune.
// Expected verification outcomes are derived from the target specification:
// supported=false items are pruned and rolled back; supported=true items require
// a basis quote locatable in the corresponding utterance/context text.

function checkRole(assert, role) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
}

async function callRegisteredTool(ctx, assert, toolName, callId, input) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(input)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(item => item.callId === callId);
  assert.ok(hit, 'tool result missing for call ' + callId);
  return hit.result;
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

function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return JSON.stringify(part ?? '');
    }).join('\n');
  }
  if (content && typeof content.text === 'string') return content.text;
  return JSON.stringify(content ?? '');
}

function gatePromptTextsFromRequests(requests) {
  const found = [];
  if (!Array.isArray(requests)) return found;
  for (const request of requests) {
    const messages = request?.messages;
    if (!Array.isArray(messages)) continue;
    for (const message of messages) {
      const text = textOfContent(message?.content);
      if (text.includes('[topoVerifyPrune] pre-merge candidate verification gate')) {
        found.push(text);
      }
    }
  }
  return found;
}

export async function runtimeCheck(ctx, assert, { role }) {
  checkRole(assert, role);

  const submitToolName = 'topo_verify_prune_submit';
  const unique = globalThis.crypto.randomUUID();

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tool definitions must be an array');
  assert.ok(defs.some(def => def && def.name === submitToolName), 'submission tool must be registered');

  const candidateId = 'cand-prune-' + unique;
  const nWork = 'n-work-' + unique;
  const nSelf = 'n-self-' + unique;
  const goodEdgeId = 'e-good-' + unique;
  const badEdgeId = 'e-bad-' + unique;
  const workQuote = '关注-' + unique;
  const selfQuote = '信念-' + unique;
  const contextQuote = '背景-' + unique;
  const sourceText = workQuote + ' 面试后我有些担心；' + selfQuote + ' 我不认为自己一无是处。';
  const contextWindow = contextQuote + ' 近期只是普通的工作压力。';

  const candidate = {
    candidateId,
    nodes: [
      { id: nWork, kind: 'topic' },
      { id: nSelf, kind: 'belief' }
    ],
    edges: [
      { id: goodEdgeId, from: nWork, to: nSelf, label: 'work-worry' },
      { id: badEdgeId, from: nSelf, to: nWork, label: 'worthless' }
    ]
  };

  const verdicts = [
    { target: 'node', id: nWork, supported: true, basis: { source: 'utterance', quote: workQuote } },
    { target: 'node', id: nSelf, supported: true, basis: { source: 'utterance', quote: selfQuote } },
    { target: 'edge', id: goodEdgeId, supported: true, basis: { source: 'context', quote: contextQuote } },
    { target: 'edge', id: badEdgeId, supported: false, errorType: 'ignored_negation' }
  ];

  const before = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(before ?? {});
  assert.ok(!beforeText.includes(candidateId) && !beforeText.includes('[topoVerifyPrune] pre-merge candidate verification gate'), 'fresh candidate must not be present before verification');

  const validCallId = 'call-valid-' + unique;
  const validResult = await callRegisteredTool(ctx, assert, submitToolName, validCallId, {
    candidateId,
    candidate,
    sourceText,
    contextWindow,
    verdicts
  });

  assert.equal(validResult.isError, false, validResult.error?.message);
  const value = validResult.value;
  assert.ok(value && typeof value === 'object', 'submission result must have a value object');
  assert.equal(value.ok, true, value.reason);
  assert.equal(value.candidateId, candidateId);
  assert.equal(value.gateEnabled, true);

  // Independent expected split: only the unsupported edge is pruned.
  assert.deepEqual(value.admitted.nodes.map(node => node.id), [nWork, nSelf]);
  assert.deepEqual(value.admitted.edges.map(edge => edge.id), [goodEdgeId]);
  assert.deepEqual(value.pruned.nodes.map(node => node.id), []);
  assert.deepEqual(value.pruned.edges.map(edge => edge.id), [badEdgeId]);

  assert.deepEqual(
    value.keptBases.map(basis => [basis.target, basis.id, basis.source, basis.quote]),
    [
      ['node', nWork, 'utterance', workQuote],
      ['node', nSelf, 'utterance', selfQuote],
      ['edge', goodEdgeId, 'context', contextQuote]
    ]
  );

  assert.equal(value.rollback.applied, true);
  assert.equal(value.rollback.scope, 'current-candidate-only');
  assert.equal(value.rollback.candidateId, candidateId);
  assert.deepEqual(value.rollback.removedNodeIds, []);
  assert.deepEqual(value.rollback.removedEdgeIds, [badEdgeId]);
  assert.equal(value.allSupported, false);

  const after = await ctx.systemPrompt.assemble({});
  const afterText = JSON.stringify(after ?? {});
  assert.ok(afterText.includes(candidateId), 'verified candidate state must appear in system prompt');
  assert.ok(afterText.includes(goodEdgeId), 'admitted edge must appear in system prompt');
  assert.ok(!afterText.includes(badEdgeId), 'pruned edge must not appear in system prompt');
  assert.ok(afterText.includes('prunedEdgeCount: 1'), 'pruned edge count must be exposed');
  assert.ok(afterText.includes('prunedNodeCount: 0'), 'pruned node count must be exposed');
  assert.ok(afterText.includes('allSupported: false'), 'allSupported marker must be exposed');
  assert.ok(afterText.includes('rollbackApplied: true'), 'rollback marker must be exposed');

  // Rejection paths must not overwrite the accepted candidate state.
  const rejectedCandidateIds = [];

  const noVdCandidateId = 'cand-novd-' + unique;
  rejectedCandidateIds.push(noVdCandidateId);
  const noVdResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-novd-' + unique, {
    candidateId: noVdCandidateId,
    candidate: {
      candidateId: noVdCandidateId,
      nodes: [{ id: 'novd-node-' + unique, kind: 'topic' }],
      edges: []
    },
    sourceText,
    contextWindow
  });
  assert.equal(noVdResult.isError, false, noVdResult.error?.message);
  assert.equal(noVdResult.value.ok, false);
  assert.equal(noVdResult.value.rejected, true);
  assert.ok(noVdResult.value.reason.includes('verdict'), 'missing verdicts must be explained');
  assert.equal(noVdResult.value.admitted, undefined);

  const incCandidateId = 'cand-incomplete-' + unique;
  rejectedCandidateIds.push(incCandidateId);
  const incA = 'inc-a-' + unique;
  const incB = 'inc-b-' + unique;
  const incGood = 'inc-good-' + unique;
  const incBad = 'inc-bad-' + unique;
  const incResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-inc-' + unique, {
    candidateId: incCandidateId,
    candidate: {
      candidateId: incCandidateId,
      nodes: [{ id: incA, kind: 'topic' }, { id: incB, kind: 'topic' }],
      edges: [
        { id: incGood, from: incA, to: incB, label: 'ok' },
        { id: incBad, from: incB, to: incA, label: 'missing-verdict' }
      ]
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: incA, supported: true, basis: { source: 'utterance', quote: workQuote } },
      { target: 'node', id: incB, supported: true, basis: { source: 'utterance', quote: selfQuote } },
      { target: 'edge', id: incGood, supported: true, basis: { source: 'context', quote: contextQuote } }
    ]
  });
  assert.equal(incResult.isError, false, incResult.error?.message);
  assert.equal(incResult.value.ok, false);
  assert.equal(incResult.value.rejected, true);
  assert.ok(incResult.value.reason.includes('missing verdict'), 'incomplete coverage must be rejected');
  assert.ok(incResult.value.reason.includes(incBad), 'missing verdict must identify the item');
  assert.equal(incResult.value.admitted, undefined);

  const basisCandidateId = 'cand-basis-' + unique;
  rejectedCandidateIds.push(basisCandidateId);
  const bA = 'basis-a-' + unique;
  const bB = 'basis-b-' + unique;
  const bGood = 'basis-good-' + unique;
  const bBad = 'basis-bad-' + unique;
  const basisResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-basis-' + unique, {
    candidateId: basisCandidateId,
    candidate: {
      candidateId: basisCandidateId,
      nodes: [{ id: bA, kind: 'topic' }, { id: bB, kind: 'topic' }],
      edges: [
        { id: bGood, from: bA, to: bB, label: 'misattributed' },
        { id: bBad, from: bB, to: bA, label: 'prunable' }
      ]
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: bA, supported: true, basis: { source: 'utterance', quote: workQuote } },
      { target: 'node', id: bB, supported: true, basis: { source: 'utterance', quote: selfQuote } },
      // contextQuote exists only in contextWindow, so it is not locatable in utterounce.
      { target: 'edge', id: bGood, supported: true, basis: { source: 'utterance', quote: contextQuote } },
      { target: 'edge', id: bBad, supported: false, errorType: 'ignored_negation' }
    ]
  });
  assert.equal(basisResult.isError, false, basisResult.error?.message);
  assert.equal(basisResult.value.ok, false);
  assert.equal(basisResult.value.rejected, true);
  assert.ok(basisResult.value.reason.includes('basis.quote not found'), 'non-locatable basis must be rejected');
  assert.ok(basisResult.value.reason.includes(bGood), 'invalid basis must identify the item');
  assert.equal(basisResult.value.admitted, undefined);

  const unknownCandidateId = 'cand-unknown-' + unique;
  rejectedCandidateIds.push(unknownCandidateId);
  const ghostEdge = 'ghost-edge-' + unique;
  const unknownResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-unknown-' + unique, {
    candidateId: unknownCandidateId,
    candidate: {
      candidateId: unknownCandidateId,
      nodes: [{ id: 'unknown-node-' + unique, kind: 'topic' }],
      edges: []
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: 'unknown-node-' + unique, supported: true, basis: { source: 'utterance', quote: workQuote } },
      { target: 'edge', id: ghostEdge, supported: false, errorType: 'ignored_negation' }
    ]
  });
  assert.equal(unknownResult.isError, false, unknownResult.error?.message);
  assert.equal(unknownResult.value.ok, false);
  assert.equal(unknownResult.value.rejected, true);
  assert.ok(unknownResult.value.reason.includes('unknown edge'), 'unknown item must be rejected');
  assert.ok(unknownResult.value.reason.includes(ghostEdge), 'unknown item must be identified');
  assert.equal(unknownResult.value.admitted, undefined);

  const dupCandidateId = 'cand-dup-' + unique;
  rejectedCandidateIds.push(dupCandidateId);
  const dupNode = 'dup-node-' + unique;
  const dupResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-dup-' + unique, {
    candidateId: dupCandidateId,
    candidate: {
      candidateId: dupCandidateId,
      nodes: [{ id: dupNode, kind: 'topic' }],
      edges: []
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: dupNode, supported: true, basis: { source: 'utterance', quote: workQuote } },
      { target: 'node', id: dupNode, supported: true, basis: { source: 'utterance', quote: selfQuote } }
    ]
  });
  assert.equal(dupResult.isError, false, dupResult.error?.message);
  assert.equal(dupResult.value.ok, false);
  assert.equal(dupResult.value.rejected, true);
  assert.ok(dupResult.value.reason.includes('repeat'), 'duplicate verdict must be rejected');
  assert.ok(dupResult.value.reason.includes(dupNode), 'duplicate verdict must identify the item');
  assert.equal(dupResult.value.admitted, undefined);

  const afterRejects = await ctx.systemPrompt.assemble({});
  const afterRejectsText = JSON.stringify(afterRejects ?? {});
  assert.ok(afterRejectsText.includes(candidateId), 'valid state must survive rejected submissions');
  assert.ok(afterRejectsText.includes(goodEdgeId), 'admitted edge must survive rejected submissions');
  assert.ok(!afterRejectsText.includes(badEdgeId), 'pruned edge must stay out after rejected submissions');
  assert.ok(afterRejectsText.includes('prunedEdgeCount: 1'), 'pruned count must remain unchanged after rejections');
  for (const rejectedId of rejectedCandidateIds) {
    assert.ok(!afterRejectsText.includes(rejectedId), 'rejected candidate must not be exposed: ' + rejectedId);
  }

  // Positive control with all items supported: no pruning and no rollback.
  const allCandidateId = 'cand-all-' + unique;
  const allWork = 'all-work-' + unique;
  const allSelf = 'all-self-' + unique;
  const allEdge1 = 'all-edge-1-' + unique;
  const allEdge2 = 'all-edge-2-' + unique;
  const allQ1 = '全部一-' + unique;
  const allQ2 = '全部二-' + unique;
  const allQCtx = '全部背景-' + unique;
  const allQEdge = '全部依据-' + unique;
  const allSourceText = allQ1 + ' 节点一；' + allQ2 + ' 节点二；' + allQEdge + ' 边二依据。';
  const allContextWindow = allQCtx + ' 边一背景。';

  const allResult = await callRegisteredTool(ctx, assert, submitToolName, 'call-all-' + unique, {
    candidateId: allCandidateId,
    candidate: {
      candidateId: allCandidateId,
      nodes: [{ id: allWork, kind: 'topic' }, { id: allSelf, kind: 'belief' }],
      edges: [
        { id: allEdge1, from: allWork, to: allSelf, label: 'supported-1' },
        { id: allEdge2, from: allSelf, to: allWork, label: 'supported-2' }
      ]
    },
    sourceText: allSourceText,
    contextWindow: allContextWindow,
    verdicts: [
      { target: 'node', id: allWork, supported: true, basis: { source: 'utterance', quote: allQ1 } },
      { target: 'node', id: allSelf, supported: true, basis: { source: 'utterance', quote: allQ2 } },
      { target: 'edge', id: allEdge1, supported: true, basis: { source: 'context', quote: allQCtx } },
      { target: 'edge', id: allEdge2, supported: true, basis: { source: 'utterance', quote: allQEdge } }
    ]
  });
  assert.equal(allResult.isError, false, allResult.error?.message);
  const allValue = allResult.value;
  assert.equal(allValue.ok, true, allValue.reason);
  assert.deepEqual(allValue.admitted.edges.map(edge => edge.id), [allEdge1, allEdge2]);
  assert.deepEqual(allValue.pruned.edges.map(edge => edge.id), []);
  assert.deepEqual(allValue.pruned.nodes.map(node => node.id), []);
  assert.equal(allValue.allSupported, true);
  assert.equal(allValue.rollback.applied, false);
  assert.deepEqual(allValue.rollback.removedNodeIds, []);
  assert.deepEqual(allValue.rollback.removedEdgeIds, []);

  const afterAll = await ctx.systemPrompt.assemble({});
  const afterAllText = JSON.stringify(afterAll ?? {});
  assert.ok(afterAllText.includes(allCandidateId), 'all-supported candidate must appear in system prompt');
  assert.ok(afterAllText.includes(allEdge1), 'retained first edge must appear in system prompt');
  assert.ok(afterAllText.includes(allEdge2), 'retained second edge must appear in system prompt');
  assert.ok(afterAllText.includes('prunedEdgeCount: 0'), 'all-supported candidate must have zero pruned edges');
  assert.ok(afterAllText.includes('allSupported: true'), 'all-supported marker must be exposed');
  assert.ok(afterAllText.includes('rollbackApplied: false'), 'no rollback must be set for all-supported candidate');
  assert.ok(!afterAllText.includes(candidateId), 'latest accepted candidate state must replace prior state'); const sid = 's-' + unique; const sn = 'n-' + unique; const sr = await callRegisteredTool(ctx, assert, submitToolName, 'c-' + unique, { candidateId: sid, candidate: { candidateId: sid, nodes: [{ id: sn, kind: 'belief' }], edges: [] }, sourceText, contextWindow, verdicts: [{ target: 'node', id: sn, supported: false, errorType: 'contextual_misattribution' }] }); assert.equal(sr.isError, false, sr.error?.message); assert.equal(sr.value.ok, true, sr.value.reason); assert.deepEqual(sr.value.admitted.nodes.map(n => n.id), []); assert.deepEqual(sr.value.pruned.nodes.map(n => n.id), [sn]); assert.deepEqual(sr.value.rollback.removedNodeIds, [sn]); assert.equal(sr.value.rollback.applied, true); assert.equal(sr.value.allSupported, false);
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  checkRole(assert, role);

  const submitToolName = 'topo_verify_prune_submit';
  const unique = globalThis.crypto.randomUUID();
  const candidateId = 'int-cand-' + unique;
  const nWork = 'int-nwork-' + unique;
  const nSelf = 'int-nself-' + unique;
  const goodEdgeId = 'int-good-' + unique;
  const badEdgeId = 'int-bad-' + unique;
  const workQuote = '集成关注-' + unique;
  const selfQuote = '集成信念-' + unique;
  const contextQuote = '集成背景-' + unique;
  const sourceText = workQuote + ' 面试后我有些担心；' + selfQuote + ' 我不认为自己一无是处。';
  const contextWindow = contextQuote + ' 近期只是普通的工作压力。';

  const args = {
    candidateId,
    candidate: {
      candidateId,
      nodes: [
        { id: nWork, kind: 'topic' },
        { id: nSelf, kind: 'belief' }
      ],
      edges: [
        { id: goodEdgeId, from: nWork, to: nSelf, label: 'work-worry' },
        { id: badEdgeId, from: nSelf, to: nWork, label: 'worthless' }
      ]
    },
    sourceText,
    contextWindow,
    verdicts: [
      { target: 'node', id: nWork, supported: true, basis: { source: 'utterance', quote: workQuote } },
      { target: 'node', id: nSelf, supported: true, basis: { source: 'utterance', quote: selfQuote } },
      { target: 'edge', id: goodEdgeId, supported: true, basis: { source: 'context', quote: contextQuote } },
      { target: 'edge', id: badEdgeId, supported: false, errorType: 'ignored_negation' }
    ]
  };

  const result = await runTask({
    prompt: '请提交一个合成候选子图到前置核验门控，然后给出简短完成确认。',
    responses: [
      { tool: submitToolName, arguments: args },
      '已提交合成候选子图并完成核验。'
    ]
  });

  assert.ok(Array.isArray(result.requests), 'runTask must return requests array');
  assert.ok(result.requests.length >= 2, 'tool-call turn must produce at least two model requests');
  assert.ok(Array.isArray(result.events), 'runTask must return events array');

  const call = result.events.find(event => event.type === 'tool/call' && event.data.name === submitToolName);
  assert.ok(call?.data?.callId, 'tool/call event with matching tool name must exist');
  const message = result.events.find(event =>
    event.type === 'tool/result' && event.data.message?.toolCallId === call.data.callId
  )?.data?.message;
  assert.ok(message, 'tool/result event must correlate to tool/call by callId');
  assert.notEqual(message.isError, true, 'submission tool call must not raise a protocol error');

  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', 'tool result content must decode to an object');
  assert.equal(payload.ok, true, payload.reason);
  assert.equal(payload.candidateId, candidateId);
  assert.deepEqual(payload.admitted.nodes.map(node => node.id), [nWork, nSelf]);
  assert.deepEqual(payload.admitted.edges.map(edge => edge.id), [goodEdgeId]);
  assert.deepEqual(payload.pruned.edges.map(edge => edge.id), [badEdgeId]);
  assert.equal(payload.rollback.applied, true);
  assert.deepEqual(payload.rollback.removedEdgeIds, [badEdgeId]);
  assert.equal(payload.allSupported, false);

  const gateTexts = gatePromptTextsFromRequests(result.requests);
  assert.ok(gateTexts.length > 0 && gatePromptTextsFromRequests([result.requests[0]]).length === 0, 'dynamic verification gate system prompt must be assembled after the tool write in the turn');
  const gateText = gateTexts[gateTexts.length - 1];
  assert.ok(gateText.includes(candidateId), 'dynamic prompt must expose the verified candidate id');
  assert.ok(gateText.includes(goodEdgeId), 'dynamic prompt must expose the admitted edge');
  assert.ok(!gateText.includes(badEdgeId), 'dynamic prompt must not expose the pruned edge');
  assert.ok(gateText.includes('prunedEdgeCount: 1'), 'dynamic prompt must expose pruned edge count');
  assert.ok(gateText.includes('rollbackApplied: true'), 'dynamic prompt must expose rollback marker');
}
