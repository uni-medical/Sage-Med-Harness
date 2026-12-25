// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskContext, sessionKeyFor } from './index.mjs';

const data = 'subject=SYN-PII-NAME-001; id=SYN-PHI-ID-7788; note=stable';
const rules = [
  { name: 'pii-name', pattern: 'SYN-PII-NAME-[0-9]+', replacement: '[PII]' },
  { name: 'phi-id', pattern: 'SYN-PHI-ID-[0-9]+', replacement: '[PHI]' },
];

test('positive', () => {
  const result = maskContext(data, rules, { masking: true });
  assert.equal(result.ok, true);
  assert.equal(result.maskedText, 'subject=[PII]; id=[PHI]; note=stable');
  assert.equal(result.maskedText.includes('SYN-PII-NAME-001'), false);
  assert.equal(result.maskedText.includes('SYN-PHI-ID-7788'), false);
  assert.equal(result.log.masking, true);
  assert.equal(result.log.applied, true);
  assert.equal(result.log.totalMatches, 2);
  assert.equal(result.log.matchesByRule.length, 2);
  assert.equal(result.log.matchesByRule[0].matches, 1);
  assert.equal(result.log.matchesByRule[1].matches, 1);
});

test('negative', () => {
  const result = maskContext(data, rules, { masking: false });
  assert.equal(result.ok, true);
  assert.equal(result.maskedText, data);
  assert.equal(result.log.masking, false);
  assert.equal(result.log.applied, false);
  assert.equal(result.log.totalMatches, 0);
});

test('masking-without-rules-stops', () => {
  const result = maskContext(data, [], { masking: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing-masking-rules');
  assert.equal(result.maskedText, undefined);
  assert.equal(result.missing[0], 'rules');
});

test('invalid-pattern-stops-without-returning-data', () => {
  const result = maskContext(data, [{ pattern: '(', replacement: 'x' }], { masking: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-masking-rule');
  assert.equal(result.maskedText, undefined);
});

test('all-occurrences-are-literal-replacements', () => {
  const input = 'a=SYN-PHI-ID-1; b=SYN-PHI-ID-2; c=SYN-PHI-ID-3';
  const result = maskContext(input, [{ pattern: 'SYN-PHI-ID-[0-9]+', replacement: '$&' }], { masking: true });
  assert.equal(result.ok, true);
  assert.equal(result.maskedText, 'a=$&; b=$&; c=$&');
  assert.equal(result.log.totalMatches, 3);
  assert.equal(result.log.changed, true);
});

test('invalid-flags-stop', () => {
  const result = maskContext('abc', [{ pattern: 'a', replacement: 'x', flags: 'z' }], { masking: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-masking-rule');
  assert.equal(result.maskedText, undefined);
});

test('disabled-masking-passes-original-even-without-rules', () => {
  const result = maskContext(data, undefined, { masking: false });
  assert.equal(result.ok, true);
  assert.equal(result.maskedText, data);
  assert.equal(result.log.ruleCount, 0);
  assert.equal(result.log.applied, false);
});

test('session-keys-are-isolated-or-rejected', () => {
  assert.equal(sessionKeyFor({ agent: { session: { id: 'sess-a' } } }), 'sess-a');
  assert.equal(sessionKeyFor({}), '__default__');
  assert.equal(sessionKeyFor({ session: {} }), null);
  assert.equal(sessionKeyFor({ sessionId: 'sess-b' }), 'sess-b');
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'phi-pii-masking.mask-context';
  const base = globalThis.crypto.randomUUID();
  const data = `subject=SYN-PII-NAME-001; id=SYN-PHI-ID-7788; note=probe-${base}`;
  const rules = [
    { name: 'pii-name', pattern: 'SYN-PII-NAME-[0-9]+', replacement: '[PII]' },
    { name: 'phi-id', pattern: 'SYN-PHI-ID-[0-9]+', replacement: '[PHI]' },
  ];
  const maskedExpected = `subject=[PII]; id=[PHI]; note=probe-${base}`;

  const call = async (id, input) => {
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(input) }],
      signal: new AbortController().signal,
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, `missing tool result for ${id}`);
    return hit.result;
  };

  try {
    const clear0 = await call(`${base}-clear0`, { action: 'clear' });
    assert.equal(clear0.isError, false, clear0.error?.message);
    assert.equal(clear0.value.ok, true);

    const missing = await call(`${base}-missing`, { action: 'mask', data, masking: true });
    assert.equal(missing.isError, false, missing.error?.message);
    assert.equal(missing.value.ok, false);
    assert.equal(missing.value.reason, 'missing-masking-rules');
    assert.equal(missing.value.maskedText, undefined);

    let assembled = await ctx.systemPrompt.assemble({});
    let assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), false);

    const positive = await call(`${base}-positive`, { action: 'mask', data, rules, masking: true });
    assert.equal(positive.isError, false, positive.error?.message);
    assert.equal(positive.value.ok, true);
    assert.equal(positive.value.maskedText, maskedExpected);
    assert.equal(positive.value.maskedText.includes('SYN-PII-NAME-001'), false);
    assert.equal(positive.value.log.applied, true);
    assert.equal(positive.value.log.totalMatches, 2);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(maskedExpected), true);
    assert.equal(assembledText.includes('SYN-PII-NAME-001'), false);
    assert.equal(assembledText.includes('SYN-PHI-ID-7788'), false);

    const negative = await call(`${base}-negative`, { action: 'mask', data, rules, masking: false });
    assert.equal(negative.isError, false, negative.error?.message);
    assert.equal(negative.value.ok, true);
    assert.equal(negative.value.maskedText, data);
    assert.equal(negative.value.log.applied, false);

    assembled = await ctx.systemPrompt.assemble({});
    assembledText = JSON.stringify(assembled);
    assert.equal(assembledText.includes(data), true);
    assert.equal(assembledText.includes(maskedExpected), false);
  } finally {
    try {
      await ctx.tools.execute({
        calls: [{ type: 'tool-call', id: `${base}-clear-final`, name: toolName, arguments: JSON.stringify({ action: 'clear' }) }],
        signal: new AbortController().signal,
      });
    } catch (_error) {}
  }
}
