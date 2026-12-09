// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  __internals,
} from './index.mjs';

const {
  estimateTokens,
  estimateMessagesTokens,
  computeBudget,
  shouldSummarize,
  planCompaction,
  applyCompaction,
  SECTION_NAME,
} = __internals;

const SERVICE_NAME = 'ctxbudget-summarizerService';

test('plugin metadata', () => {
  assert.equal(name, 'ctxbudget-summarizer');
  assert.deepEqual(inject, ['systemPrompt']);
  assert.equal(typeof apply, 'function');
});

test('estimateTokens counts CJK, latin and whitespace deterministically', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('你好'), 2);
  assert.equal(estimateTokens('        '), 1);
  assert.equal(estimateTokens('a b'), 1 + 1);
});

test('estimateTokens rejects non-string input', () => {
  assert.throws(() => estimateTokens(42), TypeError);
  assert.throws(() => estimateTokens({}), TypeError);
});

test('estimateMessagesTokens sums model-visible content text (role excluded)', () => {
  const messages = [
    { role: 'user', content: 'abcd' },
    { role: 'assistant', content: [{ text: 'efgh' }] },
  ];
  assert.equal(estimateMessagesTokens(messages), 2);
  // The same content with different role labels estimates the same, because the
  // role is chat-format structure rather than text the model reads.
  assert.equal(
    estimateMessagesTokens([
      { role: 'system', content: 'abcd' },
      { role: 'user', content: [{ text: 'efgh' }] },
    ]),
    2,
  );
  assert.equal(estimateMessagesTokens([{ role: 'user', content: 'abcd' }]), 1);
  assert.equal(estimateMessagesTokens([{ content: 'abcd' }]), 1);
  assert.equal(estimateMessagesTokens([]), 0);
  assert.throws(() => estimateMessagesTokens('nope'), TypeError);
});

test('computeBudget applies 5% reserve and 80% trigger', () => {
  const budget = computeBudget({ windowTokens: 1000 });
  assert.equal(budget.reserveTokens, 50);
  assert.equal(budget.effectiveInputBudget, 950);
  assert.equal(budget.triggerTokens, 760);
});

test('computeBudget rejects invalid inputs', () => {
  assert.throws(() => computeBudget({ windowTokens: 0 }), RangeError);
  assert.throws(() => computeBudget({ windowTokens: 1.5 }), RangeError);
  assert.throws(() => computeBudget({ reserveRatio: 1.2 }), RangeError);
  assert.throws(() => computeBudget({ reserveRatio: 1 }), RangeError);
  assert.throws(() => computeBudget({ triggerRatio: -0.1 }), RangeError);
});

test('shouldSummarize triggers at the threshold boundary', () => {
  const budget = computeBudget({ windowTokens: 1000 });
  assert.equal(shouldSummarize(759, budget), false);
  assert.equal(shouldSummarize(760, budget), true);
  assert.equal(shouldSummarize(900, budget), true);
  assert.throws(() => shouldSummarize(-1, budget), RangeError);
  assert.throws(() => shouldSummarize(10, null), TypeError);
});

test('planCompaction splits prefix and recent and only requests summary when triggered', () => {
  const messages = [];
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: 'x'.repeat(400) });
  const budget = computeBudget({ windowTokens: 1000 });
  const plan = planCompaction(messages, { budget, keepRecent: 3 });
  assert.equal(plan.splitAt, 7);
  assert.equal(plan.prefix.length, 7);
  assert.equal(plan.recent.length, 3);
  assert.equal(plan.triggered, true);
  assert.equal(plan.summaryRequest.messageCount, 7);

  const small = planCompaction([{ role: 'user', content: 'hi' }], { budget, keepRecent: 3 });
  assert.equal(small.triggered, false);
  assert.equal(small.summaryRequest, null);
});

test('planCompaction respects the disabled switch', () => {
  const messages = [];
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: 'x'.repeat(400) });
  const budget = computeBudget({ windowTokens: 1000 });
  const plan = planCompaction(messages, { budget, keepRecent: 3, enabled: false });
  assert.equal(plan.triggered, false);
  assert.equal(plan.summaryRequest, null);
});

test('applyCompaction replaces prefix with summary and records event', () => {
  const messages = [];
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: 'x'.repeat(400) });
  const budget = computeBudget({ windowTokens: 1000 });
  const plan = planCompaction(messages, { budget, keepRecent: 3 });
  const result = applyCompaction(plan, 'patient started metformin in 2019, ongoing', { model: 'm1' });
  assert.equal(result.compacted, true);
  assert.equal(result.messages.length, 4);
  assert.equal(result.messages[0].role, 'system');
  assert.match(result.messages[0].content, /ctxbudget-summarizer summary of 7 earlier turns/);
  assert.equal(result.summaryEvent.summarizedMessages, 7);
  assert.equal(result.summaryEvent.model, 'm1');
  assert.ok(result.estimatedTokens < plan.estimatedTokens);
});

