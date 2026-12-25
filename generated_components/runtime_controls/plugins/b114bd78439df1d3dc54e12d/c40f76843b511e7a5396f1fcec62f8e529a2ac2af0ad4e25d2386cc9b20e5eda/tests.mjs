// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { planEvidenceRouting, resolveToolBindings, aggregateVqaOutputs, createControllerState, mergeControllerState } from './index.mjs';

const ALL_VIEWS = ['global', 'mask', 'zoom_in'];
const BINDINGS = { proposal: 'synthetic_proposal', segmentation: 'synthetic_segmentation', vqa: 'synthetic_vqa' };

test('positive', () => {
  const globalPlan = planEvidenceRouting({ routingEnabled: true, selectedView: 'global', availableViews: ALL_VIEWS });
  assert.equal(globalPlan.ok, true, 'global dynamic plan must be accepted');
  assert.deepEqual(globalPlan.steps, [{ stage: 'vqa', clue_type: 'global' }], 'global routing must skip proposal and segmentation');
  const globalBindings = resolveToolBindings(globalPlan, { vqa: 'only_vqa' });
  assert.equal(globalBindings.ok, true, 'global routing must require only the VQA tool');
  assert.deepEqual(globalBindings.required, ['vqa'], 'global routing must not require localization tools');
  const zoomPlan = planEvidenceRouting({ routingEnabled: true, selectedView: 'zoom_in', availableViews: ALL_VIEWS });
  assert.equal(zoomPlan.ok, true, 'zoom_in dynamic plan must be accepted');
  assert.deepEqual(zoomPlan.steps, [{ stage: 'proposal' }, { stage: 'segmentation' }, { stage: 'vqa', clue_type: 'zoom_in' }], 'zoom_in routing must localize and then use only zoom_in VQA');
  const maskPlan = planEvidenceRouting({ routingEnabled: true, selectedView: 'mask', availableViews: ALL_VIEWS });
  assert.equal(maskPlan.ok, true, 'mask dynamic plan must be accepted');
  assert.deepEqual(maskPlan.steps, [{ stage: 'proposal' }, { stage: 'segmentation' }, { stage: 'vqa', clue_type: 'mask' }], 'mask routing must localize and then use only mask VQA');
});

test('negative', () => {
  const staticPlan = planEvidenceRouting({ routingEnabled: false, selectedView: 'global', availableViews: ALL_VIEWS, aggregationRule: 'majority_vote' });
  assert.equal(staticPlan.ok, true, 'static plan must be accepted');
  assert.equal(staticPlan.mode, 'static', 'disabled routing must use the static workflow');
  assert.equal(staticPlan.selectedView, null, 'disabled routing must not select one view');
  assert.deepEqual(staticPlan.steps, [{ stage: 'proposal' }, { stage: 'segmentation' }, { stage: 'vqa', clue_type: 'global' }, { stage: 'vqa', clue_type: 'mask' }, { stage: 'vqa', clue_type: 'zoom_in' }], 'disabled routing must localize, segment and run all three views');
  const staticBindings = resolveToolBindings(staticPlan, BINDINGS);
  assert.equal(staticBindings.ok, true, 'static workflow must require all three bound tools');
  assert.deepEqual(staticBindings.required, ['proposal', 'segmentation', 'vqa'], 'static workflow must require localization, segmentation and VQA');
  const aggregated = aggregateVqaOutputs([{ clue_type: 'global', value: { answer: 'same' } }, { clue_type: 'mask', value: { answer: 'same' } }, { clue_type: 'zoom_in', value: { answer: 'other' } }]);
  assert.equal(aggregated.ok, true, 'majority vote must aggregate matching answers');
  assert.equal(aggregated.answer, 'same', 'majority vote must pick the majority answer');
});

