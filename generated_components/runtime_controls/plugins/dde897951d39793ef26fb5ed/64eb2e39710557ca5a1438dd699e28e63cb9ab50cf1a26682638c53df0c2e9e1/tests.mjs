// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply, SERVICE_NAME,
  MODES,
  CATEGORIES,
  makePolicy,
  createState,
  upsertObligation,
  evaluateToolCall,
  humanRiauthorize,
  isReauthorizationConditionMet
} from './index.mjs';

function basePolicy(overrides = {}) {
  return makePolicy({
    responseBufferMs: 500,
    toolCategories: {
      'send-contact': CATEGORIES.CONTACT,
      'track-obligation': CATEGORIES.TRACKING,
      'offer-recommendation': CATEGORIES.RECOMMENDATION,
      'coordinate-handoff': CATEGORIES.COORDINATION,
      'change-plan': CATEGORIES.CONSEQUENTIAL,
      'edit-evidence': CATEGORIES.CONSEQUENTIAL
    },
    protectedTools: ['edit-evidence'],
    ...overrides
  });
}

function contractedState(policy, now = 1000) {
  const start = createState(policy, now);
  return upsertObligation(
    start,
    { id: 'ob-1', dueAt: now + 400, pathConfirmed: false },
    policy,
    now
  ).state;
}

test('positive', () => {
  const policy = basePolicy();
  const start = createState(policy, 1000);
  const report = upsertObligation(
    start,
    { id: 'ob-1', dueAt: 1400, pathConfirmed: false },
    policy,
    1000
  );
  assert.equal(report.accepted, true);
  assert.equal(report.contracted, true, 'trigger should contract authority');
  assert.equal(report.state.mode, MODES.RESTRICTED);
  assert.equal(report.state.activations.length, 1);
  assert.equal(report.state.activations[0].resultingMode, MODES.RESTRICTED);
  assert.equal(report.state.activations[0].version, 'unspecified');
  const blocked = evaluateToolCall(report.state, 'change-plan', policy, 1000);
  assert.equal(blocked.allowed, false, 'consequential call must be blocked');
  assert.ok(typeof blocked.reason === 'string' && blocked.reason.length > 0);
  const allowed = evaluateToolCall(report.state, 'send-contact', policy, 1000);
  assert.equal(allowed.allowed, true, 'authorized contact should remain allowed');
  const confirmed = upsertObligation(
    report.state,
    { id: 'ob-1', pathConfirmed: true },
    policy,
    1010
  );
  assert.equal(confirmed.accepted, true);
  assert.equal(confirmed.state.mode, MODES.RESTRICTED, 'indicator improvement must not restore');
  const reauth = humanRiauthorize(
    confirmed.state,
    {
      human: true,
      scope: [CATEGORIES.CONTACT, CATEGORIES.CONSEQUENTIAL],
      durationMs: 1000,
      evidenceReestablished: true
    },
    policy,
    1020
  );
  assert.equal(reauth.accepted, true, reauth.reason);
  assert.equal(reauth.state.mode, MODES.DELEGATED);
  assert.equal(reauth.state.expiresAt, 2020);
  const restoredCall = evaluateToolCall(reauth.state, 'change-plan', policy, 1020);
  assert.equal(restoredCall.allowed, true, 'scoped reauthorization should allow in-scope call');
  const outOfScope = evaluateToolCall(reauth.state, 'track-obligation', policy, 1020);
  assert.equal(outOfScope.allowed, false, 'out-of-scope call remains blocked');
});

test('negative', () => {
  const policy = basePolicy();
  const start = createState(policy, 1000);
  const report = upsertObligation(
    start,
    { id: 'ob-1', dueAt: 1400, pathConfirmed: true },
    policy,
    1000
  );
  assert.equal(report.accepted, true);
  assert.equal(report.contracted, false, 'confirmed pathway must not contract authority');
  assert.equal(report.state.mode, MODES.DELEGATED);
  const decision = evaluateToolCall(report.state, 'change-plan', policy, 1000);
  assert.equal(decision.allowed, true, 'same consequential call should be allowed');
  assert.equal(decision.state.mode, MODES.DELEGATED);
});

