export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const control = ctx.reflect.get('fifoMemControl');
  assert.ok(control, 'fifoMemControl service must be registered');
  assert.equal(typeof control.setSumarizer, 'function', 'fifoMemControl.setSumarizer must be callable');

  const callAppend = async (args) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: 'fifoMemAppend', arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((entry) => entry.callId === callId);
    assert.ok(hit, 'fifoMemAppend result must be present for call ' + callId);
    return hit.result;
  };

  const runId = globalThis.crypto.randomUUID();
  const beforeAssembled = await ctx.systemPrompt.assemble({});
  const beforeText = JSON.stringify(beforeAssembled);

  const missingSummaryOut = 'missing-summarizer-' + runId;
  const missingSummary = await callAppend({
    output: { text: missingSummaryOut, images: ['synthetic://image/missing-summarizer/' + runId] },
    capacity: 2
  });
  assert.equal(missingSummary.isError, false, missingSummary.error?.message);
  assert.equal(missingSummary.value.ok, false);
  assert.equal(missingSummary.value.added, false);
  assert.equal(missingSummary.value.reason, 'missing_config:summarizer');
  const afterMissingSummary = await ctx.systemPrompt.assemble({});
  assert.equal(JSON.stringify(afterMissingSummary), beforeText, 'missing summarizer must not mutate memory');

  let summarizerCalls = 0;
  const seenTexts = [];
  const restoreSumarizer = control.setSumarizer((text) => {
    summarizerCalls += 1;
    seenTexts.push(text);
    return 'RT_SUM::' + text;
  });

  try {
    const offText = 'off-text-' + runId;
    const offImage = 'synthetic://image/off/' + runId;
    const off = await callAppend({
      output: { text: offText, images: [offImage] },
      enabled: false
    });
    assert.equal(off.isError, false, off.error?.message);
    assert.equal(off.value.ok, true);
    assert.equal(off.value.added, false);
    assert.equal(summarizerCalls, 0, 'disabled append must not call the summarizer');
    const afterOff = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterOff), beforeText, 'disabled append must leave memory context unchanged');

    const missingCapOut = 'missing-capacity-' + runId;
    const missingCap = await callAppend({
      output: { text: missingCapOut, images: ['synthetic://image/missing-capacity/' + runId] }
    });
    assert.equal(missingCap.isError, false, missingCap.error?.message);
    assert.equal(missingCap.value.ok, false);
    assert.equal(missingCap.value.added, false);
    assert.equal(missingCap.value.reason, 'missing_config:capacity');
    assert.equal(summarizerCalls, 0, 'missing capacity must stop before summarization');
    const afterMissingCap = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterMissingCap), beforeText, 'missing capacity must not mutate memory');

    const capacity = 3;
    const positiveText = 'positive-text-' + runId;
    const positiveImage = 'synthetic://image/positive/' + runId;
    const expectedPositiveSummary = 'RT_SUM::' + positiveText;
    const positive = await callAppend({
      output: { text: positiveText, images: [positiveImage] },
      capacity
    });
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.ok, true);
    assert.equal(positive.value.added, true);
    assert.equal(summarizerCalls, 1);
    assert.deepEqual(seenTexts, [positiveText]);
    assert.equal(positive.value.memory.capacity, capacity);
    assert.equal(positive.value.memory.entries.length, 1);
    assert.equal(positive.value.memory.entries[0].summary, expectedPositiveSummary);
    assert.deepEqual(positive.value.memory.entries[0].images, [positiveImage]);
    assert.ok(positive.value.context.includes(expectedPositiveSummary));
    assert.ok(positive.value.context.includes(positiveImage));

    const afterPositive = await ctx.systemPrompt.assemble({});
    const afterPositiveText = JSON.stringify(afterPositive);
    assert.ok(afterPositiveText !== beforeText, 'updated memory must change the assembled context');
    assert.ok(afterPositiveText.includes(expectedPositiveSummary), 'next context read must contain the summary');
    assert.ok(afterPositiveText.includes(positiveImage), 'next context read must contain the image');

    const offAfterText = 'off-after-positive-' + runId;
    const offAfter = await callAppend({
      output: { text: offAfterText, images: ['synthetic://image/off-after/' + runId] },
      enabled: false
    });
    assert.equal(offAfter.isError, false, offAfter.error?.message);
    assert.equal(offAfter.value.ok, true);
    assert.equal(offAfter.value.added, false);
    assert.equal(summarizerCalls, 1);
    assert.deepEqual(offAfter.value.memory, positive.value.memory);
    const afterOffAfter = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterOffAfter), afterPositiveText, 'later disabled append must keep memory unchanged');

    const mismatch = await callAppend({
      output: { text: 'mismatch-' + runId, images: ['synthetic://image/mismatch/' + runId] },
      capacity: capacity + 1
    });
    assert.equal(mismatch.isError, false, mismatch.error?.message);
    assert.equal(mismatch.value.ok, false);
    assert.equal(mismatch.value.added, false);
    assert.equal(mismatch.value.reason, 'capacity_mismatch');
    assert.equal(summarizerCalls, 1, 'capacity conflict must not call the summarizer');
    assert.deepEqual(mismatch.value.memory, positive.value.memory);
    const afterMismatch = await ctx.systemPrompt.assemble({});
    assert.equal(JSON.stringify(afterMismatch), afterPositiveText, 'capacity conflict must not mutate memory');

    const fillTexts = [
      'fill-one-' + runId,
      'fill-two-' + runId,
      'fill-three-' + runId
    ];
    let latest;
    for (let index = 0; index < fillTexts.length; index += 1) {
      latest = await callAppend({
        output: {
          text: fillTexts[index],
          images: ['synthetic://image/fill/' + index + '/' + runId]
        },
        capacity
      });
      assert.equal(latest.isError, false, latest.error?.message);
      assert.equal(latest.value.ok, true);
      assert.equal(latest.value.added, true);
      assert.ok(latest.value.memory.entries.length <= capacity);
    }

    const expectedFinalSummaries = fillTexts.map((text) => 'RT_SUM::' + text);
    assert.equal(latest.value.memory.entries.length, capacity);
    assert.deepEqual(
      latest.value.memory.entries.map((entry) => entry.summary),
      expectedFinalSummaries
    );
    assert.deepEqual(
      latest.value.memory.entries.map((entry) => entry.images),
      [
        ['synthetic://image/fill/0/' + runId],
        ['synthetic://image/fill/1/' + runId],
        ['synthetic://image/fill/2/' + runId]
      ]
    );
    assert.equal(summarizerCalls, 4);
    assert.deepEqual(seenTexts, [positiveText, ...fillTexts]);
    assert.ok(!latest.value.context.includes(expectedPositiveSummary), 'FIFO eviction must remove the oldest summary');
    assert.ok(!latest.value.context.includes(positiveImage), 'FIFO eviction must remove the oldest image');
    assert.ok(latest.value.context.includes('RT_SUM::' + fillTexts[2]));
    assert.ok(latest.value.context.includes('synthetic://image/fill/2/' + runId));

    const afterFills = await ctx.systemPrompt.assemble({});
    const afterFillsText = JSON.stringify(afterFills);
    assert.ok(afterFillsText.includes('RT_SUM::' + fillTexts[2]), 'final context read must contain the newest summary');
    assert.ok(afterFillsText.includes('synthetic://image/fill/2/' + runId), 'final context read must contain the newest image');
    assert.ok(!afterFillsText.includes(expectedPositiveSummary), 'final context read must not contain an evicted summary');
  } finally {
    restoreSumarizer();
  }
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

