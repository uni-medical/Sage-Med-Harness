// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TASKS_PER_CYCLE,
  createWorldModel,
  recordCycle,
  queryWorldModel,
  renderWorldModelContext,
  resolveScopeKey
} from './index.mjs';

function task(summary, sourceRef) {
  return { summary, sourceRef };
}

function mustThrow(action, label, fragment) {
  let caught = null;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, label);
  if (fragment) {
    assert.ok(caught.message.includes(fragment), `${label}: expected message to include ${fragment}`);
  }
}

function collectStrings(value, seen = new Set(), out = []) {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return out;
  seen.add(value);
  for (const key of Object.keys(value)) {
    collectStrings(value[key], seen, out);
  }
  return out;
}

test('positive', () => {
  const initial = createWorldModel();
  const updated = recordCycle(initial, {
    objective: 'verify stable file state',
    tasks: [task('Repeated equal inputs produce equal state values.', 'code:artifact/check-1')]
  });
  const promptText = renderWorldModelContext(updated, { objective: 'stable file state' });
  assert.equal(updated.entries.length, 1, 'one consolidated cycle must be retained');
  assert.ok(promptText.includes('Repeated equal inputs'), 'next-step context must include the accumulated claim');
  assert.ok(promptText.includes('code:artifact/check-1'), 'next-step context must include the claim source');
});

test('negative', () => {
  const state = createWorldModel();
  const promptText = renderWorldModelContext(state, { objective: 'stable file state' });
  assert.equal(promptText, '', 'without consolidation no world-model text is injected');
});

test('recordCycle appends cycles and preserves prior entries', () => {
  const start = createWorldModel();
  const one = recordCycle(start, {
    objective: 'track file state',
    tasks: [task('First summary', 'code:a')]
  });
  const two = recordCycle(one, {
    tasks: [task('Second summary', 'doc:b')]
  });
  assert.equal(start.entries.length, 0, 'original state must stay unchanged');
  assert.equal(one.entries.length, 1, 'first state must contain one cycle');
  assert.equal(two.entries.length, 2, 'second state must contain two cycles');
  assert.equal(two.entries[0].cycle, 1, 'first cycle number must be 1');
  assert.equal(two.entries[1].cycle, 2, 'second cycle number must be 2');
  assert.equal(two.objective, 'track file state', 'objective must carry over when omitted');
  assert.deepEqual(two.entries[1].tasks, [{ summary: 'Second summary', sourceRef: 'doc:b' }]);
});

test('recordCycle enforces the ten-task default boundary and required source links', () => {
  const tasks10 = [];
  for (let index = 0; index < MAX_TASKS_PER_CYCLE; index++) {
    tasks10.push(task(`summary ${index}`, `code:${index}`));
  }
  const state = recordCycle(createWorldModel(), { tasks: tasks10 });
  assert.equal(state.entries[0].tasks.length, 10, 'ten tasks must be accepted');
  mustThrow(() => recordCycle(createWorldModel(), { tasks: [] }), 'zero tasks must be rejected', '1 to 10');
  const tasks11 = [...tasks10, task('one too many', 'code:overflow')];
  mustThrow(() => recordCycle(createWorldModel(), { tasks: tasks11 }), 'more than ten tasks must be rejected', '1 to 10');
  mustThrow(() => recordCycle(createWorldModel(), { tasks: [{ summary: 'missing source' }] }), 'missing source must be rejected', 'sourceRef');
  mustThrow(() => recordCycle(createWorldModel(), { tasks: [{ summary: '   ', sourceRef: 'code:a' }] }), 'blank summary must be rejected', 'summary');
  mustThrow(() => recordCycle(createWorldModel(), { objective: 7, tasks: [task('valid', 'code:valid')] }), 'non-string objective must be rejected', 'objective');
});

test('queryWorldModel ranks by objective overlap while keeping all entries', () => {
  let state = createWorldModel();
  state = recordCycle(state, { objective: 'alpha settings', tasks: [task('Alpha claim', 'code:alpha')] });
  state = recordCycle(state, { objective: 'beta metrics', tasks: [task('Beta claim', 'code:beta')] });
  const byBeta = queryWorldModel(state, 'beta metrics');
  assert.equal(byBeta.length, 2, 'all accumulated entries must remain available');
  assert.equal(byBeta[0].cycle, 2, 'beta cycle must rank first for a beta objective');
  const byAlpha = queryWorldModel(state, 'alpha settings');
  assert.equal(byAlpha[0].cycle, 1, 'alpha cycle must rank first for an alpha objective');
});

test('renderWorldModelContext changes ordering with the current objective', () => {
  let state = createWorldModel();
  state = recordCycle(state, { objective: 'alpha settings', tasks: [task('Alpha claim', 'code:alpha')] });
  state = recordCycle(state, { objective: 'beta metrics', tasks: [task('Beta claim', 'code:beta')] });
  const text = renderWorldModelContext(state, { objective: 'beta metrics' });
  assert.ok(text.includes('Alpha claim'), 'all accumulated claims must be present without a capacity rule');
  assert.ok(text.includes('Beta claim'), 'all accumulated claims must be present without a capacity rule');
  assert.ok(text.indexOf('Alpha claim') > text.indexOf('Beta claim'), 'beta claim must be injected before alpha claim for a beta objective');
});

test('resolveScopeKey prefers explicit session fields and isolates the default scope', () => {
  assert.equal(resolveScopeKey({}), 'default');
  assert.equal(resolveScopeKey({ sessionId: 's-1', agent: { session: { id: 's-2' } } }), 's-1');
  assert.equal(resolveScopeKey({ agent: { session: { id: 's-2' } } }), 's-2');
  assert.equal(resolveScopeKey({ session: { id: 's-3' } }), 's-3');
});

export async function runtimeCheck(ctx, assert) {
  const marker = 'ctxmem-check-' + globalThis.crypto.randomUUID();
  const objective = 'context memory check ' + marker;
  const sourceRef = 'code:check/' + marker;
  const toolName = 'contextMemoryRecordCycle';

  const beforeAssembly = await ctx.systemPrompt.assemble({});
  const beforeText = collectStrings(beforeAssembly?.sections ?? beforeAssembly).join('\n');
  assert.equal(beforeText.includes(marker), false, 'the check marker must be absent before consolidation');

  const callId = 'call-' + marker;
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: toolName,
      arguments: JSON.stringify({
        objective,
        tasks: [{ summary: marker, sourceRef }]
      })
    }],
    signal: new AbortController().signal
  });
  const hit = batch.results.find(result => result.callId === callId);
  assert.ok(hit, 'the record tool result must be present in the batch');
  const item = hit.result;
  assert.equal(item.isError, false, item.error?.message);
  assert.equal(item.value?.recorded, true, 'the cycle must be recorded');
  assert.equal(item.value?.taskCount, 1, 'one task summary must be stored');
  assert.equal(item.value?.cycleCount, item.value?.cycle, 'the recorded cycle must be the latest cycle');

  const afterAssembly = await ctx.systemPrompt.assemble({});
  const afterText = collectStrings(afterAssembly?.sections ?? afterAssembly).join('\n');
  assert.ok(afterText.includes(marker), 'the next assembled prompt must include the accumulated claim');
  assert.ok(afterText.includes(sourceRef), 'the next assembled prompt must include the source link');
}