test('strict_missing_inputs_stop', () => {
  const noSwitch = planEvidenceRouting({ availableViews: ALL_VIEWS });
  assert.equal(noSwitch.ok, false, 'missing routing switch must stop');
  assert.equal(noSwitch.code, 'missing_routing_switch', 'missing switch code');
  const noSelection = planEvidenceRouting({ routingEnabled: true, availableViews: ALL_VIEWS });
  assert.equal(noSelection.ok, false, 'missing selected view must stop dynamic routing');
  assert.equal(noSelection.code, 'missing_selected_view', 'missing selection code');
  const noRule = planEvidenceRouting({ routingEnabled: false, availableViews: ALL_VIEWS });
  assert.equal(noRule.ok, false, 'missing aggregation rule must stop static routing');
  assert.equal(noRule.code, 'missing_aggregation_rule', 'missing rule code');
  const subset = planEvidenceRouting({ routingEnabled: false, availableViews: ['global', 'mask'], aggregationRule: 'majority_vote' });
  assert.equal(subset.ok, false, 'static routing needs all three views');
  assert.equal(subset.code, 'static_views_unavailable', 'static view availability code');
  assert.deepEqual(subset.missing, ['zoom_in'], 'static missing view must be reported');
  const tie = aggregateVqaOutputs([{ value: { answer: 'a' } }, { value: { answer: 'b' } }, { value: { answer: 'c' } }]);
  assert.equal(tie.ok, false, 'tie must not be resolved by an invented rule');
  assert.equal(tie.code, 'aggregation_tie', 'tie code');
  const zoomPlan = planEvidenceRouting({ routingEnabled: true, selectedView: 'zoom_in', availableViews: ALL_VIEWS });
  const partial = resolveToolBindings(zoomPlan, { vqa: 'v' });
  assert.equal(partial.ok, false, 'missing localization bindings must stop');
  assert.deepEqual(partial.missing, ['tools.proposal', 'tools.segmentation'], 'missing localization binding names');
  const globalPlan = planEvidenceRouting({ routingEnabled: true, selectedView: 'global', availableViews: ALL_VIEWS });
  const noVqa = resolveToolBindings(globalPlan, {});
  assert.equal(noVqa.ok, false, 'missing VQA binding must stop');
  assert.deepEqual(noVqa.missing, ['tools.vqa'], 'missing VQA binding name');
});

