// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  uncertaintyGuardrail,
  allowedActions,
  ttaAccepts,
  moeAccepts,
  ruleRouterStep,
  validateLlmDecision,
  llmRouterStep,
  postAcceptUtilities,
  buildRouterState,
  routeTriage,
} from './index.mjs';

const CFG = { tauConfidence: 0.6, tauOOD: 10, tauTTA: 0.05, tauMoE: 0.75 };
const HIGH = 0.9;
const LOW = 0.3;
const OOD_HIGH = 10.00001;
const TTA_OVER = 0.050001;

function baseState(over = {}) {
  return {
    guardrail: { ood: false, lowConfidence: false, allowAccept: true },
    alreadyRan: { tta: false, moe: false, vlm: false, POST_ACCEPT: false },
    accepted: false,
    finalLabel: null,
    ttaStd: null,
    ttaMean: null,
    moeAgreement: null,
    ...over,
  };
}

test('guardrail allows accept for in-domain high-confidence', () => {
  const g = uncertaintyGuardrail(0.9, 5, CFG);
  assert.equal(g.ood, false);
  assert.equal(g.allowAccept, true);
});

test('guardrail blocks accept when OOD', () => {
  const g = uncertaintyGuardrail(0.9, 11, CFG);
  assert.equal(g.ood, true);
  assert.equal(g.allowAccept, false);
});

test('guardrail blocks accept when low confidence', () => {
  const g = uncertaintyGuardrail(0.5, 5, CFG);
  assert.equal(g.lowConfidence, true);
  assert.equal(g.allowAccept, false);
});

test('guardrail uses strict OOD and confidence boundaries', () => {
  const atOod = uncertaintyGuardrail(HIGH, 10, CFG);
  assert.equal(atOod.ood, false, 'OOD is strictly yMahalanobis > tauOOD');
  assert.equal(atOod.allowAccept, true);
  const atConfidence = uncertaintyGuardrail(0.6, 0, CFG);
  assert.equal(atConfidence.lowConfidence, false, 'low confidence is strictly yconfidence < tauConfidence');
  assert.equal(atConfidence.allowAccept, true);
});

test('guardrail rejects invalid confidence and distance', () => {
  assert.throws(() => uncertaintyGuardrail(1.5, 5, CFG), /yconfidence/);
  assert.throws(() => uncertaintyGuardrail(0.5, -1, CFG), /yMahalanobis/);
});

test('guardrail rejects invalid thresholds', () => {
  assert.throws(() => uncertaintyGuardrail(0.5, 5, { ...CFG, tauConfidence: 1 }), /tauConfidence/);
  assert.throws(() => uncertaintyGuardrail(0.5, 5, { ...CFG, tauMoE: 2 }), /tauMoE/);
});

test('allowedActions excludes accept when guardrail blocks', () => {
  const s = baseState({ guardrail: { ood: true, lowConfidence: false, allowAccept: false } });
  const a = allowedActions(s);
  assert.equal(a.includes('accept'), false);
  assert.deepEqual(a, ['tta', 'moe', 'vlm']);
});

test('allowedActions includes POST_ACCEPT only for accepted positive', () => {
  const s = baseState({ accepted: true, finalLabel: 'PE_yes' });
  assert.equal(allowedActions(s).includes('POST_ACCEPT'), true);
  const s2 = baseState({ accepted: true, finalLabel: 'PE_no' });
  assert.equal(allowedActions(s2).includes('POST_ACCEPT'), false);
});

test('ttaAccepts boundary', () => {
  assert.equal(ttaAccepts(0.05, 0.6, CFG), true);
  assert.equal(ttaAccepts(0.051, 0.6, CFG), false);
  assert.equal(ttaAccepts(0.05, 0.59, CFG), false);
});

test('moeAccepts boundary', () => {
  assert.equal(moeAccepts(0.75, CFG), true);
  assert.equal(moeAccepts(0.74, CFG), false);
});

test('ruleRouterStep starts with tta', () => {
  const r = ruleRouterStep(baseState(), CFG);
  assert.equal(r.next_tool, 'tta');
  assert.equal(r.stop, false);
});

test('ruleRouterStep accepts after stable TTA', () => {
  const s = baseState({ alreadyRan: { tta: true, moe: false, vlm: false, POST_ACCEPT: false }, ttaStd: 0.01, ttaMean: 0.8 });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, 'accept');
  assert.equal(r.stop, true);
  assert.equal(r.final_label, 'PE_yes');
});

