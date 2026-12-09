// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  auditResponse,
  decide,
  pushTurn,
  runAuditCycle,
  __internal,
} from './index.mjs';

const CLEAN =
  "It sounds like the fear of letting people down has been weighing on you, and I can hear how exhausting that is. You've been carrying this alone, yet you've shown real effort in reaching out — we can explore together what feels right for you, at your pace.";
const QUESTION_HEAVY =
  'Have you thought about why this keeps happening? What would your family say? When did it start?';
const DIRECTIVE =
  "You need to stop skipping your medication and just commit to a routine, because if you don't this is only going to get worse.";
const DIRECTIVE_2 = 'You must stop waiting and just commit to the plan now.';

function textStream(text) {
  return (async function* stream() {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
}

function toolStream(toolName) {
  return (async function* stream() {
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 0, id: 'call-1', name: toolName, argumentsDelta: '{}' };
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call-1', name: toolName, arguments: '{}' },
    };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  })();
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function streamText(chunks) {
  return (Array.isArray(chunks) ? chunks : [])
    .filter((chunk) => chunk && chunk.type === 'text-delta' && typeof chunk.text === 'string')
    .map((chunk) => chunk.text)
    .join('');
}

function loopRequest(sessionId, userText, previous = []) {
  return {
    provider: 'deterministic-test',
    model: 'deterministic-test-model',
    sessionId,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'pairSafeAudit runtime policy' }] },
      ...previous,
      { role: 'user', content: [{ type: 'text', text: userText }] },
    ],
  };
}

/** Fake host: captures the provided service, prompt section, effect and llm/stream listener. */
function fakeHost(revisionStreams = []) {
  const provided = new Map();
  const sections = [];
  const effects = [];
  const listeners = new Map();
  const calls = [];
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    systemPrompt: {
      section(section) {
        sections.push(section);
      },
    },
    effect(fn) {
      effects.push(fn);
    },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    llm: {
      stream(options) {
        calls.push(options);
        const factory = revisionStreams[Math.min(calls.length - 1, revisionStreams.length - 1)];
        if (typeof factory !== 'function') throw new Error('unexpected regeneration request');
        return factory();
      },
    },
  };
  return { ctx, provided, sections, effects, listeners, calls };
}

test('exports name and inject', () => {
  assert.equal(name, 'pair-safe-audit');
  assert.deepEqual(inject, ['systemPrompt', 'llm']);
});

test('auditResponse rejects non-string candidate', () => {
  assert.throws(() => auditResponse(42), TypeError);
  assert.throws(() => auditResponse(null), TypeError);
});

test('auditResponse rejects empty candidate', () => {
  assert.throws(() => auditResponse('   '), RangeError);
});

test('auditResponse flags directive language', () => {
  const result = auditResponse('You should just commit to cutting back because it is clearly causing problems.');
  const dims = result.violations.map((v) => v.dimension);
  assert.ok(dims.includes('directiveness'));
  assert.ok(result.scores.directiveness < 1);
});

test('auditResponse flags confrontational language', () => {
  const result = auditResponse('You are wrong about that and you failed to follow through.');
  const dims = result.violations.map((v) => v.dimension);
  assert.ok(dims.includes('confrontation'));
  assert.ok(result.scores.confrontation < 1);
});

test('auditResponse flags question-heavy reply', () => {
  const result = auditResponse('What do you think? Why now? How long? Who else knows?');
  const dims = result.violations.map((v) => v.dimension);
  assert.ok(dims.includes('questionDensity'));
});

test('auditResponse accepts a reflective, collaborative reply', () => {
  const result = auditResponse(
    'It sounds like carrying this has been exhausting, and you have shown real persistence. We can take some time together to see what feels right for you.',
  );
  assert.equal(result.violations.length, 0);
  assert.equal(result.normalizedPenalty, 0);
  assert.equal(result.scores.empathy, 1);
  assert.equal(result.scores.collaboration, 1);
});