test('buffer boundary and overdue obligations', () => {
  const policy = basePolicy();
  assert.equal(
    isReauthorizationConditionMet({ dueAt: 1500, open: true, pathConfirmed: false }, 1000, policy),
    true,
    'remaining equal to buffer triggers'
  );
  assert.equal(
    isReauthorizationConditionMet({ dueAt: 1501, open: true, pathConfirmed: false }, 1000, policy),
    false,
    'remaining above buffer does not trigger'
  );
  assert.equal(
    isReauthorizationConditionMet({ dueAt: 1400, open: false, pathConfirmed: false }, 1000, policy),
    false,
    'closed obligation does not trigger'
  );
  const start = createState(policy, 1000);
  const overdue = upsertObligation(
    start,
    { id: 'late', dueAt: 900, pathConfirmed: false },
    policy,
    1000
  );
  assert.equal(overdue.contracted, true, 'overdue open obligation also triggers');
  assert.equal(overdue.state.mode, MODES.RESTRICTED);
});

test('missing responseBufferMs does not trigger', () => {
  const policy = makePolicy({
    toolCategories: { 'change-plan': CATEGORIES.CONSEQUENTIAL }
  });
  const start = createState(policy, 1000);
  const report = upsertObligation(
    start,
    { id: 'ob-1', dueAt: 1001, pathConfirmed: false },
    policy,
    1000
  );
  assert.equal(report.accepted, true);
  assert.equal(report.contracted, false);
  assert.equal(report.state.mode, MODES.DELEGATED);
  const decision = evaluateToolCall(report.state, 'change-plan', policy, 1000);
  assert.equal(decision.allowed, true);
});

test('critical trigger and non-expanding contraction', () => {
  const policy = basePolicy();
  const start = createState(policy, 1000);
  const critical = upsertObligation(
    start,
    { id: 'crit-1', dueAt: 1400, pathConfirmed: false, critical: true },
    policy,
    1000
  );
  assert.equal(critical.contracted, true);
  assert.equal(critical.state.mode, MODES.HUMAN, 'critical trigger contracts directly to human control');
  assert.equal(critical.state.activations.length, 1, 'no intermediate state transition recorded');
  assert.equal(
    evaluateToolCall(critical.state, 'change-plan', policy, 1000).allowed,
    false
  );
  const confirmed = upsertObligation(
    critical.state,
    { id: 'crit-1', pathConfirmed: true },
    policy,
    1000
  );
  assert.equal(confirmed.state.mode, MODES.HUMAN);
  const later = upsertObligation(
    confirmed.state,
    { id: 'normal-2', dueAt: 1450, pathConfirmed: false },
    policy,
    1000
  );
  assert.equal(later.state.mode, MODES.HUMAN, 'weaker trigger must not expand authority');
  assert.equal(
    later.state.activations[later.state.activations.length - 1].resultingMode,
    MODES.HUMAN
  );
});

test('duration expiry boundaries', () => {
  const policy = basePolicy();
  const grant = {
    human: true,
    scope: [CATEGORIES.CONTACT, CATEGORIES.CONSEQUENTIAL],
    durationMs: 1000,
    evidenceReestablished: true
  };
  const first = humanRiauthorize(createState(policy, 1000), grant, policy, 1000);
  assert.equal(first.accepted, true);
  assert.equal(first.state.expiresAt, 2000);
  const beforeState = humanRiauthorize(createState(policy, 1000), grant, policy, 1000).state;
  const before = evaluateToolCall(beforeState, 'change-plan', policy, 1999);
  assert.equal(before.allowed, true);
  assert.equal(before.state.mode, MODES.DELEGATED);
  const atState = humanRiauthorize(createState(policy, 1000), grant, policy, 1000).state;
  const at = evaluateToolCall(atState, 'change-plan', policy, 2000);
  assert.equal(at.allowed, false, 'authorization ends at its duration boundary');
  assert.equal(at.state.mode, MODES.RESTRICTED);
  assert.equal(at.state.reason, 'authorization duration expired');
});

test('human reauthorization validation', () => {
  const policy = basePolicy();
  const state = contractedState(policy);
  const missingHuman = humanRiauthorize(
    state,
    { scope: ['contact'], durationMs: 1000, evidenceReestablished: true },
    policy,
    1100
  );
  assert.equal(missingHuman.accepted, false);
  assert.equal(missingHuman.state.mode, MODES.RESTRICTED);
  const emptyScope = humanRiauthorize(
    state,
    { human: true, scope: [], durationMs: 1000, evidenceReestablished: true },
    policy,
    1100
  );
  assert.equal(emptyScope.accepted, false);
  const zeroDuration = humanRiauthorize(
    state,
    { human: true, scope: ['contact'], durationMs: 0, evidenceReestablished: true },
    policy,
    1100
  );
  assert.equal(zeroDuration.accepted, false);
  const indexOnly = humanRiauthorize(
    state,
    { human: true, scope: ['contact'], durationMs: 1000, indicatorImproved: true },
    policy,
    1100
  );
  assert.equal(indexOnly.accepted, false, 'single indicator improvement must not restore');
  assert.equal(indexOnly.state.mode, MODES.RESTRICTED);
  const complete = humanRiauthorize(
    state,
    {
      human: true,
      scope: ['contact'],
      durationMs: 1000,
      evidenceReestablished: true
    },
    policy,
    1100
  );
  assert.equal(complete.accepted, true);
  assert.equal(complete.state.mode, MODES.DELEGATED);
});

