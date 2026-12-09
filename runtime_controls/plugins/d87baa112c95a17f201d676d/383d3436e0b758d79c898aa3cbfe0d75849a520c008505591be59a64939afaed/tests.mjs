// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  answerEntropy,
  consensusState,
  createMemory,
  appendRound,
  appendReport,
  recordAnswers,
  renderDigest,
  apply,
  name,
  inject,
} from './index.mjs';

test('plugin exports name and inject', () => {
  assert.equal(name, 'mdagents-collab-memory');
  assert.deepEqual(inject, ['systemPrompt']);
});

test('answerEntropy: single label has zero entropy', () => {
  const r = answerEntropy(['A', 'A', 'A']);
  assert.equal(r.entropy, 0);
  assert.equal(r.total, 3);
  assert.deepEqual(r.distribution, { A: 1 });
});

test('answerEntropy: two equally likely labels give 1 bit', () => {
  const r = answerEntropy(['A', 'B']);
  assert.ok(Math.abs(r.entropy - 1) < 1e-12);
  assert.ok(Math.abs(r.distribution.A - 0.5) < 1e-12);
  assert.ok(Math.abs(r.distribution.B - 0.5) < 1e-12);
});

test('answerEntropy: four equally likely labels give 2 bits', () => {
  const r = answerEntropy(['A', 'B', 'C', 'D']);
  assert.ok(Math.abs(r.entropy - 2) < 1e-12);
});

test('answerEntropy: weighted object matches counts', () => {
  const a = answerEntropy({ A: 3, B: 1 });
  const b = answerEntropy(['A', 'A', 'A', 'B']);
  assert.ok(Math.abs(a.entropy - b.entropy) < 1e-12);
});

test('answerEntropy: empty input yields zero entropy', () => {
  assert.equal(answerEntropy([]).entropy, 0);
  assert.equal(answerEntropy({}).entropy, 0);
  assert.equal(answerEntropy({ A: 0 }).entropy, 0);
});

test('answerEntropy: rejects invalid input', () => {
  assert.throws(() => answerEntropy(null), TypeError);
  assert.throws(() => answerEntropy('A'), TypeError);
  assert.throws(() => answerEntropy([1, 2]), TypeError);
  assert.throws(() => answerEntropy(['']), TypeError);
  assert.throws(() => answerEntropy({ A: -1 }), TypeError);
  assert.throws(() => answerEntropy({ A: NaN }), TypeError);
});

test('consensusState: classifies entropy', () => {
  assert.equal(consensusState(0), 'consensus');
  assert.equal(consensusState(0.3, 0.5), 'converging');
  assert.equal(consensusState(1.5, 0.5), 'divergent');
  assert.throws(() => consensusState(-1), TypeError);
  assert.throws(() => consensusState(NaN), TypeError);
  assert.throws(() => consensusState(0.1, -1), TypeError);
});

test('appendRound: increments rounds and stores log and feedback', () => {
  const m0 = createMemory();
  const m1 = appendRound(m0, { log: 'round one log', feedback: 'moderator says X' });
  assert.equal(m0.rounds, 0);
  assert.equal(m1.rounds, 1);
  assert.deepEqual(m1.logs, ['round one log']);
  assert.deepEqual(m1.feedback, ['moderator says X']);
});

test('appendRound: feedback optional', () => {
  const m = appendRound(createMemory(), { log: 'only log' });
  assert.deepEqual(m.feedback, []);
});

test('appendRound: rejects invalid payloads', () => {
  assert.throws(() => appendRound(null, { log: 'x' }), TypeError);
  assert.throws(() => appendRound(createMemory(), {}), TypeError);
  assert.throws(() => appendRound(createMemory(), { log: '' }), TypeError);
  assert.throws(() => appendRound(createMemory(), { log: 'x', feedback: 5 }), TypeError);
});

test('appendReport: accumulates reports', () => {
  const m = appendReport(appendReport(createMemory(), 'r1'), 'r2');
  assert.deepEqual(m.reports, ['r1', 'r2']);
  assert.throws(() => appendReport(createMemory(), ''), TypeError);
});

test('recordAnswers: stores entropy and consensus', () => {
  const m = recordAnswers(createMemory(), ['A', 'A', 'B']);
  assert.ok(m.lastEntropy > 0);
  // H(A,A,B) = 0.9183 > 0.5 threshold, so the declared rule yields 'divergent'.
  assert.equal(m.lastConsensus, 'divergent');
  const m2 = recordAnswers(createMemory(), ['A', 'A']);
  assert.equal(m2.lastEntropy, 0);
  assert.equal(m2.lastConsensus, 'consensus');
});

