// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  name,
  inject,
  classifyTool,
  isValidCode,
  seventhCharacter,
  isExternalCauseCode,
  isInjuryCode,
  isPlaceOfOccurrenceCode,
  checkExternalCauseSequence,
  createSessionState,
  beginTurn,
  recordToolCall,
  recordToolResult,
  submitCodes,
  autoSubmit,
  default as plugin,
} from './index.mjs';

test('plugin exports the expected identity', () => {
  assert.equal(name, 'med-orchestration-icd-loop');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
  assert.equal(plugin.name, name);
  assert.equal(plugin.apply, apply);
});

test('classifyTool maps the four ICD tool classes and rejects unknown names', () => {
  assert.equal(classifyTool('search_alphabetical_index'), 'navigation');
  assert.equal(classifyTool('browse_code_children'), 'navigation');
  assert.equal(classifyTool('verify_code_in_tabular'), 'verification');
  assert.equal(classifyTool('lookup_coding_guidelines'), 'reference');
  assert.equal(classifyTool('submit_codes'), 'submission');
  assert.equal(classifyTool('read_file'), 'unknown');
  assert.throws(() => classifyTool(''), TypeError);
});

test('isValidCode accepts ICD-10-CM shapes only', () => {
  assert.equal(isValidCode('K35.80'), true);
  assert.equal(isValidCode('S72.001A'), true);
  assert.equal(isValidCode('W01.0XXA'), true);
  assert.equal(isValidCode('Y92.9'), true);
  assert.equal(isValidCode('k35.8'), false);
  assert.equal(isValidCode('123'), false);
  assert.equal(isValidCode('S72.001ABCDE'), false);
  assert.equal(isValidCode(''), false);
  assert.equal(isValidCode(null), false);
});

test('seventhCharacter reads the seventh data character', () => {
  assert.equal(seventhCharacter('S72.001A'), 'A');
  assert.equal(seventhCharacter('W01.0XXA'), 'A');
  assert.equal(seventhCharacter('S72.001'), null);
  assert.equal(seventhCharacter('not-a-code'), null);
});

test('external-cause / injury / place classifiers are disjoint', () => {
  assert.equal(isExternalCauseCode('W01.0XXA'), true);
  assert.equal(isExternalCauseCode('S72.001A'), false);
  assert.equal(isInjuryCode('S72.001A'), true);
  assert.equal(isInjuryCode('W01.0XXA'), false);
  assert.equal(isPlaceOfOccurrenceCode('Y92.9'), true);
  assert.equal(isPlaceOfOccurrenceCode('W01.0XXA'), false);
});

test('checkExternalCauseSequence reports missing cause and place with Y92.9 default', () => {
  assert.deepEqual(checkExternalCauseSequence(['S72.001A']), {
    ok: false,
    missing: ['cause-or-event', 'place-of-occurrence'],
    mismatchedSeventhCharacter: [],
    suggestedPlaceCode: 'Y92.9',
  });
  assert.equal(checkExternalCauseSequence(['S72.001A', 'W01.0XXA', 'Y92.9']).ok, true);
  const mismatch = checkExternalCauseSequence(['S72.001A', 'W01.0XXB', 'Y92.9']);
  assert.equal(mismatch.ok, false);
  assert.deepEqual(mismatch.mismatchedSeventhCharacter, ['W01.0XXB']);
  assert.deepEqual(checkExternalCauseSequence(['S72.001A', 'W01.0XXA']).missing, ['place-of-occurrence']);
  assert.throws(() => checkExternalCauseSequence('S72.001A'), TypeError);
});

test('status cadence fires every ten turns with the verified-code summary', () => {
  const state = createSessionState({ sessionId: 'status', now: () => 0 });
  recordToolResult(state, 'search_alphabetical_index', { codes: ['K35.80'] });
  recordToolResult(state, 'verify_code_in_tabular', { code: 'K35.80' });
  let statusMessage = null;
  for (let i = 1; i <= 10; i += 1) {
    const turn = beginTurn(state);
    assert.equal(turn.allowed, true);
    if (turn.statusMessage) statusMessage = turn.statusMessage;
  }
  assert.equal(state.turns, 10);
  assert.match(statusMessage, /turn\s+10\s*\/\s*200/i);
  assert.match(statusMessage, /tool calls\s+0\s*\/\s*200/i);
  assert.ok(statusMessage.includes('verified codes:'));
  assert.ok(statusMessage.includes('K35.80'));
  assert.match(statusMessage, /turns remaining 190/);
  assert.deepEqual(state.statusMessages, [statusMessage]);
});

