// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { supervisoryControl, toolName } from './index.mjs';

function baseState() {
  return {
    summary: 'Synthetic summary S0',
    dReduced: 'Synthetic compressed document',
    spans: [
      { spanId: 'z1', text: 'span one', a_j: 0.8, h_j: 1 },
      { spanId: 'z2', text: 'span two', a_j: 0.2, h_j: 0 },
      { spanId: 'z3', text: 'span three', a_j: 0.5, h_j: 0 },
      { spanId: 'z4', text: 'span four', a_j: 0.49, h_j: 0 }
    ],
    tau: 0.5,
    criteria: { furtherCorrectionRequired: true, stable: false, refinementAllowed: true }
  };
}

test('positive', () => {
  const state = baseState();
  const out = supervisoryControl(true, state);
  assert.equal(out.enabled, true);
  assert.equal(out.applied, true);
  assert.equal(out.decision, 'continue');
  assert.equal(out.nextStep, 'fixagent');
  assert.equal(out.supervisorModifiedSummary, false);
  assert.equal(out.finalSummary, null);
  assert.equal(out.H.length, 3);
  assert.equal(out.H[0].spanId, 'z1');
  assert.equal(out.H[1].spanId, 'z2');
  assert.equal(out.H[2].spanId, 'z4');
  assert.equal(out.fixRequest.summary, state.summary);
  assert.equal(out.fixRequest.dReduced, state.dReduced);
  assert.equal(out.fixRequest.H.length, 3);
  assert.equal(state.summary, 'Synthetic summary S0');

  const haltState = baseState();
  haltState.criteria.stable = true;
  const halted = supervisoryControl(true, haltState);
  assert.equal(halted.decision, 'halt');
  assert.equal(halted.nextStep, 'halt');
  assert.equal(halted.finalSummary, haltState.summary);
  assert.equal(halted.H, null);
  assert.equal(halted.fixRequest, null);
  assert.equal(halted.supervisorModifiedSummary, false);
});

test('negative', () => {
  const state = baseState();
  const out = supervisoryControl(false, state);
  assert.equal(out.enabled, false);
  assert.equal(out.applied, false);
  assert.equal(out.decision, null);
  assert.equal(out.nextStep, null);
  assert.equal(out.H, null);
  assert.equal(out.fixRequest, null);
  assert.equal(out.finalSummary, null);
  assert.equal(out.supervisorModifiedSummary, false);
  const on = supervisoryControl(true, state);
  assert.equal(on.decision, 'continue');
  assert.equal(on.H.length, 3);
});

test('tau boundaries and h_j', () => {
  const stateZero = baseState();
  stateZero.tau = 0;
  const z = supervisoryControl(true, stateZero);
  assert.equal(z.H.length, 1);
  assert.equal(z.H[0].spanId, 'z1');

  const stateOne = baseState();
  stateOne.tau = 1;
  stateOne.spans = [
    { spanId: 'a', text: 'a', a_j: 1, h_j: 0 },
    { spanId: 'b', text: 'b', a_j: 0.999, h_j: 0 },
    { spanId: 'c', text: 'c', a_j: 1, h_j: 1 }
  ];
  const o = supervisoryControl(true, stateOne);
  assert.equal(o.H.length, 2);
  assert.equal(o.H[0].spanId, 'b');
  assert.equal(o.H[1].spanId, 'c');
});

test('criteria halt causes', () => {
  const a = baseState();
  a.criteria.refinementAllowed = false;
  const ra = supervisoryControl(true, a);
  assert.equal(ra.decision, 'halt');
  assert.equal(ra.reason, 'refinement_not_allowed');
  const b = baseState();
  b.criteria.furtherCorrectionRequired = false;
  const rb = supervisoryControl(true, b);
  assert.equal(rb.decision, 'halt');
  assert.equal(rb.reason, 'no_further_correction_required');
  assert.equal(rb.finalSummary, b.summary);
});

test('invalid input is rejected', () => {
  const badTau = baseState();
  badTau.tau = 1.01;
  assert.throws(() => supervisoryControl(true, badTau));
  const missingCriteria = baseState();
  delete missingCriteria.criteria;
  assert.throws(() => supervisoryControl(true, missingCriteria));
  const badScore = baseState();
  badScore.spans[0].a_j = -0.1;
  assert.throws(() => supervisoryControl(true, badScore));
  const badLabel = baseState();
  badLabel.spans[0].h_j = 2;
  assert.throws(() => supervisoryControl(true, badLabel));
  const badSummary = baseState();
  badSummary.summary = 7;
  assert.throws(() => supervisoryControl(true, badSummary));
});

