// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  name,
  inject,
  apply,
  parseAgentResponse,
  parseGeneList,
  validateGeneBatch,
  buildRetryInstruction,
  estimateTokens,
  shouldCompact,
  compactObservations,
  createRoundMachine,
  messageText,
  parseObservationLines,
  buildNextRoundInstruction,
  buildObservationRefusal,
} from './index.mjs';

test('exports name and inject', () => {
  assert.equal(name, 'biodiscovery-orchestrator');
  assert.deepEqual(inject, ['agents', 'systemPrompt']);
});

test('parseGeneList strips numbering and separators', () => {
  const genes = parseGeneList('1. MAPK1, 2. NFKB1; 3. PTPN2\n4. FOXO1');
  assert.deepEqual(genes, ['MAPK1', 'NFKB1', 'PTPN2', 'FOXO1']);
});

test('parseGeneList rejects non-string', () => {
  assert.throws(() => parseGeneList(42), TypeError);
});

test('parseAgentResponse extracts three sections', () => {
  const text = '1. Reflection: prior hits look good.\n2. Research Plan: focus on JAK-STAT.\n3. Solution: 1. JAK1, 2. STAT3';
  const parsed = parseAgentResponse(text);
  assert.equal(parsed.reflection, 'prior hits look good.');
  assert.equal(parsed.plan, 'focus on JAK-STAT.');
  assert.deepEqual(parsed.genes, ['JAK1', 'STAT3']);
});

test('parseAgentResponse handles missing sections', () => {
  const parsed = parseAgentResponse('no structure here');
  assert.equal(parsed.reflection, '');
  assert.deepEqual(parsed.genes, []);
});

test('validateGeneBatch accepts valid unique genes', () => {
  const r = validateGeneBatch(['JAK1', 'STAT3'], { batchSize: 2 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.accepted, ['JAK1', 'STAT3']);
  assert.equal(r.shortfall, 0);
});

test('validateGeneBatch rejects already-tested, duplicates, invalid symbols', () => {
  const r = validateGeneBatch(['JAK1', 'jak1', 'BAD GENE', 'STAT3'], {
    batchSize: 3,
    alreadyTested: ['STAT3'],
  });
  assert.deepEqual(r.accepted, ['JAK1']);
  const reasons = r.rejected.map((x) => x.reason).sort();
  assert.deepEqual(reasons, ['already-tested', 'duplicate', 'invalid-symbol']);
  assert.equal(r.shortfall, 2);
  assert.equal(r.ok, false);
});

test('validateGeneBatch enforces batch size cap', () => {
  const r = validateGeneBatch(['A1', 'B2', 'C3'], { batchSize: 2 });
  assert.deepEqual(r.accepted, ['A1', 'B2']);
  assert.equal(r.rejected[0].reason, 'over-batch-size');
});

test('validateGeneBatch rejects non-array input', () => {
  assert.throws(() => validateGeneBatch('JAK1'), TypeError);
});

test('validateGeneBatch rejects bad batchSize', () => {
  assert.throws(() => validateGeneBatch([], { batchSize: 0 }), TypeError);
});

test('buildRetryInstruction summarizes reasons', () => {
  const v = validateGeneBatch(['JAK1', 'JAK1'], { batchSize: 2 });
  const msg = buildRetryInstruction(v, 1, 3);
  assert.match(msg, /Retry 1\/3/);
  assert.match(msg, /duplicate=1/);
});

test('estimateTokens counts chars and objects', () => {
  assert.equal(estimateTokens(['abcd']), 1);
  assert.equal(estimateTokens([{ gene: 'JAK1', score: 0.5 }]), 4);
});

test('shouldCompact triggers above budget', () => {
  const obs = Array.from({ length: 100 }, (_, i) => ({ gene: `G${i}`, score: 0.1 }));
  const r = shouldCompact(obs, 10);
  assert.equal(r.required, true);
  assert.ok(r.used > 10);
});

test('compactObservations keeps hits and recent', () => {
  const obs = [
    { gene: 'HIT1', score: 0.9 },
    { gene: 'MID1', score: 0.1 },
    { gene: 'MID2', score: 0.1 },
    { gene: 'RECENT', score: 0.05 },
  ];
  const r = compactObservations(obs, { keepRecent: 1, hitThreshold: 0.3 });
  const genes = r.kept.map((o) => o.gene);
  assert.ok(genes.includes('HIT1'));
  assert.ok(genes.includes('RECENT'));
  assert.equal(r.dropped, 2);
});

test('machine runs a full round without tools', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 2, maxRetries: 1 });
  assert.equal(m.startRound().phase, 'propose');
  const p = m.submitProposal('Reflection: x\nResearch Plan: y\nSolution: 1. JAK1, 2. STAT3');
  assert.equal(p.status, 'accepted');
  assert.equal(m.getState().phase, 'observe');
  const o = m.submitObservations([{ gene: 'JAK1', score: 0.5 }, { gene: 'STAT3', score: 0.1 }]);
  assert.equal(o.recorded.length, 2);
  assert.equal(m.getState().phase, 'round-end');
  const end = m.endRound();
  assert.equal(end.finished, true);
});

