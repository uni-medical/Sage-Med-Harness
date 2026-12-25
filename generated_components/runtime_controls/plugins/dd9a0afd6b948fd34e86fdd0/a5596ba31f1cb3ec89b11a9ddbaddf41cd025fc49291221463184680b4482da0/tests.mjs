// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  createAccessStore,
  buildRoleView,
  normalizeRole,
  normalizeStringList,
  normalizeSessionId,
  resolveSessionId
} from './index.mjs';

const G = 'rubric-generator';
const E = 'evaluated-model';

test('positive', () => {
  const store = createAccessStore({ referenceAccessEnabled: true });
  const genId = 'synthetic-generator-session';
  const evalId = 'synthetic-evaluated-session';
  const gen = store.bind({
    sessionId: genId,
    role: G,
    caseSummary: 'SYN-SUMMARY-A1',
    referenceDecision: 'SYN-REFERENCE-A1',
    searchTools: ['SYN-web-search', 'SYN-PubMed-search']
  });
  assert.equal(gen.ok, true);
  const ev = store.bind({
    sessionId: evalId,
    role: E,
    caseSummary: 'SYN-SUMMARY-A1',
    pipelineResources: ['SYN-pipeline-resource-A1']
  });
  assert.equal(ev.ok, true);
  const genView = store.render(genId);
  const evalView = store.render(evalId);
  assert.ok(genView.includes('SYN-SUMMARY-A1'));
  assert.ok(genView.includes('SYN-REFERENCE-A1'));
  assert.ok(genView.includes('SYN-web-search'));
  assert.ok(genView.includes('SYN-PubMed-search'));
  assert.ok(genView.includes('[airg-access-split:rubric-generator]'));
  assert.ok(evalView.includes('SYN-SUMMARY-A1'));
  assert.ok(evalView.includes('SYN-pipeline-resource-A1'));
  assert.equal(evalView.includes('SYN-REFERENCE-A1'), false);
  assert.equal(evalView.includes('SYN-web-search'), false);
  assert.equal(evalView.includes('SYN-PubMed-search'), false);
  assert.equal(evalView.includes('[rubric 生成要求]'), false);
  assert.equal(evalView.includes('仅 rubric 生成器'), false);
});

test('negative', () => {
  const store = createAccessStore({ referenceAccessEnabled: false });
  const genId = 'synthetic-generator-session-b';
  const evalId = 'synthetic-evaluated-session-b';
  const gen = store.bind({
    sessionId: genId,
    role: G,
    caseSummary: 'SYN-SUMMARY-B1',
    referenceDecision: 'SYN-REFERENCE-B1',
    searchTools: ['SYN-web-search-B', 'SYN-PubMed-search-B']
  });
  assert.equal(gen.ok, true);
  const ev = store.bind({
    sessionId: evalId,
    role: E,
    caseSummary: 'SYN-SUMMARY-B1',
    pipelineResources: ['SYN-pipeline-resource-B1']
  });
  assert.equal(ev.ok, true);
  const genView = store.render(genId);
  const evalView = store.render(evalId);
  assert.ok(genView.includes('SYN-SUMMARY-B1'));
  assert.equal(genView.includes('SYN-REFERENCE-B1'), false);
  assert.equal(genView.includes('SYN-web-search-B'), false);
  assert.equal(genView.includes('SYN-PubMed-search-B'), false);
  assert.equal(genView.includes('[检索依据要求]'), false);
  assert.equal(genView.includes('web 检索'), false);
  assert.equal(genView.includes('PubMed'), false);
  assert.ok(evalView.includes('SYN-SUMMARY-B1'));
  assert.ok(evalView.includes('SYN-pipeline-resource-B1'));
  assert.equal(evalView.includes('SYN-REFERENCE-B1'), false);
  assert.equal(evalView.includes('SYN-web-search-B'), false);
});

test('reference access switch toggles only generator view', () => {
  const store = createAccessStore({ referenceAccessEnabled: true });
  const genId = 'synthetic-generator-session-c';
  const evalId = 'synthetic-evaluated-session-c';
  store.bind({ sessionId: genId, role: G, caseSummary: 'SYN-SUMMARY-C1', referenceDecision: 'SYN-REFERENCE-C1', searchTools: ['SYN-tool-C1'] });
  store.bind({ sessionId: evalId, role: E, caseSummary: 'SYN-SUMMARY-C1', pipelineResources: ['SYN-resource-C1'] });
  const genOn = store.render(genId);
  const evalBefore = store.render(evalId);
  const off = store.setReferenceAccess(false);
  assert.equal(off.ok, true);
  assert.equal(off.previousReferenceAccessEnabled, true);
  const genOff = store.render(genId);
  const evalAfter = store.render(evalId);
  assert.ok(genOn.includes('SYN-REFERENCE-C1'));
  assert.equal(genOff.includes('SYN-REFERENCE-C1'), false);
  assert.ok(genOff.includes('SYN-SUMMARY-C1'));
  assert.equal(evalBefore, evalAfter);
  const on = store.setReferenceAccess(true);
  assert.equal(on.ok, true);
  assert.equal(on.previousReferenceAccessEnabled, false);
  assert.equal(store.render(genId), genOn);
});