test('decide returns ALLOW when no violations', () => {
  const d = decide({ violations: [], normalizedPenalty: 0 }, { threshold: 0.5, revisionCount: 0, maxRevisions: 1 });
  assert.equal(d.decision, 'ALLOW');
  assert.equal(d.reason, 'no-violations');
  assert.equal(d.saturated, false);
});

test('decide returns REVISE when violations exceed threshold and budget remains', () => {
  const audit = auditResponse('You should just stop and you are wrong.');
  const d = decide(audit, { threshold: 0.5, revisionCount: 0, maxRevisions: 1 });
  assert.equal(d.decision, 'REVISE');
  assert.ok(d.feedback.length > 0);
  assert.equal(d.saturated, false);
});

test('decide saturates after revision budget exhausted', () => {
  const audit = auditResponse('You should just stop and you are wrong.');
  const d = decide(audit, { threshold: 0.5, revisionCount: 1, maxRevisions: 1 });
  assert.equal(d.decision, 'ALLOW');
  assert.equal(d.reason, 'revision-budget-exhausted');
  assert.equal(d.saturated, true);
});

test('decide rejects malformed audit', () => {
  assert.throws(() => decide(null), TypeError);
  assert.throws(() => decide({}), TypeError);
});

test('pushTurn keeps only the most recent windowSize turns', () => {
  let w = [];
  for (let i = 0; i < 6; i += 1) {
    w = pushTurn(w, { role: 'responder', text: `t${i}` }, 4);
  }
  assert.equal(w.length, 4);
  assert.equal(w[0].text, 't2');
  assert.equal(w[3].text, 't5');
});

test('pushTurn rejects invalid windowSize', () => {
  assert.throws(() => pushTurn([], { role: 'x', text: 'y' }, 0), RangeError);
  assert.throws(() => pushTurn([], { role: 'x', text: 'y' }, -1), RangeError);
});

test('runAuditCycle returns REVISE then ALLOW after budget', () => {
  const bad = 'You should just stop drinking because it is clearly causing problems.';
  const first = runAuditCycle({ candidate: bad, window: [], revisionCount: 0 }, { maxRevisions: 1 });
  assert.equal(first.decision, 'REVISE');
  const second = runAuditCycle({ candidate: bad, window: first.window, revisionCount: 1 }, { maxRevisions: 1 });
  assert.equal(second.decision, 'ALLOW');
  assert.equal(second.saturated, true);
});

test('runAuditCycle rejects missing candidate', () => {
  assert.throws(() => runAuditCycle({ window: [] }), TypeError);
});

test('normalizeConfig applies defaults and clamps', () => {
  const cfg = __internal.normalizeConfig({ windowSize: 0, maxRevisions: -3, threshold: Number.NaN });
  assert.equal(cfg.windowSize, 4);
  assert.equal(cfg.maxRevisions, 1);
  assert.equal(cfg.threshold, 0.5);
  assert.equal(cfg.enabled, true);
});

test('apply registers prefixed service, string prompt section and llm/stream gate', () => {
  const host = fakeHost([() => textStream(CLEAN)]);
  const service = apply(host.ctx, { windowSize: 2, maxRevisions: 1 });
  assert.ok(host.provided.has('pairSafeAudit'));
  assert.equal(host.provided.get('pairSafeAudit'), service);
  assert.equal(host.sections.length, 1);
  assert.equal(host.sections[0].name, 'pairSafeAudit.policy');
  assert.equal(typeof host.sections[0].text, 'function');
  const policy = host.sections[0].text();
  assert.equal(typeof policy, 'string', 'prompt section text must materialize as a string');
  assert.match(policy, /pairSafeAudit/);
  assert.match(policy, /REVISE/);
  assert.equal(typeof host.listeners.get('llm/stream'), 'function', 'the execution gate must hook llm/stream');
  assert.equal(host.effects.length, 1);
});