test('machine retries on invalid batch then exhausts', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 2, maxRetries: 1 });
  m.startRound();
  const first = m.submitProposal('Solution: 1. JAK1');
  assert.equal(first.status, 'retry');
  const second = m.submitProposal('Solution: 1. JAK1');
  assert.equal(second.status, 'accepted-partial');
  assert.deepEqual(second.accepted, ['JAK1']);
});

test('machine re-prompts when a full batch still contains rejected entries', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 3, maxRetries: 2 });
  m.startRound();
  // Trimming yields exactly batchSize valid genes, but duplicates/invalid items must
  // still force a retry instead of silently accepting the trimmed batch.
  const mixed = m.submitProposal('Solution: 1. TP53, 2. TP53, 3. BAD GENE, 4. X1, 5. X2, 6. X3');
  assert.equal(mixed.status, 'retry');
  assert.deepEqual(mixed.validation.accepted, ['TP53', 'X1', 'X2']);
  assert.equal(mixed.validation.shortfall, 0);
  const reasons = new Set(mixed.validation.rejected.map((r) => r.reason));
  assert.ok(reasons.has('duplicate'));
  assert.ok(reasons.has('invalid-symbol'));
  assert.ok(reasons.has('over-batch-size'));
  assert.equal(m.submitProposal('Solution: 1. A1, 2. A2, 3. A3').status, 'accepted');
});

test('machine rejects observations outside batch', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 1, maxRetries: 0 });
  m.startRound();
  m.submitProposal('Solution: 1. JAK1');
  const o = m.submitObservations([{ gene: 'OTHER', score: 0.5 }]);
  assert.equal(o.recorded.length, 0);
});

test('machine triggers compaction when over budget', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 2, maxRetries: 0, maxContextTokens: 1 });
  m.startRound();
  m.submitProposal('Solution: 1. JAK1, 2. STAT3');
  const o = m.submitObservations([{ gene: 'JAK1', score: 0.5 }, { gene: 'STAT3', score: 0.1 }]);
  assert.equal(o.compact.required, true);
  assert.equal(m.getState().phase, 'compact');
  const c = m.runCompaction({ keepRecent: 1 });
  assert.ok(c.kept.length >= 1);
  assert.equal(m.getState().compactions, 1);
});

test('machine critic phase replaces batch', () => {
  const m = createRoundMachine({ totalRounds: 1, batchSize: 2, maxRetries: 0, tools: { critic: true } });
  m.startRound();
  m.submitProposal('Solution: 1. JAK1, 2. STAT3');
  assert.equal(m.getState().phase, 'critique');
  const c = m.submitCritique('Solution: 1. NFKB1, 2. RELA');
  assert.deepEqual(c.accepted, ['NFKB1', 'RELA']);
});

test('machine rejects out-of-phase calls', () => {
  const m = createRoundMachine({ totalRounds: 1 });
  assert.throws(() => m.submitProposal('Solution: 1. JAK1'), /phase idle/);
});

test('apply registers service and prompt section on a stub ctx', () => {
  const provided = {};
  const sections = [];
  const contexts = [];
  const ctx = {
    provide: (k, v) => { provided[k] = v; },
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    effect: (fn) => fn(),
  };
  const svc = apply(ctx, { totalRounds: 2, batchSize: 4 });
  assert.equal(provided.bdaOrchestrator, svc);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, 'bdaOrchestrator.plan');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].name, 'bdaOrchestrator.state');
  const text = sections[0].text();
  assert.match(text, /round 0\/2/);
});

