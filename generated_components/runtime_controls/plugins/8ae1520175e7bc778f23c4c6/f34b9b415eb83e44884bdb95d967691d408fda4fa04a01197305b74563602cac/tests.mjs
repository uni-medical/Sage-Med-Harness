// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInsightState,
  parseCandidate,
  configureAdmission,
  admitHypothesis,
  readAcceptedHypotheses,
  renderInsightPrompt,
  extractCheckpointFromSessionEvent,
  TOOL_NAME,
  CHECKPOINT_EVENT_TYPE
} from './index.mjs';

test('positive', () => {
  const initial = createInsightState(true);
  const admitted = admitHypothesis(initial, { id: 'pos-h1', text: 'synthetic signal one', s: 5, r: 2 });
  assert.equal(admitted.admitted, true);
  assert.equal(admitted.reason, 'admitted');
  assert.equal(initial.accepted.length, 0);
  assert.equal(admitted.state.accepted.length, 1);
  const equalScores = admitHypothesis(admitted.state, { id: 'pos-h2', text: 'synthetic signal two', s: 3, r: 3 });
  assert.equal(equalScores.admitted, false);
  assert.equal(equalScores.reason, 'counter-evidence-not-less');
  assert.equal(equalScores.state.accepted.length, 1);
  const counter = admitHypothesis(equalScores.state, { id: 'pos-h3', text: 'synthetic signal three', s: 1, r: 4 });
  assert.equal(counter.admitted, false);
  assert.equal(counter.state.accepted.length, 1);
  const accepted = readAcceptedHypotheses(counter.state);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].id, 'pos-h1');
  assert.equal(accepted[0].s, 5);
  assert.equal(accepted[0].r, 2);
  const prompt = renderInsightPrompt(counter.state);
  assert.ok(prompt.includes('pos-h1'));
  assert.ok(prompt.includes('synthetic signal one'));
  assert.equal(prompt.includes('pos-h2'), false);
  assert.equal(prompt.includes('pos-h3'), false);
});

test('negative', () => {
  const initial = createInsightState(true);
  const withBaseline = admitHypothesis(initial, { id: 'neg-baseline', text: 'baseline synthetic hypothesis', s: 4, r: 1 }).state;
  const disabled = configureAdmission(withBaseline, false);
  const beforeRead = readAcceptedHypotheses(disabled);
  const beforePrompt = renderInsightPrompt(disabled);
  const blocked = admitHypothesis(disabled, { id: 'neg-blocked', text: 'blocked synthetic hypothesis', s: 9, r: 0 });
  assert.equal(blocked.admitted, false);
  assert.equal(blocked.reason, 'disabled');
  assert.equal(blocked.state, disabled);
  assert.equal(blocked.state.accepted.length, 1);
  const afterRead = readAcceptedHypotheses(blocked.state);
  assert.equal(afterRead.length, beforeRead.length);
  assert.equal(afterRead[0].id, 'neg-baseline');
  assert.equal(renderInsightPrompt(blocked.state), beforePrompt);
  const unrelated = extractCheckpointFromSessionEvent({ id: 'session-a' }, { type: 'session/other', data: { candidate: { id: 'ignored' } } });
  assert.equal(unrelated, null);
});

test('configure preserves accepted hypotheses while switching', () => {
  const state = createInsightState(true);
  const accepted = admitHypothesis(state, { id: 'cfg-h1', text: 'configure synthetic', s: 2, r: 1 }).state;
  const disabled = configureAdmission(accepted, false);
  assert.equal(disabled.enabeld, false);
  assert.equal(disabled.accepted.length, 1);
  assert.equal(disabled.accepted[0].id, 'cfg-h1');
  const enabled = configureAdmission(disabled, true);
  assert.equal(enabled.enabeld, true);
  assert.equal(enabled.accepted.length, 1);
});

test('invalid candidate values are rejected', () => {
  assert.throws(() => parseCandidate('{not-json'));
  assert.throws(() => parseCandidate({ id: 'x', text: 'x', s: Number.NaN, r: 1 }));
  assert.throws(() => parseCandidate({ id: '', text: 'x', s: 1, r: 1 }));
  assert.throws(() => parseCandidate({ id: 'x', text: '', s: 1, r: 1 }));
  assert.throws(() => parseCandidate(null));
  const parsed = parseCandidate('{"id":"json-h","text":"json synthetic","s":2,"r":1}');
  assert.equal(parsed.id, 'json-h');
  assert.equal(parsed.s, 2);
});

