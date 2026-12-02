// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRationaleDocument,
  defaultVerifier,
  runMultiRound,
  mergeAccepted,
  apply,
} from './index.mjs';

const SERVICE_KEY = 'icdagentOrchestrator';
const NOTE = 'Patient has type 2 diabetes mellitus, diet controlled.';

// ---------------------------------------------------------------------------
// deterministic core
// ---------------------------------------------------------------------------

test('parseRationaleDocument extracts one pair per |code| paragraph and drops summaries', () => {
  const pairs = parseRationaleDocument(
    '|E11.9| the note documents diabetes mellitus type 2 diet controlled.\n\n' +
      'Conclusion: the note documents diabetes mellitus type 2.',
  );
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].code, 'E11.9');
  assert.equal(pairs[0].rationale, 'the note documents diabetes mellitus type 2 diet controlled.');
});

test('parseRationaleDocument keeps the rationale free of the candidate label', () => {
  const pair = parseRationaleDocument('|Z99.9| The note documents an encounter.').at(0);
  assert.equal(pair.code, 'Z99.9');
  assert.equal(pair.rationale, 'The note documents an encounter.');
});

test('defaultVerifier accepts a note-grounded rationale that names the candidate', () => {
  const verdict = defaultVerifier({
    sourceText: NOTE,
    rationale: 'E11.9 is supported by the documented type 2 diabetes mellitus.',
    code: 'E11.9',
  });
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.refinedRationale, 'E11.9 is supported by the documented type 2 diabetes mellitus.');
});

test('defaultVerifier rejects a rationale with no evidence in the source note', () => {
  const verdict = defaultVerifier({
    sourceText: NOTE,
    rationale: 'Z99.9 is justified by purple zebras orbiting Jupiter.',
    code: 'Z99.9',
  });
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /source/i);
});

test('defaultVerifier rejects a note-grounded rationale that never supports the candidate', () => {
  const verdict = defaultVerifier({
    sourceText: NOTE,
    rationale: 'The note documents type 2 diabetes mellitus, diet controlled.',
    code: 'Z99.9',
    description: 'Unspecified encounter',
  });
  assert.equal(verdict.accepted, false);
  assert.match(verdict.reason, /candidate|description/i);
});

test('defaultVerifier validates its inputs', () => {
  assert.throws(() => defaultVerifier({ sourceText: '', rationale: 'x', code: 'A' }), TypeError);
  assert.throws(() => defaultVerifier({ sourceText: 'abc', rationale: '', code: 'A' }), TypeError);
  assert.throws(() => defaultVerifier({ sourceText: 'abc', rationale: 'abc', code: '' }), TypeError);
});

test('runMultiRound accepts on first round and stops early', async () => {
  let calls = 0;
  const result = await runMultiRound({
    sourceText: 'Patient has diabetes mellitus type 2 diet controlled.',
    generate: () => {
      calls += 1;
      return '|E11.9| E11.9 is supported because the note documents diabetes mellitus type 2 diet controlled.';
    },
    rounds: 3,
  });
  assert.equal(calls, 1);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0].code, 'E11.9');
  assert.equal(result.rejected.length, 0);
  assert.equal(result.history.length, 1);
});

test('runMultiRound regenerates rejected codes in later rounds', async () => {
  const seenRetries = [];
  const result = await runMultiRound({
    sourceText: 'Patient has diabetes mellitus type 2 diet controlled.',
    generate: ({ round, retryCodes }) => {
      seenRetries.push({ round, retryCodes: retryCodes.map((r) => r.code) });
      if (round === 1) {
        return '|E11.9| the note documents diabetes mellitus type 2 diet controlled.\n\n|Z99.9| unrelated fabricated evidence about a broken leg.';
      }
      return '|Z99.9| the note documents diabetes mellitus type 2 diet controlled and Z99.9.';
    },
    describe: (code) => (code === 'Z99.9' ? 'Unspecified encounter' : 'Type 2 diabetes mellitus'),
    rounds: 2,
  });
  assert.equal(seenRetries.length, 2);
  assert.deepEqual(seenRetries[1].retryCodes, ['Z99.9']);
  assert.deepEqual(result.accepted.map((e) => e.code).sort(), ['E11.9', 'Z99.9']);
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].code, 'Z99.9');
  assert.equal(result.rejected[0].round, 1);
});

