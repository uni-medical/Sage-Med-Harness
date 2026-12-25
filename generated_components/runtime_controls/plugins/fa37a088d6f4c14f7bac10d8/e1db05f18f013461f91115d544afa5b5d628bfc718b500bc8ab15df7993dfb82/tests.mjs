// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedPeerIds, buildPeerView, selectSourceRound, toolName } from './index.mjs';

const agents5 = ['a1', 'a2', 'a3', 'a4', 'a5'];
const priorR0 = { a1: 'one', a2: 'two', a3: 'self-three', a4: 'four', a5: 'five' };

test('positive', () => {
  const state = { topology: 'Layers', agents: agents5, round: 'r1', prior: { r0: priorR0 } };
  const view = buildPeerView(state, 'a3');
  assert.equal(view.active, true);
  assert.equal(view.sourceRound, 'r0');
  assert.deepEqual(view.peers, [{ agentId: 'a2', text: 'two' }]);
  assert.ok(view.text.includes('a2: two'));
  assert.ok(!view.text.includes('a1: one'));
  assert.ok(!view.text.includes('a4: four'));
  assert.ok(!view.text.includes('a5: five'));
  assert.ok(!view.text.includes('a3: self-three'));
});

test('negative', () => {
  const state = { topology: null, agents: agents5, round: 'r1', prior: { r0: priorR0 } };
  const view = buildPeerView(state, 'a3');
  assert.equal(view.active, false);
  assert.deepEqual(view.peers, []);
  assert.equal(view.text, '');
});

test('topology visibility sets', () => {
  assert.deepEqual(allowedPeerIds('SharedPool', 'a1', agents5), ['a2', 'a3', 'a4', 'a5']);
  assert.deepEqual(allowedPeerIds('Decentralized', 'a1', agents5), ['a5', 'a2']);
  assert.deepEqual(allowedPeerIds('Decentralized', 'a3', agents5), ['a2', 'a4']);
  assert.deepEqual(allowedPeerIds('Layers', 'a1', agents5), []);
  assert.deepEqual(allowedPeerIds('Layers', 'a4', agents5), ['a3']);
  assert.deepEqual(allowedPeerIds('Centralized', 'a1', agents5), ['a2', 'a3', 'a4', 'a5']);
  assert.deepEqual(allowedPeerIds('Centralized', 'a3', agents5), ['a1']);
});

test('r1 and r2 trigger with immediate prior round', () => {
  assert.equal(selectSourceRound('r1'), 'r0');
  assert.equal(selectSourceRound('r2'), 'r1');
  assert.equal(selectSourceRound('r0'), null);
  assert.equal(selectSourceRound('agg'), null);
  const state = { topology: 'SharedPool', agents: agents5, round: 'r2', prior: { r1: { a4: 'r1-peer4' }, r0: { a4: 'r0-peer4' } } };
  const view = buildPeerView(state, 'a1');
  assert.equal(view.sourceRound, 'r1');
  assert.deepEqual(view.peers, [{ agentId: 'a4', text: 'r1-peer4' }]);
  const off = buildPeerView({ topology: 'SharedPool', agents: agents5, round: 'r0', prior: { r0: { a4: 'r0-peer4' } } }, 'a1');
  assert.deepEqual(off.peers, []);
});

test('missing peer outputs are not fabricated', () => {
  const state = { topology: 'SharedPool', agents: agents5, round: 'r1', prior: { r0: { a2: 'two', a4: '' } } };
  const view = buildPeerView(state, 'a1');
  assert.deepEqual(view.peers, [{ agentId: 'a2', text: 'two' }]);
  assert.ok(!view.text.includes('a3:'));
  assert.ok(!view.text.includes('a4:'));
});

test('invalid inputs fail closed', () => {
  assert.deepEqual(allowedPeerIds('Unknown', 'a1', agents5), []);
  assert.deepEqual(allowedPeerIds('SharedPool', 'z9', agents5), []);
  assert.deepEqual(allowedPeerIds('Layers', 'a1', ['a1', 'a1']), []);
  assert.equal(buildPeerView(null, 'a1').text, '');
  assert.equal(buildPeerView({ topology: 'Layers', agents: agents5, round: 'r1', prior: { r0: priorR0 } }, 'z9').text, '');
});

