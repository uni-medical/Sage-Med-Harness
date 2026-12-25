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

function sectionText(asm) {
  return JSON.stringify(asm && (asm.sections || []));
}

function assertCompletedTurn(result, assert, label) {
  assert.ok(result && Array.isArray(result.requests), label + ': runTask must return requests');
  assert.ok(result.requests.length >= 2, label + ': expected a tool-call request and a final completion request');
  assert.ok(
    result.events && result.events.some((e) => e && e.type === 'turn/end' && e.data && e.data.reason && e.data.reason.kind === 'completed'),
    label + ': turn must end with completed'
  );
}

function assertProbeExecuted(result, expectedValue, assert, label) {
  assert.ok(result && result.probeTool, label + ': probe tool name must be returned');
  const call = result.events.find((e) => e && e.type === 'tool/call' && e.data && e.data.name === result.probeTool);
  assert.ok(call && call.data && call.data.callId, label + ': probe tool call event missing');
  const message = result.events.find((e) => e && e.type === 'tool/result' && e.data && e.data.message && e.data.message.toolCallId === call.data.callId)?.data?.message;
  assert.ok(message, label + ': probe tool result event missing');
  assert.notEqual(message.isError, true, label + ': probe tool must succeed');
  const payload = unwrap(message.content);
  assert.ok(payload && typeof payload === 'object', label + ': probe payload must be an object');
  assert.equal(payload.observation, expectedValue, label + ': probe tool must execute with the supplied observation');
}

