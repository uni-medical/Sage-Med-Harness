// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, stepController } from './index.mjs';

test('positive', () => {
  const facts = { x: { status: 'unknown' } };
  const domain = {
    categories: ['low', 'mid'],
    table: [
      { values: { x: 0 }, category: 'low' },
      { values: { x: 1 }, category: 'mid' }
    ]
  };
  const first = stepController({ facts, domain, askable: ['x'] });
  assert.equal(first.decision.action, 'ask');
  assert.equal(first.decision.question, 'x');
  assert.equal(first.decision.terminal, false);
  assert.deepEqual(first.state.asked, ['x']);

  const second = stepController({
    facts: { x: { status: 'present', value: 0 } },
    domain: { categories: ['low', 'mid'], table: [{ values: {}, category: 'low' }] },
    askable: ['x'],
    asked: first.state.asked
  });
  assert.equal(second.decision.action, 'allow');
  assert.equal(second.decision.category, 'low');
  assert.equal(second.decision.terminal, false);
});

test('negative', () => {
  const determined = stepController({
    facts: { x: { status: 'unknown' } },
    domain: {
      categories: ['low', 'high'],
      table: [
        { values: { x: 0 }, category: 'low' },
        { values: { x: 1 }, category: 'low' }
      ]
    },
    askable: ['x']
  });
  assert.equal(determined.decision.action, 'allow');
  assert.equal(determined.decision.category, 'low');
  assert.deepEqual(determined.state.asked, []);

  const noQuestion = stepController({
    facts: { y: { status: 'unknown' } },
    domain: {
      categories: ['low', 'high'],
      table: [
        { values: { y: 0 }, category: 'low' },
        { values: { y: 1 }, category: 'high' }
      ]
    },
    askable: []
  });
  assert.equal(noQuestion.decision.action, 'abstain');
  assert.equal(noQuestion.decision.question, undefined);
  assert.equal(noQuestion.decision.terminal, true);
});

test('decision relevance requires a category change for a fixed completion of other unknowns', () => {
  const facts = {
    a: { status: 'unknown' },
    b: { status: 'unknown' },
    c: { status: 'unknown' }
  };
  const domain = {
    categories: ['low', 'high'],
    table: [
      { values: { a: 0, b: 0, c: 0 }, category: 'low' },
      { values: { a: 0, b: 0, c: 1 }, category: 'low' },
      { values: { a: 0, b: 1, c: 0 }, category: 'low' },
      { values: { a: 0, b: 1, c: 1 }, category: 'low' },
      { values: { a: 1, b: 0, c: 0 }, category: 'low' },
      { values: { a: 1, b: 0, c: 1 }, category: 'low' },
      { values: { a: 1, b: 1, c: 0 }, category: 'high' },
      { values: { a: 1, b: 1, c: 1 }, category: 'high' }
    ]
  };
  const result = analyse({ facts, domain, askable: ['a', 'b', 'c'] });
  assert.deepEqual(result.relevantUnknowns, ['a', 'b']);
  assert.deepEqual(result.possibleCategories, ['low', 'high']);
  assert.equal(result.determined, false);
});

test('one ask per step in askable order and stop when no unasked relevant input remains', () => {
  const facts = { a: { status: 'unknown' }, b: { status: 'unknown' } };
  const domain = {
    categories: ['low', 'high'],
    table: [
      { values: { a: 0, b: 0 }, category: 'low' },
      { values: { a: 0, b: 1 }, category: 'low' },
      { values: { a: 1, b: 0 }, category: 'low' },
      { values: { a: 1, b: 1 }, category: 'high' }
    ]
  };
  const first = stepController({ facts, domain, askable: ['b', 'a'] });
  assert.equal(first.decision.action, 'ask');
  assert.equal(first.decision.question, 'b');
  assert.deepEqual(first.state.asked, ['b']);

  const second = stepController({ facts, domain, askable: ['b', 'a'], asked: first.state.asked });
  assert.equal(second.decision.action, 'ask');
  assert.equal(second.decision.question, 'a');
  assert.deepEqual(second.state.asked, ['b', 'a']);

  const third = stepController({ facts, domain, askable: ['b', 'a'], asked: second.state.asked });
  assert.equal(third.decision.action, 'abstain');
  assert.equal(third.decision.terminal, true);
  assert.deepEqual(third.state.asked, ['b', 'a']);
});