test('renderDigest: includes rounds, logs, feedback, reports, entropy', () => {
  let m = createMemory();
  m = appendRound(m, { log: 'L1', feedback: 'F1' });
  m = appendReport(m, 'report body');
  m = recordAnswers(m, ['A', 'B']);
  const d = renderDigest(m);
  assert.match(d, /Collaboration rounds recorded: 1/);
  assert.match(d, /L1/);
  assert.match(d, /F1/);
  assert.match(d, /Team reports accumulated: 1/);
  assert.match(d, /entropy: 1\.0000/);
  assert.match(d, /divergent/);
});

test('renderDigest: rejects non-object', () => {
  assert.throws(() => renderDigest(null), TypeError);
});

test('apply: rejects missing ctx', () => {
  assert.throws(() => apply(null), TypeError);
  assert.throws(() => apply({}), TypeError);
});

test('apply: registers section and context with unique prefix', () => {
  const sections = [];
  const contexts = [];
  const provided = {};
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      context(spec) {
        contexts.push(spec);
      },
    },
    provide(key, value) {
      provided[key] = value;
    },
  };
  apply(fakeCtx, {});
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
  assert.ok(sections[0].name.startsWith('mdagentsCollabMemory'));
  assert.ok(contexts[0].name.startsWith('mdagentsCollabMemory'));
  assert.ok(provided.mdagentsCollabMemory);
});

test('apply: section text reflects live memory updates', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      context() {},
    },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  const session = { id: 's1' };
  const before = sections[0].text({ session });
  assert.match(before, /Collaboration rounds recorded: 0/);
  service.appendRound(session, { log: 'discussed hemorrhage', feedback: 'moderator prefers C' });
  const after = sections[0].text({ session });
  assert.match(after, /Collaboration rounds recorded: 1/);
  assert.match(after, /discussed hemorrhage/);
  assert.match(after, /moderator prefers C/);
});

test('apply: context returns empty string when memory is empty', () => {
  const contexts = [];
  const fakeCtx = {
    systemPrompt: {
      section() {},
      context(spec) {
        contexts.push(spec);
      },
    },
    provide() {},
  };
  apply(fakeCtx, {});
  assert.equal(contexts[0].text({ session: { id: 'empty' } }), '');
});

test('apply: reads the session from the real assembly agent, not a shared slot', () => {
  const sections = [];
  const contexts = [];
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      context(spec) {
        contexts.push(spec);
      },
    },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  const agentSession = { id: 'agent-session' };
  service.appendRound(agentSession, { log: 'agent-scoped log' });

  const agentText = sections[0].text({ agent: { session: agentSession }, scope: { session: agentSession } });
  assert.match(agentText, /agent-scoped log/);
  assert.match(agentText, /Collaboration rounds recorded: 1/);
  assert.match(contexts[0].text({ agent: { session: agentSession } }), /Collaboration rounds recorded: 1/);

  // No session means no memory claims: never fall back to a shared map slot.
  assert.equal(sections[0].text({}), '');
  assert.equal(contexts[0].text({}), '');
  const otherText = sections[0].text({ agent: { session: { id: 'other-session' } } });
  assert.ok(!otherText.includes('agent-scoped log'));
  assert.match(otherText, /Collaboration rounds recorded: 0/);
});

test('apply: an explicit session still works when the host assembles without an agent', () => {
  const sections = [];
  const fakeCtx = {
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      context() {},
    },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  const session = { id: 'explicit-session' };
  service.appendReport(session, 'explicit report');
  assert.match(sections[0].text({ session }), /Team reports accumulated: 1/);
});

test('apply: reuses the already-provided service instead of re-registering sections', () => {
  const existing = {
    appendRound() {},
    appendReport() {},
    recordAnswers() {},
  };
  const sections = [];
  const fakeCtx = {
    reflect: { get: (key) => (key === 'mdagentsCollabMemory' ? existing : undefined) },
    systemPrompt: {
      section(spec) {
        sections.push(spec);
      },
      context() {
        throw new Error('must not register context twice');
      },
    },
    provide() {
      throw new Error('must not provide twice');
    },
  };
  assert.equal(apply(fakeCtx, {}), existing);
  assert.equal(sections.length, 0);
});

test('apply: writer rejects sessions without a stable identity', () => {
  const fakeCtx = {
    systemPrompt: {
      section() {},
      context() {},
    },
    provide() {},
  };
  const service = apply(fakeCtx, {});
  assert.throws(() => service.appendRound(undefined, { log: 'x' }), TypeError);
  assert.throws(() => service.appendReport({}, 'report'), TypeError);
  assert.throws(() => service.recordAnswers({ id: '' }, ['A']), TypeError);
  assert.throws(() => service.appendRound({ id: 'valid' }, { log: '' }), TypeError);
  // The rejected empty log must not create or mutate a memory slot.
  assert.equal(service.get({ id: 'valid' }).rounds, 0);
});