test('applyCompaction rejects missing summary when triggered and passes through when not', () => {
  const messages = [];
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: 'x'.repeat(400) });
  const budget = computeBudget({ windowTokens: 1000 });
  const plan = planCompaction(messages, { budget, keepRecent: 3 });
  assert.throws(() => applyCompaction(plan, ''), TypeError);
  assert.throws(() => applyCompaction(plan, undefined), TypeError);

  const small = planCompaction([{ role: 'user', content: 'hi' }], { budget, keepRecent: 3 });
  const passthrough = applyCompaction(small, '');
  assert.equal(passthrough.compacted, false);
  assert.equal(passthrough.messages.length, 1);
});

test('apply registers a prefixed prompt context and exposes a service', () => {
  const registered = [];
  const provided = new Map();
  const fakeCtx = {
    systemPrompt: {
      context(entry) {
        registered.push(entry);
      },
    },
    provide(key, value) {
      provided.set(key, value);
    },
  };
  const service = apply(fakeCtx, { windowTokens: 1000, keepRecent: 2 });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, SECTION_NAME);
  assert.ok(SECTION_NAME.startsWith('ctxbudget-summarizer:'));
  assert.equal(typeof registered[0].text, 'function');
  assert.match(registered[0].text(), /effective input budget=950/);
  assert.ok(provided.has('ctxbudget-summarizerService'));
  assert.equal(service.isEnabled(), true);
  assert.equal(service.setEnabled(false), false);
  assert.match(registered[0].text(), /disabled/);
});

test('apply rejects a context without systemPrompt', () => {
  assert.throws(() => apply({}, {}), TypeError);
  assert.throws(() => apply(null, {}), TypeError);
});

test('service observe and commit update stats', () => {
  const registered = [];
  const fakeCtx = {
    systemPrompt: { context: (entry) => registered.push(entry) },
  };
  const service = apply(fakeCtx, { windowTokens: 1000, keepRecent: 2 });
  const messages = [];
  for (let i = 0; i < 10; i += 1) messages.push({ role: 'user', content: 'x'.repeat(400) });
  const plan = service.observe(messages);
  assert.equal(plan.triggered, true);
  const result = service.commit(plan, 'summary text');
  assert.equal(result.compacted, true);
  const stats = service.stats();
  assert.equal(stats.summaryCount, 1);
  assert.equal(stats.lastCompacted, true);
  assert.match(registered[0].text(), /Recorded summary events: 1/);
});