test('answers recompute the view and allow immediately when the category is determined', () => {
  const initialFacts = { a: { status: 'unknown' }, b: { status: 'unknown' } };
  const initialDomain = {
    categories: ['low', 'high'],
    table: [
      { values: { a: 0, b: 0 }, category: 'low' },
      { values: { a: 0, b: 1 }, category: 'low' },
      { values: { a: 1, b: 0 }, category: 'low' },
      { values: { a: 1, b: 1 }, category: 'high' }
    ]
  };
  const askedB = stepController({ facts: initialFacts, domain: initialDomain, askable: ['b'] });
  assert.equal(askedB.decision.action, 'ask');
  assert.equal(askedB.decision.question, 'b');

  const askedA = stepController({
    facts: { a: { status: 'unknown' }, b: { status: 'present', value: 1 } },
    domain: {
      categories: ['low', 'high'],
      table: [
        { values: { a: 0 }, category: 'low' },
        { values: { a: 1 }, category: 'high' }
      ]
    },
    askable: ['b', 'a'],
    asked: askedB.state.asked
  });
  assert.equal(askedA.decision.action, 'ask');
  assert.equal(askedA.decision.question, 'a');

  const allowed = stepController({
    facts: { a: { status: 'present', value: 1 }, b: { status: 'present', value: 1 } },
    domain: { categories: ['low', 'high'], table: [{ values: {}, category: 'high' }] },
    askable: ['b', 'a'],
    asked: askedA.state.asked
  });
  assert.equal(allowed.decision.action, 'allow');
  assert.equal(allowed.decision.category, 'high');
});

test('terminal policy chooses abstention or the highest-risk possible category', () => {
  const facts = { y: { status: 'unknown' } };
  const domain = {
    categories: ['low', 'mid', 'high'],
    table: [
      { values: { y: 2 }, category: 'high' },
      { values: { y: 0 }, category: 'low' },
      { values: { y: 1 }, category: 'mid' }
    ]
  };
  const abstained = stepController({ facts, domain, askable: [], policy: 'abstain' });
  assert.equal(abstained.decision.action, 'abstain');
  assert.equal(abstained.decision.terminal, true);
  assert.equal(abstained.decision.question, undefined);

  const fallback = stepController({ facts, domain, askable: [], policy: 'fallback' });
  assert.equal(fallback.decision.action, 'fallback');
  assert.equal(fallback.decision.terminal, true);
  assert.equal(fallback.decision.category, 'high');
  assert.deepEqual(fallback.decision.possibleCategories, ['low', 'mid', 'high']);
});

test('invalid states are rejected', () => {
  const unknownX = { x: { status: 'unknown' } };
  assert.throws(() => stepController({
    facts: unknownX,
    domain: { categories: ['low'], table: [] },
    askable: ['x']
  }), /domain\.table/);

  assert.throws(() => stepController({
    facts: unknownX,
    domain: { categories: ['low'], table: [{ values: {}, category: 'low' }] },
    askable: ['x']
  }), /missing unknown input x/);

  assert.throws(() => stepController({
    facts: unknownX,
    domain: { categories: ['low', 'high'], table: [{ values: { x: 0 }, category: 'mid' }] },
    askable: ['x']
  }), /category outside/);

  assert.throws(() => stepController({
    facts: unknownX,
    domain: { categories: ['low'], table: [{ values: { x: 0 }, category: 'low' }] },
    askable: ['x'],
    policy: 'other'
  }), /policy/);

  assert.throws(() => stepController({
    facts: { x: { status: 'present' } },
    domain: { categories: ['low'], table: [{ values: {}, category: 'low' }] }
  }), /must have a value/);

  assert.throws(() => stepController({
    facts: { x: { status: 'bad' } },
    domain: { categories: ['low'], table: [{ values: {}, category: 'low' }] }
  }), /invalid status/);
});

