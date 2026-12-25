// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeStaticRisks,
  buildDisclosureReport,
  evaluateConfirmation,
  evaluateActivationGate,
  prepareToolName,
  confirmToolName,
  activateToolName
} from './index.mjs';
const samplePatterns = [{ id: 'p-egress', token: 'abstract-egress-token', risk: 'abstract operational risk from supplied pattern' }];
function makeReport(suffix) {
  return buildDisclosureReport({
    featureId: `synthetic-feature-${suffix}`,
    reportId: `report-${suffix}`,
    moduleSource: 'synthetic source containing abstract-egress-token only',
    dataAccessScope: ['abstract-data-scope-a'],
    affectedWorkflows: ['abstract-workflow-a'],
    communicationInterfaces: ['abstract-interface-a'],
    riskPatterns: samplePatterns
  });
}
test('positive', () => {
  const report = makeReport('positive');
  const record = { featureId: report.featureId, report, confirmation: null, activated: false };
  const before = evaluateActivationGate({ gateEnabled: true, feature: record });
  assert.equal(before.allowed, false);
  assert.equal(before.state, 'blocked');
  assert.equal(before.reason, 'no_explicit_confirmation');
  const checked = evaluateConfirmation(record, report.reportId, true);
  assert.equal(checked.confirmed, true);
  record.confirmation = checked.confirmation;
  const after = evaluateActivationGate({ gateEnabled: true, feature: record });
  assert.equal(after.allowed, true);
  assert.equal(after.state, 'allowed');
});
test('negative', () => {
  const report = makeReport('negative');
  const record = { featureId: report.featureId, report, confirmation: null, activated: false };
  const gated = evaluateActivationGate({ gateEnabled: true, feature: record });
  assert.equal(gated.allowed, false);
  assert.equal(gated.state, 'blocked');
  const baseline = evaluateActivationGate({ gateEnabled: false, feature: record });
  assert.equal(baseline.allowed, true);
  assert.equal(baseline.state, 'allowed');
});
test('disclosure report contains required summaries and matched risks', () => {
  const analysis = analyzeStaticRisks('synthetic source with abstract-egress-token and nothing else', [
    { id: 'p-egress', token: 'abstract-egress-token', risk: 'abstract operational risk from supplied pattern' },
    { id: 'p-absent', token: 'abstract-absent-token', risk: 'abstract absent risk' }
  ]);
  assert.equal(analysis.scannedPatternIds.length, 2);
  assert.equal(analysis.scannedPatternIds[0], 'p-egress');
  assert.equal(analysis.potentialRisks.length, 1);
  assert.equal(analysis.potentialRisks[0].patternId, 'p-egress');
  assert.equal(analysis.potentialRisks[0].risk, 'abstract operational risk from supplied pattern');
  const report = makeReport('report-fields');
  assert.equal(report.featureId, 'synthetic-feature-report-fields');
  assert.equal(report.reportId, 'report-report-fields');
  assert.equal(report.dataAccessScope.length, 1);
  assert.equal(report.dataAccessScope[0], 'abstract-data-scope-a');
  assert.equal(report.affectedWorkflows[0], 'abstract-workflow-a');
  assert.equal(report.communicationInterfaces[0], 'abstract-interface-a');
  assert.equal(report.potentialRisks.length, 1);
  assert.equal(report.potentialRisks[0].patternId, 'p-egress');
  assert.equal(report.staticAnalysis.patternCount, 1);
  assert.equal(report.staticAnalysis.matchedPatternCount, 1);
});
test('confirmation must be explicit and tied to the current report', () => {
  const report = makeReport('confirm');
  const record = { featureId: report.featureId, report, confirmation: null, activated: false };
  const missing = evaluateConfirmation(record, report.reportId, false);
  assert.equal(missing.confirmed, false);
  assert.equal(missing.reason, 'explicit_confirmation_required');
  const wrongReport = evaluateConfirmation(record, 'other-report', true);
  assert.equal(wrongReport.confirmed, false);
  assert.equal(wrongReport.reason, 'confirmation_report_mismatch');
  record.confirmation = { reportId: 'other-report', confirmed: true };
  const mismatchedGate = evaluateActivationGate({ gateEnabled: true, feature: record });
  assert.equal(mismatchedGate.allowed, false);
  assert.equal(mismatchedGate.reason, 'confirmation_report_mismatch');
  const noReport = evaluateActivationGate({ gateEnabled: true, feature: { featureId: 'synthetic-feature-no-report', report: null, confirmation: null } });
  assert.equal(noReport.allowed, false);
  assert.equal(noReport.reason, 'no_disclosure_report');
});
test('invalid inputs and missing risk patterns are rejected', () => {
  const base = {
    featureId: 'synthetic-feature-invalid',
    reportId: 'report-invalid',
    moduleSource: 'synthetic source',
    dataAccessScope: ['abstract-data-scope-a'],
    affectedWorkflows: ['abstract-workflow-a'],
    communicationInterfaces: ['abstract-interface-a'],
    riskPatterns: [{ id: 'p-one', token: 'synthetic-token', risk: 'abstract risk' }]
  };
  let rejected = 0;
  try { buildDisclosureReport({ ...base, riskPatterns: [] }); } catch { rejected += 1; }
  try { buildDisclosureReport({ ...base, riskPatterns: [{ id: 'p-one', token: 'a', risk: 'r' }, { id: 'p-one', token: 'b', risk: 'r' }] }); } catch { rejected += 1; }
  try { buildDisclosureReport({ ...base, moduleSource: '' }); } catch { rejected += 1; }
  try { buildDisclosureReport({ ...base, dataAccessScope: 'not-an-array' }); } catch { rejected += 1; }
  try { buildDisclosureReport({ ...base, riskPatterns: [{ id: 'p-one', token: '', risk: 'r' }] }); } catch { rejected += 1; }
  assert.equal(rejected, 5);
});
export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const featureId = `synthetic-feature-${uid}`;
  const riskPatterns = [{ id: 'runtime-pattern', token: 'abstract-runtime-token', risk: 'abstract operational risk from supplied runtime pattern' }];
  const runTool = async (toolName, input) => {
    const callId = `call-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, `missing runtime tool result for ${toolName}`);
    return hit.result;
  };
  const prepared = await runTool(prepareToolName, {
    featureId,
    moduleSource: 'synthetic runtime source containing abstract-runtime-token only',
    dataAccessScope: ['abstract-data-scope-runtime'],
    affectedWorkflows: ['abstract-workflow-runtime'],
    communicationInterfaces: ['abstract-interface-runtime'],
    riskPatterns
  });
  assert.equal(prepared.isError, false, prepared.error?.message);
  const report = prepared.value.report;
  assert.ok(report && report.reportId, 'runtime disclosure report is required');
  assert.equal(report.featureId, featureId);
  assert.equal(report.dataAccessScope[0], 'abstract-data-scope-runtime');
  assert.equal(report.affectedWorkflows[0], 'abstract-workflow-runtime');
  assert.equal(report.communicationInterfaces[0], 'abstract-interface-runtime');
  assert.equal(report.potentialRisks.length, 1);
  assert.equal(report.potentialRisks[0].patternId, 'runtime-pattern');
  const blocked = await runTool(activateToolName, { featureId });
  const blockedAsExpected = blocked && (blocked.isError === true || (blocked.value && blocked.value.activated === false));
  assert.ok(blockedAsExpected, 'activation must be blocked before explicit confirmation');
  const confirmResult = await runTool(confirmToolName, { featureId, reportId: report.reportId, confirmed: true });
  assert.equal(confirmResult.isError, false, confirmResult.error?.message);
  assert.equal(confirmResult.value.confirmed, true);
  assert.equal(confirmResult.value.activationGateState, 'allowed');
  const activated = await runTool(activateToolName, { featureId });
  assert.equal(activated.isError, false, activated.error?.message);
  assert.equal(activated.value.activated, true);
  assert.equal(activated.value.activationGateState, 'allowed');
}