test('role conflict and unbound sessions do not render', () => {
  const store = createAccessStore();
  assert.equal(store.render('missing'), '');
  const first = store.bind({ sessionId: 's', role: G, caseSummary: 'SUM', referenceDecision: 'REF' });
  assert.equal(first.ok, true);
  const conflict = store.bind({ sessionId: 's', role: E, caseSummary: 'SUM' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'role-conflict');
  assert.equal(store.render('s').includes('REF'), true);
  const released = store.releaseSession('s');
  assert.equal(released.ok, true);
  assert.equal(released.released, true);
  assert.equal(store.render('s'), '');
});

test('evaluated session strips reference fields', () => {
  const store = createAccessStore({ referenceAccessEnabled: true });
  const bound = store.bind({
    sessionId: 'eval-strip',
    role: E,
    caseSummary: 'SYN-SUMMARY-D1',
    referenceDecision: 'SYN-MUST-NOT-LEAK',
    searchTools: ['SYN-tool'],
    pipelineResources: ['SYN-resource-D1']
  });
  assert.equal(bound.ok, true);
  const view = store.render('eval-strip');
  assert.ok(view.includes('SYN-SUMMARY-D1'));
  assert.ok(view.includes('SYN-resource-D1'));
  assert.equal(view.includes('SYN-MUST-NOT-LEAK'), false);
  assert.equal(view.includes('SYN-tool'), false);
});

test('pure normalizers and session resolution', () => {
  assert.equal(name, 'airg-asymmetric-access-split');
  assert.deepEqual(inject, ['systemPrompt', 'tools']);
  assert.equal(normalizeRole(G), G);
  assert.equal(normalizeRole(E), E);
  assert.equal(normalizeRole('other'), null);
  assert.equal(normalizeSessionId('  abc  '), 'abc');
  assert.equal(normalizeSessionId('   '), null);
  assert.deepEqual(normalizeStringList([' a ', '', 'b']), ['a', 'b']);
  assert.equal(normalizeStringList(['a', 2]), null);
  assert.equal(normalizeStringList('a'), null);
  assert.equal(resolveSessionId({ sessionId: 's1' }), 's1');
  assert.equal(resolveSessionId({ session: { id: 's2' } }), 's2');
  assert.equal(resolveSessionId({ agent: { session: { id: 's3' } } }), 's3');
  assert.equal(resolveSessionId({}), null);
});

test('buildRoleView enforces switch boundary', () => {
  const generator = { role: G, caseSummary: 'SUM-E1', referenceDecision: 'REF-E1', searchTools: ['web'] };
  const withRef = buildRoleView(generator, true);
  const withoutRef = buildRoleView(generator, false);
  assert.ok(withRef.includes('REF-E1'));
  assert.equal(withoutRef.includes('REF-E1'), false);
  assert.ok(withoutRef.includes('SUM-E1'));
  assert.equal(withoutRef.includes('web'), false);
  const evaluated = buildRoleView({ role: E, caseSummary: 'SUM-E1', referenceDecision: 'REF-E1' }, true);
  assert.equal(evaluated.includes('REF-E1'), false);
});

test('missing or invalid binding fields are rejected', () => {
  const store = createAccessStore();
  assert.equal(store.bind({ role: G, caseSummary: 'X' }).code, 'missing-session-id');
  assert.equal(store.bind({ sessionId: 's', role: G }).code, 'missing-case-summary');
  assert.equal(store.bind({ sessionId: 's', role: 'bad', caseSummary: 'X' }).code, 'invalid-role');
  assert.equal(store.setReferenceAccess('true').code, 'invalid-reference-switch');
  assert.equal(store.releaseSession('').code, 'missing-session-id');
  let threw = false;
  try {
    createAccessStore({ referenceAccessEnabled: 'yes' });
  } catch (error) {
    threw = error instanceof TypeError;
  }
  assert.equal(threw, true);
});

function appendStrings(value, out) {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) appendStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) appendStrings(value[key], out);
  }
}

function promptTextOf(assembled) {
  const out = [];
  appendStrings(assembled?.sections, out);
  appendStrings(assembled?.contexts, out);
  return out.join('\n');
}

async function assembleViewText(ctx, sessionId) {
  const attempts = [
    { sessionId },
    { session: { id: sessionId } },
    { agent: { session: { id: sessionId } } },
    { sessionId, session: { id: sessionId } }
  ];
  let lastError = null;
  let lastText = '';
  for (const options of attempts) {
    try {
      const assembled = await ctx.systemPrompt.assemble(options);
      const text = promptTextOf(assembled);
      lastText = text;
      if (text.includes('[airg-access-split:')) return text;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  return lastText;
}

async function callControl(ctx, assert, callId, args) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: 'airg-access-split-control',
      arguments: JSON.stringify(args)
    }],
    signal: new AbortController().signal
  });
  const hit = batch?.results?.find((item) => item.callId === callId);
  assert.ok(hit, 'control tool did not return callId ' + callId);
  const result = hit.result;
  assert.equal(result.isError, false, result.error?.message);
  return result.value;
}