export async function runtimeCheck(ctx, assert) {
  const tag = globalThis.crypto.randomUUID();
  const a1 = `chk-${tag}-a1`;
  const a2 = `chk-${tag}-a2`;
  const a3 = `chk-${tag}-a3`;
  const a4 = `chk-${tag}-a4`;
  const a5 = `chk-${tag}-a5`;
  const agents = [a1, a2, a3, a4, a5];
  const focus = a3;
  const peerTexts = {
    [a1]: `peer-${tag}-a1`,
    [a2]: `peer-${tag}-a2`,
    [a3]: `peer-${tag}-a3`,
    [a4]: `peer-${tag}-a4`,
    [a5]: `peer-${tag}-a5`
  };
  const priorEntries = [
    { agentId: a1, text: peerTexts[a1] },
    { agentId: a2, text: peerTexts[a2] },
    { agentId: a3, text: peerTexts[a3] },
    { agentId: a4, text: peerTexts[a4] },
    { agentId: a5, text: peerTexts[a5] }
  ];
  const marker = '[topoVis-peer-context]';
  const flattenStrings = (value, seen, out) => {
    if (typeof value === 'string') { out.push(value); return; }
    if (Array.isArray(value)) {
      for (const item of value) flattenStrings(item, seen, out);
      return;
    }
    if (value && typeof value === 'object') {
      if (seen.has(value)) return;
      seen.add(value);
      for (const key of Object.keys(value)) {
        if (key === 'execute') continue;
        flattenStrings(value[key], seen, out);
      }
    }
  };
  const invoke = async (args) => {
    const callId = `topoVis-${tag}-${globalThis.crypto.randomUUID()}`;
    const batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: callId, name: toolName, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal
    });
    const hit = batch.results.find(r => r.callId === callId);
    assert.ok(hit, 'topology visibility tool result missing');
    return hit.result;
  };
  const configure = async (args) => {
    const item = await invoke(args);
    assert.equal(item.isError, false, item.error?.message);
    assert.equal(item.value.ok, true, JSON.stringify(item.value));
    return item.value;
  };
  const assembleText = async () => {
    const assembled = await ctx.systemPrompt.assemble({});
    const out = [];
    flattenStrings(assembled, new Set(), out);
    return out.join('\n');
  };
  try {
    await configure({ reset: true });
    await configure({
      caseId: `case-${tag}`,
      agentId: focus,
      topology: 'Layers',
      agents,
      round: 'r1',
      priorRound: 'r0',
      priorEntries
    });
    const positiveText = await assembleText();
    assert.ok(positiveText.includes(marker), 'missing filtered peer block');
    assert.ok(positiveText.includes(`${a2}: ${peerTexts[a2]}`), 'predecessor output not injected');
    assert.ok(!positiveText.includes(`${a1}: ${peerTexts[a1]}`), 'non-visible peer a1 leaked');
    assert.ok(!positiveText.includes(`${a4}: ${peerTexts[a4]}`), 'non-visible peer a4 leaked');
    assert.ok(!positiveText.includes(`${a5}: ${peerTexts[a5]}`), 'non-visible peer a5 leaked');
    assert.ok(!positiveText.includes(`${focus}: ${peerTexts[focus]}`), 'self output injected as peer');
    await configure({ reset: true });
    await configure({
      caseId: `case-${tag}`,
      agentId: focus,
      agents,
      round: 'r1',
      priorRound: 'r0',
      priorEntries
    });
    const negativeText = await assembleText();
    assert.ok(!negativeText.includes(marker), 'peer block present with filter disabled');
    assert.ok(!negativeText.includes(`${a2}: ${peerTexts[a2]}`), 'peer output injected with filter disabled');
  } finally {
    try { await invoke({ reset: true }); } catch (error) {}
  }
}