test('apply only reads services declared in inject', () => {
  // Mimic the cordis proxy: reading an undeclared service throws instead of returning undefined.
  const builtins = new Set(['provide', 'effect', 'on', 'logger', 'reflect', 'events', 'registry', 'root', 'get', 'set', 'emit', 'plugin', 'inject', 'extend', 'isolate', 'intercept', 'then']);
  const declared = new Set(inject);
  const sections = [];
  const contexts = [];
  const store = {
    systemPrompt: { section: (s) => sections.push(s), context: (c) => contexts.push(c) },
    agents: { get: () => undefined },
  };
  const provided = {};
  const ctx = new Proxy({}, {
    get: (target, prop) => {
      if (typeof prop === 'symbol' || prop === 'then') return undefined;
      if (prop === 'provide') return (k, v) => { provided[k] = v; };
      if (prop === 'effect') return (fn) => fn();
      if (prop === 'on') return () => () => {};
      if (declared.has(prop)) return store[prop];
      if (builtins.has(prop)) return target[prop];
      throw new Error(`cannot get property "${prop}" without inject`);
    },
  });
  const svc = apply(ctx, { totalRounds: 1, batchSize: 2 });
  assert.equal(provided.bdaOrchestrator, svc);
  assert.equal(sections.length, 1);
  assert.equal(contexts.length, 1);
});

export async function runtimeCheck(ctx, assert, meta = {}) {
  const entryId = meta.entryId ?? 'biodiscovery-orchestrator';
  const role = meta.role ?? 'orchestration';
  assert.equal(role, 'orchestration', 'runtimeCheck only applies to orchestration role');

  const svc = ctx.bdaOrchestrator;
  assert.ok(svc, `service bdaOrchestrator must be provided for entry ${entryId}`);
  assert.equal(typeof svc.startRound, 'function');
  assert.equal(typeof svc.submitProposal, 'function');

  const snap0 = svc.snapshot();
  assert.equal(snap0.round, 0);
  assert.equal(snap0.finished, false);

  const started = svc.startRound();
  assert.equal(started.done, false);
  assert.equal(started.round, 1);

  const bad = svc.submitProposal('Solution: 1. JAK1');
  assert.equal(bad.status, 'retry', 'short batch must trigger retry, differing from default accept-all behavior');
  assert.match(bad.instruction, /Retry/);

  // A clean batch must fill the configured batch size: below it the machine keeps re-prompting.
  const batch = Array.from({ length: snap0.batchSize }, (_, i) => `G${i + 1}`);
  const good = svc.submitProposal('Reflection: r\nResearch Plan: p\nSolution: ' + batch.map((g, i) => `${i + 1}. ${g}`).join(', '));
  assert.equal(good.status, 'accepted');
  assert.equal(good.accepted.length, batch.length);
  assert.equal(good.accepted[0], 'G1');

  // One observation window per round: out-of-batch genes are skipped inside the same call.
  const obs = svc.submitObservations([
    { gene: 'G1', score: 0.9 },
    { gene: 'NOT_IN_BATCH', score: 0.5 },
    { gene: 'G2', score: 0.1 },
  ]);
  assert.equal(obs.recorded.length, 2, 'observations outside the batch must be rejected');

  const snap1 = svc.snapshot();
  assert.equal(snap1.testedCount, 2);
  assert.equal(snap1.hitCount, 1);

  const sectionText = svc.renderPromptSection();
  assert.match(sectionText, /Tested genes: 2/);

  const end = svc.endRound();
  assert.equal(typeof end.finished, 'boolean');

  const invalid = svc.validateGeneBatch(['JAK1', 'JAK1'], { batchSize: 2 });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.rejected.some((r) => r.reason === 'duplicate'));

  assert.throws(() => svc.validateGeneBatch('not-an-array'), TypeError);
}

// —— 执行驱动（driver）单元测试：模型输出必须真正推动状态机与后续模型回合 ——

const proposalText = (genes) =>
  [
    '1. Reflection: prior hits.',
    '2. Research Plan: pathway focus.',
    `3. Solution: ${genes.map((g, i) => `${i + 1}. ${g}`).join(', ')}`,
  ].join('\n');

const fullBatch = (size, prefix) => Array.from({ length: size }, (_, i) => `${prefix}${i + 1}`);