export async function runtimeCheck(ctx, assert) {
  const runId = globalThis.crypto.randomUUID();
  const generatorSession = 'airg-access-gen-' + runId;
  const evaluatedSession = 'airg-access-eval-' + runId;
  const summary = 'SYN-SUMMARY-' + runId;
  const reference = 'SYN-REFERENCE-' + runId;
  const pipelineResource = 'SYN-PIPELINE-' + runId;
  const webTool = 'SYN-WEB-SEARCH-' + runId;
  const pubmedTool = 'SYN-PUBMED-SEARCH-' + runId;
  const switchOn = await callControl(ctx, assert, 'switch-on-' + runId, {
    action: 'set-reference-access',
    active: true
  });
  assert.equal(switchOn.ok, true);
  assert.equal(switchOn.referenceAccessEnabled, true);
  const previous = switchOn.previousReferenceAccessEnabled;
  try {
    const genBind = await callControl(ctx, assert, 'bind-gen-' + runId, {
      action: 'bind',
      sessionId: generatorSession,
      role: 'rubric-generator',
      caseSummary: summary,
      referenceDecision: reference,
      searchTools: [webTool, pubmedTool]
    });
    assert.equal(genBind.ok, true);
    const evalBind = await callControl(ctx, assert, 'bind-eval-' + runId, {
      action: 'bind',
      sessionId: evaluatedSession,
      role: 'evaluated-model',
      caseSummary: summary,
      pipelineResources: [pipelineResource],
      referenceDecision: 'SYN-EVAL-MUST-NOT-LEAK-' + runId,
      searchTools: ['SYN-NOT-ALLOWED-TOOL-' + runId]
    });
    assert.equal(evalBind.ok, true);
    const genOnText = await assembleViewText(ctx, generatorSession);
    assert.ok(genOnText.includes(summary), 'generator must see case summary');
    assert.ok(genOnText.includes(reference), 'generator must see synthetic reference decision when switch is on');
    assert.ok(genOnText.includes(webTool) && genOnText.includes(pubmedTool), 'generator must see declared web/PubMed search tools');
    assert.ok(genOnText.includes('[检索依据要求]'), 'generator must see search grounding requirement');
    const evalText = await assembleViewText(ctx, evaluatedSession);
    assert.ok(evalText.includes(summary), 'evaluated model must see case summary');
    assert.ok(evalText.includes(pipelineResource), 'evaluated model must see its pipeline resource');
    assert.equal(evalText.includes(reference), false, 'evaluated model must not see reference decision');
    assert.equal(evalText.includes(webTool), false, 'evaluated model must not see generator search tools');
    assert.equal(evalText.includes(pubmedTool), false, 'evaluated model must not see PubMed search tools');
    assert.equal(evalText.includes('SYN-EVAL-MUST-NOT-LEAK-' + runId), false, 'evaluated bind must strip reference information');
    assert.equal(evalText.includes('SYN-NOT-ALLOWED-TOOL-' + runId), false, 'evaluated bind must strip search tool list');
    assert.equal(evalText.includes('[合成参考决策'), false, 'evaluated model must not see reference section');
    assert.equal(evalText.includes('[检索依据要求]'), false, 'evaluated model must not see search requirement');
    assert.equal(evalText.includes('[rubric 生成要求]'), false, 'evaluated model must not see generator instructions');
    const switchOff = await callControl(ctx, assert, 'switch-off-' + runId, {
      action: 'set-reference-access',
      active: false
    });
    assert.equal(switchOff.ok, true);
    assert.equal(switchOff.referenceAccessEnabled, false);
    const genOffText = await assembleViewText(ctx, generatorSession);
    assert.ok(genOffText.includes(summary), 'generator off still sees summary');
    assert.equal(genOffText.includes(reference), false, 'generator off must not see reference decision');
    assert.equal(genOffText.includes(webTool), false, 'generator off must not see web search tool');
    assert.equal(genOffText.includes(pubmedTool), false, 'generator off must not see PubMed search tool');
    assert.equal(genOffText.includes('[检索依据要求]'), false, 'generator off must not see search requirement');
    assert.equal(genOffText === genOnText, false, 'switch must change generator view');
    const evalOffText = await assembleViewText(ctx, evaluatedSession);
    assert.equal(evalOffText, evalText, 'reference switch must not change evaluated model view');
  } finally {
    try {
      await callControl(ctx, assert, 'release-gen-' + runId, {
        action: 'release-session',
        sessionId: generatorSession
      });
    } catch {}
    try {
      await callControl(ctx, assert, 'release-eval-' + runId, {
        action: 'release-session',
        sessionId: evaluatedSession
      });
    } catch {}
    try {
      await callControl(ctx, assert, 'restore-' + runId, {
        action: 'set-reference-access',
        active: previous
      });
    } catch {}
  }
}