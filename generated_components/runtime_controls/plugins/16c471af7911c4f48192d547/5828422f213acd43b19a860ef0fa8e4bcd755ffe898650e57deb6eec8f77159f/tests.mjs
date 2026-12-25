// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  EDIT_TOOL,
  READ_TOOL,
  parseToolArguments,
  evaluateEditGate,
  applyReportEdit
} from './index.mjs';

function makeInput(overrides = {}) {
  return Object.assign({
    reportId: 'unit-report',
    aiGeneratedReport: '原报告',
    topKData: '合成top-k数据',
    hasDiscrepancyEvidence: true,
    confidence: 0.9,
    modifiedReport: '修订报告'
  }, overrides);
}

test('plugin-exports', () => {
  assert.equal(name, 'report-edit-dual-condition-gate');
  assert.equal(inject.includes('tools'), true);
  assert.equal(typeof apply, 'function');
  assert.equal(EDIT_TOOL, 'medReportGateApplyEdit');
  assert.equal(READ_TOOL, 'medReportGateReadReport');
});

test('positive', () => {
  const input = makeInput({ reportId: 'positive-allow' });
  const decision = evaluateEditGate(input);
  assert.equal(decision.allowed, true, decision.reason);
  const initial = { report: input.aiGeneratedReport, topKData: input.topKData, revision: 0 };
  const applied = applyReportEdit(initial, input);
  assert.equal(applied.state.report, '修订报告');
  assert.equal(applied.event.type, 'medReportGate:report-edit-applied');
  assert.equal(applied.event.from, '原报告');
  assert.equal(applied.event.to, '修订报告');

  const blockedInput = makeInput({ reportId: 'positive-block', confidence: 0.899 });
  const blockedDecision = evaluateEditGate(blockedInput);
  assert.equal(blockedDecision.allowed, false);
  assert.ok(blockedDecision.reason.includes('medReportGate'));
});

test('negative', () => {
  const input = makeInput({ reportId: 'negative-unmet', confidence: 0.89 });
  const initial = { report: '原报告', topKData: '合成top-k数据', revision: 0 };
  const decision = evaluateEditGate(input);
  assert.equal(decision.allowed, false);
  const enabledReport = decision.allowed ? applyReportEdit(initial, input).state.report : initial.report;
  assert.equal(enabledReport, '原报告');
  const disabledReport = applyReportEdit(initial, input).state.report;
  assert.equal(disabledReport, '修订报告');
  assert.ok(enabledReport !== disabledReport);
});

test('confidence-boundary', () => {
  assert.equal(evaluateEditGate(makeInput({ confidence: 0.9 })).allowed, true);
  assert.equal(evaluateEditGate(makeInput({ confidence: 0.8999 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: 1 })).allowed, true);
  assert.equal(evaluateEditGate(makeInput({ confidence: 0 })).allowed, false);
});

test('missing-or-invalid-states-denied', () => {
  assert.equal(evaluateEditGate(makeInput({ hasDiscrepancyEvidence: false, confidence: 0.99 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ hasDiscrepancyEvidence: 'true', confidence: 0.95 })).allowed, false);
  assert.equal(evaluateEditGate({ confidence: 0.95 }).allowed, false);
  assert.equal(evaluateEditGate({ hasDiscrepancyEvidence: true }).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: 90 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: -0.1 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: 1.1 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: 0 / 0 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: 1 / 0 })).allowed, false);
  assert.equal(evaluateEditGate(makeInput({ confidence: '0.95' })).allowed, false);
  assert.equal(evaluateEditGate(null).allowed, false);
});

test('tool-arguments-parsing', () => {
  const value = { hasDiscrepancyEvidence: true, confidence: 0.9 };
  const fromObject = parseToolArguments(value);
  assert.equal(fromObject.confidence, 0.9);
  const fromString = parseToolArguments(JSON.stringify(value));
  assert.equal(fromString.hasDiscrepancyEvidence, true);
  assert.equal(parseToolArguments('{bad'), null);
  assert.equal(parseToolArguments('[]'), null);
  assert.equal(parseToolArguments(null), null);
});