function makeHost(cfg) {
  const sections = [];
  const contexts = [];
  const followups = [];
  const warnings = [];
  const listeners = new Map();
  // The real session rejects a nested append while it publishes an event; the
  // host mirrors that so an immediate (not deferred) followup fails loudly.
  let publishing = false;
  const session = { id: 'session-1' };
  const agent = {
    session,
    followup: (message) => {
      assert.ok(!publishing, 'agent.followup must not append during a session/event publication');
      followups.push(message);
    },
  };
  const ctx = {
    provide: () => {},
    systemPrompt: {
      section: (s) => sections.push(s),
      context: (c) => contexts.push(c),
    },
    effect: (fn) => fn(),
    on: (type, cb) => {
      assert.ok(
        type === 'session/event' || type === 'agent/turn-stopping',
        `driver must not subscribe to unexpected events: ${type}`,
      );
      listeners.set(type, cb);
      return () => {
        listeners.delete(type);
      };
    },
    agents: { get: (id) => (String(id) === session.id ? agent : undefined) },
    logger: { warn: (m) => warnings.push(m) },
  };
  const svc = apply(ctx, cfg);
  let seq = 0;
  const emit = (text, { turn = 1, step = 1 } = {}) => {
    const listener = listeners.get('session/event');
    assert.ok(listener, 'driver must subscribe to session/event');
    seq += 1;
    publishing = true;
    try {
      listener(session, {
        type: 'assistant/message',
        seq,
        data: { turn, step, message: { role: 'assistant', content: [{ type: 'text', text }] } },
      });
    } finally {
      publishing = false;
    }
  };
  const stopTurn = (turn = 1) => {
    const handler = listeners.get('agent/turn-stopping');
    assert.equal(typeof handler, 'function', 'driver must flush queued work on agent/turn-stopping');
    handler({ agent, turn, signal: { aborted: false } });
  };
  // One text-only model response: the assistant message plus the turn boundary it ends.
  const turn = (text, options = {}) => {
    emit(text, options);
    stopTurn(options.turn ?? 1);
  };
  return { svc, sections, contexts, followups, warnings, emit, stopTurn, turn, session, agent };
}

test('driver registers the live prompt section and dynamic context', () => {
  const host = makeHost();
  assert.equal(host.sections.length, 1);
  assert.equal(host.sections[0].name, 'bdaOrchestrator.plan');
  assert.equal(host.contexts.length, 1);
  assert.ok(host.contexts[0].name.startsWith('bdaOrchestrator'));
  const text = host.sections[0].text();
  assert.match(text, /round 0\/5/);
  assert.equal(text, host.svc.renderPromptSection(), 'prompt text must be rendered from live state');
  assert.ok(
    host.sections[0]
      .text()
      .split('\n')
      .some((l) => l.length > 20 && !/round|phase|tested genes|observations|hits/i.test(l)),
    'section must carry a stable model-visible instruction line',
  );
});

test('driver turns a short proposal into one durable retry followup', () => {
  const host = makeHost();
  host.turn(proposalText(['JAK1']));
  assert.equal(host.followups.length, 1, 'invalid batch must re-inject exactly one instruction');
  const text = host.followups[0].content[0].text;
  assert.match(text, /Retry 1\/3/);
  assert.ok(text.includes('127'), `retry instruction must state the shortfall: ${text}`);
  assert.equal(host.followups[0].role, 'user', 'retry must be a user message so the loop runs it');
  assert.deepEqual(host.followups[0].source, { kind: 'user' });
  assert.equal(host.svc.snapshot().round, 1);
  assert.equal(host.svc.snapshot().phase, 'propose');
  assert.equal(host.svc.snapshot().retries, 1);
  assert.ok(host.svc.snapshot().traceLength > 0, 'driver-driven proposal must be traced');
  assert.equal(host.warnings.length, 0);
});

test('driver defers the re-injection to the turn boundary instead of appending mid-publication', () => {
  const host = makeHost();
  host.emit(proposalText(['JAK1']));
  assert.equal(host.svc.snapshot().retries, 1, 'the deterministic decision happens while the event is published');
  assert.equal(host.followups.length, 0, 'no inbox append may happen inside a session/event publication');
  host.stopTurn();
  assert.equal(host.followups.length, 1, 'the queued instruction must flush at agent/turn-stopping');
  host.stopTurn();
  assert.equal(host.followups.length, 1, 'a second boundary must not duplicate the instruction');
});

test('driver ignores redelivery of the same assistant step', () => {
  const host = makeHost();
  host.emit(proposalText(['JAK1']));
  host.emit(proposalText(['JAK1']));
  host.stopTurn();
  assert.equal(host.followups.length, 1, 'the same step must not re-trigger a retry');
  assert.equal(host.svc.snapshot().retries, 1);
});

test('driver stops re-injecting after the retry cap and degrades to partial', () => {
  const host = makeHost();
  for (let step = 1; step <= 4; step += 1) host.turn(proposalText(['JAK1']), { step });
  assert.equal(host.followups.length, 3, 'a capped retry loop must not add a fourth followup');
  assert.match(host.followups[0].content[0].text, /Retry 1\/3/);
  assert.match(host.followups[2].content[0].text, /Retry 3\/3/);
  const snap = host.svc.snapshot();
  assert.equal(snap.retries, 3);
  assert.equal(snap.phase, 'observe', 'exhausted retries must degrade to a partial batch');
});

