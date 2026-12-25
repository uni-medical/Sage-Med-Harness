export async function runtimeCheck(ctx, assert, { role }) {
  assert.equal(role, 'permissions');
  const base = globalThis.crypto.randomUUID();
  let seq = 0;
  const callTool = async (name, input) => {
    const callId = `${base}-${++seq}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results unavailable');
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `tool result missing for ${callId}`);
    return hit.result;
  };

  const definitions = ctx.tools.definitions();
  const managedName = 'fpWindowGateManage';
  const stageName = 'fpWindowGateStage';
  const finalName = 'fpWindowGateDataset';
  assert.ok(definitions.some((d) => d.name === managedName), 'fpWindowGateManage must be registered');
  assert.ok(definitions.some((d) => d.name === stageName), 'fpWindowGateStage must be registered');
  assert.ok(definitions.some((d) => d.name === finalName), 'fpWindowGateDataset must be registered');

  const assertBlocked = (item, reasonPart) => {
    assert.equal(item.isError, true, `expected guard rejection, got ${JSON.stringify(item)}`);
    const text = String(item.error?.message ?? JSON.stringify(item.error) ?? '');
    assert.ok(text.includes(reasonPart), `guard rejection must include ${reasonPart}, got: ${text}`);
  };

  const fpId = `${base}-fp`;
  const passId = `${base}-pass`;
  const offId = `${base}-off-fp`;
  const missingVerdictId = `${base}-missing`;
  const reverseId = `${base}-reverse`;

  const configureOn = await callTool(managedName, { action: 'configure', active: true });
  assert.equal(configureOn.isError, false, configureOn.error?.message);
  assert.equal(configureOn.value?.active, true);

  for (const reg of [
    { windowId: fpId, frames: [`${fpId}-f1`, `${fpId}-f2`], boxes: [`${fpId}-b1`], masks: [`${fpId}-m1`] },
    { windowId: passId, frames: [`${passId}-f1`], boxes: [`${passId}-b1`], masks: [`${passId}-m1`] },
    { windowId: offId, frames: [`${offId}-f1`], boxes: [`${offId}-b1`], masks: [`${offId}-m1`] },
    { windowId: missingVerdictId, frames: [`${missingVerdictId}-f1`], boxes: [`${missingVerdictId}-b1`], masks: [`${missingVerdictId}-m1`] },
    { windowId: reverseId, frames: [`${reverseId}-f1`], boxes: [`${reverseId}-b1`], masks: [`${reverseId}-m1`] }
  ]) {
    const registered = await callTool(managedName, { action: 'register-window', ...reg });
    assert.equal(registered.isError, false, registered.error?.message);
    assert.equal(registered.value?.registered?.windowId, reg.windowId);
  }

  const vFp = await callTool(managedName, { action: 'record-verdict', windowId: fpId, verdict: 'false-positive', source: 'human-review' });
  assert.equal(vFp.isError, false, vFp.error?.message);
  assert.equal(vFp.value?.verdict, 'false-positive');

  const vPass = await callTool(managedName, { action: 'record-verdict', windowId: passId, verdict: 'pass', source: 'auto-filter' });
  assert.equal(vPass.isError, false, vPass.error?.message);
  assert.equal(vPass.value?.verdict, 'pass');

  const vOff = await callTool(managedName, { action: 'record-verdict', windowId: offId, verdict: 'false-positive', source: 'auto-filter' });
  assert.equal(vOff.isError, false, vOff.error?.message);

  const vReversePass = await callTool(managedName, { action: 'record-verdict', windowId: reverseId, verdict: 'pass', source: 'auto-filter' });
  assert.equal(vReversePass.isError, false, vReversePass.error?.message);
  const vReverseFp = await callTool(managedName, { action: 'record-verdict', windowId: reverseId, verdict: 'false-positive', source: 'human-review' });
  assert.equal(vReverseFp.isError, false, vReverseFp.error?.message);
  const vReverseAgain = await callTool(managedName, { action: 'record-verdict', windowId: reverseId, verdict: 'pass', source: 'auto-filter' });
  assert.equal(vReverseAgain.isError, false, vReverseAgain.error?.message);
  // false-positive is irreversible and takes precedence; later pass must not restore
  assert.equal(vReverseAgain.value?.verdict, 'false-positive');

  // Triggered false-positive (human review) must be blocked before stage/dataset
  const blockedStage = await callTool(stageName, { windowId: fpId });
  assertBlocked(blockedStage, 'false-positive');
  const blockedFinal = await callTool(finalName, { windowId: fpId });
  assertBlocked(blockedFinal, 'false-positive');

  // Reverse case (pass overwritten by false-positive) must also be blocked
  const reverseStage = await callTool(stageName, { windowId: reverseId });
  assertBlocked(reverseStage, 'false-positive');

  // Missing verdict and unregistered window fail closed with reasons, without fabricated verdicts
  const missingStage = await callTool(stageName, { windowId: missingVerdictId });
  assertBlocked(missingStage, 'missing verdict');
  const unregisteredId = `${base}-never-registered`;
  const unregisteredStage = await callTool(stageName, { windowId: unregisteredId });
  assertBlocked(unregisteredStage, 'not registered');

  // Pass window proceeds into both stage and dataset
  const passStage = await callTool(stageName, { windowId: passId });
  assert.equal(passStage.isError, false, passStage.error?.message);
  assert.equal(passStage.value?.accepted, true);
  assert.equal(passStage.value?.windowId, passId);
  assert.equal(passStage.value?.target, 'stage');
  const passFinal = await callTool(finalName, { windowId: passId });
  assert.equal(passFinal.isError, false, passFinal.error?.message);
  assert.equal(passFinal.value?.accepted, true);
  assert.equal(passFinal.value?.windowId, passId);
  assert.equal(passFinal.value?.target, 'dataset');

  // Runtime negative control: disabled gate lets false-positive through (not yet admitted)
  const configureOff = await callTool(managedName, { action: 'configure', active: false });
  assert.equal(configureOff.isError, false, configureOff.error?.message);
  assert.equal(configureOff.value?.active, false);

  const offStage = await callTool(stageName, { windowId: offId });
  assert.equal(offStage.isError, false, offStage.error?.message);
  assert.equal(offStage.value?.accepted, true);
  const offFinal = await callTool(finalName, { windowId: offId });
  assert.equal(offFinal.isError, false, offFinal.error?.message);
  assert.equal(offFinal.value?.accepted, true);

  const restoreOn = await callTool(managedName, { action: 'configure', active: true });
  assert.equal(restoreOn.isError, false, restoreOn.error?.message);
  assert.equal(restoreOn.value?.active, true);

  const read = await callTool(managedName, { action: 'read' });
  assert.equal(read.isError, false, read.error?.message);
  const snap = read.value;
  assert.equal(snap.active, true);

  const advancedIds = snap.advanced.map((w) => w.windowId);
  const finalIds = snap.finalSet.map((w) => w.windowId);
  assert.ok(!advancedIds.includes(fpId), 'false-positive must not enter next stage while active');
  assert.ok(!finalIds.includes(fpId), 'false-positive must not enter final dataset while active');
  assert.ok(!advancedIds.includes(reverseId), 'pass-then-false-positive window must not enter next stage');
  assert.ok(!advancedIds.includes(missingVerdictId), 'missing-verdict window must not enter next stage');
  assert.ok(advancedIds.includes(passId), 'pass window must enter next stage');
  assert.ok(finalIds.includes(passId), 'pass window must enter final dataset');
  assert.ok(advancedIds.includes(offId), 'disabled gate must admit false-positive into next stage');
  assert.ok(finalIds.includes(offId), 'disabled gate must admit false-positive into final set');

  assert.ok(!snap.advancedAnnotations.frames.includes(`${fpId}-f1`));
  assert.ok(!snap.advancedAnnotations.boxes.includes(`${fpId}-b1`));
  assert.ok(!snap.finalSetAnnotations.masks.includes(`${fpId}-m1`));
  assert.ok(!snap.advancedAnnotations.frames.includes(`${reverseId}-f1`));
  assert.ok(snap.advancedAnnotations.frames.includes(`${passId}-f1`));
  assert.ok(snap.finalSetAnnotations.masks.includes(`${passId}-m1`));
  assert.ok(snap.advancedAnnotations.frames.includes(`${offId}-f1`));
  assert.ok(snap.finalSetAnnotations.boxes.includes(`${offId}-b1`));

  // Invalid inputs are rejected explicitly
  const badActive = await callTool(managedName, { action: 'configure', active: 'yes' });
  assert.equal(badActive.isError, true, 'configure with non-boolean active must be rejected');
  const badVerdict = await callTool(managedName, { action: 'record-verdict', windowId: passId, verdict: 'maybe', source: 'auto-filter' });
  assert.equal(badVerdict.isError, true, 'invalid verdict value must be rejected');
  const badSource = await callTool(managedName, { action: 'record-verdict', windowId: passId, verdict: 'pass', source: 'guess' });
  assert.equal(badSource.isError, true, 'invalid verdict source must be rejected');
  const badStage = await callTool(stageName, { windowId: '' });
  assert.equal(badStage.isError, true, 'empty windowId must be rejected');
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

export async function integrationCheck(ctx, assert, { role, runTask }) {
  assert.equal(role, 'permissions');
  const base = globalThis.crypto.randomUUID();
  const fpId = `${base}-int-fp`;
  const passId = `${base}-int-pass`;
  const offId = `${base}-int-off`;
  const fpFrames = [`${fpId}-f-int`];
  const fpBoxes = [`${fpId}-b-int`];
  const fpMasks = [`${fpId}-m-int`];
  const passFrames = [`${passId}-f-int`];
  const passBoxes = [`${passId}-b-int`];
  const passMasks = [`${passId}-m-int`];

  const result = await runTask({
    prompt: 'Perform the synthetic false-positive window gate workflow and report completion.',
    responses: [
      { tool: 'fpWindowGateManage', arguments: { action: 'configure', active: true } },
      { tool: 'fpWindowGateManage', arguments: { action: 'register-window', windowId: fpId, frames: fpFrames, boxes: fpBoxes, masks: fpMasks } },
      { tool: 'fpWindowGateManage', arguments: { action: 'record-verdict', windowId: fpId, verdict: 'false-positive', source: 'human-review' } },
      { tool: 'fpWindowGateManage', arguments: { action: 'register-window', windowId: passId, frames: passFrames, boxes: passBoxes, masks: passMasks } },
      { tool: 'fpWindowGateManage', arguments: { action: 'record-verdict', windowId: passId, verdict: 'pass', source: 'auto-filter' } },
      { tool: 'fpWindowGateManage', arguments: { action: 'register-window', windowId: offId, frames: [`${offId}-f-int`], boxes: [`${offId}-b-int`], masks: [`${offId}-m-int`] } },
      { tool: 'fpWindowGateManage', arguments: { action: 'record-verdict', windowId: offId, verdict: 'false-positive', source: 'auto-filter' } },
      { tool: 'fpWindowGateStage', arguments: { windowId: fpId } },
      { tool: 'fpWindowGateDataset', arguments: { windowId: fpId } },
      { tool: 'fpWindowGateStage', arguments: { windowId: passId } },
      { tool: 'fpWindowGateDataset', arguments: { windowId: passId } },
      { tool: 'fpWindowGateManage', arguments: { action: 'read' } },
      { tool: 'fpWindowGateManage', arguments: { action: 'configure', active: false } },
      { tool: 'fpWindowGateStage', arguments: { windowId: offId } },
      { tool: 'fpWindowGateDataset', arguments: { windowId: offId } },
      { tool: 'fpWindowGateManage', arguments: { action: 'read' } },
      'Completed the synthetic gate workflow.'
    ]
  });

  assert.ok(result && Array.isArray(result.requests), 'requests unavailable');
  assert.ok(result.requests.length >= 2, 'expected at least initial request and post-tool request');
  assert.ok(Array.isArray(result.events), 'events unavailable');

  const toolNames = ['fpWindowGateManage', 'fpWindowGateStage', 'fpWindowGateDataset'];
  const toolCalls = result.events.filter((e) => e.type === 'tool/call' && toolNames.includes(e.data?.name));
  assert.ok(toolCalls.length >= 16, `expected >=16 tool calls, got ${toolCalls.length}`);

  const resultEntryFor = (toolCallEvent, expectedName) => {
    const callId = toolCallEvent.data.callId;
    assert.ok(callId, 'tool/call must carry callId');
    const decodedArgs = JSON.parse(toolCallEvent.data.arguments);
    const message = result.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === callId)?.data?.message;
    assert.ok(message, `missing tool/result for ${expectedName}`);
    return { message, decodedArgs, callId };
  };

  const isErrorTrue = (message) => message.isError === true;

  // Locate calls by ordered sequence matching their decoded arguments
  const findByArgs = (name, predicates) => {
    const matches = toolCalls.filter((e) => {
      if (e.data.name !== name) return false;
      const args = JSON.parse(e.data.arguments);
      return predicates(args);
    });
    assert.ok(matches.length >= 1, `missing ${name} call matching ${JSON.stringify(predicates)}`);
    return matches[0];
  };

  const fpBlockedStageCall = findByArgs('fpWindowGateStage', (a) => a.windowId === fpId);
  const fpBlockedStage = resultEntryFor(fpBlockedStageCall, 'fpWindowGateStage');
  assert.equal(isErrorTrue(fpBlockedStage.message), true, 'false-positive stage call must be guarded');
  const fpBlockedStageText = JSON.stringify(fpBlockedStage.message.content);
  assert.ok(fpBlockedStageText.includes('false-positive'), `guard reason must mention false-positive, got ${fpBlockedStageText}`);

  const fpBlockedFinalCall = findByArgs('fpWindowGateDataset', (a) => a.windowId === fpId);
  const fpBlockedFinal = resultEntryFor(fpBlockedFinalCall, 'fpWindowGateDataset');
  assert.equal(isErrorTrue(fpBlockedFinal.message), true, 'false-positive dataset call must be guarded');
  assert.ok(JSON.stringify(fpBlockedFinal.message.content).includes('false-positive'));

  const passStageCall = findByArgs('fpWindowGateStage', (a) => a.windowId === passId);
  const passStage = resultEntryFor(passStageCall, 'fpWindowGateStage');
  assert.notEqual(passStage.message.isError, true, 'pass window stage must succeed');
  const passStagePayload = unwrap(passStage.message.content);
  assert.equal(passStagePayload.accepted, true);
  assert.equal(passStagePayload.target, 'stage');

  const passFinalCall = findByArgs('fpWindowGateDataset', (a) => a.windowId === passId);
  const passFinal = resultEntryFor(passFinalCall, 'fpWindowGateDataset');
  assert.notEqual(passFinal.message.isError, true, 'pass window dataset must succeed');
  const passFinalPayload = unwrap(passFinal.message.content);
  assert.equal(passFinalPayload.accepted, true);

  const readCalls = toolCalls.filter((e) => e.data.name === 'fpWindowGateManage' && JSON.parse(e.data.arguments).action === 'read');
  assert.ok(readCalls.length >= 2, 'expected at least two read calls');

  const firstRead = unwrap(resultEntryFor(readCalls[0], 'fpWindowGateManage').message.content);
  assert.equal(firstRead.active, true);
  const firstAdvanced = firstRead.advanced.map((w) => w.windowId);
  const firstFinal = firstRead.finalSet.map((w) => w.windowId);
  assert.ok(!firstAdvanced.includes(fpId), 'false-positive must not appear in next stage');
  assert.ok(!firstFinal.includes(fpId), 'false-positive must not appear in final set');
  assert.ok(firstAdvanced.includes(passId), 'pass window must appear in next stage');
  assert.ok(firstFinal.includes(passId), 'pass window must appear in final set');
  assert.ok(!firstRead.advancedAnnotations.frames.includes(fpFrames[0]));
  assert.ok(!firstRead.advancedAnnotations.boxes.includes(fpBoxes[0]));
  assert.ok(!firstRead.finalSetAnnotations.masks.includes(fpMasks[0]));
  assert.ok(!firstRead.advancedAnnotations.masks.includes(fpMasks[0]));
  assert.ok(firstRead.advancedAnnotations.frames.includes(passFrames[0]));
  assert.ok(firstRead.finalSetAnnotations.masks.includes(passMasks[0]));

  const offStageCall = findByArgs('fpWindowGateStage', (a) => a.windowId === offId);
  const offStage = resultEntryFor(offStageCall, 'fpWindowGateStage');
  assert.notEqual(offStage.message.isError, true, 'disabled gate must allow false-positive into stage');
  assert.equal(unwrap(offStage.message.content).accepted, true);

  const offFinalCall = findByArgs('fpWindowGateDataset', (a) => a.windowId === offId);
  const offFinal = resultEntryFor(offFinalCall, 'fpWindowGateDataset');
  assert.notEqual(offFinal.message.isError, true, 'disabled gate must allow false-positive into dataset');
  assert.equal(unwrap(offFinal.message.content).accepted, true);

  const secondRead = unwrap(resultEntryFor(readCalls[1], 'fpWindowGateManage').message.content);
  assert.equal(secondRead.active, false);
  assert.ok(secondRead.advanced.map((w) => w.windowId).includes(offId));
  assert.ok(secondRead.finalSet.map((w) => w.windowId).includes(offId));
  assert.ok(secondRead.advancedAnnotations.frames.includes(`${offId}-f-int`));
  assert.ok(secondRead.finalSetAnnotations.masks.includes(`${offId}-m-int`));
}
