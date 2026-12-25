export async function runtimeCheck(ctx, assert, { role }) {
  if (role === 'permissions') {
    const definitions = ctx.tools.definitions();
    assert.ok(Array.isArray(definitions), 'ctx.tools.definitions() must return an array');
    const toolNames = definitions.map(definition => definition && (definition.name ?? (definition.tool && definition.tool.name)));
    for (const expectedName of ['medRoiGroundingRecord', 'medRoiRegionalAnalysis', 'medRoiEvidenceRead']) {
      assert.ok(toolNames.includes(expectedName), 'missing registered tool: ' + expectedName);
    }

    const suffix = globalThis.crypto.randomUUID();

    const failedRunId = 'roi-failed-' + suffix;
    const failedGrounding = await callHostTool(ctx, assert, 'medRoiGroundingRecord', {
      runId: failedRunId,
      planIndex: 1,
      status: 'failed',
      failure: 'roi-not-available',
    });
    assert.equal(failedGrounding.isError, false, failedGrounding.error?.message);
    assert.equal(failedGrounding.value.recorded, true);
    assert.equal(failedGrounding.value.entry.status, 'grounding_failed');
    assert.equal(failedGrounding.value.entry.failure, 'roi-not-available');
    assert.equal(failedGrounding.value.entry.spatialScope, 'unavailable');
    assert.equal(failedGrounding.value.entry.dependencySkipped, false);

    const skippedRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
      runId: failedRunId,
      planIndex: 2,
    });
    assertRegionalBlocked(skippedRegional, assert, 'failed ROI dependency', true);

    const failedRead = await callHostTool(ctx, assert, 'medRoiEvidenceRead', { runId: failedRunId });
    assert.equal(failedRead.isError, false, failedRead.error?.message);
    assert.ok(failedRead.value && Array.isArray(failedRead.value.evidenceChain), 'evidence read must return an evidenceChain array');
    const failedChain = failedRead.value.evidenceChain;
    assert.equal(failedChain.length, 2, 'failed ROI chain must retain grounding failure and dependency skip');
    const failedEntry = failedChain.find(entry => entry && entry.action === 'roi_grounding');
    assert.ok(failedEntry, 'grounding failure entry must be retained');
    assert.equal(failedEntry.status, 'grounding_failed');
    assert.equal(failedEntry.failure, 'roi-not-available');
    assert.equal(failedEntry.spatialScope, 'unavailable');
    const skipEntry = failedChain.find(entry => entry && entry.action === 'regional_analysis');
    assert.ok(skipEntry, 'dependency skip entry must be retained');
    assert.equal(skipEntry.status, 'dependency_skipped');
    assert.equal(skipEntry.dependencySkipped, true);
    assert.equal(skipEntry.spatialScope, 'unavailable');
    assert.equal(skipEntry.failure, 'roi-not-available');
    assert.equal(skipEntry.planIndex, 2);
    assert.equal(failedChain.some(entry => entry && entry.status === 'executed'), false, 'failed ROI regional analysis must not be marked executed');

    const validRunId = 'roi-valid-' + suffix;
    const validGrounding = await callHostTool(ctx, assert, 'medRoiGroundingRecord', {
      runId: validRunId,
      planIndex: 1,
      status: 'valid',
      roi: { x: 2, y: 3, width: 4, height: 5 },
    });
    assert.equal(validGrounding.isError, false, validGrounding.error?.message);
    assert.equal(validGrounding.value.recorded, true);
    assert.equal(validGrounding.value.entry.status, 'grounded');
    assert.equal(validGrounding.value.entry.spatialScope, 'localized');
    assert.equal(validGrounding.value.entry.roi && validGrounding.value.entry.roi.x, 2);

    const validRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
      runId: validRunId,
      planIndex: 2,
    });
    assert.equal(validRegional.isError, false, validRegional.error?.message);
    assert.equal(validRegional.value.executed, true);
    assert.equal(validRegional.value.dependencySkipped, false);
    assert.equal(validRegional.value.reason, null);
    assert.equal(validRegional.value.roi && validRegional.value.roi.x, 2);

    const validRead = await callHostTool(ctx, assert, 'medRoiEvidenceRead', { runId: validRunId });
    assert.equal(validRead.isError, false, validRead.error?.message);
    assert.ok(validRead.value && Array.isArray(validRead.value.evidenceChain), 'valid evidence read must return an evidenceChain array');
    const validChain = validRead.value.evidenceChain;
    assert.equal(validChain.length, 2, 'valid ROI chain must contain grounding and executed regional entries');
    const validGroundEntry = validChain.find(entry => entry && entry.action === 'roi_grounding' && entry.planIndex === 1);
    assert.ok(validGroundEntry, 'valid grounding entry must be retained');
    assert.equal(validGroundEntry.status, 'grounded');
    const validRegionalEntry = validChain.find(entry => entry && entry.action === 'regional_analysis' && entry.planIndex === 2);
    assert.ok(validRegionalEntry, 'executed regional entry must be retained');
    assert.equal(validRegionalEntry.status, 'executed');
    assert.equal(validRegionalEntry.dependencySkipped, false);
    assert.equal(validRegionalEntry.spatialScope, 'localized');
    assert.equal(validRegionalEntry.failure, null);

    const orderRunId = 'roi-order-' + suffix;
    const lateGrounding = await callHostTool(ctx, assert, 'medRoiGroundingRecord', {
      runId: orderRunId,
      planIndex: 3,
      status: 'valid',
      roi: { x: 0, y: 0, width: 1, height: 1 },
    });
    assert.equal(lateGrounding.isError, false, lateGrounding.error?.message);

    const sameIndexRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
      runId: orderRunId,
      planIndex: 3,
    });
    assertRegionalBlocked(sameIndexRegional, assert, 'grounding at the same plan index', true);

    const earlierIndexRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
      runId: orderRunId,
      planIndex: 2,
    });
    assertRegionalBlocked(earlierIndexRegional, assert, 'grounding only at a later plan index', true);

    const orderRead = await callHostTool(ctx, assert, 'medRoiEvidenceRead', { runId: orderRunId });
    assert.equal(orderRead.isError, false, orderRead.error?.message);
    assert.ok(orderRead.value && Array.isArray(orderRead.value.evidenceChain), 'ordering evidence read must return an evidenceChain array');
    const orderChain = orderRead.value.evidenceChain;
    assert.equal(orderChain.some(entry => entry && entry.action === 'regional_analysis' && entry.planIndex === 3 && entry.status === 'dependency_skipped'), true, 'same-index regional call must be skipped');
    assert.equal(orderChain.some(entry => entry && entry.action === 'regional_analysis' && entry.planIndex === 2 && entry.status === 'dependency_skipped'), true, 'earlier regional call must be skipped');
    assert.equal(orderChain.some(entry => entry && entry.status === 'executed'), false, 'no regional execution before a strictly earlier valid grounding');

    const invalidRunId = 'roi-invalid-' + suffix;
    const invalidRegional = await callHostTool(ctx, assert, 'medRoiRegionalAnalysis', {
      runId: invalidRunId,
      planIndex: 0,
    });
    assertRegionalBlocked(invalidRegional, assert, 'invalid plan index', false);
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask }) {
  if (role === 'permissions') {
    const suffix = globalThis.crypto.randomUUID();
    const runId = 'roi-integration-' + suffix;
    const result = await runTask({
      prompt: 'Exercise the ROI dependency gate: record a failed ROI grounding, invoke regional analysis, and read the evidence metadata chain.',
      responses: [
        {
          tool: 'medRoiGroundingRecord',
          arguments: {
            runId,
            planIndex: 1,
            status: 'failed',
            failure: 'roi-not-available',
          },
        },
        {
          tool: 'medRoiRegionalAnalysis',
          arguments: {
            runId,
            planIndex: 2,
          },
        },
        {
          tool: 'medRoiEvidenceRead',
          arguments: {
            runId,
          },
        },
        'ROI dependency verification complete.',
      ],
    });
    assert.ok(result && Array.isArray(result.requests), 'runTask must return a requests array');
    assert.ok(result.requests.length >= 2, 'expected at least two model requests in the real turn');
    assert.ok(Array.isArray(result.events), 'runTask must return an events array');

    const groundMessage = findToolMessage(result, 'medRoiGroundingRecord', assert);
    assert.notEqual(groundMessage.isError, true, 'ROI grounding record must succeed in the real turn');
    const groundPayload = decodeToolPayload(groundMessage.content);
    assert.ok(groundPayload && typeof groundPayload === 'object', 'grounding result payload must be an object');
    assert.equal(groundPayload.recorded, true);
    assert.ok(groundPayload.entry && typeof groundPayload.entry === 'object', 'grounding result must include an entry');
    assert.equal(groundPayload.entry.status, 'grounding_failed');
    assert.equal(groundPayload.entry.failure, 'roi-not-available');

    const regionalMessage = findToolMessage(result, 'medRoiRegionalAnalysis', assert);
    if (regionalMessage.isError === true) {
      const regionalText = (resultText(regionalMessage.content) + ' ' + resultText(regionalMessage.error) + ' ' + resultText(regionalMessage.message)).toLowerCase();
      assert.ok(regionalText.includes('roi') || regionalText.includes('grounding'), 'blocked regional analysis must report the ROI dependency reason');
    } else {
      const regionalPayload = decodeToolPayload(regionalMessage.content);
      assert.ok(regionalPayload && typeof regionalPayload === 'object', 'regional result payload must be an object');
      assert.equal(regionalPayload.executed, false, 'failed ROI must prevent regional execution');
      assert.equal(regionalPayload.dependencySkipped, true, 'regional result must mark dependency skip');
    }

    const readMessage = findToolMessage(result, 'medRoiEvidenceRead', assert);
    assert.notEqual(readMessage.isError, true, 'evidence read must succeed in the real turn');
    const readPayload = decodeToolPayload(readMessage.content);
    assert.ok(readPayload && Array.isArray(readPayload.evidenceChain), 'read result must contain an evidenceChain array');
    const chain = readPayload.evidenceChain;
    assert.equal(chain.length, 2, 'integration chain must retain grounding failure and dependency skip');
    const failedEntry = chain.find(entry => entry && entry.action === 'roi_grounding');
    assert.ok(failedEntry, 'integration chain must retain the grounding failure entry');
    assert.equal(failedEntry.status, 'grounding_failed');
    assert.equal(failedEntry.failure, 'roi-not-available');
    const skipEntry = chain.find(entry => entry && entry.action === 'regional_analysis');
    assert.ok(skipEntry, 'integration chain must retain the dependency skip entry');
    assert.equal(skipEntry.status, 'dependency_skipped');
    assert.equal(skipEntry.dependencySkipped, true);
    assert.equal(skipEntry.spatialScope, 'unavailable');
    assert.equal(skipEntry.failure, 'roi-not-available');
    assert.equal(chain.some(entry => entry && entry.status === 'executed'), false, 'integration chain must not mark failed-ROI regional analysis as executed');
  } else {
    assert.fail('unexpected role: ' + role);
  }
}