test('runMultiRound respects round limit and reports remaining rejects', async () => {
  const result = await runMultiRound({
    sourceText: 'Patient has diabetes mellitus type 2 diet controlled.',
    generate: () => '|Z99.9| fabricated evidence about a broken leg.',
    rounds: 2,
  });
  assert.equal(result.accepted.length, 0);
  assert.equal(result.rejected.length, 2);
  assert.equal(result.history.length, 2);
});

test('runMultiRound rejects invalid rounds', async () => {
  await assert.rejects(
    runMultiRound({ sourceText: 'x', generate: () => '', rounds: 0 }),
    RangeError,
  );
  await assert.rejects(
    runMultiRound({ sourceText: 'x', generate: () => '', rounds: 1.5 }),
    TypeError,
  );
  await assert.rejects(
    runMultiRound({ sourceText: 'x', generate: () => '', rounds: 99 }),
    RangeError,
  );
});

test('runMultiRound rejects missing generate', async () => {
  await assert.rejects(runMultiRound({ sourceText: 'x' }), TypeError);
});

test('runMultiRound rejects non-string generate output', async () => {
  await assert.rejects(
    runMultiRound({ sourceText: 'x', generate: () => 123 }),
    TypeError,
  );
});

test('mergeAccepted deduplicates by code and preserves order', () => {
  const merged = mergeAccepted([
    { code: 'A', rationale: 'one' },
    { code: 'B', rationale: 'two' },
    { code: 'A', rationale: 'three' },
  ]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((e) => e.code), ['A', 'B']);
  assert.equal(merged[0].rationale, 'one');
});

test('mergeAccepted rejects malformed entries', () => {
  assert.throws(() => mergeAccepted('nope'), TypeError);
  assert.throws(() => mergeAccepted([{ rationale: 'x' }]), TypeError);
});

// ---------------------------------------------------------------------------
// live orchestration extension
// ---------------------------------------------------------------------------

function createHarness(config = {}) {
  const provided = new Map();
  const followups = [];
  const disposers = [];
  const handlers = new Map();
  const session = { id: 'session-1' };
  const agent = {
    id: 'session-1',
    session,
    followup(message) {
      followups.push(message);
    },
  };
  const agents = {
    get(id) {
      return id === 'session-1' ? agent : undefined;
    },
  };
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    effect(fn) {
      disposers.push(fn());
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => {
        handlers.delete(event);
      };
    },
    logger: { warn() {} },
  };
  if (config.cordisLike) {
    // A real Cordis context refuses plain property access to a service the
    // plugin did not declare with `inject`; only the registry exposes it.
    Object.defineProperty(ctx, 'agents', {
      get() {
        throw new Error('cannot get property "agents" without inject');
      },
      configurable: true,
    });
    ctx.reflect = {
      get(name) {
        return name === 'agents' ? agents : undefined;
      },
    };
  } else {
    ctx.agents = agents;
  }
  const service = apply(ctx, config);
  const emit = (event) => {
    const listener = handlers.get('session/event');
    if (!listener) throw new Error('session listener was not registered');
    listener(session, event);
  };
  const idle = (status = 'idle') => {
    const listener = handlers.get('agent/status');
    if (!listener) throw new Error('agent status listener was not registered');
    listener({ agent, status });
  };
  return {ctx, service, session, agent, emit, idle, followups, provided, disposers, handlers};
}

const userMessage = (text, kind = 'user') => ({
  type: 'user/message',
  seq: 1,
  data: {id: 'm1', role: 'user', content: [{type: 'text', text}], source: {kind}},
});

const assistantMessage = (text, turn = 1) => ({
  type: 'assistant/message',
  seq: 2,
  data: {turn, step: 1, message: {id: 'a1', role: 'assistant', content: [{type: 'text', text}]}},
});