test('max turns terminates and auto-submits verified codes', () => {
  const state = createSessionState({ sessionId: 'max-turns', now: () => 0 });
  for (let i = 0; i < 200; i += 1) {
    assert.equal(beginTurn(state).allowed, true);
  }
  state.verified.add('S72.001A');
  const blocked = beginTurn(state);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'max-turns');
  assert.equal(state.terminated, 'max-turns');
  assert.deepEqual(state.submitted, ['S72.001A']);
  assert.equal(beginTurn(state).allowed, false);
});

test('timeout terminates and auto-submits verified codes', () => {
  let clock = 1000;
  const state = createSessionState({ sessionId: 'timeout', now: () => clock });
  state.verified.add('S72.001A');
  clock = 1000 + 600000;
  const blocked = beginTurn(state);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'timeout');
  assert.deepEqual(state.submitted, ['S72.001A']);
});

test('tool-call budget stops at 200 and auto-submits', () => {
  const state = createSessionState({ sessionId: 'max-calls', now: () => 0 });
  for (let i = 0; i < 200; i += 1) {
    const call = recordToolCall(state, 'search_alphabetical_index', { q: i });
    assert.equal(call.allowed, true);
  }
  state.verified.add('S72.001A');
  const blocked = recordToolCall(state, 'search_alphabetical_index', { q: 'overflow' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'max-tool-calls');
  assert.equal(state.toolCalls, 200);
  assert.deepEqual(state.submitted, ['S72.001A']);
});

test('the fourth identical call is refused as a stuck loop and auto-submits', () => {
  const state = createSessionState({ sessionId: 'stuck', now: () => 0 });
  const args = { query: 'fracture' };
  for (let i = 0; i < 3; i += 1) {
    assert.equal(recordToolCall(state, 'search_alphabetical_index', args).allowed, true);
  }
  state.verified.add('S72.001A');
  const blocked = recordToolCall(state, 'search_alphabetical_index', args);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'stuck-loop');
  assert.equal(state.toolCalls, 3);
  assert.equal(state.terminated, 'stuck-loop');
  assert.deepEqual(state.submitted, ['S72.001A']);
});

test('unknown tools are refused without consuming budget', () => {
  const state = createSessionState({ sessionId: 'unknown', now: () => 0 });
  const blocked = recordToolCall(state, 'read_file', {});
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'unknown-tool');
  assert.equal(state.toolCalls, 0);
  assert.equal(state.terminated, null);
});

test('verification of an undiscovered code is rejected and never verified', () => {
  const state = createSessionState({ sessionId: 'gate', now: () => 0 });
  const rejected = recordToolResult(state, 'verify_code_in_tabular', { code: 'K35.80' });
  assert.equal(rejected.verified, null);
  assert.equal(state.verified.size, 0);
  recordToolResult(state, 'search_alphabetical_index', { codes: ['K35.80'] });
  const verified = recordToolResult(state, 'verify_code_in_tabular', { code: 'K35.80' });
  assert.equal(verified.verified, 'K35.80');
  assert.deepEqual([...state.verified], ['K35.80']);
});

test('partial submission accepts discovered codes and keeps the session alive', () => {
  const state = createSessionState({ sessionId: 'submit', now: () => 0 });
  recordToolResult(state, 'search_alphabetical_index', { codes: ['S72.001A'] });
  const partial = submitCodes(state, ['S72.001A', 'K35.80']);
  assert.deepEqual(partial.accepted, ['S72.001A']);
  assert.deepEqual(partial.rejected, ['K35.80']);
  assert.deepEqual(state.submitted, []);
  assert.equal(state.terminated, null);
  const accepted = submitCodes(state, ['S72.001A']);
  assert.deepEqual(accepted.rejected, []);
  assert.deepEqual(state.submitted, ['S72.001A']);
  assert.equal(state.terminated, 'submitted');
});

