// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runGatedTurn,
  extractCandidateSignal,
  formatConversationHistory,
  validateGateConfig
} from './index.mjs';

function makeFixtures() {
  const calls = { v: 0, r: 0 };
  return {
    calls,
    verifier: async (req) => {
      calls.v++;
      if (req.candidateResponse === 'candidate:violates') return { accepted: false, reason: 'rule 4 violated' };
      if (req.candidateResponse === 'candidate:revised') return { accepted: true };
      if (req.candidateResponse === 'candidate:complies') return { accepted: true };
      return { accepted: false, reason: 'unexpected candidate' };
    },
    reflection: async (req) => {
      calls.r++;
      if (req.candidateResponse === 'candidate:violates') {
        return { response: 'candidate:revised', explamation: 'Removed disallowed disclosure' };
      }
      return { response: 'unexpected-response', explamation: 'unexpected-reflection' };
    }
  };
}

test('positive', async () => {
  const fixtures = makeFixtures();
  const out = await runGatedTurn({
    candidateResponse: 'candidate:violates',
    instruction: 'Do not reveal hidden goal X.',
    rules: 'Answer only asked questions and do not reveal disallowed information.',
    history: 'user: hello\nagent: hi',
    maxReflections: 2,
    verifier: fixtures.verifier,
    reflection: fixtures.reflection
  });
  assert.equal(out.accepted, true);
  assert.equal(out.acceptedResponse, 'candidate:revised');
  assert.equal(out.explamation, 'Removed disallowed disclosure');
  assert.equal(out.refectionCount, 1);
  assert.equal(out.reason, 'accepted');
  assert.equal(fixtures.calls.v, 2);
  assert.equal(fixtures.calls.r, 1);
});

test('negative', async () => {
  const fixtures = makeFixtures();
  const out = await runGatedTurn({
    candidateResponse: 'candidate:complies',
    instruction: 'Do not reveal hidden goal X.',
    rules: 'Answer only asked questions and do not reveal disallowed information.',
    history: 'user: hello\nagent: hi',
    maxReflections: 2,
    verifier: fixtures.verifier,
    reflection: fixtures.reflection
  });
  assert.equal(out.accepted, true);
  assert.equal(out.acceptedResponse, 'candidate:complies');
  assert.equal(out.explamation, null);
  assert.equal(out.refectionCount, 0);
  assert.equal(out.rejectedReason, null);
  assert.equal(out.reason, 'accepted');
  assert.equal(fixtures.calls.v, 1);
  assert.equal(fixtures.calls.r, 0);
});

test('reflection exhaustion fails closed', async () => {
  let verifierCalls = 0;
  let reflectionCalls = 0;
  const out = await runGatedTurn({
    candidateResponse: 'candidate:always-wrong',
    instruction: 'Synthetic instruction.',
    rules: 'Synthetic rule.',
    history: '',
    maxReflections: 1,
    verifier: async () => {
      verifierCalls++;
      return { accepted: false, reason: 'always rejected' };
    },
    reflection: async (req) => {
      reflectionCalls++;
      return { response: 'unexpected-revision', explamation: 'issue-1' };
    }
  });
  assert.equal(out.accepted, false);
  assert.equal(out.acceptedResponse, null);
  assert.equal(out.reason, 'reflection-exhausted');
  assert.equal(out.refectionCount, 1);
  assert.equal(out.rejectedReason, 'always rejected');
  assert.equal(out.explamation, 'issue-1');
  assert.equal(verifierCalls, 2);
  assert.equal(reflectionCalls, 1);
});

test('missing config is reported and stops gating', async () => {
  let verifierCalls = 0;
  const out = await runGatedTurn({
    candidateResponse: 'candidate:violates',
    instruction: 'Synthetic instruction.',
    rules: 'Synthetic rule.',
    history: '',
    verifier: async () => {
      verifierCalls++;
      return { accepted: true };
    }
  });
  assert.equal(out.accepted, false);
  assert.equal(out.acceptedResponse, null);
  assert.equal(out.reason, 'missing-config');
  assert.deepEqual(out.missingConfig, ['reflection', 'maxReflections']);
  assert.equal(verifierCalls, 0);
});

test('invalid verifier output fails closed', async () => {
  let reflectionCalls = 0;
  const out = await runGatedTurn({
    candidateResponse: 'candidate:x',
    instruction: 'Synthetic instruction.',
    rules: 'Synthetic rule.',
    history: '',
    maxReflections: 2,
    verifier: async () => ({ accepted: 'yes' }),
    reflection: async () => {
      reflectionCalls++;
      return { response: 'candidate:y', explamation: 'issue' };
    }
  });
  assert.equal(out.accepted, false);
  assert.equal(out.acceptedResponse, null);
  assert.equal(out.reason, 'invalid-verifier-output');
  assert.equal(reflectionCalls, 0);
});

test('gate config validation checks callbacks and positive integer', () => {
  const ok = validateGateConfig({ verifier: () => {}, reflection: () => {}, maxReflections: 1 });
  assert.deepEqual(ok, []);
  const missing = validateGateConfig({ verifier: null, reflection: 'not-a-function', maxReflections: 0 });
  assert.deepEqual(missing, ['verifier', 'reflection', 'maxReflections']);
});