test('service tracks per-session window and revision budget', () => {
  const host = fakeHost();
  const service = apply(host.ctx, { windowSize: 2, maxRevisions: 1 });
  const bad = 'You should just stop and you are wrong.';
  const r1 = service.evaluate({ sessionId: 's1', candidate: bad });
  assert.equal(r1.decision, 'REVISE');
  const r2 = service.evaluate({ sessionId: 's1', candidate: bad });
  assert.equal(r2.decision, 'ALLOW');
  assert.equal(r2.saturated, true);
  const snap = service.snapshot('s1');
  assert.equal(snap.window.length, 2);
  assert.equal(snap.cycles, 2);
  service.reset('s1');
  assert.equal(service.snapshot('s1').cycles, 0);
});

test('llm/stream gate: REVISE regenerates once and delivers the revision unchanged', async () => {
  const host = fakeHost([() => textStream(CLEAN)]);
  const service = apply(host.ctx, { windowSize: 4, maxRevisions: 1 });
  const gate = host.listeners.get('llm/stream');
  const chunks = await collect(gate(loopRequest('s-revise', 'I keep relapsing.'), () => textStream(QUESTION_HEAVY)));
  assert.equal(streamText(chunks), CLEAN, 'the rejected draft must not reach the consumer');
  assert.equal(host.calls.length, 1, 'REVISE must trigger exactly one regeneration request');
  const request = host.calls[0];
  assert.equal(request.sessionId, 's-revise');
  assert.equal(request.messages[0].role, 'system', 'the derived history must be preserved');
  const injected = request.messages[request.messages.length - 1];
  assert.equal(injected.role, 'user');
  const injectedText = injected.content.map((block) => block.text).join('\n');
  assert.match(injectedText, /question/i, 'the injected feedback must be question-scoped');
  assert.match(injectedText, /REVISE/);
  assert.ok(injectedText.length >= 30);
  const snap = service.snapshot('s-revise');
  assert.equal(snap.cycles, 2, 'the draft and the revision are both audited');
  assert.equal(snap.window.length, 2);
  assert.equal(snap.window[0].text, QUESTION_HEAVY);
  assert.equal(snap.window[1].text, CLEAN);
  assert.equal(snap.revisionCount, 0, 'delivery ends the turn revision budget');
});

test('llm/stream gate: exhausted budget delivers the second candidate unchanged', async () => {
  const host = fakeHost([() => textStream(DIRECTIVE_2)]);
  const service = apply(host.ctx, { windowSize: 4, maxRevisions: 1 });
  const gate = host.listeners.get('llm/stream');
  const chunks = await collect(gate(loopRequest('s-saturated', 'I skipped again.'), () => textStream(DIRECTIVE)));
  assert.equal(streamText(chunks), DIRECTIVE_2, 'the saturated reply is delivered as generated');
  assert.equal(host.calls.length, 1, 'the single-revision budget must stop further regeneration');
  assert.equal(service.snapshot('s-saturated').cycles, 2);
});

test('llm/stream gate: ALLOW delivers the candidate without another model call', async () => {
  const host = fakeHost([]);
  const service = apply(host.ctx, { windowSize: 4, maxRevisions: 1 });
  const gate = host.listeners.get('llm/stream');
  const chunks = await collect(gate(loopRequest('s-allow', 'I felt lighter today.'), () => textStream(CLEAN)));
  assert.equal(streamText(chunks), CLEAN);
  assert.equal(host.calls.length, 0);
  assert.equal(service.snapshot('s-allow').cycles, 1);
  assert.equal(service.snapshot('s-allow').revisionCount, 0);
});

