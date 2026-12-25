// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createState,
  normalizeConfig,
  recordContextWindow,
  summarizeText,
  promptFragmentForState,
  DEFAULT_MAX_CONTEXT_CHARS,
  DEFAULT_MAX_EVENT_CHARS,
  TOOL_NAME
} from './index.mjs';

const NL = String.fromCharCode(10);

function assembleText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(assembleText).join(NL);
  if (value && typeof value === 'object') {
    const pieces = [];
    for (const key of ['sections', 'contexts', 'variables', 'tools']) {
      if (key in value) pieces.push(assembleText(value[key]));
    }
    if (!pieces.length) return Object.values(value).map(assembleText).join(NL);
    return pieces.join(NL);
  }
  return '';
}

test('positive', () => {
  const settings = normalizeConfig({});
  const marker = 'result: keep-alpha-7';
  const longContext = [
    ('background detail line').repeat(60),
    marker,
    ('tail detail line').repeat(40)
  ].join(NL);
  assert.ok(longContext.length > settings.contextThreshold);
  const out = recordContextWindow(createState(), { context: longContext }, settings);
  assert.equal(out.result.contextCompressed, true);
  assert.ok(out.result.windowLengthAfter < out.result.windowLengthBefore);
  assert.equal(out.state.units.length, 1);
  assert.equal(out.state.units[0].type, 'context-window-summary');
  assert.equal(out.state.units[0].inject, true);
  assert.ok(out.result.promptFragment.includes(marker), out.result.promptFragment);
  assert.ok(promptFragmentForState(out.state).includes(marker));
});

test('negative', () => {
  const settings = normalizeConfig({});
  const marker = 'result: keep-beta-7';
  const shortContext = ['short background', marker].join(NL);
  assert.ok(shortContext.length < settings.contextThreshold);
  const out = recordContextWindow(createState(), { context: shortContext }, settings);
  assert.equal(out.result.contextCompressed, false);
  assert.equal(out.result.windowLengthAfter, shortContext.length);
  assert.equal(out.state.units.length, 1);
  assert.equal(out.state.units[0].inject, false);
  assert.equal(promptFragmentForState(out.state), '');
});

test('threshold boundary', () => {
  const settings = normalizeConfig({});
  const at = 'a'.repeat(settings.contextThreshold);
  const outAt = recordContextWindow(createState(), { context: at }, settings);
  assert.equal(outAt.result.contextCompressed, false);
  assert.equal(outAt.result.windowLengthAfter, settings.contextThreshold);
  assert.equal(promptFragmentForState(outAt.state), '');
  const outOver = recordContextWindow(createState(), { context: at + 'b' }, settings);
  assert.equal(outOver.result.contextCompressed, true);
  assert.ok(outOver.result.windowLengthAfter < outOver.result.windowLengthBefore);
});

test('lengthy event output', () => {
  const settings = normalizeConfig({});
  const marker = 'result: event-gamma-9';
  const raw = [
    ('tool log line').repeat(120),
    marker,
    ('end line').repeat(30)
  ].join(NL);
  assert.ok(raw.length > settings.eventOutputThreshold);
  const out = recordContextWindow(
    createState(),
    { context: 'short context', eventOutput: raw },
    settings
  );
  assert.equal(out.result.eventOutputCompressed, true);
  assert.equal(out.result.contextCompressed, false);
  assert.equal(out.state.units.length, 2);
  assert.equal(out.state.units[1].type, 'event-output-summary');
  assert.equal(out.state.units[1].inject, true);
  assert.ok(out.result.promptFragment.includes(marker));
  assert.ok(out.result.windowLengthAfter < raw.length);
});

test('lengthy event threshold boundary', () => {
  const settings = normalizeConfig({});
  const at = 'e'.repeat(settings.eventOutputThreshold);
  const outAt = recordContextWindow(createState(), { eventOutput: at }, settings);
  assert.equal(outAt.result.eventOutputCompressed, false);
  assert.equal(promptFragmentForState(outAt.state), '');
  const outOver = recordContextWindow(createState(), { eventOutput: at + 'e' }, settings);
  assert.equal(outOver.result.eventOutputCompressed, true);
  assert.ok(outOver.result.windowLengthAfter < outOver.result.windowLengthBefore);
});

