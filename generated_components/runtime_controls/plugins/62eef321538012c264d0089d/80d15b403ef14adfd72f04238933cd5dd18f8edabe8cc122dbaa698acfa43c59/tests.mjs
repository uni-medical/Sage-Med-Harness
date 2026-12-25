// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMOTION_AWARE_MODE,
  BASELINE_MODE,
  EMOTION_INPUT_TOOL_NAME,
  normalizeConfig,
  parseEmotionOutput,
  resolveEmotionCondition
} from './index.mjs';

test('positive', () => {
  const cfg = {
    validEmotions: ['anxious', 'hopeful'],
    neutralContext: 'synthetic-neutral-context',
    toneInstruction: 'synthetic-supportive-tone'
  };

  const valid = resolveEmotionCondition({ rawEmotionOutput: 'anxious', mode: EMOTION_AWARE_MODE }, cfg);
  assert.equal(valid.enabled, true);
  assert.equal(valid.usedNeutralContext, false);
  assert.equal(valid.parsedEmotion, 'anxious');
  assert.ok(valid.promptText.includes('Emotional context: anxious'));
  assert.ok(valid.promptText.includes('synthetic-supportive-tone'));
  assert.equal(valid.promptText.includes('synthetic-neutral-context'), false);

  const invalidRaw = 'anxious because synthetic-extra-detail';
  const invalid = resolveEmotionCondition({ rawEmotionOutput: invalidRaw, mode: EMOTION_AWARE_MODE }, cfg);
  assert.equal(invalid.enabled, true);
  assert.equal(invalid.usedNeutralContext, true);
  assert.equal(invalid.promptText.includes(invalidRaw), false);
  assert.ok(invalid.promptText.includes('Emotional context: synthetic-neutral-context'));
  assert.equal(invalid.promptText.includes('anxious'), false);

  const basel = resolveEmotionCondition({ rawEmotionOutput: 'anxious', mode: BASELINE_MODE }, cfg);
  assert.equal(basel.enabled, true);
  assert.equal(basel.promptText, '');
  assert.equal(basel.usedNeutralContext, false);
  assert.equal(basel.parsedEmotion, null);
});

test('negative', () => {
  const cfg = {
    en: false,
    validEmotions: ['anxious'],
    neutralContext: 'synthetic-neutral-context',
    toneInstruction: 'synthetic-supportive-tone'
  };
  const invalidRaw = 'synthetic-invalid-output';
  const aware = resolveEmotionCondition({ rawEmotionOutput: invalidRaw, mode: EMOTION_AWARE_MODE }, cfg);
  assert.equal(aware.enabled, false);
  assert.equal(aware.usedNeutralContext, false);
  assert.equal(aware.promptText, '');

  const valid = resolveEmotionCondition({ rawEmotionOutput: 'anxious', mode: EMOTION_AWARE_MODE }, cfg);
  assert.equal(valid.enabled, false);
  assert.equal(valid.promptText, '');

  const basel = resolveEmotionCondition({ rawEmotionOutput: 'anxious', mode: BASELINE_MODE }, cfg);
  assert.equal(basel.enabled, false);
  assert.equal(basel.promptText, '');
});

test('defaults follow the paper literals and parsing rejects explanation', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.en, true);
  assert.ok(defaults.validEmotions.includes('anxious'));
  assert.equal(defaults.neutralContext, 'neutral');
  assert.equal(defaults.toneInstruction, 'Adjust response tone and phrasing to be supportive and appropriate.');

  assert.equal(parseEmotionOutput('anxious', ['anxious', 'hopeful']), 'anxious');
  assert.equal(parseEmotionOutput('  hopeful \n', ['anxious', 'hopeful']), 'hopeful');
  assert.equal(parseEmotionOutput('anxious, because synthetic', ['anxious', 'hopeful']), null);
  assert.equal(parseEmotionOutput('anxious hopeful', ['anxious', 'hopeful']), null);
  assert.equal(parseEmotionOutput('Anxious', ['anxious', 'hopeful']), null);
  assert.equal(parseEmotionOutput('', ['anxious']), null);
  assert.equal(parseEmotionOutput(42, ['anxious']), null);
});

test('invalid configuration stops the intervention', () => {
  const bad = { validEmotions: 'anxious', neutralContext: 'synthetic-neutral', toneInstruction: 'synthetic-tone' };
  const cfg = normalizeConfig(bad);
  assert.ok(cfg.configErrors.length > 0);
  const out = resolveEmotionCondition({ rawEmotionOutput: 'anxious', mode: EMOTION_AWARE_MODE }, bad);
  assert.equal(out.enabled, false);
  assert.equal(out.promptText, '');
  assert.equal(out.usedNeutralContext, false);
});

export async function runtimeCheck(ctx, assert) {
  const suffix = globalThis.crypto.randomUUID();

  const callInput = async (rawEmotionOutput, mode, id) => {
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id,
        name: EMOTION_INPUT_TOOL_NAME,
        arguments: JSON.stringify({ rawEmotionOutput, mode })
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === id);
    assert.ok(hit, `missing tool result ${id}`);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message);
    return item.value;
  };

  const assembledText = async () => JSON.stringify(await ctx.systemPrompt.assemble({}));

  try {
    const invalidRaw = `synthetic-invalid-emotion-output-${suffix}`;
    const invalidId = `emotion-invalid-${suffix}`;
    const recInvalid = await callInput(invalidRaw, EMOTION_AWARE_MODE, invalidId);
    assert.equal(recInvalid.recorded, true, 'invalid raw input must still be recorded for neutral fallback');
    let flat = await assembledText();
    assert.ok(flat.includes('Emotional context: neutral'), 'aware invalid output should assemble neutral context');
    assert.equal(flat.includes(invalidRaw), false, 'invalid raw output must not be echoed into the prompt');

    const validId = `emotion-valid-${suffix}`;
    const recValid = await callInput('anxious', EMOTION_AWARE_MODE, validId);
    assert.equal(recValid.recorded, true, 'valid emotion input should be recorded');
    flat = await assembledText();
    assert.ok(flat.includes('Emotional context: anxious'), 'aware valid output should assemble the emotion label');
    assert.ok(flat.includes('Adjust response tone and phrasing to be supportive and appropriate.'), 'aware valid output should assemble the tone instruction');

    const baseId = `emotion-baseline-${suffix}`;
    const recBase = await callInput('anxious', BASELINE_MODE, baseId);
    assert.equal(recBase.recorded, true, 'baseline input should be accepted and suppress emotion content');
    flat = await assembledText();
    assert.equal(flat.includes('Emotional context:'), false, 'baseline prompt must not contain the context block');
    assert.equal(flat.includes('anxious'), false, 'baseline prompt must not carry the emotion value');
    assert.equal(flat.includes('Adjust response tone and phrasing to be supportive and appropriate.'), false, 'baseline prompt must not carry the emotion tone instruction');
  } finally {
    try {
      const cleanupId = `emotion-cleanup-${suffix}`;
      await ctx.tools.execute({
        calls: [{
          type: 'tool-call',
          id: cleanupId,
          name: EMOTION_INPUT_TOOL_NAME,
          arguments: JSON.stringify({ rawEmotionOutput: '', mode: BASELINE_MODE })
        }],
        signal: new AbortController().signal
      });
    } catch (_error) {
      // Ensure the shared default session slot is returned to baseline when possible.
    }
  }
}