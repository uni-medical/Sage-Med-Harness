// LOCKED: false
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { name, buildCheckerPrompt, decideHandoff, resolveInitialEnabled } from './index.mjs';

test('positive', () => {
  const draft = 'Synthetic initial draft ' + globalThis.crypto.randomUUID();
  const handoffId = 'handoff-' + globalThis.crypto.randomUUID();
  const decision = decideHandoff(true, draft);
  assert.equal(decision.action, 'handoff');
  const prompt = buildCheckerPrompt(draft, handoffId);
  assert.ok(prompt.includes(draft));
  assert.ok(prompt.includes(handoffId));
  assert.ok(prompt.includes('factual claims'));
  assert.ok(prompt.includes('inconsistencies'));
  assert.ok(prompt.includes('final version'));
  assert.ok(prompt.includes('orchestrationFactCheckerSubmit'));
});

test('negative', () => {
  const draft = 'Synthetic initial draft ' + globalThis.crypto.randomUUID();
  const decision = decideHandoff(false, draft);
  assert.equal(decision.action, 'disabled');
  assert.equal(decision.finalRecommendation, draft);
  assert.equal(decision.checkerPrompt, undefined);
});

test('initial switch defaults off and validates type', () => {
  assert.equal(resolveInitialEnabled(undefined), false);
  assert.equal(resolveInitialEnabled(false), false);
  assert.equal(resolveInitialEnabled(true), true);
  assert.throws(() => resolveInitialEnabled('true'));
  assert.throws(() => resolveInitialEnabled(1));
});

test('handoff rejects invalid inputs', () => {
  assert.throws(() => decideHandoff(true, ''));
  assert.throws(() => decideHandoff(true, '   '));
  assert.throws(() => decideHandoff('yes', 'draft'));
  assert.throws(() => buildCheckerPrompt('draft', ''));
});

test('checker prompt ignores extra prior context arguments', () => {
  const marker = 'PRIOR-TRACE-' + globalThis.crypto.randomUUID();
  const prompt = buildCheckerPrompt('Synthetic draft', 'handoff-id', marker);
  assert.ok(!prompt.includes(marker));
});

export async function runtimeCheck(ctx, assert) {
  const runTool = async (toolName, args) => {
    const callId = 'rc-' + globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find((r) => r.callId === callId);
    assert.ok(hit, 'missing result for ' + toolName);
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  };
  const initial = await runTool('orchestrationFactCheckerSwitch', {});
  const initialEnabled = initial.enabled === true;
  let activeHandoffId = null;
  try {
    await runTool('orchestrationFactCheckerSwitch', { enabled: false });
    const draftOff = 'Synthetic draft off ' + globalThis.crypto.randomUUID();
    const off = await runTool('orchestrationFactCheckerHandoff', { draft: draftOff });
    assert.equal(off.checkerUsed, false);
    assert.equal(off.status, 'disabled');
    assert.equal(off.finalRecommendation, draftOff);
    assert.equal(off.checkerSessionId ?? null, null);

    await runTool('orchestrationFactCheckerSwitch', { enabled: true });
    const marker = 'PRIOR-ORCHESTRATOR-TRACE-' + globalThis.crypto.randomUUID();
    const draftOn = 'Synthetic draft on ' + globalThis.crypto.randomUUID();
    const on = await runTool('orchestrationFactCheckerHandoff', { draft: draftOn });
    activeHandoffId = on.handoffId;
    assert.equal(on.checkerUsed, true);
    assert.equal(on.status, 'checking');
    assert.ok(typeof on.checkerSessionId === 'string' && on.checkerSessionId.startsWith(name + ':checker:'));
    assert.ok(on.isolationView && on.isolationView.checkerSessionId === on.checkerSessionId);
    assert.ok(on.isolationView.injectedPrompt.includes(draftOn));
    assert.ok(!on.isolationView.injectedPrompt.includes(marker));
  } finally {
    if (activeHandoffId) {
      try { await runTool('orchestrationFactCheckerCancel', { handoffId: activeHandoffId }); } catch {}
    }
    try { await runTool('orchestrationFactCheckerSwitch', { enabled: initialEnabled }); } catch {}
  }
}