test('apply registers the prefixed service and owns both live listeners', () => {
  const harness = createHarness({rounds: 3});
  assert.ok(harness.provided.has(SERVICE_KEY));
  assert.equal(harness.provided.get(SERVICE_KEY), harness.service);
  assert.equal(harness.service.name, SERVICE_KEY);
  assert.equal(harness.service.defaultRounds, 3);
  assert.equal(harness.handlers.size, 2);
  assert.ok(harness.handlers.has('session/event'));
  assert.ok(harness.handlers.has('agent/status'));
  assert.equal(harness.disposers.length, 1, 'both listeners must be owned by one ctx.effect');
});

test('orchestration never appends a turn from inside the session event publication', () => {
  const harness = createHarness();
  harness.emit(userMessage(`Apply the workflow to: "${NOTE}"`));
  harness.emit(
    assistantMessage(
      '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
        '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
    ),
  );
  assert.equal(
    harness.followups.length,
    0,
    'the host refuses a reentrant append, so the observer must only queue the retry',
  );
  assert.equal(harness.service.inspectSession(harness.session).pendingRetry, true);
  harness.idle();
  assert.equal(harness.followups.length, 1);
  assert.equal(harness.service.inspectSession(harness.session).pendingRetry, false);
});

test('orchestration asks the generator to regenerate a rejected candidate', () => {
  const harness = createHarness();
  harness.emit(userMessage(`Apply the workflow to: "${NOTE}"`));
  harness.emit(
    assistantMessage(
      '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
        '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
    ),
  );
  harness.idle();
  assert.equal(harness.followups.length, 1);
  const retry = harness.followups[0];
  assert.equal(retry.role, 'user');
  assert.equal(retry.source.kind, 'user');
  const text = retry.content[0].text;
  assert.match(text, /regenerat/i);
  assert.ok(text.includes('Z99.9'));
  assert.ok(text.includes(NOTE));
  assert.ok(text.includes('no rationale token found in source text'), 'the rejection reason must go back to the generator');

  const state = harness.service.inspectSession(harness.session);
  assert.equal(state.round, 2);
  assert.equal(state.awaitingRetry, true);
  assert.deepEqual(state.accepted.map((e) => e.code), ['E11.9']);
  assert.deepEqual(state.rejected.map((e) => e.code), ['Z99.9']);
});

test('orchestration stops without a retry once the regenerated round is accepted', () => {
  const harness = createHarness();
  harness.emit(userMessage(NOTE));
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'));
  harness.idle();
  assert.equal(harness.followups.length, 1);
  harness.emit(
    assistantMessage(
      '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.',
      2,
    ),
  );
  harness.idle();
  assert.equal(harness.followups.length, 1, 'a clean round must not schedule another retry');
  const state = harness.service.inspectSession(harness.session);
  assert.equal(state.done, true);
  assert.equal(state.awaitingRetry, false);
  assert.equal(state.pendingRetry, false);
  assert.deepEqual(state.accepted.map((e) => e.code), ['Z99.9']);
  assert.deepEqual(state.history.map((item) => item.round), [1, 2]);
});

test('orchestration never retries a clean first round', () => {
  const harness = createHarness();
  harness.emit(userMessage(NOTE));
  harness.emit(
    assistantMessage('|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.'),
  );
  harness.idle();
  assert.equal(harness.followups.length, 0);
  assert.equal(harness.service.inspectSession(harness.session).done, true);
});

test('orchestration does not drive twice for one model turn', () => {
  const harness = createHarness();
  harness.emit(userMessage(NOTE));
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'));
  harness.idle();
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.', 1));
  harness.idle();
  assert.equal(harness.followups.length, 1);
});

test('orchestration stops at the round limit without a follow-up', () => {
  const harness = createHarness({rounds: 1});
  harness.emit(userMessage(NOTE));
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'));
  harness.idle();
  assert.equal(harness.followups.length, 0);
  assert.equal(harness.service.inspectSession(harness.session).done, true);
});

test('orchestration ignores injected context when capturing the clinical note', () => {
  const harness = createHarness();
  harness.emit(userMessage('Runtime context: workspace changed.', 'runtime-context'));
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'));
  harness.idle();
  assert.equal(harness.followups.length, 0, 'no note means nothing to verify against');
});