function assemblyText(assembly) {
  const parts = [];
  for (const section of assembly?.sections ?? []) parts.push(String(section?.text ?? ''));
  for (const context of assembly?.contexts ?? []) parts.push(String(context?.text ?? ''));
  return parts.join('\n');
}

/**
 * Native self-check on a real DSH profile. The host already applied this
 * plugin, so the check must use the live instance (`ctx.reflect.get`) instead
 * of calling apply() again, and must go through real agents, sessions and
 * prompt assembly.
 */
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck: ctx is required');
  assert.ok(ctx.systemPrompt, 'runtimeCheck: ctx.systemPrompt is required');
  assert.equal(typeof ctx.systemPrompt.assemble, 'function', 'runtimeCheck: ctx.systemPrompt.assemble is required');
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', 'runtimeCheck: ctx.agents.create is required');

  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get('mdagentsCollabMemory') : undefined;
  assert.ok(service, 'runtimeCheck: the applied plugin must expose mdagentsCollabMemory; do not call apply again');
  for (const method of ['appendRound', 'appendReport', 'recordAnswers']) {
    assert.equal(typeof service[method], 'function', `runtimeCheck: service must implement ${method}()`);
  }

  const cwd = (ctx.session && ctx.session.header && ctx.session.header.cwd) || process.cwd();
  const handleA = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd } });
  const handleB = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd } });
  const agentA = handleA.agent ?? handleA;
  const agentB = handleB.agent ?? handleB;
  assert.ok(agentA?.session?.id, 'runtimeCheck: agent A must expose a real session');
  assert.ok(agentB?.session?.id && agentB.session.id !== agentA.session.id, 'runtimeCheck: two distinct sessions required');

  const LOG = 'Team discussed differential diagnosis of myelolipoma.';
  const FEEDBACK = 'Moderator notes hemorrhage is better supported.';
  const REPORT = 'Initial assessment team report: hemorrhage likely.';

  try {
    const before = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.match(before, /Collaboration rounds recorded: 0/, 'runtimeCheck: a fresh session starts with zero rounds');
    assert.ok(!before.includes(LOG), 'runtimeCheck: a fresh session must not show another session log');

    service.appendRound(agentA.session, { log: LOG, feedback: FEEDBACK });
    service.appendReport(agentA.session, REPORT);
    service.recordAnswers(agentA.session, ['C', 'C', 'A']);

    const after = await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA });
    const afterText = assemblyText(after);
    assert.match(afterText, /Collaboration rounds recorded: 1/, 'runtimeCheck: round count must appear in the assembled prompt');
    assert.match(afterText, /Team reports accumulated: 1/, 'runtimeCheck: report count must appear in the assembled prompt');
    assert.ok(afterText.includes(FEEDBACK), 'runtimeCheck: moderator feedback must appear in the assembled prompt');
    assert.ok(afterText.includes('0.9183'), 'runtimeCheck: recomputed entropy of C,C,A must appear in the prompt');
    assert.ok(afterText.includes('divergent'), 'runtimeCheck: entropy above threshold must be reported as divergent');

    const contextText = (after.contexts ?? []).map((entry) => String(entry?.text ?? '')).join('\n');
    assert.ok(
      contextText.includes('Collaboration rounds recorded: 1'),
      'runtimeCheck: the digest must also be contributed through ctx.systemPrompt.context',
    );

    const otherText = assemblyText(await ctx.systemPrompt.assemble({ agent: agentB, scope: agentB }));
    assert.ok(!otherText.includes(LOG), 'runtimeCheck: memory must be session-scoped, not shared across sessions');
    assert.ok(!otherText.includes(REPORT), 'runtimeCheck: reports must be session-scoped, not shared across sessions');

    assert.throws(() => service.appendRound(agentA.session, { log: '' }), 'runtimeCheck: empty log must be rejected');
    assert.throws(() => service.recordAnswers(agentA.session, [1, 2]), 'runtimeCheck: invalid answers must be rejected');

    const afterReject = assemblyText(await ctx.systemPrompt.assemble({ agent: agentA, scope: agentA }));
    assert.match(afterReject, /Collaboration rounds recorded: 1/, 'runtimeCheck: rejected writes must not mutate state');
    assert.ok(afterReject.includes(LOG), 'runtimeCheck: rejected writes must not drop recorded rounds');
  } finally {
    for (const handle of [handleA, handleB]) {
      if (handle && typeof handle.dispose === 'function') await handle.dispose();
    }
  }
}