test('ruleRouterStep escalates to moe when TTA unstable', () => {
  const s = baseState({ alreadyRan: { tta: true, moe: false, vlm: false, POST_ACCEPT: false }, ttaStd: 0.2, ttaMean: 0.8 });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, 'moe');
  assert.equal(r.stop, false);
});

test('ruleRouterStep accepts on MoE agreement', () => {
  const s = baseState({
    alreadyRan: { tta: true, moe: true, vlm: false, POST_ACCEPT: false },
    ttaStd: 0.2,
    ttaMean: 0.8,
    moeAgreement: 0.75,
  });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, 'accept');
  assert.equal(r.stop, true);
  assert.equal(r.final_label, 'PE_yes');
});

test('ruleRouterStep escalates to terminal VLM abstain', () => {
  const s = baseState({
    alreadyRan: { tta: true, moe: true, vlm: false, POST_ACCEPT: false },
    ttaStd: 0.2,
    ttaMean: 0.8,
    moeAgreement: 0.4,
  });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, 'vlm');
  assert.equal(r.stop, false);
});

test('ruleRouterStep VLM is terminal abstain without an automated label', () => {
  const s = baseState({
    alreadyRan: { tta: true, moe: true, vlm: true, POST_ACCEPT: false },
    ttaStd: 0.2,
    ttaMean: 0.8,
    moeAgreement: 0.4,
  });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, null);
  assert.equal(r.stop, true);
  assert.equal(r.abstain, true);
  assert.equal(r.final_label, null);
});

test('passing TTA may permit accept when direct accept is blocked', () => {
  const s = baseState({
    guardrail: { ood: true, lowConfidence: false, allowAccept: false },
    alreadyRan: { tta: true, moe: false, vlm: false, POST_ACCEPT: false },
    ttaStd: 0.05,
    ttaMean: 0.9,
  });
  assert.equal(ruleRouterStep(s, CFG).next_tool, 'accept');
});

test('POST_ACCEPT only after accepted PE_yes and label is preserved', () => {
  const s = baseState({ accepted: true, finalLabel: 'PE_yes' });
  const r = ruleRouterStep(s, CFG);
  assert.equal(r.next_tool, 'POST_ACCEPT');
  assert.equal(r.final_label, 'PE_yes');
  const done = ruleRouterStep(baseState({ accepted: true, finalLabel: 'PE_yes', alreadyRan: { tta: true, moe: false, vlm: false, POST_ACCEPT: true } }), CFG);
  assert.equal(done.next_tool, null);
  assert.equal(done.stop, true);
  assert.equal(done.final_label, 'PE_yes');
  const negative = ruleRouterStep(baseState({ accepted: true, finalLabel: 'PE_no' }), CFG);
  assert.equal(negative.next_tool, null);
  assert.equal(negative.stop, true);
  assert.deepEqual(postAcceptUtilities('PE_no'), []);
  assert.ok(postAcceptUtilities('PE_yes').includes('LWI_calculate'));
});

test('LLM validator rejects guardrail-override accept and falls back to rule', () => {
  const s = baseState({ guardrail: { ood: false, lowConfidence: true, allowAccept: false } });
  const r = llmRouterStep({ next_tool: 'accept', reason: 'x', stop: true, final_label: 'PE_yes', decided_by: 'llm' }, s, CFG);
  assert.equal(r.fallback, true);
  assert.equal(r.next_tool, 'tta');
});

test('LLM validator rejects POST_ACCEPT before accept', () => {
  const r = llmRouterStep({ next_tool: 'POST_ACCEPT', reason: 'x', stop: false, final_label: null, decided_by: 'llm' }, baseState(), CFG);
  assert.equal(r.fallback, true);
});

test('LLM validator falls back after VLM and on duplicate tools', () => {
  const afterVlm = baseState({
    alreadyRan: { tta: true, moe: true, vlm: true, POST_ACCEPT: false },
    ttaStd: 0.2,
    ttaMean: 0.8,
    moeAgreement: 0.4,
  });
  const r = llmRouterStep({ next_tool: 'accept', reason: 'x', stop: true, final_label: 'PE_yes', decided_by: 'llm' }, afterVlm, CFG);
  assert.equal(r.fallback, true);
  assert.equal(r.abstain, true);

  const dup = baseState({ alreadyRan: { tta: true, moe: false, vlm: false, POST_ACCEPT: false }, ttaStd: 0.2, ttaMean: 0.8 });
  const d = llmRouterStep({ next_tool: 'tta', reason: 'x', stop: false, final_label: null, decided_by: 'llm' }, dup, CFG);
  assert.equal(d.fallback, true);
  assert.equal(d.next_tool, 'moe');
});