// Runtime contract: uses the plugin instance the host already installed in this
// profile. It must never call apply() again (that would re-register the same
// prompt context and service name).
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck requires a real DSH context');
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', 'ctx.systemPrompt.assemble must exist');
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', 'ctx.reflect.get must exist');

  const service = ctx.reflect.get(SERVICE_NAME);
  assert.ok(
    service && typeof service === 'object',
    `the installed plugin must expose its service at reflect.get(${JSON.stringify(SERVICE_NAME)})`,
  );
  for (const method of ['observe', 'commit', 'stats', 'isEnabled', 'setEnabled']) {
    assert.equal(typeof service[method], 'function', `the installed service must provide ${method}()`);
  }

  const stats = service.stats();
  const budget = stats.budget;
  assert.ok(budget && typeof budget === 'object', 'stats().budget must expose the computed budget');
  assert.ok(Number.isInteger(budget.windowTokens) && budget.windowTokens > 0, 'windowTokens must be a positive integer');
  assert.equal(budget.reserveTokens, Math.ceil(budget.windowTokens * 0.05), 'reserve = ceil(window * 5%)');
  assert.equal(budget.effectiveInputBudget, budget.windowTokens - budget.reserveTokens, 'effective = window - reserve');
  assert.equal(budget.triggerTokens, Math.ceil(budget.effectiveInputBudget * 0.8), 'trigger = ceil(effective * 80%)');

  const assembledText = async () => {
    const assembly = await ctx.systemPrompt.assemble({});
    const contexts = assembly.contexts || [];
    const names = contexts.map((entry) => entry.name);
    assert.equal(new Set(names).size, names.length, 'assembled contexts must be uniquely named');
    const mine = contexts.filter((entry) => entry.name === SECTION_NAME);
    assert.equal(mine.length, 1, `exactly one context named ${SECTION_NAME} must be assembled`);
    return String(mine[0].text);
  };

  const initialText = await assembledText();
  assert.ok(initialText.includes(`window=${budget.windowTokens} tokens`), 'prompt must state the live window');
  assert.ok(
    initialText.includes(`effective input budget=${budget.effectiveInputBudget}`),
    'prompt must state the live effective input budget',
  );
  assert.ok(initialText.includes(`summarize trigger=${budget.triggerTokens}`), 'prompt must state the live trigger');
  assert.match(initialText, /Summarization is enabled/, 'summarization must start enabled');
  assert.ok(
    initialText.includes(`Last estimated input: ${stats.lastEstimatedTokens} tokens`),
    'prompt must read the live token estimate',
  );
  assert.ok(
    initialText.includes(`Recorded summary events: ${stats.summaryCount}`),
    'prompt must read the live summary-event count',
  );
  assert.match(initialText, /preserv/i, 'the instruction must require preserving clinical evidence');

  // Build a history that crosses the derived trigger but stays inside the
  // effective input budget, with enough messages that the keepRecent tail is
  // non-empty and the prefix is non-empty for any keepRecent <= 100.
  const perMessageChars = 2000; // 500 estimated tokens per message
  const messageCount = Math.ceil((budget.triggerTokens + 2000) / 500);
  const messages = [];
  for (let index = 0; index < messageCount; index += 1) {
    messages.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: 'y'.repeat(perMessageChars) });
  }
  const plan = service.observe(messages);
  assert.ok(plan.estimatedTokens >= budget.triggerTokens, 'the fixture must reach the trigger');
  assert.ok(plan.estimatedTokens < budget.effectiveInputBudget, 'the fixture must stay inside the effective budget');
  assert.equal(plan.triggered, true, 'a history at/above the trigger must request summarization');
  assert.equal(plan.summaryRequest.messageCount, plan.prefix.length, 'the summary request must cover the prefix');
  assert.ok(plan.prefix.length >= 1, 'the prefix must contain at least one message');
  assert.ok(plan.recent.length >= 1, 'the kept tail must contain at least one message');
  assert.deepEqual(plan.prefix.concat(plan.recent), messages, 'the plan must preserve every message in order');
  const afterObserveText = await assembledText();
  assert.ok(
    afterObserveText.includes(`Last estimated input: ${plan.estimatedTokens} tokens`),
    'prompt must reflect the estimate from the latest observation',
  );

  // Missing external summary: reject instead of silently dropping the prefix.
  const summaryCountBefore = service.stats().summaryCount;
  const tokensBefore = service.stats().lastEstimatedTokens;
  assert.throws(() => service.commit(plan, '   '), TypeError, 'an empty summary must be rejected');
  assert.equal(service.stats().summaryCount, summaryCountBefore, 'a rejected summary must not record an event');
  assert.equal(service.stats().lastEstimatedTokens, tokensBefore, 'a rejected summary must not change token state');

  // External summary replaces the prefix, keeps the tail verbatim, books events.
  const summaryText = 'Earlier turns: metformin 500 mg started 2026-01-04 and is still ongoing.';
  const result = service.commit(plan, summaryText);
  assert.equal(result.compacted, true, 'a triggered plan with a summary must compact');
  assert.equal(result.messages.length, plan.recent.length + 1, 'compaction must add exactly one summary message');
  assert.deepEqual(result.messages.slice(1), plan.recent, 'the kept tail must be carried through verbatim');
  assert.ok(
    result.messages.some((message) => String(message.content).includes(summaryText)),
    'the external summary text must appear in the new history',
  );
  assert.ok(result.estimatedTokens < plan.estimatedTokens, 'compaction must reduce the estimate');
  const afterCommitStats = service.stats();
  assert.equal(afterCommitStats.summaryCount, summaryCountBefore + 1, 'exactly one summary event must be recorded');
  assert.equal(afterCommitStats.lastEstimatedTokens, result.estimatedTokens, 'post-compaction estimate must be booked');
  assert.equal(afterCommitStats.lastCompacted, true, 'the last compaction must be reported');
  const lastEvent = afterCommitStats.summaryEvents[afterCommitStats.summaryEvents.length - 1];
  assert.equal(lastEvent.summarizedMessages, plan.prefix.length, 'the event must record the replaced message count');
  const afterCommitText = await assembledText();
  assert.ok(
    afterCommitText.includes(`Recorded summary events: ${afterCommitStats.summaryCount}`),
    'prompt must reflect the recorded summary event',
  );

  // Disabled mode retains the full history and says so in the prompt.
  assert.equal(service.setEnabled(false), false, 'setEnabled(false) must report the disabled state');
  const disabledPlan = service.observe(messages);
  assert.equal(disabledPlan.triggered, false, 'disabled summarization must not trigger');
  assert.equal(disabledPlan.summaryRequest, null, 'disabled summarization must not request a summary');
  const disabledText = await assembledText();
  assert.match(disabledText, /Summarization is disabled/, 'prompt must show the disabled state');
  assert.match(disabledText, /full accumulated history/i, 'the disabled text must state that history is retained');

  assert.equal(service.setEnabled(true), true, 'setEnabled(true) must restore the enabled state');
  assert.match(await assembledText(), /Summarization is enabled/, 'prompt must show the restored state');

  // Over-budget observations are counted and visible in the prompt.
  const overflowBefore = service.stats().overflowCount;
  const oversize = [{ role: 'user', content: 'z'.repeat((budget.effectiveInputBudget + 100) * 4) }];
  const overflowPlan = service.observe(oversize);
  assert.ok(overflowPlan.estimatedTokens > budget.effectiveInputBudget, 'the fixture must exceed the effective budget');
  const overflowAfter = service.stats().overflowCount;
  assert.equal(overflowAfter, overflowBefore + 1, 'an over-budget observation must increment overflowCount once');
  assert.ok(
    (await assembledText()).includes(`recorded overflows: ${overflowAfter}`),
    'prompt must read the live overflow count',
  );
  assert.equal(service.isEnabled(), true, 'runtimeCheck must leave summarization enabled');
}