test('orchestration ignores a retry prompt it queued itself when capturing the note', () => {
  const harness = createHarness();
  harness.emit(userMessage(NOTE));
  harness.emit(assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'));
  harness.idle();
  const queued = harness.followups[0];
  harness.emit({type: 'user/message', seq: 5, data: queued});
  const state = harness.service.inspectSession(harness.session);
  assert.equal(state.noteCaptured, true);
  assert.equal(state.round, 2);
});

test('orchestration drives the retry when a Cordis context hides services behind inject', () => {
  const harness = createHarness({cordisLike: true});
  harness.emit(userMessage(`Apply the workflow to: "${NOTE}"`));
  harness.emit(
    assistantMessage(
      '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
        '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
    ),
  );
  assert.equal(
    harness.service.inspectSession(harness.session).pendingRetry,
    true,
    'a hidden agents service must not stop the workflow after a rejection',
  );
  harness.idle();
  assert.equal(harness.followups.length, 1);
  assert.match(harness.followups[0].content[0].text, /\|Z99\.9\|/);
});

test('orchestration marks the session done when the host exposes no agents service', () => {
  const provided = new Map();
  const handlers = new Map();
  const ctx = {
    provide(key, value) {
      provided.set(key, value);
    },
    effect(fn) {
      fn();
    },
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
  };
  apply(ctx);
  const session = {id: 'session-x'};
  handlers.get('session/event')(session, userMessage(NOTE));
  handlers.get('session/event')(
    session,
    assistantMessage('|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'),
  );
  assert.equal(provided.get(SERVICE_KEY).inspectSession(session).done, true);
  assert.equal(provided.get(SERVICE_KEY).inspectSession(session).pendingRetry, false);
});

// ---------------------------------------------------------------------------
// native runtime check (runs against the installed service on the real ctx)
// ---------------------------------------------------------------------------

export async function runtimeCheck(ctx, assert, helpers) {
  // The native probe calls this on default install with only (ctx, assert); the
  // independent review passes the declared Entry identity alongside them.
  const { entryId, role } = helpers ?? {};
  if (entryId !== undefined) assert.equal(typeof entryId, 'string');
  if (role !== undefined) assert.equal(role, 'orchestration');
  const service = typeof ctx?.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_KEY) : undefined;
  assert.ok(service && typeof service === 'object', 'installed Entry must expose the ' + SERVICE_KEY + ' service');
  assert.equal(service.name, SERVICE_KEY);
  assert.equal(typeof service.run, 'function', 'orchestrator must expose run()');
  assert.equal(typeof service.defaultVerifier, 'function', 'orchestrator must expose the two-step verifier');
  assert.equal(typeof service.mergeAccepted, 'function', 'orchestrator must expose stable accepted-code merging');
  assert.equal(service.defaultRounds, 2, 'paper default is two verification rounds');

  const descriptions = {
    'E11.9': 'Type 2 diabetes mellitus without complications',
    'Z99.9': 'Encounter for unspecified reason',
  };
  const generated = [];
  const verified = [];
  const result = await service.run({
    sourceText: NOTE,
    rounds: 2,
    generate({ round, retryCodes }) {
      generated.push({ round, retry: retryCodes.map((item) => item.code) });
      if (round === 1) {
        return (
          '|E11.9| E11.9 is supported because the note documents type 2 diabetes mellitus, diet controlled.\n\n' +
          '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.'
        );
      }
      assert.deepEqual(retryCodes.map((item) => item.code), ['Z99.9']);
      assert.equal(retryCodes[0].description, descriptions['Z99.9']);
      return (
        '|Z99.9| Z99.9 is supported because the note documents type 2 diabetes mellitus, diet controlled, ' +
        'and the encounter is documented.'
      );
    },
    describe: (code) => descriptions[code],
    verify(args) {
      verified.push({ code: args.code, round: args.round, description: args.description });
      if (args.round === 1 && args.code === 'Z99.9') {
        return { accepted: false, reason: 'rationale has no evidence in the source note' };
      }
      return service.defaultVerifier(args);
    },
  });

  assert.deepEqual(generated, [
    { round: 1, retry: [] },
    { round: 2, retry: ['Z99.9'] },
  ]);
  assert.deepEqual(verified, [
    { code: 'E11.9', round: 1, description: descriptions['E11.9'] },
    { code: 'Z99.9', round: 1, description: descriptions['Z99.9'] },
    { code: 'Z99.9', round: 2, description: descriptions['Z99.9'] },
  ]);
  assert.deepEqual(result.history, [
    { round: 1, produced: 2, accepted: ['E11.9'], rejected: ['Z99.9'] },
    { round: 2, produced: 1, accepted: ['Z99.9'], rejected: [] },
  ]);
  assert.deepEqual(result.accepted.map((item) => item.code), ['E11.9', 'Z99.9']);
  assert.deepEqual(result.rejected.map((item) => item.code), ['Z99.9']);
  assert.equal(result.rejected[0].reason, 'rationale has no evidence in the source note');
  assert.equal(result.rounds, 2);

  let calls = 0;
  const single = await service.run({
    sourceText: NOTE,
    generate() {
      calls += 1;
      return (
        '|E11.9| The note documents type 2 diabetes mellitus, diet controlled, consistent with E11.9.\n\n' +
        'Conclusion: the note documents diabetes mellitus type 2.'
      );
    },
  });
  assert.equal(calls, 1, 'the workflow must stop when the first round rejects nothing');
  assert.equal(single.history.length, 1);
  assert.deepEqual(single.accepted.map((item) => item.code), ['E11.9']);
  assert.equal(single.rejected.length, 0);
  assert.equal(single.rounds, 2);

  const noEvidence = await service.run({
    sourceText: NOTE,
    rounds: 1,
    generate: () => '|Z99.9| Z99.9 is justified by purple zebras orbiting Jupiter.',
  });
  assert.equal(noEvidence.accepted.length, 0);
  assert.equal(noEvidence.rejected.length, 1);
  assert.match(noEvidence.rejected[0].reason, /source/i);

  const noSupport = await service.run({
    sourceText: NOTE,
    rounds: 1,
    describe: () => 'Unspecified encounter',
    generate: () => '|Z99.9| The note documents type 2 diabetes mellitus, diet controlled.',
  });
  assert.equal(noSupport.accepted.length, 0);
  assert.equal(noSupport.rejected.length, 1);
  assert.match(noSupport.rejected[0].reason, /candidate|description/i);

  assert.deepEqual(
    service.mergeAccepted([
      { code: 'E11.9', rationale: 'first' },
      { code: 'E11.9', rationale: 'duplicate' },
      { code: 'Z99.9', rationale: 'second' },
    ]).map((item) => item.code),
    ['E11.9', 'Z99.9'],
  );
  assert.throws(() => service.mergeAccepted([{ code: '' }]), /code/i);
  await assert.rejects(service.run({ sourceText: NOTE, rounds: 0, generate: () => '' }), /rounds/i);
  await assert.rejects(service.run({ sourceText: NOTE, rounds: 9, generate: () => '' }), /rounds/i);
  await assert.rejects(service.run({ sourceText: '', generate: () => '' }), /sourceText/i);
  await assert.rejects(service.run({ sourceText: NOTE, generate: () => 42 }), /string/i);
  await assert.rejects(
    service.run({ sourceText: NOTE, rounds: 1, generate: () => '|E11.9| E11.9 is supported.', verify: () => null }),
    /object/i,
  );
}
test('runtimeCheck tolerates a host that passes no Entry identity', async () => {
  // The native install probe calls runtimeCheck(ctx, assert) only; the
  // independent review supplies {entryId, role}. Both must work.
  const harness = createHarness();
  let assertions = 0;
  const counting = new Proxy(assert, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args) => {
        assertions += 1;
        return Reflect.apply(value, target, args);
      };
    },
  });
  await runtimeCheck({reflect: {get: (key) => harness.provided.get(key)}}, counting);
  assert.ok(assertions > 5, 'runtimeCheck must assert real mechanism behavior');
});