test('apply-report-edit-behavior', () => {
  const initial = { report: '原报告', topKData: '旧top-k', revision: 2 };
  const input = makeInput({ reportId: 'transition-test', topKData: '新top-k', modifiedReport: '新报告' });
  const result = applyReportEdit(initial, input);
  assert.equal(initial.report, '原报告');
  assert.equal(initial.revision, 2);
  assert.equal(result.state.report, '新报告');
  assert.equal(result.state.topKData, '新top-k');
  assert.equal(result.state.revision, 3);
  assert.equal(result.event.from, '原报告');
  assert.equal(result.event.to, '新报告');
});

export async function runtimeCheck(ctx, assert) {
  const runTool = async (toolName, input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    return hit.result;
  };

  const reportId = 'rt-' + globalThis.crypto.randomUUID();
  const allowedEdit = await runTool(EDIT_TOOL, {
    reportId,
    aiGeneratedReport: '合成报告-A',
    topKData: '合成top-k-A',
    hasDiscrepancyEvidence: true,
    confidence: 0.9,
    modifiedReport: '合成修订-A1'
  });
  assert.equal(allowedEdit.isError, false, allowedEdit.error?.message);
  assert.equal(allowedEdit.value.allowed, true);
  assert.equal(allowedEdit.value.report, '合成修订-A1');
  assert.equal(allowedEdit.value.event.from, '合成报告-A');
  assert.equal(allowedEdit.value.event.to, '合成修订-A1');

  const readAfterAllow = await runTool(READ_TOOL, { reportId });
  assert.equal(readAfterAllow.isError, false, readAfterAllow.error?.message);
  assert.equal(readAfterAllow.value.found, true);
  assert.equal(readAfterAllow.value.report, '合成修订-A1');
  assert.equal(readAfterAllow.value.revision, 1);

  const blockedLow = await runTool(EDIT_TOOL, {
    reportId,
    aiGeneratedReport: '合成报告-A',
    topKData: '合成top-k-A',
    hasDiscrepancyEvidence: true,
    confidence: 0.899,
    modifiedReport: '不应应用-低置信'
  });
  const wasBlocked1 = blockedLow.isError === true || blockedLow.value?.allowed === false;
  assert.equal(wasBlocked1, true, '低置信度应被拦截');
  const reason1 = String(blockedLow.error?.message ?? blockedLow.error ?? blockedLow.value?.reason ?? '');
  assert.ok(reason1.includes('medReportGate'), '拦截原因应包含门控前缀: ' + reason1);

  const readAfterBlock1 = await runTool(READ_TOOL, { reportId });
  assert.equal(readAfterBlock1.isError, false, readAfterBlock1.error?.message);
  assert.equal(readAfterBlock1.value.report, '合成修订-A1');
  assert.equal(readAfterBlock1.value.revision, 1);

  const reportId2 = 'rt-' + globalThis.crypto.randomUUID();
  const blockedNoEvidence = await runTool(EDIT_TOOL, {
    reportId: reportId2,
    aiGeneratedReport: '合成报告-B',
    topKData: '合成top-k-B',
    hasDiscrepancyEvidence: false,
    confidence: 0.99,
    modifiedReport: '不应应用-无差异证据'
  });
  const wasBlocked2 = blockedNoEvidence.isError === true || blockedNoEvidence.value?.allowed === false;
  assert.equal(wasBlocked2, true, '无差异证据应被拦截');
  const reason2 = String(blockedNoEvidence.error?.message ?? blockedNoEvidence.error ?? blockedNoEvidence.value?.reason ?? '');
  assert.ok(reason2.includes('medReportGate'), '拦截原因应包含门控前缀: ' + reason2);

  const readAfterBlock2 = await runTool(READ_TOOL, { reportId: reportId2 });
  assert.equal(readAfterBlock2.isError, false, readAfterBlock2.error?.message);
  assert.equal(readAfterBlock2.value.found, false);
}