export async function runtimeCheck(ctx, assert) {
  const toolName = 'boundsaskOrchestrationStep';

  async function invoke(input) {
    const callId = globalThis.crypto.randomUUID();
    const batch = await ctx.tools.execute({
      calls: [{
        type: 'tool-call',
        id: callId,
        name: toolName,
        arguments: JSON.stringify(input)
      }],
      signal: new AbortController().signal
    });
    assert.ok(batch && Array.isArray(batch.results), 'tool batch results missing');
    const hit = batch.results.find((item) => item.callId === callId);
    assert.ok(hit, 'tool result missing');
    const item = hit.result;
    assert.equal(item.isError, false, item.error?.message);
    return item.value;
  }

  const taskAsk = 'rc-' + globalThis.crypto.randomUUID();
  const asked = await invoke({
    taskId: taskAsk,
    facts: { x: { status: 'unknown' } },
    domain: {
      categories: ['low', 'high'],
      table: [
        { values: { x: 0 }, category: 'low' },
        { values: { x: 1 }, category: 'high' }
      ]
    },
    askable: ['x'],
    policy: 'abstain'
  });
  assert.equal(asked.action, 'ask');
  assert.equal(asked.question, 'x');

  const allowed = await invoke({
    taskId: taskAsk,
    facts: { x: { status: 'present', value: 0 } },
    domain: { categories: ['low', 'high'], table: [{ values: {}, category: 'low' }] },
    askable: ['x']
  });
  assert.equal(allowed.action, 'allow');
  assert.equal(allowed.category, 'low');

  const taskSequence = 'rc-' + globalThis.crypto.randomUUID();
  const sequenceFacts = { a: { status: 'unknown' }, b: { status: 'unknown' } };
  const sequenceDomain = {
    categories: ['low', 'high'],
    table: [
      { values: { a: 0, b: 0 }, category: 'low' },
      { values: { a: 0, b: 1 }, category: 'low' },
      { values: { a: 1, b: 0 }, category: 'low' },
      { values: { a: 1, b: 1 }, category: 'high' }
    ]
  };
  const askB = await invoke({
    taskId: taskSequence,
    facts: sequenceFacts,
    domain: sequenceDomain,
    askable: ['b', 'a'],
    policy: 'abstain'
  });
  assert.equal(askB.action, 'ask');
  assert.equal(askB.question, 'b');

  const askA = await invoke({
    taskId: taskSequence,
    facts: sequenceFacts,
    domain: sequenceDomain,
    askable: ['b', 'a']
  });
  assert.equal(askA.action, 'ask');
  assert.equal(askA.question, 'a');

  const stopped = await invoke({
    taskId: taskSequence,
    facts: sequenceFacts,
    domain: sequenceDomain,
    askable: ['b', 'a']
  });
  assert.equal(stopped.action, 'abstain');
  assert.equal(stopped.terminal, true);

  const taskFallback = 'rc-' + globalThis.crypto.randomUUID();
  const fallback = await invoke({
    taskId: taskFallback,
    facts: { y: { status: 'unknown' } },
    domain: {
      categories: ['low', 'mid', 'high'],
      table: [
        { values: { y: 0 }, category: 'low' },
        { values: { y: 1 }, category: 'mid' },
        { values: { y: 2 }, category: 'high' }
      ]
    },
    askable: [],
    policy: 'fallback'
  });
  assert.equal(fallback.action, 'fallback');
  assert.equal(fallback.category, 'high');

  const taskDetermined = 'rc-' + globalThis.crypto.randomUUID();
  const determined = await invoke({
    taskId: taskDetermined,
    facts: { z: { status: 'unknown' } },
    domain: {
      categories: ['low', 'high'],
      table: [
        { values: { z: 0 }, category: 'low' },
        { values: { z: 1 }, category: 'low' }
      ]
    },
    askable: ['z'],
    policy: 'abstain'
  });
  assert.equal(determined.action, 'allow');
  assert.equal(determined.question, undefined);
}