export async function runtimeCheck(ctx, assert) {
  const unique = globalThis.crypto.randomUUID();
  const fixToolName = `med-supervisory-test-fix-${unique}`;
  let captured = null;
  let fixCalls = 0;
  const dispose = ctx.tools.register({
    name: fixToolName,
    description: 'Temporary test double for FixAgent routing verification.',
    parameters: {
      type: 'object',
      properties: {
        dReduced: { type: 'string' },
        summary: { type: 'string' },
        H: { type: 'array', items: { type: 'object' } }
      },
      required: ['dReduced', 'summary', 'H']
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args) => {
      fixCalls += 1;
      captured = { dReduced: args.dReduced, summary: args.summary, H: args.H };
      return { summary: `S^(t+1):${args.summary}` };
    }
  });
  try {
    let signal = null;
    if (typeof AbortController === 'function') signal = new AbortController().signal;
    else if (typeof globalThis !== 'undefined' && globalThis && typeof globalThis.AbortController === 'function') signal = new globalThis.AbortController().signal;
    if (!signal) throw new Error('host AbortController signal is unavailable');
    const state = {
      summary: 'Synthetic summary S0',
      dReduced: 'Synthetic compressed document',
      spans: [
        { spanId: 'z1', text: 'span one', a_j: 0.8, h_j: 1 },
        { spanId: 'z2', text: 'span two', a_j: 0.2, h_j: 0 },
        { spanId: 'z3', text: 'span three', a_j: 0.5, h_j: 0 },
        { spanId: 'z4', text: 'span four', a_j: 0.49, h_j: 0 }
      ],
      tau: 0.5,
      criteria: { furtherCorrectionRequired: true, stable: false, refinementAllowed: true }
    };
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify({ ...state, fixAgentTool: fixToolName }) }],
      signal
    });
    const hit = Array.isArray(batch?.results) ? batch.results.find((r) => r.callId === callId) : null;
    assert.ok(hit);
    assert.equal(hit.result.isError, false, hit.result.error?.message);
    const value = hit.result.value;
    assert.equal(value.enabled, true);
    assert.equal(value.decision, 'continue');
    assert.equal(value.nextStep, 'fixagent');
    assert.equal(value.supervisorModifiedSummary, false);
    assert.equal(value.finalSummary, null);
    assert.equal(value.H.length, 3);
    assert.equal(value.H[0].spanId, 'z1');
    assert.equal(value.H[1].spanId, 'z2');
    assert.equal(value.H[2].spanId, 'z4');
    assert.equal(fixCalls, 1);
    assert.ok(captured);
    assert.equal(captured.dReduced, state.dReduced);
    assert.equal(captured.summary, state.summary);
    assert.equal(captured.H.length, 3);
    assert.equal(captured.H[0].spanId, 'z1');
    assert.equal(captured.H[1].spanId, 'z2');
    assert.equal(captured.H[2].spanId, 'z4');
    assert.equal(value.fixExecuted, true);
    assert.equal(value.nextSummary, `S^(t+1):${state.summary}`);

    const haltCallId = globalThis.crypto.randomUUID();
    const haltBatch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: haltCallId, name: toolName, arguments: JSON.stringify({ ...state, criteria: { ...state.criteria, stable: true }, fixAgentTool: fixToolName }) }],
      signal
    });
    const haltHit = Array.isArray(haltBatch?.results) ? haltBatch.results.find((r) => r.callId === haltCallId) : null;
    assert.ok(haltHit);
    assert.equal(haltHit.result.isError, false, haltHit.result.error?.message);
    const halted = haltHit.result.value;
    assert.equal(halted.decision, 'halt');
    assert.equal(halted.nextStep, 'halt');
    assert.equal(halted.finalSummary, state.summary);
    assert.equal(halted.H, null);
    assert.equal(halted.fixRequest, null);
    assert.equal(fixCalls, 1);
  } finally {
    if (typeof dispose === 'function') dispose();
    else if (dispose && typeof dispose.dispose === 'function') dispose.dispose();
  }
}