test('driver ignores messages that are neither proposals nor observations', () => {
  const host = makeHost();
  host.turn('本轮设计已结束。');
  assert.equal(host.followups.length, 0);
  assert.equal(host.svc.snapshot().round, 0);
  assert.equal(host.svc.snapshot().phase, 'idle');
});

test('driver closes the round on observations and opens the next round', () => {
  const host = makeHost();
  const genes = fullBatch(128, 'Y');
  host.turn(proposalText(genes));
  assert.equal(host.followups.length, 0, 'a complete batch needs no retry');
  assert.equal(host.svc.snapshot().phase, 'observe');
  host.turn(`Observation: ${genes[0]}=9.5\nObservation: ${genes[1]}=0.1`, { step: 2 });
  assert.equal(host.followups.length, 1);
  assert.match(host.followups[0].content[0].text, /Round 2\/5/);
  const snap = host.svc.snapshot();
  assert.equal(snap.testedCount, 2);
  assert.equal(snap.hitCount, 1);
  assert.equal(snap.round, 2);
  assert.equal(snap.phase, 'propose');
});

test('driver refuses observations outside the accepted batch with a concrete reason', () => {
  const host = makeHost();
  host.turn(proposalText(fullBatch(128, 'Y')));
  host.turn('Observation: ZZNOTINBATCH=5', { step: 2 });
  assert.equal(host.followups.length, 1);
  const text = host.followups[0].content[0].text;
  assert.ok(text.includes('ZZNOTINBATCH'), `refusal must name the rejected gene: ${text}`);
  assert.match(text, /not-in-batch/);
  assert.equal(host.svc.snapshot().phase, 'observe', 'rejected observations must not close the round');
  assert.equal(host.svc.snapshot().testedCount, 0);
});

test('driver compacts the observation log when the budget is exceeded', () => {
  const host = makeHost({ maxContextTokens: 1 });
  const genes = fullBatch(128, 'Q');
  host.turn(proposalText(genes));
  host.turn(`Observation: ${genes[0]}=0.5`, { step: 2 });
  const snap = host.svc.snapshot();
  assert.equal(snap.compactions, 1, 'over-budget observations must trigger deterministic compaction');
  assert.match(host.followups[0].content[0].text, /compacted/);
});

test('default context budget is unreachable for tiny runs and reachable for the paper run', () => {
  const tiny = createRoundMachine({ batchSize: 2, totalRounds: 5 });
  for (let round = 1; round <= 5; round += 1) {
    const genes = fullBatch(2, `T${round}`);
    tiny.startRound();
    tiny.submitProposal(`Solution: 1. ${genes[0]}, 2. ${genes[1]}`);
    tiny.submitObservations([
      { gene: genes[0], score: 0.5 },
      { gene: genes[1], score: 0.1 },
    ]);
    tiny.endRound();
  }
  assert.equal(tiny.snapshot().compactions, 0, 'a small run must not compact');

  const paper = createRoundMachine();
  for (let round = 1; round <= 5; round += 1) {
    paper.startRound();
    paper.submitProposal(`Solution: ${fullBatch(128, `R${round}`).map((g, i) => `${i + 1}. ${g}`).join(', ')}`);
    paper.submitObservations(fullBatch(128, `R${round}`).map((gene) => ({ gene, score: 0.1 })));
    if (paper.snapshot().phase === 'compact') paper.runCompaction({});
    paper.endRound();
  }
  assert.ok(paper.snapshot().compactions > 0, 'five full rounds must exceed the default context budget');
});

test('parseObservationLines and helper builders stay deterministic', () => {
  const rows = parseObservationLines('1. Observation: JAK1=9.5\nObservation: STAT3: -9.5\nObservation: BAD=abc');
  assert.deepEqual(rows, [
    { gene: 'JAK1', score: 9.5 },
    { gene: 'STAT3', score: -9.5 },
  ]);
  assert.throws(() => parseObservationLines(7), TypeError);
  const next = buildNextRoundInstruction(
    { round: 2, totalRounds: 5, testedCount: 128, hitCount: 4, batchSize: 128 },
    { compacted: true },
  );
  assert.match(next, /Round 3\/5/);
  assert.match(next, /128 distinct untested genes/);
  assert.match(next, /compacted/);
  const refused = buildObservationRefusal([{ gene: 'ZZNOTINBATCH', score: 1 }], { phase: 'observe', testedCount: 0, hitCount: 0 }, ['A1']);
  assert.match(refused, /ZZNOTINBATCH\(not-in-batch\)/);
  assert.equal(messageText([{ type: 'text', text: 'a' }, 'b', { type: 'text', text: 'c' }]), 'a\nb\nc');
});