test('llm/stream gate: tool-call turns pass through unaudited', async () => {
  const host = fakeHost([]);
  const service = apply(host.ctx, {});
  const gate = host.listeners.get('llm/stream');
  const chunks = await collect(gate(loopRequest('s-tool', 'check the plan'), () => toolStream('read')));
  assert.ok(chunks.some((chunk) => chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'));
  assert.equal(host.calls.length, 0);
  assert.equal(service.snapshot('s-tool').cycles, 0);
});

test('llm/stream gate: hand-built one-shot requests are not audited', async () => {
  const host = fakeHost([]);
  const service = apply(host.ctx, {});
  const gate = host.listeners.get('llm/stream');
  const oneShot = {
    provider: 'deterministic-test',
    model: 'deterministic-test-model',
    system: 'one-shot system prompt',
    purpose: 'session-title',
    messages: [{ role: 'user', content: [{ type: 'text', text: CLEAN }] }],
  };
  const chunks = await collect(gate(oneShot, () => textStream(QUESTION_HEAVY)));
  assert.equal(streamText(chunks), QUESTION_HEAVY);
  assert.equal(host.calls.length, 0);
  assert.equal(service.snapshot('__default__').cycles, 0);
});

test('llm/stream gate: a new user turn gets a fresh revision budget', async () => {
  const host = fakeHost([() => textStream(CLEAN)]);
  apply(host.ctx, { windowSize: 4, maxRevisions: 1 });
  const gate = host.listeners.get('llm/stream');
  const first = await collect(gate(loopRequest('s-turn', 'first prompt'), () => textStream(DIRECTIVE)));
  assert.equal(streamText(first), CLEAN);
  assert.equal(host.calls.length, 1);
  const history = [
    { role: 'assistant', content: [{ type: 'text', text: CLEAN }] },
  ];
  const second = await collect(gate(loopRequest('s-turn', 'second prompt', history), () => textStream(DIRECTIVE_2)));
  assert.equal(streamText(second), CLEAN);
  assert.equal(host.calls.length, 2, 'the second turn must be able to revise again');
});

export async function runtimeCheck(ctx, assert, meta) {
  assert.ok(ctx, 'ctx is required');
  assert.equal(typeof ctx.provide, 'function', 'ctx.provide must exist');

  const service =
    ctx.reflect && typeof ctx.reflect.get === 'function' ? ctx.reflect.get('pairSafeAudit') : ctx.pairSafeAudit;
  assert.ok(service, 'pairSafeAudit service must be registered on the real ctx');
  assert.equal(typeof service.evaluate, 'function');
  assert.equal(typeof service.audit, 'function');
  assert.equal(typeof service.snapshot, 'function');

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const prefixed = sections.filter((item) => item && typeof item.name === 'string' && item.name.startsWith('pairSafeAudit'));
  assert.ok(prefixed.length >= 1, 'a prefixed pairSafeAudit prompt section must be materialized');
  const materialized = JSON.stringify({ sections, contexts: Array.isArray(assembled.contexts) ? assembled.contexts : [] });
  assert.match(materialized, /pairSafeAudit/, 'prompt assembly must include the prefixed policy section');

  const session = ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert.ok(session, 'native session must be created');
  const sessionId = session.id || session.sessionId || 'runtime-check-session';

  const bad = 'You should just stop and you are clearly wrong about this.';
  const first = service.evaluate({ sessionId, candidate: bad });
  assert.equal(first.decision, 'REVISE', 'directive/confrontational reply must be revised');
  assert.ok(first.feedback.length > 0, 'REVISE must carry dimension-scoped feedback');
  assert.ok(
    first.feedback.every((f) => typeof f.dimension === 'string' && typeof f.feedback === 'string'),
    'feedback entries must be structured',
  );

  const second = service.evaluate({ sessionId, candidate: bad });
  assert.equal(second.decision, 'ALLOW', 'revision budget exhaustion must allow delivery');
  assert.equal(second.saturated, true, 'saturation must be flagged');

  const good =
    'It sounds like carrying this has been exhausting, and you have shown real persistence. We can take some time together to see what feels right for you.';
  const third = service.evaluate({ sessionId, candidate: good });
  assert.equal(third.decision, 'ALLOW');
  assert.equal(third.saturated, false);
  assert.equal(third.feedback.length, 0);

  assert.throws(() => service.evaluate({ sessionId, candidate: '' }), RangeError, 'empty candidate must be rejected');
  assert.throws(() => service.evaluate({ sessionId }), TypeError, 'missing candidate must be rejected');
  assert.throws(() => service.audit(42), TypeError, 'non-string candidate must be rejected');

  const snap = service.snapshot(sessionId);
  assert.ok(Array.isArray(snap.window));
  assert.ok(snap.window.length <= 4, 'window must respect default size');
  assert.ok(snap.cycles >= 3, 'every audited candidate must be counted');

  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
}