export async function runtimeCheck(ctx, assert, { role }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('hf-context-memory-e0fffd') : undefined;
  assert.ok(svc, 'plugin service hf-context-memory-e0fffd not provided');
  for (const method of ['setMemories', 'setTaskProfile', 'applyTerminalUpdate', 'getMemories']) {
    assert.equal(typeof svc[method], 'function', 'service method missing: ' + method);
  }

  const tag = 'rt-' + globalThis.crypto.randomUUID();
  try {
    const g = {
      high: tag + ' safeguard high risk overlap',
      low: tag + ' safeguard lower conflict loser',
      inactive: tag + ' safeguard inactive',
      wrongRisk: tag + ' safeguard wrong risk',
      w1: tag + ' workflow one',
      w2: tag + ' workflow two',
      wrongFamily: tag + ' workflow wrong family',
      dStruct: tag + ' anchor structural first',
      dConf: tag + ' anchor confidence second',
      wrongDataset: tag + ' anchor wrong dataset',
      cGood: tag + ' code snippet good',
      cWrong: tag + ' code snippet wrong schema'
    };
    const ctMain = {
      task_family: tag + '-tf',
      dataset_signature: tag + '-DS',
      schema_tags: [tag + '-sch'],
      risk_tags: [tag + '-rk1', tag + '-rk2'],
      seen_failure_modes: []
    };
    const mainMemories = [
      { id: tag + '-gHigh', memory_type: 'safeguard', routing_category: tag + '-gr', applicability_scope: 'cohort', risk_tags: [tag + '-rk1', tag + '-rk2'], confidence: 0.9, guidance: g.high, active: true },
      { id: tag + '-gLow', memory_type: 'safeguard', routing_category: tag + '-gr', applicability_scope: 'cohort', risk_tags: [tag + '-rk1', tag + '-rk2'], confidence: 0.8, guidance: g.low, active: true },
      { id: tag + '-gInactive', memory_type: 'safeguard', routing_category: tag + '-gri', applicability_scope: 'cohort', risk_tags: [tag + '-rk1', tag + '-rk2'], confidence: 1, guidance: g.inactive, active: false },
      { id: tag + '-gWrong', memory_type: 'safeguard', routing_category: tag + '-grw', applicability_scope: 'cohort', risk_tags: [tag + '-other-rk'], confidence: 0.99, guidance: g.wrongRisk, active: true },
      { id: tag + '-w1', memory_type: 'workflow', routing_category: tag + '-wr1', applicability_scope: 'full', task_family: tag + '-tf', confidence: 0.8, guidance: g.w1, active: true },
      { id: tag + '-w2', memory_type: 'workflow', routing_category: tag + '-wr2', applicability_scope: 'full', task_family: tag + '-tf', confidence: 0.6, guidance: g.w2, active: true },
      { id: tag + '-wWrong', memory_type: 'workflow', routing_category: tag + '-wrw', applicability_scope: 'full', task_family: tag + '-other-tf', confidence: 0.99, guidance: g.wrongFamily, active: true },
      { id: tag + '-dStruct', memory_type: 'dataset_anchor', routing_category: tag + '-dr1', applicability_scope: 'full', dataset_signature: tag + '-DS', task_family: tag + '-tf', confidence: 0.2, guidance: g.dStruct, active: true },
      { id: tag + '-dConf', memory_type: 'dataset_anchor', routing_category: tag + '-dr2', applicability_scope: 'full', dataset_signature: tag + '-DS', task_family: tag + '-other-tf', confidence: 0.9, guidance: g.dConf, active: true },
      { id: tag + '-dWrong', memory_type: 'dataset_anchor', routing_category: tag + '-drw', applicability_scope: 'full', dataset_signature: tag + '-OTHER', task_family: tag + '-tf', confidence: 0.99, guidance: g.wrongDataset, active: true },
      { id: tag + '-cGood', memory_type: 'code_snippet', routing_category: tag + '-cr1', applicability_scope: 'full', schema_tags: [tag + '-sch'], confidence: 0.7, guidance: g.cGood, active: true },
      { id: tag + '-cWrong', memory_type: 'code_snippet', routing_category: tag + '-crw', applicability_scope: 'full', schema_tags: [tag + '-other-sch'], confidence: 0.99, guidance: g.cWrong, active: true }
    ];

    svc.setMemories(mainMemories);
    svc.setTaskProfile({
      task_family: tag + '-none-tf',
      dataset_signature: tag + '-none-DS',
      schema_tags: [tag + '-none-sch'],
      risk_tags: [tag + '-none-rk'],
      seen_failure_modes: []
    });
    const noMatchText = sectionText(await ctx.systemPrompt.assemble({}));
    assert.equal(noMatchText.includes('[hf-context-memory]'), false, 'no experience header should be rendered when no item passes eligibility');
    for (const guide of Object.values(g)) {
      assert.equal(noMatchText.includes(guide), false, 'no memory should enter Ri without a compatible task profile: ' + guide);
    }

    svc.setTaskProfile(ctMain);
    const mainText = sectionText(await ctx.systemPrompt.assemble({}));
    assert.ok(mainText.includes('[hf-context-memory]'), 'eligible memories must be injected into planning context');
    for (const guide of [g.high, g.w1, g.w2, g.dStruct, g.dConf, g.cGood]) {
      assert.ok(mainText.includes(guide), 'eligible non-conflicting memory must be admitted: ' + guide);
    }
    assert.equal(mainText.includes(g.low), false, 'conflict set must admit only the highest-scoring active item');
    assert.equal(mainText.includes(g.inactive), false, 'inactive memory must not be admitted');
    assert.equal(mainText.includes(g.wrongRisk), false, 'safeguard requires risk-tag overlap');
    assert.equal(mainText.includes(g.wrongFamily), false, 'workflow requires matching task family');
    assert.equal(mainText.includes(g.wrongDataset), false, 'dataset_anchor requires exact dataset signature');
    assert.equal(mainText.includes(g.cWrong), false, 'code_snippet requires schema overlap');
    const posDStruct = mainText.indexOf(g.dStruct);
    const posDConf = mainText.indexOf(g.dConf);
    assert.ok(posDStruct >= 0 && posDConf >= 0 && posDStruct < posDConf, 'normalized weighted score must rank stronger structural compatibility above confidence alone: dStruct=(1+1+0+0+0.2)/5=0.44, dConf=(0+1+0+0+0.9)/5=0.38');
    const posW1 = mainText.indexOf(g.w1);
    const posW2 = mainText.indexOf(g.w2);
    assert.ok(posW1 >= 0 && posW2 >= 0 && posW1 < posW2, 'equal structural compatibility must be ordered by normalized confidence: w1=(1+0.8)/5=0.36, w2=(1+0.6)/5=0.32');

    const ptCt = {
      task_family: tag + '-ptf',
      dataset_signature: tag + '-pDS',
      schema_tags: [tag + '-psch'],
      risk_tags: [tag + '-prk'],
      seen_failure_modes: []
    };
    const ptGuides = [tag + ' pt safeguard one', tag + ' pt safeguard two', tag + ' pt safeguard three'];
    svc.setMemories([
      { id: tag + '-pt1', memory_type: 'safeguard', routing_category: tag + '-ptr1', applicability_scope: 'cohort', risk_tags: [tag + '-prk'], confidence: 0.9, guidance: ptGuides[0], active: true },
      { id: tag + '-pt2', memory_type: 'safeguard', routing_category: tag + '-ptr2', applicability_scope: 'cohort', risk_tags: [tag + '-prk'], confidence: 0.8, guidance: ptGuides[1], active: true },
      { id: tag + '-pt3', memory_type: 'safeguard', routing_category: tag + '-ptr3', applicability_scope: 'cohort', risk_tags: [tag + '-prk'], confidence: 0.7, guidance: ptGuides[2], active: true }
    ]);
    svc.setTaskProfile(ptCt);
    const ptText = sectionText(await ctx.systemPrompt.assemble({}));
    assert.ok(ptText.includes(ptGuides[0]), 'highest-scoring safeguard must be admitted under Ktype=2');
    assert.ok(ptText.includes(ptGuides[1]), 'second highest safeguard must be admitted under Ktype=2');
    assert.equal(ptText.includes(ptGuides[2]), false, 'third safeguard must be truncated by per-type budget Ktype=2');

    const gCt = {
      task_family: tag + '-gtf',
      dataset_signature: tag + '-gDS',
      schema_tags: [tag + '-gsch'],
      risk_tags: [tag + '-grk'],
      seen_failure_modes: []
    };
    const mkGlobal = (suffix, type, route, scope, confidence, guidance) => ({
      id: tag + '-' + suffix,
      memory_type: type,
      routing_category: tag + '-' + route,
      applicability_scope: scope,
      task_family: tag + '-gtf',
      dataset_signature: tag + '-gDS',
      schema_tags: [tag + '-gsch'],
      risk_tags: [tag + '-grk'],
      confidence,
      guidance,
      active: true
    });
    const gg = {
      s1: tag + ' global safeguard one', s2: tag + ' global safeguard two',
      a1: tag + ' global anchor one', a2: tag + ' global anchor two',
      w1: tag + ' global workflow one', w2: tag + ' global workflow two',
      c1: tag + ' global code one', c2: tag + ' global code two'
    };
    svc.setMemories([
      mkGlobal('gs1', 'safeguard', 'gsr1', 'cohort', 0.9, gg.s1),
      mkGlobal('gs2', 'safeguard', 'gsr2', 'cohort', 0.8, gg.s2),
      mkGlobal('ga1', 'dataset_anchor', 'gar1', 'full', 0.7, gg.a1),
      mkGlobal('ga2', 'dataset_anchor', 'gar2', 'full', 0.6, gg.a2),
      mkGlobal('gw1', 'workflow', 'gwr1', 'full', 0.5, gg.w1),
      mkGlobal('gw2', 'workflow', 'gwr2', 'full', 0.4, gg.w2),
      mkGlobal('gc1', 'code_snippet', 'gcr1', 'full', 0.3, gg.c1),
      mkGlobal('gc2', 'code_snippet', 'gcr2', 'full', 0.2, gg.c2)
    ]);
    svc.setTaskProfile(gCt);
    const globalText = sectionText(await ctx.systemPrompt.assemble({}));
    const expectedGlobal = [gg.s1, gg.s2, gg.a1, gg.a2, gg.w1, gg.w2];
    for (const guide of expectedGlobal) {
      assert.ok(globalText.includes(guide), 'top-six globally ranked item must be admitted: ' + guide);
    }
    assert.equal(globalText.includes(gg.c1), false, 'global budget K=6 must truncate the seventh-ranked item');
    assert.equal(globalText.includes(gg.c2), false, 'global budget K=6 must truncate the eighth-ranked item');
    const globalPositions = expectedGlobal.map((guide) => globalText.indexOf(guide));
    for (let i = 1; i < globalPositions.length; i += 1) {
      assert.ok(globalPositions[i - 1] >= 0 && globalPositions[i] > globalPositions[i - 1], 'global admission must follow normalized weighted score order');
    }

    const ctTerm = {
      task_family: tag + '-ttf',
      dataset_signature: tag + '-tDS',
      schema_tags: [tag + '-tsch'],
      risk_tags: [tag + '-trk'],
      seen_failure_modes: []
    };
    const tg = {
      keep: tag + ' terminal keep safeguard',
      lose: tag + ' terminal conflict loser safeguard',
      retire: tag + ' terminal retire safeguard',
      wA: tag + ' terminal workflow A',
      wB: tag + ' terminal workflow B',
      newSaf: tag + ' terminal new safeguard',
      newWf: tag + ' terminal new workflow',
      newDa: tag + ' terminal new dataset anchor',
      newCs: tag + ' terminal new code snippet'
    };
    svc.setMemories([
      { id: tag + '-tKeep', memory_type: 'safeguard', routing_category: tag + '-tr1', applicability_scope: 'cohort', risk_tags: [tag + '-trk'], confidence: 0.8, guidance: tg.keep, active: true },
      { id: tag + '-tLose', memory_type: 'safeguard', routing_category: tag + '-tr1', applicability_scope: 'cohort', risk_tags: [tag + '-trk'], confidence: 0.3, guidance: tg.lose, active: true },
      { id: tag + '-tRetire', memory_type: 'safeguard', routing_category: tag + '-tr2', applicability_scope: 'cohort', risk_tags: [tag + '-trk'], confidence: 0.9, guidance: tg.retire, active: true },
      { id: tag + '-wA', memory_type: 'workflow', routing_category: tag + '-tw1', applicability_scope: 'full', task_family: tag + '-ttf', confidence: 0.4, guidance: tg.wA, active: true },
      { id: tag + '-wB', memory_type: 'workflow', routing_category: tag + '-tw2', applicability_scope: 'full', task_family: tag + '-ttf', confidence: 0.6, guidance: tg.wB, active: true }
    ]);
    svc.setTaskProfile(ctTerm);
    const beforeTerminal = sectionText(await ctx.systemPrompt.assemble({}));
    assert.ok(beforeTerminal.includes(tg.keep), 'higher-confidence conflict winner must be admitted before terminal update');
    assert.ok(beforeTerminal.includes(tg.retire), 'retire-target must be admitted before terminal update');
    assert.ok(beforeTerminal.includes(tg.wA) && beforeTerminal.includes(tg.wB), 'both eligible workflows must be admitted before terminal update');
    assert.equal(beforeTerminal.includes(tg.lose), false, 'lower-confidence conflict loser must not be admitted before terminal update');
    assert.ok(beforeTerminal.indexOf(tg.wB) < beforeTerminal.indexOf(tg.wA), 'lower-confidence workflow must rank after higher-confidence workflow before update');

    svc.applyTerminalUpdate({
      Dt: [tag + '-tRetire'],
      Ut: [
        { id: tag + '-wA', action: 'strengthen', confidence: 0.95 },
        { id: tag + '-tKeep', action: 'weaken', confidence: 0.7 }
      ],
      outcome: 'success',
      Enew: [
        { id: tag + '-newSaf', memory_type: 'safeguard', routing_category: tag + '-ts2', applicability_scope: 'cohort', risk_tags: [tag + '-trk'], confidence: 0.5, guidance: tg.newSaf, active: true },
        { id: tag + '-newWf', memory_type: 'workflow', routing_category: tag + '-tw3', applicability_scope: 'full', task_family: tag + '-ttf', confidence: 0.7, guidance: tg.newWf, active: true },
        { id: tag + '-newDa', memory_type: 'dataset_anchor', routing_category: tag + '-td3', applicability_scope: 'full', dataset_signature: tag + '-tDS', confidence: 0.7, guidance: tg.newDa, active: true },
        { id: tag + '-newCs', memory_type: 'code_snippet', routing_category: tag + '-tc3', applicability_scope: 'full', schema_tags: [tag + '-tsch'], confidence: 0.6, guidance: tg.newCs, active: true }
      ]
    });
    const afterList = svc.getMemories();
    const afterById = new Map(afterList.map((m) => [m.id, m]));
    assert.equal(afterById.has(tag + '-tRetire'), false, 'Dt item must be removed from the memory store');
    assert.ok(afterById.has(tag + '-tLose'), 'losing one conflict must not delete a memory item');
    assert.equal(afterById.get(tag + '-tLose').confidence, 0.3, 'winner-only conflict loss must not change loser confidence');
    assert.equal(afterById.get(tag + '-wA').confidence, 0.95, 'Ut strengthen must update survivor confidence');
    assert.equal(afterById.get(tag + '-tKeep').confidence, 0.7, 'Ut weaken must update survivor confidence');
    assert.ok(afterById.has(tag + '-wB'), 'unselected survivor must remain in store');
    for (const id of [tag + '-newSaf', tag + '-newWf', tag + '-newDa', tag + '-newCs']) {
      assert.ok(afterById.has(id), 'success outcome must append all four memory types: ' + id);
    }
    assert.equal(afterList.length, 8, 'terminal state must contain 4 surviving old items and 4 appended items');

    const afterTerminal = sectionText(await ctx.systemPrompt.assemble({}));
    for (const guide of [tg.keep, tg.newSaf, tg.wA, tg.newWf, tg.newDa, tg.newCs]) {
      assert.ok(afterTerminal.includes(guide), 'post-terminal eligible memory must be admissible: ' + guide);
    }
    assert.equal(afterTerminal.includes(tg.retire), false, 'retired memory must disappear from later planning context');
    assert.equal(afterTerminal.includes(tg.lose), false, 'configured conflict loser remains excluded by conflict resolution');
    assert.equal(afterTerminal.includes(tg.wB), false, 'workflow budget Ktype=2 should exclude the third workflow after strengthening wA');
    const posWA = afterTerminal.indexOf(tg.wA);
    const posNewWf = afterTerminal.indexOf(tg.newWf);
    assert.ok(posWA >= 0 && posNewWf > posWA, 'strengthened workflow must outrank newly appended workflow and exclusion reflects Ut effect');

    svc.setMemories([]);
    svc.applyTerminalUpdate({
      Dt: [],
      Ut: [],
      outcome: 'failed',
      Enew: [
        { id: tag + '-fSaf', memory_type: 'safeguard', routing_category: tag + '-fsr', applicability_scope: 'cohort', risk_tags: [tag + '-frk'], confidence: 0.5, guidance: tag + ' failed safeguard', active: true },
        { id: tag + '-fWf', memory_type: 'workflow', routing_category: tag + '-fwr', applicability_scope: 'full', task_family: tag + '-ftf', confidence: 0.5, guidance: tag + ' failed workflow', active: true },
        { id: tag + '-fDa', memory_type: 'dataset_anchor', routing_category: tag + '-fdr', applicability_scope: 'full', dataset_signature: tag + '-fDS', confidence: 0.5, guidance: tag + ' failed anchor', active: true },
        { id: tag + '-fCs', memory_type: 'code_snippet', routing_category: tag + '-fcr', applicability_scope: 'full', schema_tags: [tag + '-fsch'], confidence: 0.5, guidance: tag + ' failed code', active: true }
      ]
    });
    const failedList = svc.getMemories();
    assert.equal(failedList.length, 1, 'failed outcome allows exactly one safeguard writeback');
    assert.ok(failedList.some((m) => m.id === tag + '-fSaf'), 'failed outcome must allow safeguard writeback');
    for (const id of [tag + '-fWf', tag + '-fDa', tag + '-fCs']) {
      assert.equal(failedList.some((m) => m.id === id), false, 'failed outcome must block non-safeguard writeback: ' + id);
    }

    svc.setMemories([]);
    svc.applyTerminalUpdate({
      Dt: [],
      Ut: [],
      outcome: 'recovered',
      Enew: [
        { id: tag + '-rSaf', memory_type: 'safeguard', routing_category: tag + '-rsr', applicability_scope: 'cohort', risk_tags: [tag + '-rrk'], confidence: 0.5, guidance: tag + ' recovered safeguard', active: true },
        { id: tag + '-rWf', memory_type: 'workflow', routing_category: tag + '-rwr', applicability_scope: 'full', task_family: tag + '-rtf', confidence: 0.5, guidance: tag + ' recovered workflow', active: true },
        { id: tag + '-rDa', memory_type: 'dataset_anchor', routing_category: tag + '-rdr', applicability_scope: 'full', dataset_signature: tag + '-rDS', confidence: 0.5, guidance: tag + ' recovered anchor', active: true },
        { id: tag + '-rCs', memory_type: 'code_snippet', routing_category: tag + '-rcr', applicability_scope: 'full', schema_tags: [tag + '-rsch'], confidence: 0.5, guidance: tag + ' recovered code', active: true }
      ]
    });
    const recoveredList = svc.getMemories();
    assert.equal(recoveredList.length, 3, 'recovered outcome allows safeguard, workflow and code snippet writeback');
    for (const id of [tag + '-rSaf', tag + '-rWf', tag + '-rCs']) {
      assert.ok(recoveredList.some((m) => m.id === id), 'recovered outcome must allow written item: ' + id);
    }
    assert.equal(recoveredList.some((m) => m.id === tag + '-rDa'), false, 'recovered outcome must block dataset_anchor writeback');
  } finally {
    svc.setMemories([]);
    svc.setTaskProfile(null);
  }
}

