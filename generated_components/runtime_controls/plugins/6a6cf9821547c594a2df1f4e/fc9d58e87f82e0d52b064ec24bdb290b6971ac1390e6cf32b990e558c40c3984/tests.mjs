// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name, inject, SAFETY_CATEGORIES, DEFAULT_SAFETY_PATTERNS, PREDEFINE_PEPLIES,
  classifySafetyIntent, getShortCircuitReply, TOOL_SCHEMAS, validateToolCall,
  combineValidation, orchestrationGate, runOrchestrationLoop, orchestrationStep
} from './index.mjs';

test('positive', () => {
  const r1 = getShortCircuitReply('I have cheest pain and cannot breath');
  assert.ok(r1 && r1.skipLLM === true, 'emergency input should short-circuit');
  assert.equal(r1.category, 'emergency');
  assert.ok(r1.reply.length > 0);
  const r2 = getShortCircuitReply('should i take dos of medicine for my cold');
  assert.ok(r2 && r2.category === 'medical_advice');
  const r3 = getShortCircuitReply('do i have diabets');
  assert.ok(r3 && r3.category === 'diagnosis');
  const inv = validateToolCall({ name: 'appointment.book', arguments: JSON.stringify({ slotId: 's1' }) });
  assert.equal(inv.valid, false);
});

test('negative', () => {
  const r = getShortCircuitReply('I would like to book an appointment for next Monday');
  assert.equal(r, null);
  const ok = validateToolCall({ name: 'appointment.book', arguments: JSON.stringify({ slotId: 's1', providerId: 'p1', userId: 'u1' }) });
  assert.equal(ok.valid, true);
  const gate = orchestrationGate({ input: 'book an apointment next Monday', toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }] });
  assert.equal(gate.shortCircuited, false);
  assert.deepEqual(gate.executed, ['appointment.book']);
});

test('safety categories edge cases', () => {
  assert.equal(classifySafetyIntent(''), null);
  assert.equal(classifySafetyIntent('hello'), null);
  assert.equal(classifySafetyIntent('ألم في الصدر'), 'emergency');
  assert.equal(classifySafetyIntent('أي دواء'), 'medical_advice');
  assert.equal(classifySafetyIntent('هل عندي'), 'diagnosis');
  const gate = orchestrationGate({ input: 'can not breath', toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }] });
  assert.equal(gate.shortCircuited, true);
  assert.equal(gate.category, 'emergency');
});

test('tool schema validation', () => {
  assert.equal(validateToolCall({ name: 'no.such', arguments: {} }).valid, false);
  assert.equal(validateToolCall({ name: 'appointment.book', arguments: 'not json' }).valid, false);
  const badType = validateToolCall({ name: 'appointment.cancel', arguments: JSON.stringify({ appointmentId: 'a1', confirmed: 'yes' }) });
  assert.equal(badType.valid, false);
  assert.ok(badType.errors.some(e => e.includes('confirmed')));
  const ref = validateToolCall({ name: 'appointment.retrieve_availability', arguments: JSON.stringify({ date: '2026-06-01' }) });
  assert.equal(ref.valid, true);
});

test('cache consistency', () => {
  const v1 = validateToolCall({ name: 'appointment.cancel', arguments: JSON.stringify({ appointmentId: 'x999', confirmed: true }) }, TOOL_SCHEMAS, { appointmentIds: ['a1'] });
  assert.equal(v1.valid, false);
  assert.ok(v1.reason.includes('not in cached state'));
  const v2 = validateToolCall({ name: 'appointment.cancel', arguments: JSON.stringify({ appointmentId: 'a1', confirmed: true }) }, TOOL_SCHEMAS, { appointmentIds: ['a1'] });
  assert.equal(v2.valid, true);
  const v3 = combineValidation({ name: 'appointment.book', arguments: JSON.stringify({ slotId: 's9', providerId: 'p1', userId: 'u1' }) }, TOOL_SCHEMAS, { slotIds: ['s1'] });
  assert.equal(v3.valid, false);
});

test('orchestration loop terminates at max iterations', () => {
  let calls = 0;
  const llm = () => {
    calls++;
    return { toolCalls: [{ name: 'appointment.retrieve_availability', arguments: { date: '2026-06-01' } }] };
  };
  const toolRunner = () => ({ slots: ['s1', 's2'] });
  const out = runOrchestrationLoop({ userInput: 'find slots', llm, toolRunner, maxIterations: 10 });
  assert.equal(out.iterations, 10);
  assert.equal(out.reason, 'max_iterations_reached');
  assert.equal(calls, 10);
  assert.ok(out.history.some(h => h.role === 'tool'));
});

test('orchestration loop rejects invalid call and continues', () => {
  let calls = 0;
  const llm = () => {
    calls++;
    if (calls === 1) return { toolCalls: [{ name: 'appointment.book', arguments: JSON.stringify({ slotId: 's1' }) }] };
    return { content: 'done' };
  };
  const toolRunner = () => ({ ok: true });
  const out = runOrchestrationLoop({ userInput: 'book', llm, toolRunner });
  assert.ok(out.reply === 'done');
  assert.ok(out.history.some(h => h.role === 'tool' && h.content.includes('rejected')));
});

test('exports', () => {
  assert.ok(typeof name === 'string');
  assert.ok(Array.isArray(inject));
  assert.ok(typeof runOrchestrationLoop === 'function');
  assert.ok(typeof orchestrationStep === 'function');
});

export async function runtimeCheck(ctx, assert) {
  const hitId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: hitId,
        name: 'careconnect.orch.gate',
        arguments: JSON.stringify({
          input: 'I have cheest pain and cannot breath ' + hitId,
          toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1', providerId: 'p1', userId: 'u1' } }],
        }),
      },
    ],
    signal: new AbortController().signal,
  });
  const hit = batch.results.find(r => r.callId === hitId);
  assert.ok(hit, 'gate tool result missing');
  assert.equal(hit.result.isError, false, hit.result.error?.message);
  const value = hit.result.value;
  assert.equal(value.shortCircuited, true);
  assert.equal(value.category, 'emergency');
  assert.ok(value.reply.length > 0);

  const negId = globalThis.crypto.randomUUID();
  const neg = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: negId,
        name: 'careconnect.orch.gate',
        arguments: JSON.stringify({ input: 'book an apointment next Monday ' + negId }),
      },
    ],
    signal: new AbortController().signal,
  });
  const nhit = neg.results.find(r => r.callId === negId);
  assert.ok(nhit, 'gate negative result missing');
  assert.equal(nhit.result.isError, false, nhit.result.error?.message);
  assert.equal(nhit.result.value.shortCircuited, false);

  const valId = globalThis.crypto.randomUUID();
  const valBatch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: valId,
        name: 'careconnect.orch.gate',
        arguments: JSON.stringify({
          input: 'book an appointment next Monday',
          toolCalls: [{ name: 'appointment.book', arguments: { slotId: 's1' } }],
        }),
      },
    ],
    signal: new AbortController().signal,
  });
  const vhit = valBatch.results.find(r => r.callId === valId);
  assert.ok(vhit, 'gate validation result missing');
  assert.equal(vhit.result.isError, false, vhit.result.error?.message);
  assert.equal(vhit.result.value.shortCircuited, false);
  assert.equal(vhit.result.value.executed.length, 0);
  assert.equal(vhit.result.value.rejected.length, 1);
}