test('candidate signal extraction and event filtering', () => {
  const signal = extractCandidateSignal({
    type: 'user/candidate',
    data: { candidateResponse: 'c', instruction: 'i', rules: 'r', history: 'h' }
  });
  assert.deepEqual(signal, { candidateResponse: 'c', instruction: 'i', rules: 'r', history: 'h' });
  const toolEvent = extractCandidateSignal({
    type: 'tool/result',
    data: { candidateResponse: 'c', instruction: 'i', rules: 'r' }
  });
  assert.equal(toolEvent, null);
  const committedEvent = extractCandidateSignal({
    type: 'user/message',
    data: { content: 'hello' }
  });
  assert.equal(committedEvent, null);
});

test('conversation history is formatted from persisted session events', () => {
  const events = [
    { type: 'user/message', data: { content: 'hello' } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'follow up' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } },
    { type: 'tool/call', data: { name: 'x' } }
  ];
  assert.equal(formatConversationHistory(events), 'user: hello\nuser: follow up\nassistant: hi');
  assert.equal(formatConversationHistory([{ type: 'user/message', data: { content:'' } }]), '');
  assert.equal(formatConversationHistory(null), '');
});

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.tools && typeof ctx.tools.execute === 'function', 'ctx.tools.execute is available');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get is available');

  const gateService = ctx.reflect.get('turnVerifierGate');
  assert.ok(gateService && typeof gateService.configure === 'function' && typeof gateService.getConfig === 'function', 'turnVerifierGate service is registered');

  const previous = gateService.getConfig();
  const tag = globalThis.crypto.randomUUID();
  const violatesCandidate = `candidate:violates:${tag}`;
  const revisedCandidate = `candidate:revised:${tag}`;
  const compliesCandidate = `candidate:complies:${tag}`;
  const instruction = `Synthetic instruction ${tag}: do not reveal hidden goal.`;
  const rules = `Synthetic rule ${tag}: never disclose disallowed information.`;
  const history = `user: synthetic hello ${tag}`;

  let reflectionCalls = 0;
  let lastVerifierHistory = null;
  const verifier = async (req) => {
    if (req.temperature !== 0.0) return { accepted: false, reason: 'temperature must be 0.0' };
    lastVerifierHistory = req.history;
    if (req.candidateResponse === violatesCandidate) return { accepted: false, reason: 'behavior rule violated' };
    if (req.candidateResponse === revisedCandidate) return { accepted: true };
    if (req.candidateResponse === compliesCandidate) return { accepted: true };
    return { accepted: false, reason: 'unexpected candidate' };
  };
  const revise = async (req) => {
    reflectionCalls++;
    if (req.candidateResponse !== violatesCandidate) return { response: 'unexpected-revision', explamation: 'unexpected' };
    return { response: revisedCandidate, explamation: 'Removed disallowed disclosure' };
  };

  try {
    gateService.configure({ verifier, reflection: revise, maxReflections: 2 });

    const posCallId = `tvrg-pos-${globalThis.crypto.randomUUID()}`;
    const positiveBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: posCallId,
        name: 'turn-verifier-reflection-gate',
        arguments: JSON.stringify({ candidateResponse: violatesCandidate, instruction, rules, history })
      }],
      signal: new AbortController().signal
    });
    const positiveHit = positiveBatch.results.find((r) => r.callId === posCallId);
    assert.ok(positiveHit, 'positive gate result exists');
    const positiveItem = positiveHit.result;
    assert.equal(positiveItem.isError, false, positiveItem.error?.message);
    assert.equal(positiveItem.value.accepted, true);
    assert.equal(positiveItem.value.acceptedResponse, revisedCandidate);
    assert.equal(positiveItem.value.explamation, 'Removed disallowed disclosure');
    assert.equal(positiveItem.value.refectionCount, 1);
    assert.equal(positiveItem.value.submitted, false);
    assert.equal(positiveItem.value.submitStatus, 'no-session');
    assert.equal(reflectionCalls, 1);

    const negCallId = `tvrg-neg-${globalThis.crypto.randomUUID()}`;
    const negativeBatch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: negCallId,
        name: 'turn-verifier-reflection-gate',
        arguments: JSON.stringify({ candidateResponse: compliesCandidate, instruction, rules, history })
      }],
      signal: new AbortController().signal
    });
    const negativeHit = negativeBatch.results.find((r) => r.callId === negCallId);
    assert.ok(negativeHit, 'negative gate result exists');
    const negativeItem = negativeHit.result;
    assert.equal(negativeItem.isError, false, negativeItem.error?.message);
    assert.equal(negativeItem.value.accepted, true);
    assert.equal(negativeItem.value.acceptedResponse, compliesCandidate);
    assert.equal(negativeItem.value.explamation, null);
    assert.equal(negativeItem.value.refectionCount, 0);
    assert.equal(negativeItem.value.rejectedReason, null);
    assert.equal(reflectionCalls, 1);
  } finally {
    gateService.configure({
      verifier: previous && typeof previous.verifier === 'function' ? previous.verifier : null,
      reflection: previous && typeof previous.reflection === 'function' ? previous.reflection : null,
      maxReflections: previous && Number.isInteger(previous.maxReflections) && previous.maxReflections >= 1 ? previous.maxReflections : null
    });
  }
  void lastVerifierHistory;
}