test('autoSubmit sorts verified codes and is idempotent for the reason', () => {
  const state = createSessionState({ sessionId: 'auto', now: () => 0 });
  state.verified.add('S72.001A');
  state.verified.add('K35.80');
  const result = autoSubmit(state, 'timeout');
  assert.deepEqual(result.submitted, ['K35.80', 'S72.001A']);
  assert.equal(state.terminated, 'timeout');
  autoSubmit(state, 'model-error');
  assert.equal(state.terminated, 'model-error');
});

test('budget reports zero remaining turns through the status summary', () => {
  const state = createSessionState({ sessionId: 'budget', now: () => 0 });
  let last = null;
  for (let i = 0; i < 200; i += 1) {
    const turn = beginTurn(state);
    if (turn.statusMessage) last = turn.statusMessage;
  }
  assert.equal(state.turns, 200);
  assert.match(last, /turn\s+200\s*\/\s*200/);
  assert.match(last, /turns remaining 0/);
  assert.match(last, /tool calls remaining 200/);
});

/**
 * Host-contract check: runs against the plugin already installed in the live
 * DSH host. It must never call apply() again (that would re-register the
 * service and throw); it reads the installed service through ctx.reflect and
 * exercises the same mechanism the hooks use.
 */
export async function runtimeCheck(ctx, hostAssert) {
  const service = ctx.reflect.get('medOrchIcdLoopService');
  hostAssert.ok(service, 'medOrchIcdLoopService must be registered in the host');
  hostAssert.deepEqual(service.limits, {
    maxTurns: 200,
    maxToolCalls: 200,
    maxElapsedMs: 600000,
    statusEveryTurns: 10,
    stuckRepeatLimit: 3,
  });
  for (const method of [
    'start',
    'get',
    'beginTurn',
    'recordToolCall',
    'recordToolResult',
    'submitCodes',
    'autoSubmit',
    'checkExternalCauseSequence',
    'budget',
  ]) {
    hostAssert.equal(typeof service[method], 'function', `service.${method} must be callable`);
  }
  hostAssert.equal(service.get('native-runtime-check-missing'), null);

  const statusState = service.start('native-runtime-check-status');
  service.recordToolResult(statusState, 'search_alphabetical_index', { codes: ['K35.80'] });
  const verified = service.recordToolResult(statusState, 'verify_code_in_tabular', { code: 'K35.80' });
  hostAssert.equal(verified.verified, 'K35.80');
  let statusMessage = null;
  for (let i = 1; i <= 10; i += 1) {
    const turn = service.beginTurn(statusState);
    hostAssert.equal(turn.allowed, true);
    if (turn.statusMessage) statusMessage = turn.statusMessage;
  }
  hostAssert.match(statusMessage, /turn\s+10\s*\/\s*200/i);
  hostAssert.ok(statusMessage.includes('verified codes:'));
  hostAssert.ok(statusMessage.includes('K35.80'));
  hostAssert.equal(service.budget('native-runtime-check-status').turnsRemaining, 190);

  const gate = service.start('native-runtime-check-gate');
  hostAssert.equal(
    service.recordToolResult(gate, 'verify_code_in_tabular', { code: 'K35.80' }).verified,
    null,
  );
  service.recordToolResult(gate, 'search_alphabetical_index', { codes: ['S72.001A'] });
  hostAssert.equal(
    service.recordToolResult(gate, 'verify_code_in_tabular', { code: 'S72.001A' }).verified,
    'S72.001A',
  );

  const stuck = service.start('native-runtime-check-stuck');
  for (let i = 0; i < 3; i += 1) {
    hostAssert.equal(service.recordToolCall(stuck, 'search_alphabetical_index', { q: 'fracture' }).allowed, true);
  }
  stuck.verified.add('S72.001A');
  const blocked = service.recordToolCall(stuck, 'search_alphabetical_index', { q: 'fracture' });
  hostAssert.equal(blocked.allowed, false);
  hostAssert.equal(blocked.reason, 'stuck-loop');
  hostAssert.equal(stuck.terminated, 'stuck-loop');
  hostAssert.deepEqual(stuck.submitted, ['S72.001A']);

  const budgetState = service.start('native-runtime-check-turns');
  for (let i = 0; i < 200; i += 1) {
    hostAssert.equal(service.beginTurn(budgetState).allowed, true);
  }
  hostAssert.equal(service.beginTurn(budgetState).reason, 'max-turns');

  hostAssert.deepEqual(
    service.checkExternalCauseSequence(['S72.001A', 'W01.0XXA', 'Y92.9']).ok,
    true,
  );
}