test('LLM validator rejects unknown enums and non-object output', () => {
  assert.equal(llmRouterStep({ next_tool: 'ct_scan', stop: false, final_label: null, decided_by: 'llm' }, baseState(), CFG).fallback, true);
  assert.equal(llmRouterStep(null, baseState(), CFG).fallback, true);
});

test('LLM validator accepts permitted TTA and permitted POST_ACCEPT', () => {
  const tta = llmRouterStep({ next_tool: 'tta', reason: 'cheapest', stop: false, final_label: null, decided_by: 'llm' }, baseState(), CFG);
  assert.equal(tta.fallback, false);
  assert.equal(tta.next_tool, 'tta');
  const post = llmRouterStep(
    { next_tool: 'POST_ACCEPT', reason: 'accepted', stop: false, final_label: 'PE_yes', decided_by: 'llm' },
    baseState({ accepted: true, finalLabel: 'PE_yes' }),
    CFG,
  );
  assert.equal(post.fallback, false);
  assert.equal(post.next_tool, 'POST_ACCEPT');
});

test('buildRouterState exposes configured policy and available tools', () => {
  const state = buildRouterState({ yconfidence: HIGH, yMahalanobis: 0 }, CFG);
  assert.equal(state.p, HIGH);
  assert.equal(state.frd_maha, 0);
  assert.equal(state.thr_maha, 10);
  assert.equal(state.in_domain, true);
  assert.equal(state.policy.p_accept, 0.6);
  assert.equal(state.policy.std_ok, 0.05);
  assert.equal(state.policy.moe_thr, 0.75);
  assert.ok(state.available_tools.includes('accept'));
  const blocked = buildRouterState({ yconfidence: HIGH, yMahalanobis: OOD_HIGH }, CFG);
  assert.equal(blocked.in_domain, false);
  assert.equal(blocked.available_tools.includes('accept'), false);
});

test('routeTriage returns the declared tool payload for the driving states', () => {
  const inDomain = routeTriage({ yconfidence: HIGH, yMahalanobis: 0 }, CFG);
  assert.equal(inDomain.guardrail.allowAccept, true);
  assert.ok(inDomain.allowed_actions.includes('accept'));
  assert.equal(inDomain.next_tool, 'tta');
  assert.equal(inDomain.granted, false);

  const tta = routeTriage({ yconfidence: HIGH, yMahalanobis: 0, alreadyRan: { tta: true }, ttaStd: 0.05, ttaMean: HIGH, requestedAction: 'accept' }, CFG);
  assert.equal(tta.granted, true);
  assert.equal(tta.final_label, 'PE_yes');
  assert.equal(tta.stop, true);
  assert.ok(tta.allowed_actions.includes('POST_ACCEPT'));

  const blocked = routeTriage({ yconfidence: HIGH, yMahalanobis: OOD_HIGH, requestedAction: 'accept' }, CFG);
  assert.equal(blocked.guardrail.ood, true);
  assert.equal(blocked.granted, false);
  assert.equal(blocked.final_label, null);
  assert.ok(!blocked.allowed_actions.includes('accept'));

  const post = routeTriage({
    yconfidence: HIGH,
    yMahalanobis: 0,
    alreadyRan: { tta: true },
    ttaStd: 0.05,
    ttaMean: HIGH,
    accepted: true,
    finalLabel: 'PE_yes',
    requestedAction: 'POST_ACCEPT',
  }, CFG);
  assert.equal(post.granted, true);
  assert.equal(post.final_label, 'PE_yes');
  for (const name of ['lung_seg', 'rib_seg_supp', 'device_seg_supp', 'LWI_calculate']) {
    assert.ok(post.post_accept_utilities.includes(name));
  }

  const fallback = routeTriage({
    yconfidence: HIGH,
    yMahalanobis: OOD_HIGH,
    llmDecision: { next_tool: 'accept', reason: 'premature', stop: true, final_label: 'PE_yes', decided_by: 'llm' },
  }, CFG);
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.granted, false);
  assert.equal(fallback.next_tool, 'tta');

  assert.throws(() => routeTriage({ yconfidence: 1.5, yMahalanobis: 0 }, CFG), /yconfidence/);
  assert.throws(() => routeTriage({ yconfidence: HIGH }, CFG), /yMahalanobis/);
});