test('session_state_keeps_switch', () => {
  const empty = createControllerState();
  assert.equal(empty.routingEnabled, undefined, 'new session has no default switch');
  const enabledState = mergeControllerState(empty, { routingEnabled: true, question: 'q1', availableViews: ALL_VIEWS });
  assert.equal(enabledState.routingEnabled, true, 'explicit enabled switch is stored');
  assert.equal(enabledState.lastQuestion, 'q1', 'question context is stored');
  assert.deepEqual(enabledState.lastAvailableViews, ALL_VIEWS, 'available views are stored');
  const disabledState = mergeControllerState(enabledState, { routingEnabled: false, question: 'q2' });
  assert.equal(disabledState.routingEnabled, false, 'explicit disabled switch overrides previous true');
  const retained = mergeControllerState(disabledState, { question: 'q3' });
  assert.equal(retained.routingEnabled, false, 'previous false switch is retained when omitted');
  assert.equal(empty.routingEnabled, undefined, 'previous state is not mutated');
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '');
  const proposalName = 'care-test-proposal-' + suffix;
  const segmentationName = 'care-test-segmentation-' + suffix;
  const vqaName = 'care-test-vqa-' + suffix;
  const calls = [];
  const registerSyntheticTool = (toolName, handler) => {
    ctx.tools.register({
      name: toolName,
      description: 'Synthetic host tool used only by runtimeCheck for CARE evidence routing verification.',
      parameters: { type: 'object', properties: {}, required: [] },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (toolArgs) => {
        calls.push({ tool: toolName, args: toolArgs });
        return handler(toolArgs);
      }
    });
  };
  registerSyntheticTool(proposalName, () => ({ rois: [{ name: 'synthetic-roi', score: 90 }] }));
  registerSyntheticTool(segmentationName, () => ({ masks: ['synthetic-mask'] }));
  registerSyntheticTool(vqaName, (toolArgs) => ({ answer: toolArgs.clue_type === 'zoom_in' ? 'B' : 'A' }));
  const routeToolName = 'care_evidence_route';
  const callRoute = async (input) => {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name: routeToolName, arguments: JSON.stringify(input) }], signal: new AbortController().signal });
    const hit = batch.results.find(item => item.callId === callId);
    assert.ok(hit, 'care_evidence_route result was not returned');
    const result = hit.result;
    assert.equal(result.isError, false, result.error && result.error.message);
    return result.value;
  };
  calls.length = 0;
  const dynamicGlobal = await callRoute({ question: 'synthetic global modality context', image_url: 'synthetic://image-global', availableViews: ALL_VIEWS, routingEnabled: true, selectedView: 'global', tools: { proposal: proposalName, segmentation: segmentationName, vqa: vqaName } });
  assert.equal(dynamicGlobal.ok, true);
  assert.deepEqual(dynamicGlobal.toolSequence.map(item => item.stage), ['vqa']);
  assert.deepEqual(dynamicGlobal.toolSequence.map(item => item.clue_type), ['global']);
  assert.equal(dynamicGlobal.answer, 'A', 'dynamic global answer must come from sole VQA call');
  assert.equal(calls.length, 1, 'global routing must make exactly one host tool call');
  assert.equal(calls[0].tool, vqaName, 'global routing must call only VQA');
  assert.equal(calls[0].args.clue_type, 'global', 'global clue_type must reach VQA');
  assert.equal('rois' in calls[0].args, false, 'global VQA must not receive localization result');
  assert.equal('segmentation' in calls[0].args, false, 'global VQA must not receive segmentation result');
  calls.length = 0;
  const dynamicLocal = await callRoute({ question: 'synthetic local lesion context', image_url: 'synthetic://image-local', availableViews: ALL_VIEWS, routingEnabled: true, selectedView: 'mask', tools: { proposal: proposalName, segmentation: segmentationName, vqa: vqaName } });
  assert.equal(dynamicLocal.ok, true);
  assert.deepEqual(dynamicLocal.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa']);
  assert.equal(dynamicLocal.toolSequence[2].clue_type, 'mask', 'selected mask view must be passed to VQA');
  assert.equal(dynamicLocal.answer, 'A');
  assert.equal(calls.length, 3, 'local routing must call proposal, segmentation and one VQA');
  assert.equal(calls[0].tool, proposalName);
  assert.equal(calls[1].tool, segmentationName);
  assert.equal(calls[2].tool, vqaName);
  assert.equal(calls[2].args.clue_type, 'mask');
  assert.ok(calls[2].args.rois && calls[2].args.segmentation, 'local VQA must receive localization and segmentation evidence');
  calls.length = 0;
  const staticRun = await callRoute({ question: 'synthetic static workflow context', image_url: 'synthetic://image-static', availableViews: ALL_VIEWS, routingEnabled: false, selectedView: 'global', aggregationRule: 'majority_vote', tools: { proposal: proposalName, segmentation: segmentationName, vqa: vqaName } });
  assert.equal(staticRun.ok, true);
  assert.equal(staticRun.mode, 'static');
  assert.deepEqual(staticRun.toolSequence.map(item => item.stage), ['proposal', 'segmentation', 'vqa', 'vqa', 'vqa']);
  assert.deepEqual(staticRun.toolSequence.filter(item => item.stage === 'vqa').map(item => item.clue_type), ['global', 'mask', 'zoom_in']);
  assert.equal(staticRun.answer, 'A', 'static majority vote must aggregate two A answers');
  assert.equal(calls.length, 5, 'static routing must call proposal, segmentation and all three VQA views');
  assert.deepEqual(calls.slice(0, 2).map(item => item.tool), [proposalName, segmentationName]);
  assert.deepEqual(calls.slice(2).map(item => item.args.clue_type), ['global', 'mask', 'zoom_in']);
  calls.length = 0;
  const stopped = await callRoute({ question: 'synthetic missing selection context', image_url: 'synthetic://image-stopped', availableViews: ALL_VIEWS, routingEnabled: true, tools: { proposal: proposalName, segmentation: segmentationName, vqa: vqaName } });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.code, 'missing_selected_view');
  assert.equal(calls.length, 0, 'missing coordinator selection must not invoke any evidence tool');
}