export async function integrationCheck(ctx, assert, { role, runTask, runBaselineTask }) {
  if (role !== 'contextMemory') {
    assert.fail('unexpected role: ' + role);
  }
  const svc = ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('hf-context-memory-e0fffd') : undefined;
  assert.ok(svc, 'plugin service hf-context-memory-e0fffd not provided');
  for (const method of ['setMemories', 'setTaskProfile', 'applyTerminalUpdate', 'getMemories']) {
    assert.equal(typeof svc[method], 'function', 'service method missing: ' + method);
  }
  assert.equal(typeof runTask, 'function', 'runTask helper must be provided');
  assert.equal(typeof runBaselineTask, 'function', 'runBaselineTask helper must be provided');

  const tag = 'ig-' + globalThis.crypto.randomUUID();
  const guardId = tag + '-igGuard';
  const oldId = tag + '-igOld';
  const flowId = tag + '-igFlow';
  const guidelineGuard = tag + ' integrated safeguard train-only';
  const guidelineOld = tag + ' integrated old competing safeguard';
  const guidelineFlow = tag + ' integrated workflow temporal';
  const guidelineNew = tag + ' terminal new safeguard';
  const guidelineBlockedWf = tag + ' terminal blocked workflow';
  const probeValue = tag + ' probe observation';
  const prompt = 'Run a short EHR analysis summary for verification.';
  const ct = {
    task_family: tag + '-itf',
    dataset_signature: tag + '-iDS',
    schema_tags: [tag + '-isch'],
    risk_tags: [tag + '-irk'],
    seen_failure_modes: []
  };

  try {
    svc.setMemories([
      { id: guardId, memory_type: 'safeguard', routing_category: tag + '-igr', applicability_scope: 'cohort', risk_tags: [tag + '-irk'], confidence: 0.95, guidance: guidelineGuard, active: true },
      { id: oldId, memory_type: 'safeguard', routing_category: tag + '-igr', applicability_scope: 'cohort', risk_tags: [tag + '-irk'], confidence: 0.3, guidance: guidelineOld, active: true },
      { id: flowId, memory_type: 'workflow', routing_category: tag + '-igw', applicability_scope: 'full', task_family: tag + '-itf', confidence: 0.8, guidance: guidelineFlow, active: true }
    ]);
    svc.setTaskProfile(ct);

    const makeResponses = () => [
      { tool: '__med_probe__', arguments: { value: probeValue, fail: false } },
      'Analysis completed.'
    ];

    const active = await runTask({ prompt, responses: makeResponses() });
    assertCompletedTurn(active, assert, 'active');
    assertProbeExecuted(active, probeValue, assert, 'active');
    const activeText = JSON.stringify(active.requests.map((r) => r.messages || []));
    assert.ok(activeText.includes(guidelineGuard), 'enabled plugin must inject eligible safeguard into real model request');
    assert.ok(activeText.includes(guidelineFlow), 'enabled plugin must inject eligible workflow into real model request');
    assert.equal(activeText.includes(guidelineOld), false, 'enabled plugin must exclude lower-scoring conflict loser from model request');

    const baseline = await runBaselineTask({ prompt, responses: makeResponses() });
    assertCompletedTurn(baseline, assert, 'baseline');
    assertProbeExecuted(baseline, probeValue, assert, 'baseline');
    const baselineText = JSON.stringify(baseline.requests.map((r) => r.messages || []));
    assert.equal(baselineText.includes(guidelineGuard), false, 'disabled plugin must not inject safeguard into model request');
    assert.equal(baselineText.includes(guidelineOld), false, 'disabled plugin must not inject old safeguard into model request');
    assert.equal(baselineText.includes(guidelineFlow), false, 'disabled plugin must not inject workflow into model request');

    svc.applyTerminalUpdate({
      Dt: [guardId],
      Ut: [],
      outcome: 'failed',
      Enew: [
        { id: tag + '-newGuard', memory_type: 'safeguard', routing_category: tag + '-ngr', applicability_scope: 'cohort', risk_tags: [tag + '-irk'], confidence: 0.6, guidance: guidelineNew, active: true },
        { id: tag + '-newWf', memory_type: 'workflow', routing_category: tag + '-nwf', applicability_scope: 'full', task_family: tag + '-itf', confidence: 0.6, guidance: guidelineBlockedWf, active: true }
      ]
    });
    const afterList = svc.getMemories();
    const afterById = new Map(afterList.map((m) => [m.id, m]));
    assert.equal(afterById.has(guardId), false, 'retired safeguard must be removed from memory store after terminal update');
    assert.ok(afterById.has(oldId), 'conflict loser must survive terminal update when not in Dt');
    assert.equal(afterById.get(oldId).confidence, 0.3, 'conflict loser confidence must not change without Ut');
    assert.ok(afterById.has(flowId), 'existing workflow must survive terminal update');
    assert.ok(afterById.has(tag + '-newGuard'), 'failed outcome must append new safeguard');
    assert.equal(afterById.has(tag + '-newWf'), false, 'failed outcome must not append new workflow');
    assert.equal(afterList.length, 3, 'memory store must contain old survivor safeguard, workflow, and new safeguard');

    const afterText = sectionText(await ctx.systemPrompt.assemble({}));
    assert.ok(afterText.includes(guidelineNew), 'newly appended safeguard must appear in subsequent planning context');
    assert.ok(afterText.includes(guidelineOld), 'surviving conflict loser becomes admissible after the winner is retired');
    assert.ok(afterText.includes(guidelineFlow), 'existing workflow remains admissible after terminal update');
    assert.equal(afterText.includes(guidelineGuard), false, 'retired safeguard must not appear in subsequent planning context');
    assert.equal(afterText.includes(guidelineBlockedWf), false, 'blocked workflow writeback must not appear in planning context');
  } finally {
    svc.setMemories([]);
    svc.setTaskProfile(null);
  }
}