test('config fallback', () => {
  const cfg = normalizeConfig({ contextThreshold: 0, eventOutputThreshold: -5 });
  assert.equal(cfg.contextThreshold, DEFAULT_MAX_CONTEXT_CHARS);
  assert.equal(cfg.eventOutputThreshold, DEFAULT_MAX_EVENT_CHARS);
});

test('invalid observation input', () => {
  assert.throws(
    () => recordContextWindow(createState(), { context: 12 }, normalizeConfig({})),
    /context/
  );
  assert.throws(
    () => recordContextWindow(createState(), { eventOutput: null }, normalizeConfig({})),
    /eventOutput/
  );
  assert.throws(
    () => recordContextWindow(createState(), { reset: 'yes' }, normalizeConfig({})),
    /reset/
  );
});

test('summarize keeps key result and shortens text', () => {
  const source = [('pad line').repeat(70), 'result: keep-delta-3', ('end').repeat(40)].join(NL);
  const out = summarizeText(source, 120);
  assert.ok(out.length <= 120);
  assert.ok(out.includes('result: keep-delta-3'));
  assert.ok(out.length < source.length);
});

export async function runtimeCheck(ctx, assert) {
  const uniqueId = globalThis.crypto.randomUUID();
  const settings = normalizeConfig({});

  async function call(input, label) {
    const callId = 'cmc-' + label + '-' + uniqueId;
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: TOOL_NAME,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing tool result for ' + label);
    const item = hit.result;
    assert.ok(item, 'missing result item for ' + label);
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const fillCount = Math.max(40, Math.ceil((settings.contextThreshold + 100) / 28));
  const longContext = [
    ('runtime background detail line').repeat(fillCount),
    'result: ' + uniqueId + ' keep-runtime-key',
    ('runtime tail line').repeat(20)
  ].join(NL);

  const eventFillCount = Math.max(20, Math.ceil((settings.eventOutputThreshold + 80) / 20));
  const eventRaw = [
    ('runtime event line').repeat(eventFillCount),
    'result: ' + uniqueId + ' keep-event-key',
    ('runtime event tail').repeat(12)
  ].join(NL);

  try {
    const shortText = 'runtime small context ' + uniqueId;
    const neg = await call({ reset: true, context: shortText }, 'neg');
    assert.equal(neg.contextCompressed, false);
    assert.equal(neg.promptFragment, '');
    const negAssembled = await ctx.systemPrompt.assemble({});
    const negText = assembleText(negAssembled);
    assert.equal(negText.includes(uniqueId), false);

    assert.ok(longContext.length > settings.contextThreshold);
    const pos = await call({ reset: true, context: longContext }, 'pos');
    assert.equal(pos.contextCompressed, true);
    assert.ok(pos.windowLengthAfter < pos.windowLengthBefore);
    const marker = 'result: ' + uniqueId + ' keep-runtime-key';
    assert.ok(pos.promptFragment.includes(marker), pos.promptFragment);
    const posAssembled = await ctx.systemPrompt.assemble({});
    const posText = assembleText(posAssembled);
    assert.ok(posText.includes(marker));

    assert.ok(eventRaw.length > settings.eventOutputThreshold);
    const ev = await call({ reset: true, context: 'runtime short context', eventOutput: eventRaw }, 'ev');
    assert.equal(ev.eventOutputCompressed, true);
    const eventMarker = 'result: ' + uniqueId + ' keep-event-key';
    assert.ok(ev.promptFragment.includes(eventMarker), ev.promptFragment);
    const evAssembled = await ctx.systemPrompt.assemble({});
    const evText = assembleText(evAssembled);
    assert.ok(evText.includes(eventMarker));
  } finally {
    try {
      await call({ reset: true }, 'clean');
    } catch {}
  }
}