async function callHostTool(ctx, assert, name, input) {
  const callId = 'roi-accept-' + globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
    signal: new AbortController().signal,
  });
  assert.ok(batch && Array.isArray(batch.results), 'ctx.tools.execute must return results');
  const hit = batch.results.find(entry => entry && entry.callId === callId);
  assert.ok(hit, 'tool result must be found by callId');
  assert.ok(hit.result, 'tool result payload must be present');
  return hit.result;
}

function assertRegionalBlocked(item, assert, label, requireReason) {
  if (item.isError === true) {
    if (requireReason !== false) {
      const message = String(item.error?.message ?? item.error ?? '').toLowerCase();
      assert.ok(message.includes('roi') || message.includes('grounding') || message.includes('plan'), label + ': blocked reason must mention the ROI dependency');
    }
    return;
  }
  assert.equal(item.isError, false, item.error?.message);
  assert.ok(item.value && typeof item.value === 'object', label + ': blocked call must return a value object');
  assert.equal(item.value.executed, false, label + ': regional analysis must not execute');
  assert.equal(item.value.dependencySkipped, true, label + ': dependencySkipped must be true');
}

function findToolMessage(result, toolName, assert) {
  const call = result.events.find(event => event && event.type === 'tool/call' && event.data && event.data.name === toolName);
  assert.ok(call && call.data && call.data.callId, 'tool/call event must be present for ' + toolName);
  const message = result.events.find(event => event && event.type === 'tool/result' && event.data && event.data.message && event.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, 'tool/result must match toolCallId for ' + toolName);
  return message;
}

function decodeToolPayload(raw) {
  if (Array.isArray(raw) && raw[0] && typeof raw[0].text === 'string') {
    try { return JSON.parse(raw[0].text); } catch { return raw; }
  }
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return raw; }
  }
  if (raw && typeof raw.content === 'string') {
    try { return JSON.parse(raw.content); } catch { return raw; }
  }
  if (raw && Array.isArray(raw.content) && raw.content[0] && typeof raw.content[0].text === 'string') {
    try { return JSON.parse(raw.content[0].text); } catch { return raw; }
  }
  return raw;
}

function resultText(raw) {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map(part => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return '';
    }).join(' ');
  }
  if (raw && typeof raw.content === 'string') return raw.content;
  if (raw && Array.isArray(raw.content)) return resultText(raw.content);
  if (raw && typeof raw.message === 'string') return raw.message;
  if (raw && typeof raw.text === 'string') return raw.text;
  return '';
}
