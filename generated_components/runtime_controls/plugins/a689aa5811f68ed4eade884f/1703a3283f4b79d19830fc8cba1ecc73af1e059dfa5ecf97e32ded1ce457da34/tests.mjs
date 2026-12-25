// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pseudonymizeWithPhi,
  undoWithPhi,
  pseudonymizeInSession,
  undoInSession,
  readSessionContext,
  sessionKey,
  assembleSessionKey
} from './index.mjs';

test('positive', () => {
  const phi = new Map();
  const entities = [
    { id: 'ALPHA-77', surrogate: 'SIGMA-71' },
    { id: 'BETA-88', surrogate: 'SIGMA-82' }
  ];
  const forward = pseudonymizeWithPhi('Note ALPHA-77 saw BETA-88.', entities, phi);
  assert.equal(forward.text, 'Note SIGMA-71 saw SIGMA-82.');
  assert.deepEqual(forward.added, [
    ['ALPHA-77', 'SIGMA-71'],
    ['BETA-88', 'SIGMA-82']
  ]);
  assert.equal(phi.get('ALPHA-77'), 'SIGMA-71');
  assert.equal(phi.get('BETA-88'), 'SIGMA-82');
  const back = undoWithPhi('Answer SIGMA-71 / SIGMA-82 / KEEP-0', phi);
  assert.equal(back.text, 'Answer ALPHA-77 / BETA-88 / KEEP-0');
  assert.equal(back.replaced, 2);
});

test('negative', () => {
  const phi = new Map();
  const raw = 'Note ALPHA-77 saw BETA-88.';
  const forward = pseudonymizeWithPhi(raw, [], phi);
  assert.equal(forward.text, raw);
  assert.deepEqual(forward.added, []);
  assert.equal(phi.size, 0);
  const back = undoWithPhi('Answer SIGMA-71 / SIGMA-82 / KEEP-0', phi);
  assert.equal(back.text, 'Answer SIGMA-71 / SIGMA-82 / KEEP-0');
  assert.equal(back.replaced, 0);
});

test('reuses existing mapping', () => {
  const phi = new Map([['ALPHA-77', 'SIGMA-71']]);
  const result = pseudonymizeWithPhi('ALPHA-77', [{ id: 'ALPHA-77', surrogate: 'OTHER-1' }], phi);
  assert.equal(result.text, 'SIGMA-71');
  assert.deepEqual(result.added, []);
  assert.equal(phi.get('ALPHA-77'), 'SIGMA-71');
  assert.equal(phi.size, 1);
});

test('overlapping tokens and surrogates', () => {
  const phi = new Map();
  const forward = pseudonymizeWithPhi('AB-1 ABC-2', [
    { id: 'AB-1', surrogate: 'X-9' },
    { id: 'ABC-2', surrogate: 'AB-1' }
  ], phi);
  assert.equal(forward.text, 'X-9 AB-1');
  assert.equal(phi.size, 2);
  const back = undoWithPhi(forward.text, phi);
  assert.equal(back.text, 'AB-1 ABC-2');
  assert.equal(back.replaced, 2);
});

test('session state and isolation', () => {
  const store = new Map();
  const a = pseudonymizeInSession(store, 'S1', 'ALPHA-77', [{ id: 'ALPHA-77', surrogate: 'SIGMA-71' }]);
  assert.equal(a.sessionId, 'S1');
  assert.equal(a.text, 'SIGMA-71');
  assert.equal(a.added.length, 1);
  assert.equal(readSessionContext(store, 'S1'), 'SIGMA-71');
  assert.equal(readSessionContext(store, 'S2'), '');
  const miss = undoInSession(store, 'S2', 'SIGMA-71');
  assert.equal(miss.text, 'SIGMA-71');
  assert.equal(miss.replaced, 0);
  const hit = undoInSession(store, 'S1', 'SIGMA-71');
  assert.equal(hit.text, 'ALPHA-77');
  assert.equal(hit.replaced, 1);
  assert.equal(sessionKey({ id: 'S1' }), 'S1');
  assert.equal(sessionKey(null), '__default__');
  assert.equal(assembleSessionKey({ sessionId: 'S1' }), 'S1');
});

test('rejects malformed input', () => {
  assert.throws(() => pseudonymizeWithPhi(42, [], new Map()));
  assert.throws(() => pseudonymizeWithPhi('x', [{ id: '', surrogate: 'Y' }], new Map()));
  assert.throws(() => pseudonymizeWithPhi('x', [], null));
  assert.throws(() => undoWithPhi('x', null));
});

function collectStrings(value) {
  const parts = [];
  const seen = new Set();
  const walk = (item) => {
    if (typeof item === 'string') {
      parts.push(item);
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (seen.has(item)) return;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
      return;
    }
    if (item instanceof Map) {
      for (const [key, child] of item.entries()) {
        parts.push(String(key));
        walk(child);
      }
      return;
    }
    for (const key of Object.keys(item)) walk(item[key]);
  };
  walk(value);
  return parts.join(' | ');
}

async function invoke(ctx, assert, callId, toolName, payload) {
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify(payload)
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find((item) => item.callId === callId);
  assert.ok(hit);
  const result = hit.result;
  assert.equal(result.isError, false, result.error?.message);
  return result.value;
}

export async function runtimeCheck(ctx, assert) {
  const uid = globalThis.crypto.randomUUID();
  const originalA = 'PHI-ALPHA-' + uid;
  const originalB = 'PHI-BETA-' + uid;
  const surrogateA = 'SYN-ALPHA-' + uid;
  const surrogateB = 'SYN-BETA-' + uid;
  const keep = 'KEEP-' + uid;
  const raw = 'Context ' + originalA + ' and ' + originalB + '.';
  const expectedInput = 'Context ' + surrogateA + ' and ' + surrogateB + '.';
  const ingested = await invoke(ctx, assert, globalThis.crypto.randomUUID(), 'medctx-memory-pseudonymize', {
    text: raw,
    entities: [
      { id: originalA, surrogate: surrogateA },
      { id: originalB, surrogate: surrogateB }
    ]
  });
  assert.equal(ingested.text, expectedInput);
  assert.equal(ingested.mappedCount, 2);
  assert.ok(!JSON.stringify(ingested).includes(originalA), 'tool result must not expose the original token');
  const assembled = await ctx.systemPrompt.assemble({});
  const assembledText = collectStrings(assembled);
  assert.ok(assembledText.includes(expectedInput), 'assembled prompt must include the pseudonymized context');
  assert.ok(!assembledText.includes(originalA), 'assembled prompt must not expose the original token');
  const restored = await invoke(ctx, assert, globalThis.crypto.randomUUID(), 'medctx-memory-restore', {
    text: 'Reply ' + surrogateA + ' / ' + surrogateB + ' / ' + keep
  });
  assert.equal(restored.text, 'Reply ' + originalA + ' / ' + originalB + ' / ' + keep);
  assert.equal(restored.replaced, 2);
  const plain = await invoke(ctx, assert, globalThis.crypto.randomUUID(), 'medctx-memory-pseudonymize', {
    text: raw,
    entities: []
  });
  assert.equal(plain.text, raw);
  assert.equal(plain.mappedCount, 0);
  const assembledPlain = collectStrings(await ctx.systemPrompt.assemble({}));
  assert.ok(assembledPlain.includes(raw), 'untriggered input must pass through unchanged');
  assert.ok(assembledPlain.includes(originalA), 'untriggered input must still contain the original token');
  assert.ok(!assembledPlain.includes(expectedInput), 'assembled prompt must show the updated context');
}