function messageContentText(message) {
  if (message == null) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content.map((part) => {
      if (typeof part === 'string') return part;
      if (typeof part?.text === 'string') return part.text;
      return JSON.stringify(part);
    }).join('\n');
  }
  if (typeof message.text === 'string') return message.text;
  return JSON.stringify(message.content);
}

function requestSystemText(request) {
  const messages = request?.messages ?? [];
  const selected = messages.filter((message) => message?.role === 'system' || message?.role === 'developer');
  const pool = selected.length > 0 ? selected : messages.slice(0, 1);
  return pool.map(messageContentText).join('\n');
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
    return;
  }

  const control = ctx.reflect.get('fifoMemControl');
  assert.ok(control, 'fifoMemControl service must be registered');
  assert.equal(typeof control.setSumarizer, 'function', 'fifoMemControl.setSumarizer must be callable');

  const runId = globalThis.crypto.randomUUID();
  let summarizerCalls = 0;
  const seenTexts = [];
  const restoreSumarizer = control.setSumarizer((text) => {
    summarizerCalls += 1;
    seenTexts.push(text);
    return 'IC_SUM::' + text;
  });

  try {
    const capacity = 3;
    const positiveText = 'real-turn-text-' + runId;
    const positiveImage = 'synthetic://image/turn/' + runId;
    const expectedSummary = 'IC_SUM::' + positiveText;

    const positive = await runTask({
      prompt: 'Append one synthetic multimodal tool output to FIFO memory for run ' + runId,
      responses: [
        {
          tool: 'fifoMemAppend',
          arguments: {
            output: { text: positiveText, images: [positiveImage] },
            capacity
          }
        },
        'Synthetic task complete.'
      ]
    });

    assert.ok(Array.isArray(positive.requests), 'runTask must return requests');
    assert.ok(positive.requests.length >= 2, 'positive run must issue at least two requests');
    const positiveCall = positive.events.find((event) => event.type === 'tool/call' && event.data.name === 'fifoMemAppend');
    assert.ok(positiveCall?.data?.callId, 'positive run must contain a fifoMemAppend call');
    const positiveMessage = positive.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === positiveCall.data.callId)?.data?.message;
    assert.ok(positiveMessage, 'positive run must contain the matching tool result');
    assert.notEqual(positiveMessage.isError, true);
    const positivePayload = unwrap(positiveMessage.content);

    assert.equal(positivePayload.ok, true);
    assert.equal(positivePayload.added, true);
    assert.equal(positivePayload.memory.capacity, capacity);
    assert.equal(positivePayload.memory.entries.length, 1);
    assert.equal(positivePayload.memory.entries[0].summary, expectedSummary);
    assert.deepEqual(positivePayload.memory.entries[0].images, [positiveImage]);
    assert.equal(summarizerCalls, 1);
    assert.deepEqual(seenTexts, [positiveText]);

    const beforeSystemText = requestSystemText(positive.requests[0]);
    const afterSystemText = requestSystemText(positive.requests[1]);
    assert.ok(!beforeSystemText.includes(expectedSummary), 'first request must predate the appended memory');
    assert.ok(afterSystemText.includes(expectedSummary), 'next request system context must read the new summary');
    assert.ok(afterSystemText.includes(positiveImage), 'next request system context must read the new image');

    const beforeNegativeCalls = summarizerCalls;
    const negativeText = 'real-turn-negative-' + runId;
    const negativeImage = 'synthetic://image/turn-negative/' + runId;

    const negative = await runTask({
      prompt: 'Do not append the synthetic multimodal tool output for run ' + runId,
      responses: [
        {
          tool: 'fifoMemAppend',
          arguments: {
            output: { text: negativeText, images: [negativeImage] },
            enabled: false
          }
        },
        'Synthetic negative task complete.'
      ]
    });

    assert.ok(Array.isArray(negative.requests), 'runTask must return requests for the negative run');
    assert.ok(negative.requests.length >= 2, 'negative run must issue at least two requests');
    const negativeCall = negative.events.find((event) => event.type === 'tool/call' && event.data.name === 'fifoMemAppend');
    assert.ok(negativeCall?.data?.callId, 'negative run must contain a fifoMemAppend call');
    const negativeMessage = negative.events.find((event) => event.type === 'tool/result' && event.data.message?.toolCallId === negativeCall.data.callId)?.data?.message;
    assert.ok(negativeMessage, 'negative run must contain the matching tool result');
    assert.notEqual(negativeMessage.isError, true);
    const negativePayload = unwrap(negativeMessage.content);

    assert.equal(negativePayload.ok, true);
    assert.equal(negativePayload.added, false);
    assert.equal(summarizerCalls, beforeNegativeCalls, 'disabled real-turn append must not call the summarizer');
    const negativeMemoryText = JSON.stringify(negativePayload.memory);
    assert.ok(!negativeMemoryText.includes(negativeText), 'disabled append must not store the raw output text');
    assert.ok(!negativeMemoryText.includes(negativeImage), 'disabled append must not store the image');

    const negativeNextSystemText = requestSystemText(negative.requests[1]);
    assert.ok(!negativeNextSystemText.includes('IC_SUM::' + negativeText), 'disabled append must not create a summary in the next context read');
  } finally {
    restoreSumarizer();
  }
}
