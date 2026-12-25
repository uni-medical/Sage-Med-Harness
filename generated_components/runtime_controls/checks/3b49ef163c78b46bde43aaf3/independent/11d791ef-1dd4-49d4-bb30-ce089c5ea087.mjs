export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const baseAssembled = await ctx.systemPrompt.assemble({});
  const baseSection = sectionTextOf(baseAssembled);

  const defs = ctx.tools.definitions();
  assert.ok(Array.isArray(defs), 'tools.definitions() returns array');
  const names = [];
  for (let i = 0; i < defs.length; i++) {
    names.push(defs[i] && defs[i].name);
  }
  const requiredTools = [
    'medMemoryView',
    'medMemoryMeasure',
    'medMemoryNote',
    'medMemoryFinding',
    'medMemoryAnswer',
    'medMemoryHistory',
    'medMemoryRecall',
    'medMemoryHandoff'
  ];
  for (let i = 0; i < requiredTools.length; i++) {
    assert.ok(names.includes(requiredTools[i]), 'tool registered: ' + requiredTools[i]);
  }

  const tag = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1000000));

  const created = await ctx.agents.create({ sessionId: 'med-mem-rc-' + tag });
  const agent = created && created.agent ? created.agent : undefined;
  try {
    const batch1 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: 'c-view-' + tag,
          name: 'medMemoryView',
          arguments: JSON.stringify({
            location: 'axial z=' + tag,
            viewingParameters: { zoom: 2, window: 'lung' },
            note: 'initial slice ' + tag
          })
        },
        {
          type: 'tool-call',
          id: 'c-measure-' + tag,
          name: 'medMemoryMeasure',
          arguments: JSON.stringify({
            toolName: 'read_hu',
            toolArgs: { roi: 1 },
            result: { mean: 312, min: 10, max: 900, tag }
          })
        },
        {
          type: 'tool-call',
          id: 'c-note-' + tag,
          name: 'medMemoryNote',
          arguments: JSON.stringify({
            text: 'pending check: verify nodule margin ' + tag,
            evidenceRefs: ['view:' + tag]
          })
        }
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });

    const hitView = batch1.results.find((r) => r.callId === 'c-view-' + tag);
    assert.ok(hitView, 'view call result matched by callId');
    const itemView = hitView.result;
    assert.equal(itemView.isError, false);
    assert.ok(itemView.value && itemView.value.id, 'view id returned');
    const viewId = itemView.value.id;
    assert.ok(typeof viewId === 'string' && viewId.length > 0, 'view id is string');

    const hitMeasure = batch1.results.find((r) => r.callId === 'c-measure-' + tag);
    assert.ok(hitMeasure, 'measure call result matched by callId');
    const itemMeasure = hitMeasure.result;
    assert.equal(itemMeasure.isError, false);
    assert.ok(itemMeasure.value && itemMeasure.value.id, 'measure id returned');
    const measureId = itemMeasure.value.id;

    const hitNote = batch1.results.find((r) => r.callId === 'c-note-' + tag);
    assert.ok(hitNote, 'note call result matched by callId');
    const itemNote = hitNote.result;
    assert.equal(itemNote.isError, false);
    assert.ok(itemNote.value && itemNote.value.id, 'note id returned');
    const noteId = itemNote.value.id;

    const batch2 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: 'c-finding-' + tag,
          name: 'medMemoryFinding',
          arguments: JSON.stringify({
            description: 'pulmonary nodule ' + tag,
            location: 'axial z=' + tag,
            measurementRefs: [measureId],
            confidence: 0.7
          })
        },
        {
          type: 'tool-call',
          id: 'c-answer-' + tag,
          name: 'medMemoryAnswer',
          arguments: JSON.stringify({
            text: 'nodule present ' + tag,
            evidenceRefs: [measureId]
          })
        },
        {
          type: 'tool-call',
          id: 'c-handoff-' + tag,
          name: 'medMemoryHandoff',
          arguments: JSON.stringify({
            progress: 'halfway ' + tag,
            remainingTasks: 'verify margin'
          })
        }
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });

    const hitFinding = batch2.results.find((r) => r.callId === 'c-finding-' + tag);
    assert.ok(hitFinding, 'finding call result matched by callId');
    assert.equal(hitFinding.result.isError, false);
    assert.ok(hitFinding.result.value && hitFinding.result.value.id, 'finding id returned');

    const hitAnswer = batch2.results.find((r) => r.callId === 'c-answer-' + tag);
    assert.ok(hitAnswer, 'answer call result matched by callId');
    assert.equal(hitAnswer.result.isError, false);
    assert.ok(hitAnswer.result.value && hitAnswer.result.value.id, 'answer id returned');

    const hitHandoff = batch2.results.find((r) => r.callId === 'c-handoff-' + tag);
    assert.ok(hitHandoff, 'handoff call result matched by callId');
    assert.equal(hitHandoff.result.isError, false);
    assert.ok(hitHandoff.result.value && hitHandoff.result.value.handoff, 'handoff entry returned');

    const afterAssembled = await ctx.systemPrompt.assemble({});
    const afterSection = sectionTextOf(afterAssembled);
    assert.notEqual(afterSection, baseSection, 'assembled prompt changed after memory writes');
    assert.ok(afterSection.includes('accepted note ' + tag) || afterSection.includes('pending check: verify nodule margin ' + tag), 'note injected into assembled prompt');
    assert.ok(afterSection.includes('acquired/records') || afterSection.includes('halfway ' + tag), 'handoff injected into assembled prompt');

    const batch3 = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: 'c-recall-' + tag,
          name: 'medMemoryRecall',
          arguments: JSON.stringify({ ids: [viewId, measureId] })
        },
        {
          type: 'tool-call',
          id: 'c-history-' + tag,
          name: 'medMemoryHistory',
          arguments: JSON.stringify({})
        },
        {
          type: 'tool-call',
          id: 'c-reject-view-' + tag,
          name: 'medMemoryView',
          arguments: JSON.stringify({})
        },
        {
          type: 'tool-call',
          id: 'c-reject-measure-' + tag,
          name: 'medMemoryMeasure',
          arguments: JSON.stringify({ toolName: '', result: 1 })
        },
        {
          type: 'tool-call',
          id: 'c-reject-note-' + tag,
          name: 'medMemoryNote',
          arguments: JSON.stringify({ text: '   ' })
        }
      ],
      signal: new AbortController().signal,
      ...(agent ? { agent } : {})
    });

    const hitRecall = batch3.results.find((r) => r.callId === 'c-recall-' + tag);
    assert.ok(hitRecall, 'recall call result matched by callId');
    assert.equal(hitRecall.result.isError, false);
    const recVal = hitRecall.result.value;
    assert.ok(recVal && Array.isArray(recVal.found), 'recall returns found array');
    assert.equal(recVal.found.length, 2, 'both identifiers found');
    const recallIds = [...recVal.found].map((x) => x.id);
    assert.ok(recallIds.includes(viewId), 'view recovered by id');
    assert.ok(recallIds.includes(measureId), 'measurement recovered by id');
    const recView = recVal.found.find((x) => x.id === viewId);
    assert.equal(recView.location, 'axial z=' + tag);
    assert.ok(recView.viewingParameters && recView.viewingParameters.zoom === 2, 'viewing parameters preserved verbatim');
    const recMeasure = recVal.found.find((x) => x.id === measureId);
    assert.equal(recMeasure.toolName, 'read_hu');
    assert.ok(recMeasure.result && recMeasure.result.mean === 312, 'measurement readout preserved verbatim');
    assert.ok(recMeasure.result && recMeasure.result.tag === tag, 'unique measure tag preserved');

    const hitHistory = batch3.results.find((r) => r.callId === 'c-history-' + tag);
    assert.ok(hitHistory, 'history call result matched by callId');
    assert.equal(hitHistory.result.isError, false);
    const histVal = hitHistory.result.value;
    assert.ok(histVal && Array.isArray(histVal.records), 'history returns records array');
    const histIds = [...histVal.records].map((x) => x.id);
    assert.ok(histIds.includes(viewId), 'history lists the view');
    assert.ok(histIds.includes(measureId), 'history lists the measurement');
    assert.ok(histIds.includes(noteId), 'history lists the note');
    assert.ok(histVal.total >= 8, 'history total includes all recorded entries');

    const rejectView = batch3.results.find((r) => r.callId === 'c-reject-view-' + tag);
    assert.ok(rejectView, 'invalid view call result present');
    assert.equal(rejectView.result.isError, true, 'view without location/params/imageRef rejected');

    const rejectMeasure = batch3.results.find((r) => r.callId === 'c-reject-measure-' + tag);
    assert.ok(rejectMeasure, 'invalid measure call result present');
    assert.equal(rejectMeasure.result.isError, true, 'measurement without toolName rejected');

    const rejectNote = batch3.results.find((r) => r.callId === 'c-reject-note-' + tag);
    assert.ok(rejectNote, 'invalid note call result present');
    assert.equal(rejectNote.result.isError, true, 'blank note rejected');
  } finally {
    if (agent && typeof agent.dispose === 'function') {
      try { await agent.dispose(); } catch {}
    }
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const tag = String(Date.now()) + '-' + String(Math.floor(Math.random() * 1000000));

  const result = await runTask({
    prompt: 'Inspect the medical image slice and record the view, a measurement readout, a working note, and a handoff summary in memory, then confirm briefly. ' + tag,
    responses: [
      {
        tool: 'medMemoryView',
        arguments: {
          location: 'axial z=' + tag,
          viewingParameters: { zoom: 3, window: 'lung' },
          note: 'real turn view ' + tag
        }
      },
      {
        tool: 'medMemoryNote',
        arguments: {
          text: 'real turn pending check ' + tag,
          evidenceRefs: ['view:1']
        }
      },
      {
        tool: 'medMemoryHandoff',
        arguments: {
          progress: 'real turn progress ' + tag,
          remainingTasks: 'verify nodule'
        }
      },
      'Done: evidence recorded and handed off ' + tag
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'runTask returns requests');
  assert.ok(Array.isArray(result.events), 'runTask returns events');
  assert.ok(result.requests.length >= 2, 'agent completed tool turn and follow-up');

  const viewCall = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medMemoryView');
  assert.ok(viewCall && viewCall.data && viewCall.data.callId, 'medMemoryView tool/call event captured');
  const viewMessage = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === viewCall.data.callId)?.data?.message;
  assert.ok(viewMessage, 'medMemoryView tool/result event matched by toolCallId');
  assert.notEqual(viewMessage.isError, true, 'medMemoryView did not error');
  const viewPayload = unwrap(viewMessage.content);
  assert.ok(viewPayload && viewPayload.id, 'real turn returns a view identifier');

  const noteCall = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medMemoryNote');
  assert.ok(noteCall && noteCall.data && noteCall.data.callId, 'medMemoryNote tool/call event captured');
  const noteMessage = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === noteCall.data.callId)?.data?.message;
  assert.ok(noteMessage, 'medMemoryNote tool/result event matched by toolCallId');
  assert.notEqual(noteMessage.isError, true, 'medMemoryNote did not error');
  const notePayload = unwrap(noteMessage.content);
  assert.ok(notePayload && notePayload.id, 'real turn returns a note identifier');

  const handoffCall = result.events.find((e) => e.type === 'tool/call' && e.data && e.data.name === 'medMemoryHandoff');
  assert.ok(handoffCall && handoffCall.data && handoffCall.data.callId, 'medMemoryHandoff tool/call event captured');
  const handoffMessage = result.events.find((e) => e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === handoffCall.data.callId)?.data?.message;
  assert.ok(handoffMessage, 'medMemoryHandoff tool/result event matched by toolCallId');
  assert.notEqual(handoffMessage.isError, true, 'medMemoryHandoff did not error');
  const handoffPayload = unwrap(handoffMessage.content);
  assert.ok(handoffPayload && handoffPayload.handoff && handoffPayload.handoff.id, 'real turn returns a handoff entry');

  const assembled = await ctx.systemPrompt.assemble({});
  const sec = sectionTextOf(assembled);
  assert.ok(sec.includes('real turn pending check ' + tag), 'working note injected into assembled system prompt');
  assert.ok(sec.includes('real turn progress ' + tag) || sec.includes('Handoff'), 'handoff summary injected into assembled system prompt');
  assert.ok(sec.includes('axial z=' + tag) || sec.includes(viewPayload.id), 'recent view injected into assembled system prompt');

  const recallBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'c-recall-real-' + tag,
        name: 'medMemoryRecall',
        arguments: JSON.stringify({ ids: [viewPayload.id] })
      }
    ],
    signal: new AbortController().signal
  });
  const recallHit = recallBatch.results.find((r) => r.callId === 'c-recall-real-' + tag);
  assert.ok(recallHit, 'recall call result matched by callId');
  assert.equal(recallHit.result.isError, false);
  const recVal = recallHit.result.value;
  assert.ok(recVal && Array.isArray(recVal.found), 'recall returns found array in real turn');
  assert.equal(recVal.found.length, 1, 'early view retrievable by identifier after turn');
  assert.equal(recVal.found[0].location, 'axial z=' + tag, 'recalled view location matches written value');

  const invalidBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'c-invalid-note-' + tag,
        name: 'medMemoryNote',
        arguments: JSON.stringify({ text: '' })
      }
    ],
    signal: new AbortController().signal
  });
  const invalidHit = invalidBatch.results.find((r) => r.callId === 'c-invalid-note-' + tag);
  assert.ok(invalidHit, 'invalid note call result matched by callId');
  assert.equal(invalidHit.result.isError, true, 'blank note rejected in real turn');
}

function sectionTextOf(assembled) {
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const parts = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    if (s && s.name === 'medMemory-context') {
      parts.push(s.text || '');
    }
  }
  return parts.join('');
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
  if (raw && Array.isArray(raw) && typeof raw[0]?.content === 'string') {
    try { return JSON.parse(raw[0].content); } catch { return raw; }
  }
  return raw;
}