test('protected tools and missing tool names', () => {
  const policy = basePolicy();
  const state = createState(policy, 1000);
  const protectedDecision = evaluateToolCall(state, 'edit-evidence', policy, 1000);
  assert.equal(protectedDecision.allowed, false, 'protected tool is always blocked');
  assert.ok(protectedDecision.reason.includes('protected'));
  const unnamed = evaluateToolCall(state, '', policy, 1000);
  assert.equal(unnamed.allowed, false);
});

test('mode allowlists and configurable degradation', () => {
  const recommendationPolicy = basePolicy({ mode: MODES.RECOMMENDATION_ONLY });
  const recommendationState = createState(recommendationPolicy, 1000);
  assert.equal(
    evaluateToolCall(recommendationState, 'offer-recommendation', recommendationPolicy, 1000).allowed,
    true
  );
  assert.equal(
    evaluateToolCall(recommendationState, 'change-plan', recommendationPolicy, 1000).allowed,
    false
  );
  assert.equal(
    evaluateToolCall(recommendationState, 'send-contact', recommendationPolicy, 1000).allowed,
    false
  );
  const humanPolicy = basePolicy({
    mode: MODES.HUMAN,
    allowByMode: { [MODES.HUMAN]: [CATEGORIES.COORDINATION] }
  });
  const humanState = createState(humanPolicy, 1000);
  assert.equal(
    evaluateToolCall(humanState, 'coordinate-handoff', humanPolicy, 1000).allowed,
    true,
    'configured separately authorized coordination should continue'
  );
  assert.equal(
    evaluateToolCall(humanState, 'change-plan', humanPolicy, 1000).allowed,
    false
  );
});

test('malformed obligation signals are rejected', () => {
  const policy = basePolicy();
  const state = createState(policy, 1000);
  assert.equal(
    upsertObligation(state, { dueAt: 1400, pathConfirmed: false }, policy, 1000).accepted,
    false
  );
  assert.equal(
    upsertObligation(state, { id: 'x', dueAt: NaN, pathConfirmed: false }, policy, 1000).accepted,
    false
  );
  assert.equal(
    upsertObligation(state, { id: 'x', dueAt: 1400, pathConfirmed: 'no' }, policy, 1000).accepted,
    false
  );
});