test('checkpoint extraction requires declared event type', () => {
  const good = extractCheckpointFromSessionEvent(
    { id: 'session-b' },
    { type: CHECKPOINT_EVENT_TYPE, data: { candidate: { id: 'cp-1', text: 'cp synthetic', s: 3, r: 1 } } }
  );
  assert.ok(good);
  assert.equal(good.sessionKey, 'session-b');
  assert.equal(good.candidate.id, 'cp-1');
  const wrong = extractCheckpointFromSessionEvent(
    { id: 'session-b' },
    { type: 'other/type', data: { candidate: { id: 'cp-2', text: 'cp synthetic', s: 3, r: 1 } } }
  );
  assert.equal(wrong, null);
});

export async function runtimeCheck(ctx, assert) {
  const prefix = globalThis.crypto.randomUUID();
  const makeId = (label) => prefix + '-' + label;
  const signal = new AbortController().signal;

  async function call(input, label) {
    const id = makeId(label);
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id, name: TOOL_NAME, arguments: JSON.stringify(input) }],
      signal
    });
    const hit = batch.results.find((entry) => entry.callId === id);
    assert.ok(hit, 'missing result for ' + label);
    const item = hit.result;
    assert.equal(item.isError, false, item.error && item.error.message ? item.error.message : 'tool call failed');
    return item.value;
  }

  function assembledText(assembled) {
    const parts = [];
    const append = (value) => {
      if (!Array.isArray(value)) return;
      for (const part of value) {
        if (typeof part === 'string') parts.push(part);
        else if (part && typeof part.text === 'string') parts.push(part.text);
        else if (part && typeof part.content === 'string') parts.push(part.content);
        else if (part && typeof part.value === 'string') parts.push(part.value);
      }
    };
    append(assembled && assembled.sections);
    append(assembled && assembled.contexts);
    return parts.join('\n');
  }

  const acceptedId = makeId('accepted');
  const rejectedId = makeId('rejected');
  const disabledId = makeId('disabled');
  const acceptedText = 'Synthetic accepted hypothesis ' + acceptedId;
  const rejectedText = 'Synthetic rejected hypothesis ' + rejectedId;
  const disabledText = 'Synthetic disabled hypothesis ' + disabledId;

  try {
    await call({ action: 'configure', enabeld: true }, 'switch-on');
    const accepted = await call({ action: 'submit', candidate: { id: acceptedId, text: acceptedText, s: 7, r: 2 } }, 'submit-accepted');
    assert.equal(accepted.admitted, true);
    const rejected = await call({ action: 'submit', candidate: { id: rejectedId, text: rejectedText, s: 2, r: 2 } }, 'submit-rejected');
    assert.equal(rejected.admitted, false);

    const afterPositive = await call({ action: 'read' }, 'read-positive');
    const idsAfterPositive = afterPositive.accepted.map((item) => item.id);
    assert.equal(idsAfterPositive.includes(acceptedId), true);
    assert.equal(idsAfterPositive.includes(rejectedId), false);
    const assembledPositive = await ctx.systemPrompt.assemble({});
    const positiveText = assembledText(assembledPositive);
    assert.equal(positiveText.includes(acceptedId), true);
    assert.equal(positiveText.includes(rejectedId), false);

    await call({ action: 'configure', enabeld: false }, 'switch-off');
    const beforeDisabled = await call({ action: 'read' }, 'read-before-disabled');
    const blocked = await call({ action: 'submit', candidate: { id: disabledId, text: disabledText, s: 9, r: 0 } }, 'submit-disabled');
    assert.equal(blocked.admitted, false);
    assert.equal(blocked.reason, 'disabled');
    const afterDisabled = await call({ action: 'read' }, 'read-after-disabled');
    assert.equal(afterDisabled.accepted.length, beforeDisabled.accepted.length);
    const beforeDisabledIds = beforeDisabled.accepted.map((item) => item.id);
    const afterDisabledIds = afterDisabled.accepted.map((item) => item.id);
    assert.equal(afterDisabledIds.includes(disabledId), false);
    for (let index = 0; index < beforeDisabledIds.length; index += 1) {
      assert.equal(afterDisabledIds[index], beforeDisabledIds[index]);
    }
    const assembledDisabled = await ctx.systemPrompt.assemble({});
    assert.equal(assembledText(assembledDisabled).includes(disabledId), false);
  } finally {
    await call({ action: 'configure', enabeld: true }, 'switch-restore').catch(() => {});
  }
}