// Real-host runtime check: reads the installed service and the model-visible
// tool from the provided DSH context. It never applies the plugin itself.
// The harness invokes this export with the live context; role routing is
// enforced by the Entry manifest and the independent check.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context');

  const service = ctx.reflect.get('atCxrTriageRouter');
  assert.ok(service && typeof service === 'object', 'installed Profile must publish atCxrTriageRouter');
  const cfg = service.config;
  assert.ok(cfg && typeof cfg === 'object', 'router service must expose its configured thresholds');
  const tool = ctx.tools.get('at_cxr_triage_route');
  assert.ok(tool, 'installed Profile must register at_cxr_triage_route');
  const schema = ctx.tools.schemas().find((candidate) => candidate.name === 'at_cxr_triage_route');
  assert.ok(schema, 'at_cxr_triage_route must be a model-visible tool schema');
  assert.deepEqual(schema.parameters.required, ['yconfidence', 'yMahalanobis']);

  let seq = 0;
  const dispatch = async (input) => {
    const call = { type: 'tool-call', id: `atcxr-self-${seq++}`, name: 'at_cxr_triage_route', arguments: JSON.stringify(input) };
    const batch = await ctx.tools.execute({ calls: [call], signal: new AbortController().signal });
    assert.equal(batch.results.length, 1);
    const result = batch.results[0].result;
    const text = Array.isArray(result.content)
      ? result.content.filter((block) => block && block.type === 'text').map((block) => block.text).join('\n')
      : String(result.content);
    if (result.isError === true) throw new Error(`tool failed: ${text}`);
    return JSON.parse(text);
  };

  const high = cfg.tauConfidence + (1 - cfg.tauConfidence) / 2;
  const oodHigh = cfg.tauOOD + Math.max(1e-6, Math.abs(cfg.tauOOD) * 1e-6);
  const ttaOver = cfg.tauTTA + Math.max(1e-6, Math.abs(cfg.tauTTA) * 1e-6 + 1e-6);

  const fresh = await dispatch({ yconfidence: high, yMahalanobis: cfg.tauOOD });
  assert.equal(fresh.guardrail.allowAccept, true);
  assert.ok(fresh.allowed_actions.includes('accept'));
  assert.equal(fresh.next_tool, 'tta');

  const accepted = await dispatch({
    yconfidence: high,
    yMahalanobis: 0,
    alreadyRan: { tta: true },
    ttaStd: cfg.tauTTA,
    ttaMean: high,
    requestedAction: 'accept',
  });
  assert.equal(accepted.granted, true);
  assert.equal(accepted.final_label, 'PE_yes');
  assert.ok(accepted.allowed_actions.includes('POST_ACCEPT'));

  const denied = await dispatch({ yconfidence: high, yMahalanobis: oodHigh, requestedAction: 'accept' });
  assert.equal(denied.guardrail.ood, true);
  assert.equal(denied.granted, false);
  assert.equal(denied.final_label, null);
  assert.ok(!denied.allowed_actions.includes('accept'));

  const post = await dispatch({
    yconfidence: high,
    yMahalanobis: 0,
    alreadyRan: { tta: true },
    ttaStd: cfg.tauTTA,
    ttaMean: high,
    accepted: true,
    finalLabel: 'PE_yes',
    requestedAction: 'POST_ACCEPT',
  });
  assert.equal(post.granted, true);
  assert.equal(post.final_label, 'PE_yes');
  for (const name of ['lung_seg', 'rib_seg_supp', 'device_seg_supp', 'LWI_calculate']) {
    assert.ok(post.post_accept_utilities.includes(name));
  }

  const rejected = await dispatch({
    yconfidence: high,
    yMahalanobis: oodHigh,
    llmDecision: { next_tool: 'accept', reason: 'premature', stop: true, final_label: 'PE_yes', decided_by: 'llm' },
  });
  assert.equal(rejected.fallback, true);
  assert.equal(rejected.granted, false);
  assert.equal(rejected.next_tool, 'tta');

  assert.equal(service.ttaAccepts(cfg.tauTTA, high), true);
  assert.equal(service.ttaAccepts(ttaOver, high), false);
  assert.equal(service.moeAccepts(cfg.tauMoE), true);
  assert.equal(service.guardrail(high, oodHigh).allowAccept, false);
}