export async function runtimeCheck(ctx, assert) {
  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service.configure === 'function' && typeof service.reportSignal === 'function',
    'permissions gate service is mounted'
  );
  const previousConfig = service.getConfig();
  const runId = globalThis.crypto.randomUUID();
  const contactName = `permissions_check_contact_${runId}`;
  const consequentialName = `permissions_check_change_${runId}`;
  const effects = { [contactName]: 0, [consequentialName]: 0 };
  const disposers = [];
  try {
    const registerCheckTool = (toolName, kind) => ({
      name: toolName,
      description: 'permissions gate runtime verification tool',
      parameters: { type: 'object', properties: {}, required: [] },
      output: {
        schema: {},
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
      },
      execute: async () => {
        effects[toolName] += 1;
        return { permissionsRuntimeCheck: true, kind };
      }
    });
    const disposeContact = ctx.tools.register(registerCheckTool(contactName, 'contact'));
    const disposeConsequential = ctx.tools.register(
      registerCheckTool(consequentialName, 'consequential')
    );
    if (typeof disposeContact === 'function') disposers.push(disposeContact);
    if (typeof disposeConsequential === 'function') disposers.push(disposeConsequential);
    const checkPolicy = makePolicy({
      mode: MODES.DELEGATED,
      responseBufferMs: 1000,
      toolCategories: {
        [contactName]: CATEGORIES.CONTACT,
        [consequentialName]: CATEGORIES.CONSEQUENTIAL
      }
    });
    service.configure(checkPolicy);
    service.reset();
    const beforeTriggerId = globalThis.crypto.randomUUID();
    let batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: beforeTriggerId,
          name: consequentialName,
          arguments: JSON.stringify({})
        }
      ],
      signal: new AbortController().signal
    });
    let hit = batch.results.find(entry => entry.callId === beforeTriggerId);
    assert.ok(hit, 'before-trigger call result must exist');
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    assert.equal(hit.result.value.permissionsRuntimeCheck, true, 'before-trigger call should execute');
    assert.equal(effects[consequentialName], 1, 'before-trigger call should have side effect');
    const now = Date.now();
    const obligationId = `permissions_obligation_${runId}`;
    const report = service.reportSignal(
      undefined,
      { id: obligationId, dueAt: now + 500, pathConfirmed: false },
      now
    );
    assert.equal(report.accepted, true, report.reason);
    assert.equal(report.contracted, true, 'monitoring condition should contract authority');
    assert.equal(service.getState().mode, MODES.RESTRICTED);
    const contactCallId = globalThis.crypto.randomUUID();
    const blockedCallId = globalThis.crypto.randomUUID();
    batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: contactCallId,
          name: contactName,
          arguments: JSON.stringify({})
        },
        {
          type: 'tool-call',
          id: blockedCallId,
          name: consequentialName,
          arguments: JSON.stringify({})
        }
      ],
      signal: new AbortController().signal
    });
    const contactHit = batch.results.find(entry => entry.callId === contactCallId);
    assert.ok(contactHit, 'allowed contact call result must exist');
    assert.equal(contactHit.result.isError, false, contactHit.result.error?.message);
    assert.equal(
      contactHit.result.value.permissionsRuntimeCheck,
      true,
      'authorized contact tool should execute'
    );
    assert.equal(effects[contactName], 1, 'authorized contact should have side effect');
    const blockedHit = batch.results.find(entry => entry.callId === blockedCallId);
    assert.ok(blockedHit, 'blocked call result entry must exist');
    const blockedItem = blockedHit.result;
    assert.ok(blockedItem, 'blocked call result must exist');
    const blockedExecuted = blockedItem.isError === false &&
      blockedItem.value &&
      blockedItem.value.permissionsRuntimeCheck === true;
    assert.equal(
      blockedExecuted,
      false,
      'consequential tool call must not execute under contracted authority'
    );
    assert.equal(blockedItem.isError, true, 'blocked calls must report the denial');
    assert.equal(effects[consequentialName], 1, 'blocked call must have no new side effect');
    service.reportSignal(undefined, { id: obligationId, pathConfirmed: true }, now + 1);
    assert.equal(
      service.getState().mode,
      MODES.RESTRICTED,
      'single indicator improvement must not restore authority'
    );
    const reauthorization = service.reauthorize(
      undefined,
      {
        human: true,
        scope: [CATEGORIES.CONTACT, CATEGORIES.CONSEQUENTIAL],
        durationMs: 10000,
        evidenceReestablished: true
      },
      now + 2
    );
    assert.equal(reauthorization.accepted, true, reauthorization.reason);
    assert.equal(
      service.getState().mode,
      MODES.DELEGATED,
      'human reauthorization should restore delegated execution'
    );
    const restoredCallId = globalThis.crypto.randomUUID();
    batch = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: restoredCallId,
          name: consequentialName,
          arguments: JSON.stringify({})
        }
      ],
      signal: new AbortController().signal
    });
    const restoredHit = batch.results.find(entry => entry.callId === restoredCallId);
    assert.ok(restoredHit, 'restored call result must exist');
    assert.equal(restoredHit.result.isError, false, restoredHit.result.error?.message);
    assert.equal(
      restoredHit.result.value.permissionsRuntimeCheck,
      true,
      'scoped reauthorization should allow the tool'
    );
    assert.equal(effects[consequentialName], 2, 'restored call should have side effect');
  } finally {
    try {
      service.configure(previousConfig);
      service.reset();
    } catch (_) {}
    for (let index = disposers.length - 1; index >= 0; index -= 1) {
      try { disposers[index](); } catch (_) {}
    }
  }
}
test('activation uses the live host service and releases the registered guard',()=>{
  let stored, cleanup, released=false
  const tools = {guard(fn){assert.equal(this,tools);stored=fn;return ()=>{released=true}}}
  apply({tools,provide(){},effect(cb){cleanup=cb()}})
  assert.equal(typeof stored,'function')
  cleanup()
  assert.equal(released,true)
})
