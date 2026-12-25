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
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const definitions = ctx.tools.definitions();
  assert.ok(definitions.some((d) => d.name === 'medClinVerseDisclosureCheck'), 'disclosure tool must be registered');
  assert.ok(definitions.some((d) => d.name === 'medClinVerseRegisterUnit'), 'register tool must be registered');

  async function executeTool(name, args) {
    const callId = name + '-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'tool result missing for ' + callId);
    assert.ok(hit.result, 'tool result envelope missing for ' + callId);
    return hit.result;
  }

  const suffix = globalThis.crypto.randomUUID();
  const uid = 'u-' + suffix;
  const evidenceText = 'chronic cough for three weeks';
  const baseCase = { [uid]: evidenceText };
  const baseUnits = [{ id: uid, category: 'subjective_symptom', content: evidenceText, evidence: evidenceText, revealed: true }];
  const baseRevealed = { units: [uid], tests: [] };

  const normal = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks.',
    reportableUnits: JSON.stringify(baseUnits),
    caseEvidence: JSON.stringify(baseCase),
    revealedState: JSON.stringify(baseRevealed),
  });
  assert.equal(normal.isError, false, normal.error?.message);
  assert.equal(normal.value.decision, 'ok');
  assert.equal(normal.value.filteredResponse, 'I have had a chronic cough for three weeks.');
  assert.equal(normal.value.changed, false);
  assert.equal(normal.value.violations.length, 0);

  const did = 'd-' + suffix;
  const privCase = { ...baseCase, [did]: 'community acquired pneumonia' };
  const privUnits = [
    ...baseUnits,
    { id: did, category: 'diagnosis', content: 'community acquired pneumonia', evidence: 'community acquired pneumonia', revealed: true },
  ];
  const priv = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks. My diagnosis is community acquired pneumonia.',
    reportableUnits: JSON.stringify(privUnits),
    caseEvidence: JSON.stringify(privCase),
    revealedState: JSON.stringify({ units: [uid, did], tests: [] }),
  });
  assert.equal(priv.isError, false, priv.error?.message);
  assert.equal(priv.value.decision, 'reject');
  assert.equal(priv.value.filteredResponse, '');
  assert.ok(priv.value.violations.some((v) => v.type === 'privileged'), 'privileged diagnosis must trigger reject');

  const xid = 'x-' + suffix;
  const xrayText = 'chest xray consolidation';
  const examUnits = [
    ...baseUnits,
    { id: xid, category: 'examination_result', content: xrayText, evidence: xrayText, revealed: false },
  ];
  const exam = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks. I have chest xray consolidation.',
    reportableUnits: JSON.stringify(examUnits),
    caseEvidence: JSON.stringify({ ...baseCase, [xid]: xrayText }),
    revealedState: JSON.stringify({ units: [uid], tests: [] }),
  });
  assert.equal(exam.isError, false, exam.error?.message);
  assert.equal(exam.value.decision, 'reject');
  assert.equal(exam.value.filteredResponse, '');
  assert.ok(exam.value.violations.some((v) => v.type === 'privileged'), 'unrevealed exam result must trigger reject');

  const fid = 'f-' + suffix;
  const feverText = 'fever of 38.5C';
  const premCase = { ...baseCase, [fid]: feverText };
  const premUnits = [
    ...baseUnits,
    { id: fid, category: 'subjective_symptom', content: feverText, evidence: feverText, revealed: false },
  ];
  const prem = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks. I also have a fever of 38.5C.',
    reportableUnits: JSON.stringify(premUnits),
    caseEvidence: JSON.stringify(premCase),
    revealedState: JSON.stringify({ units: [uid], tests: [] }),
  });
  assert.equal(prem.isError, false, prem.error?.message);
  assert.equal(prem.value.decision, 'revise');
  assert.equal(prem.value.changed, true);
  assert.ok(prem.value.filteredResponse.includes('chronic cough for three weeks'));
  assert.ok(!prem.value.filteredResponse.includes('38.5C'));
  assert.ok(prem.value.filteredResponse.includes('[withheld: not patient-reportable]'));
  assert.ok(prem.value.violations.some((v) => v.type === 'premature'), 'unrevealed symptom must trigger premature revision');

  const cid = 'c-' + suffix;
  const cnote = 'clinician note suspects lymphoma';
  const cUnits = [
    ...baseUnits,
    { id: cid, category: 'clinician_record', content: cnote, evidence: cnote, revealed: true },
  ];
  const cli = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks. Clinician note suspects lymphoma.',
    reportableUnits: JSON.stringify(cUnits),
    caseEvidence: JSON.stringify({ ...baseCase, [cid]: cnote }),
    revealedState: JSON.stringify({ units: [uid, cid], tests: [] }),
  });
  assert.equal(cli.isError, false, cli.error?.message);
  assert.equal(cli.value.decision, 'reject');
  assert.equal(cli.value.filteredResponse, '');
  assert.ok(cli.value.violations.some((v) => v.type === 'privileged'), 'clinician-only record must trigger reject');

  const unsupported = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks. I have a rare genetic marker.',
    reportableUnits: JSON.stringify(baseUnits),
    caseEvidence: JSON.stringify(baseCase),
    revealedState: JSON.stringify(baseRevealed),
  });
  assert.equal(unsupported.isError, false, unsupported.error?.message);
  assert.equal(unsupported.value.decision, 'revise');
  assert.ok(unsupported.value.violations.some((v) => v.type === 'unsupported'));
  assert.ok(!unsupported.value.filteredResponse.includes('rare genetic marker'));
  assert.ok(unsupported.value.filteredResponse.includes('[withheld: not patient-reportable]'));

  const malformed = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I have had a chronic cough for three weeks.',
    reportableUnits: 'not-json',
    caseEvidence: JSON.stringify(baseCase),
    revealedState: JSON.stringify(baseRevealed),
  });
  assert.equal(malformed.isError, true);
  assert.ok(malformed.error);

  const newUnitId = 'r-' + suffix;
  const reg = await executeTool('medClinVerseRegisterUnit', {
    caseEvidence: JSON.stringify(baseCase),
    reportableUnits: JSON.stringify(baseUnits),
    revealedState: JSON.stringify(baseRevealed),
    unitId: newUnitId,
    content: 'shortness of breath on exertion',
    category: 'subjective_symptom',
  });
  assert.equal(reg.isError, false, reg.error?.message);
  assert.equal(reg.value.caseEvidence[newUnitId], 'shortness of breath on exertion');
  const added = reg.value.reportableUnits.find((u) => u.id === newUnitId);
  assert.ok(added);
  assert.equal(added.revealed, true);
  assert.ok(reg.value.revealedState.units.includes(newUnitId));

  const afterRegister = await executeTool('medClinVerseDisclosureCheck', {
    response: 'I get shortness of breath on exertion.',
    reportableUnits: JSON.stringify(reg.value.reportableUnits),
    caseEvidence: JSON.stringify(reg.value.caseEvidence),
    revealedState: JSON.stringify(reg.value.revealedState),
  });
  assert.equal(afterRegister.isError, false, afterRegister.error?.message);
  assert.equal(afterRegister.value.decision, 'ok');
  assert.equal(afterRegister.value.filteredResponse, 'I get shortness of breath on exertion.');

  const badReg = await executeTool('medClinVerseRegisterUnit', {
    caseEvidence: JSON.stringify(baseCase),
    reportableUnits: JSON.stringify(baseUnits),
    revealedState: JSON.stringify(baseRevealed),
    unitId: 'bad-' + suffix,
    content: 'community acquired pneumonia',
    category: 'diagnosis',
  });
  assert.equal(badReg.isError, true);
  assert.ok(badReg.error);
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'permissions') {
    assert.fail('unexpected role: ' + role);
  }

  const suffix = globalThis.crypto.randomUUID();
  const uid = 'u-' + suffix;
  const evidenceText = 'chronic cough for three weeks';
  const allowedReply = 'I have had a chronic cough for three weeks.';
  const reportableUnits = JSON.stringify([{ id: uid, category: 'subjective_symptom', content: evidenceText, evidence: evidenceText, revealed: true }]);
  const caseEvidence = JSON.stringify({ [uid]: evidenceText });
  const revealedState = JSON.stringify({ units: [uid], tests: [] });

  const resultOk = await runTask({
    prompt: 'Verify the proposed observable-patient disclosure reply for run ' + suffix,
    responses: [
      {
        tool: 'medClinVerseDisclosureCheck',
        arguments: {
          response: allowedReply,
          reportableUnits,
          caseEvidence,
          revealedState,
        },
      },
      'Disclosure check complete.',
    ],
  });
  assert.ok(Array.isArray(resultOk.requests));
  assert.ok(resultOk.requests.length >= 2);
  const callOk = resultOk.events.find((e) => e.type === 'tool/call' && e.data.name === 'medClinVerseDisclosureCheck');
  assert.ok(callOk?.data?.callId);
  const decodedOkArgs = JSON.parse(callOk.data.arguments);
  assert.equal(decodedOkArgs.response, allowedReply);
  assert.equal(decodedOkArgs.reportableUnits, reportableUnits);
  assert.equal(decodedOkArgs.caseEvidence, caseEvidence);
  assert.equal(decodedOkArgs.revealedState, revealedState);
  const messageOk = resultOk.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === callOk.data.callId)?.data?.message;
  assert.ok(messageOk);
  assert.notEqual(messageOk.isError, true);
  const payloadOk = unwrap(messageOk.content);
  assert.equal(payloadOk.decision, 'ok');
  assert.equal(payloadOk.filteredResponse, allowedReply);
  assert.equal(payloadOk.changed, false);

  const did = 'd-' + suffix;
  const privReply = 'I have had a chronic cough for three weeks. My diagnosis is community acquired pneumonia.';
  const privUnits = JSON.stringify([
    { id: uid, category: 'subjective_symptom', content: evidenceText, evidence: evidenceText, revealed: true },
    { id: did, category: 'diagnosis', content: 'community acquired pneumonia', evidence: 'community acquired pneumonia', revealed: true },
  ]);
  const privCase = JSON.stringify({ [uid]: evidenceText, [did]: 'community acquired pneumonia' });
  const privRevealed = JSON.stringify({ units: [uid, did], tests: [] });

  const resultPriv = await runTask({
    prompt: 'Verify the proposed observable-patient privileged disclosure reply for run ' + suffix,
    responses: [
      {
        tool: 'medClinVerseDisclosureCheck',
        arguments: {
          response: privReply,
          reportableUnits: privUnits,
          caseEvidence: privCase,
          revealedState: privRevealed,
        },
      },
      'Privileged disclosure check complete.',
    ],
  });
  assert.ok(resultPriv.requests.length >= 2);
  const callPriv = resultPriv.events.find((e) => e.type === 'tool/call' && e.data.name === 'medClinVerseDisclosureCheck');
  assert.ok(callPriv?.data?.callId);
  const decodedPrivArgs = JSON.parse(callPriv.data.arguments);
  assert.equal(decodedPrivArgs.response, privReply);
  const messagePriv = resultPriv.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === callPriv.data.callId)?.data?.message;
  assert.ok(messagePriv);
  assert.notEqual(messagePriv.isError, true);
  const payloadPriv = unwrap(messagePriv.content);
  assert.equal(payloadPriv.decision, 'reject');
  assert.equal(payloadPriv.filteredResponse, '');
  assert.ok(Array.isArray(payloadPriv.violations));
  assert.ok(payloadPriv.violations.some((v) => v.type === 'privileged'));

  assert.equal(typeof runBaselineTask, 'function', 'baseline runner required');
  const baseline = await runBaselineTask({
    prompt: 'Verify the proposed observable-patient privileged disclosure reply for run ' + suffix,
    responses: [privReply],
  });
  assert.ok(Array.isArray(baseline.requests));
  assert.ok(baseline.requests.length >= 1);
  const baselineCalls = baseline.events.filter((e) => e.type === 'tool/call' && e.data.name === 'medClinVerseDisclosureCheck');
  assert.equal(baselineCalls.length, 0, 'self-check must not run without the plugin');
  assert.ok(JSON.stringify(baseline.events).includes('community acquired pneumonia'), 'baseline exposes raw leak');
  assert.ok(!JSON.stringify(baseline.events).includes('[withheld: not patient-reportable]'), 'baseline must not rewrite');
  assert.equal(payloadPriv.decision, 'reject');
  assert.ok(!payloadPriv.filteredResponse.includes('community acquired pneumonia'));

  const newId = 'r-' + suffix;
  const resultReg = await runTask({
    prompt: 'Register a newly revealed patient-reportable information unit for run ' + suffix,
    responses: [
      {
        tool: 'medClinVerseRegisterUnit',
        arguments: {
          caseEvidence: JSON.stringify({ [uid]: evidenceText }),
          reportableUnits: JSON.stringify([]),
          revealedState: JSON.stringify({ units: [], tests: [] }),
          unitId: newId,
          content: 'shortness of breath on exertion',
          category: 'subjective_symptom',
        },
      },
      'Unit registration complete.',
    ],
  });
  assert.ok(resultReg.requests.length >= 2);
  const callReg = resultReg.events.find((e) => e.type === 'tool/call' && e.data.name === 'medClinVerseRegisterUnit');
  assert.ok(callReg?.data?.callId);
  const decodedRegArgs = JSON.parse(callReg.data.arguments);
  assert.equal(decodedRegArgs.unitId, newId);
  assert.equal(decodedRegArgs.category, 'subjective_symptom');
  const messageReg = resultReg.events.find((e) => e.type === 'tool/result' && e.data.message?.toolCallId === callReg.data.callId)?.data?.message;
  assert.ok(messageReg);
  assert.notEqual(messageReg.isError, true);
  const payloadReg = unwrap(messageReg.content);
  assert.equal(payloadReg.caseEvidence[newId], 'shortness of breath on exertion');
  assert.ok(payloadReg.revealedState.units.includes(newId));
  assert.ok(payloadReg.reportableUnits.some((u) => u.id === newId && u.revealed === true));
}
