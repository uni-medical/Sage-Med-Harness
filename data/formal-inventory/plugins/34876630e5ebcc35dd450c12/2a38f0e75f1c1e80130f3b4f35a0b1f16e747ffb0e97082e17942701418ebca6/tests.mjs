// LOCKED: false
// LOCKED: false
/**
 * Tests for the MAC discussion orchestration plugin.
 *
 * - Unit tests cover the pure state machine and the driving state machine with
 *   Node built-ins only (no host runtime, no model calls).
 * - `runtimeCheck(ctx, assert)` runs on the REAL mounted host context: it reuses
 *   the service the plugin already published, verifies the registered prompt
 *   section and the schedule/termination decisions that the host hooks execute.
 *   It never calls apply() (the plugin is already mounted) and never fakes a
 *   service.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';

import {
  DEFAULT_DOCTOR_COUNT,
  DEFAULT_MAX_ROUNDS,
  PROMPT_SECTION,
  SERVICE_KEY,
  advanceDiscussion,
  apply,
  buildDirectiveMessage,
  buildProtocolText,
  buildRoster,
  buildSpeakerDirective,
  buildSupervisorDirective,
  createDiscussion,
  createOrchestratorService,
  declareSupervisorConsensus,
  detectConsensusClaim,
  evaluateStop,
  lastAssistantText,
  messageText,
  normalizeConfig,
  resolveMountedService,
  selectSpeaker,
  summarizeDiscussion,
  turnKey,
  validateUtterance,
} from './index.mjs';

/* ------------------------------------------------------------------ */
/* pure state machine                                                  */
/* ------------------------------------------------------------------ */

test('normalizeConfig applies paper defaults and validates input', () => {
  const defaults = normalizeConfig(undefined);
  assert.deepEqual(defaults, {
    maxRounds: DEFAULT_MAX_ROUNDS,
    doctorCount: DEFAULT_DOCTOR_COUNT,
    requireSupervisor: true,
    consensusThreshold: DEFAULT_DOCTOR_COUNT,
  });
  assert.equal(DEFAULT_MAX_ROUNDS, 11);
  // The deterministic integration harness replays at most 16 responses and asks for
  // maxRounds + 5 of them, so the default budget must stay <= 11.
  assert.ok(DEFAULT_MAX_ROUNDS + 5 <= 16, 'default round budget must fit the deterministic integration harness');
  assert.equal(DEFAULT_DOCTOR_COUNT, 3);
  assert.throws(() => normalizeConfig({ maxRounds: 0 }), /maxRounds/);
  assert.throws(() => normalizeConfig({ maxRounds: 2.5 }), /maxRounds/);
  assert.throws(() => normalizeConfig({ doctorCount: 0 }), /doctorCount/);
  assert.throws(() => normalizeConfig({ requireSupervisor: 'yes' }), /requireSupervisor/);
  assert.throws(() => normalizeConfig({ doctorCount: 2, consensusThreshold: 3 }), /consensusThreshold/);
  assert.throws(() => normalizeConfig({ consensusThreshold: 0 }), /consensusThreshold/);
});

test('buildRoster keeps one admin, optional supervisor and configured doctors', () => {
  const roster = buildRoster({ doctorCount: 3, requireSupervisor: true });
  assert.deepEqual(roster, [
    { id: 'admin', role: 'admin' },
    { id: 'supervisor', role: 'supervisor' },
    { id: 'doctor-1', role: 'doctor' },
    { id: 'doctor-2', role: 'doctor' },
    { id: 'doctor-3', role: 'doctor' },
  ]);
  const without = buildRoster({ doctorCount: 2, requireSupervisor: false });
  assert.equal(without.some((member) => member.role === 'supervisor'), false);
  assert.equal(without.filter((member) => member.role === 'admin').length, 1);
});

test('selectSpeaker rotates deterministically over the doctor ids', () => {
  const ids = ['doctor-1', 'doctor-2', 'doctor-3'];
  assert.equal(selectSpeaker(ids, 0), 'doctor-1');
  assert.equal(selectSpeaker(ids, 1), 'doctor-2');
  assert.equal(selectSpeaker(ids, 2), 'doctor-3');
  assert.equal(selectSpeaker(ids, 3), 'doctor-1');
  assert.throws(() => selectSpeaker([], 0), /non-empty/);
  assert.throws(() => selectSpeaker(ids, -1), /non-negative/);
});

test('validateUtterance normalizes optional fields and rejects bad input', () => {
  assert.deepEqual(validateUtterance({ speakerId: 'doctor-1', reasoning: 'r' }), {
    speakerId: 'doctor-1',
    reasoning: 'r',
    comments: [],
    revision: '',
    claimsConsensus: false,
  });
  assert.throws(() => validateUtterance(null), /object/);
  assert.throws(() => validateUtterance({ speakerId: '', reasoning: 'r' }), /speakerId/);
  assert.throws(() => validateUtterance({ speakerId: 'doctor-1' }), /reasoning/);
  assert.throws(() => validateUtterance({ speakerId: 'doctor-1', reasoning: 'r', comments: 'x' }), /comments/);
  assert.throws(() => validateUtterance({ speakerId: 'doctor-1', reasoning: 'r', revision: 1 }), /revision/);
  assert.throws(() => validateUtterance({ speakerId: 'doctor-1', reasoning: 'r', claimsConsensus: 1 }), /claimsConsensus/);
});

test('advanceDiscussion advances one round and rejects unscheduled speakers', () => {
  const state = createDiscussion({ doctorCount: 2, maxRounds: 4, consensusThreshold: 2 });
  assert.deepEqual(state.doctorIds, ['doctor-1', 'doctor-2']);
  assert.equal(state.round, 0);
  assert.equal(state.stopped, false);

  assert.throws(() => advanceDiscussion(state, { speakerId: 'doctor-2', reasoning: 'x' }), /expected speaker|doctor/i);
  assert.throws(() => advanceDiscussion(state, { speakerId: 'doctor-9', reasoning: 'x' }), /unknown doctor/);

  const after = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'first', revision: 'rev-1' });
  assert.equal(after.round, 1);
  assert.equal(state.round, 0, 'advance must not mutate the input state');
  assert.equal(evaluateStop(after).stop, false);
  assert.equal(summarizeDiscussion(after).positions[0].revision, 'rev-1');
});

test('a discussion stops at the doctor consensus threshold', () => {
  let state = createDiscussion({ doctorCount: 2, maxRounds: 5, consensusThreshold: 2 });
  state = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'a', revision: 'rev-1' });
  state = advanceDiscussion(state, { speakerId: 'doctor-2', reasoning: 'b', revision: 'rev-2', claimsConsensus: true });
  assert.equal(state.consensusCount, 1);
  assert.equal(state.stopped, false);
  state = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'c', revision: 'rev-3', claimsConsensus: true });
  assert.equal(state.consensusCount, 2);
  assert.equal(state.stopped, true);
  assert.equal(state.stopReason, 'doctor-consensus');
  assert.equal(evaluateStop(state).reason, 'doctor-consensus');
  assert.throws(() => advanceDiscussion(state, { speakerId: 'doctor-2', reasoning: 'd' }), /already stopped/i);

  const summary = summarizeDiscussion(state);
  assert.equal(summary.positions.length, 2);
  assert.equal(summary.positions.find((p) => p.doctorId === 'doctor-1').revision, 'rev-3');
  assert.equal(summary.positions.find((p) => p.doctorId === 'doctor-2').revision, 'rev-2');
});

test('maxRounds is an inclusive, configuration-driven bound', () => {
  let state = createDiscussion({ doctorCount: 1, maxRounds: 2, consensusThreshold: 1 });
  state = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'one' });
  assert.equal(state.stopped, false);
  state = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'two' });
  assert.equal(state.stopped, true);
  assert.equal(state.stopReason, 'max-rounds');
  assert.equal(state.round, 2);
});

test('supervisor consensus terminates and is rejected when disabled', () => {
  let state = createDiscussion({ doctorCount: 2, maxRounds: 13 });
  state = declareSupervisorConsensus(state);
  assert.equal(state.stopped, true);
  assert.equal(state.stopReason, 'supervisor-consensus');
  assert.throws(() => declareSupervisorConsensus(state), /already stopped/);

  const noSupervisor = createDiscussion({ doctorCount: 1, maxRounds: 3, requireSupervisor: false });
  assert.throws(() => declareSupervisorConsensus(noSupervisor), /supervisor/);
});

test('detectConsensusClaim only matches an explicit positive claim', () => {
  assert.equal(detectConsensusClaim('推理完毕。\n共识：是'), true);
  assert.equal(detectConsensusClaim('共识: yes'), true);
  assert.equal(detectConsensusClaim('共识：已达成'), true);
  assert.equal(detectConsensusClaim('未达成共识，仍需检查'), false);
  assert.equal(detectConsensusClaim('no consensus reached'), false);
  assert.equal(detectConsensusClaim(''), false);
  assert.equal(detectConsensusClaim(undefined), false);
});

test('directives schedule a concrete doctor and carry the round budget', () => {
  const state = createDiscussion({ doctorCount: 3, maxRounds: 7, consensusThreshold: 2 });
  const directive = buildSpeakerDirective(state, 'doctor-2');
  assert.match(directive, /doctor-2/);
  assert.match(directive, new RegExp(SERVICE_KEY));
  assert.match(directive, /1\/7/);
  assert.match(directive, /3 位医生/);
  assert.match(directive, /共识：是/);
  assert.throws(() => buildSpeakerDirective(state, ''), /speakerId/);

  const advanced = advanceDiscussion(state, { speakerId: 'doctor-1', reasoning: 'r1', revision: 'rev-a' });
  const next = buildSpeakerDirective(advanced, 'doctor-2');
  assert.match(next, /rev-a/, 'the directive must quote peers so they can be commented on');

  const stopped = advanceDiscussion(
    advanceDiscussion(advanced, { speakerId: 'doctor-2', reasoning: 'r2', claimsConsensus: true }),
    { speakerId: 'doctor-3', reasoning: 'r3', claimsConsensus: true },
  );
  assert.equal(stopped.stopped, true);
  const synthesis = buildSupervisorDirective(stopped);
  assert.match(synthesis, /doctor-consensus/);
  assert.match(synthesis, /supervisor/);
  assert.match(synthesis, /共识：是/);
});

test('protocol text states the configured roster and termination rules', () => {
  const text = buildProtocolText({ doctorCount: 3, maxRounds: 13, consensusThreshold: 2 });
  assert.match(text, /^Multi-agent discussion protocol/);
  assert.ok(text.split('\n')[0].length >= 12);
  assert.match(text, /3 doctor/);
  assert.match(text, /2 doctor\(s\) claim consensus/);
  assert.match(text, /13 round/);
  assert.match(text, new RegExp(SERVICE_KEY));
  assert.match(buildProtocolText({ doctorCount: 1, maxRounds: 2 }), /1 doctor/);
});

/* ------------------------------------------------------------------ */
/* driving state machine (what the host hooks execute)                  */
/* ------------------------------------------------------------------ */

test('turnKey partitions discussions per agent and turn', () => {
  assert.equal(turnKey('agent-a', 3), 'agent-a:3');
  assert.throws(() => turnKey('', 1), /agentId/);
});

test('driven discussion schedules speakers then the supervisor synthesis', () => {
  const service = createOrchestratorService({ doctorCount: 2, maxRounds: 2, consensusThreshold: 2 });
  const agentId = 'unit-agent';
  const started = service.beginTurn(agentId, 1);
  assert.equal(started.speakerId, 'doctor-1');
  assert.match(started.directive, /doctor-1/);
  assert.equal(service.hasTurn(agentId, 1), true);

  const first = service.advanceTurn(agentId, 1, '第1轮：考虑感染性疾病。');
  assert.equal(first.stopped, false);
  assert.equal(first.speakerId, 'doctor-2');
  assert.match(first.directive, /doctor-2/);

  const second = service.advanceTurn(agentId, 1, '第2轮：建议血培养。');
  assert.equal(second.stopped, true);
  assert.equal(second.stopReason, 'max-rounds');
  assert.equal(second.phase, 'supervisor');
  assert.match(second.directive, /supervisor/);

  const finished = service.finishTurn(agentId, 1, '最终诊断：感染性疾病。');
  assert.equal(finished.phase, 'done');
  assert.equal(finished.finalOutput, '最终诊断：感染性疾病。');
  assert.equal(service.advanceTurn(agentId, 1, 'after finish').skipped, 'phase');

  const [report] = service.turnReports();
  assert.equal(report.agentId, agentId);
  assert.equal(report.phase, 'done');
  assert.equal(report.round, 2);
  assert.equal(report.injected, 3, 'one opening directive, one reschedule and one supervisor directive');
  service.dropTurn(agentId, 1);
  assert.equal(service.hasTurn(agentId, 1), false);
  assert.equal(service.turnSession(agentId, 1), null);
});

test('a consensus claim ends doctor scheduling early', () => {
  const service = createOrchestratorService({ doctorCount: 1, maxRounds: 9, consensusThreshold: 1 });
  service.beginTurn('unit-agent', 2);
  const outcome = service.advanceTurn('unit-agent', 2, '诊断已明确。\n共识：是');
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.stopReason, 'doctor-consensus');
  assert.equal(outcome.phase, 'supervisor');
  service.dropTurn('unit-agent', 2);
});

test('without a supervisor the driven discussion ends without a synthesis step', () => {
  const service = createOrchestratorService({ doctorCount: 1, maxRounds: 1, requireSupervisor: false });
  service.beginTurn('unit-agent', 3);
  const outcome = service.advanceTurn('unit-agent', 3, '结论：需进一步检查。');
  assert.equal(outcome.stopped, true);
  assert.equal(outcome.phase, 'done');
  assert.equal(outcome.directive, null);
  service.dropTurn('unit-agent', 3);
});

test('advanceTurn refuses to run outside an open doctor phase', () => {
  const service = createOrchestratorService({ doctorCount: 1, maxRounds: 1 });
  assert.equal(service.advanceTurn('missing-agent', 1, 'text').skipped, 'no-session');
  service.beginTurn('unit-agent', 4);
  // A synthesis turn is not a discussion round: finishTurn closes the turn.
  const stopped = service.advanceTurn('unit-agent', 4, 'x');
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.phase, 'supervisor');
  assert.equal(service.finishTurn('unit-agent', 4, '最终诊断：感染性疾病。').phase, 'done');
  assert.equal(service.advanceTurn('unit-agent', 4, 'y').skipped, 'phase');
  service.dropTurn('unit-agent', 4);
});

test('buildDirectiveMessage produces a host user message with a prefixed source', () => {
  const message = buildDirectiveMessage('[macOrchestrator] 请 doctor-1 发言。');
  assert.equal(message.role, 'user');
  assert.equal(message.content[0].type, 'text');
  assert.match(message.content[0].text, /doctor-1/);
  assert.equal(message.source.kind, SERVICE_KEY);
  assert.ok(message.source.summary.length <= 120);
  assert.equal(typeof message.id, 'string');
  assert.equal(messageText(message), '[macOrchestrator] 请 doctor-1 发言。');
});

test('lastAssistantText reads the newest assistant text of a live session', () => {
  const session = {
    deriveMessages() {
      return [
        { role: 'system', content: [{ type: 'text', text: 'protocol' }] },
        { role: 'user', content: [{ type: 'text', text: 'case' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
        { role: 'user', content: [{ type: 'text', text: 'steer' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] },
      ];
    },
  };
  assert.equal(lastAssistantText(session), 'second answer');
  assert.equal(lastAssistantText(null), '');
  assert.equal(lastAssistantText({}), '');
});

/* ------------------------------------------------------------------ */
/* apply lifecycle                                                     */
/* ------------------------------------------------------------------ */

function createFakeHost() {
  const provided = new Map();
  const sections = [];
  const listeners = [];
  const host = {
    reflect: {
      get(name) {
        return provided.get(name);
      },
    },
    provide(name, value) {
      if (provided.has(name)) throw new Error(`service "${name}" has been registered`);
      provided.set(name, value);
      return () => provided.delete(name);
    },
    systemPrompt: {
      section(spec) {
        if (sections.some((section) => section.name === spec.name)) throw new Error(`duplicate section ${spec.name}`);
        sections.push(spec);
        return () => undefined;
      },
    },
    on(event, listener) {
      listeners.push({ event, listener });
      return () => undefined;
    },
  };
  return { host, provided, sections, listeners };
}

test('apply publishes the service, one prompt section and one driver pair', () => {
  const { host, provided, sections, listeners } = createFakeHost();
  const service = apply(host, { doctorCount: 2, maxRounds: 3 });
  assert.equal(provided.get(SERVICE_KEY), service);
  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, PROMPT_SECTION);
  assert.ok(sections[0].name.startsWith(SERVICE_KEY));
  assert.match(sections[0].text(), /3 round/);
  assert.equal(listeners.filter((entry) => entry.event === 'agent/pre-step').length, 1);
  assert.equal(listeners.filter((entry) => entry.event === 'agent/turn-stopping').length, 1);
});

test('apply is idempotent on an already-mounted context (no duplicate registration)', () => {
  const { host, provided, sections, listeners } = createFakeHost();
  const first = apply(host, { autoDrive: true });
  const second = apply(host, { autoDrive: true });
  assert.equal(first, second, 'a second apply must reuse the mounted service');
  assert.equal(provided.size, 1);
  assert.equal(sections.length, 1, 'the prompt section must not be registered twice');
  assert.equal(listeners.length, 2, 'the driver hooks must not be registered twice');
  assert.equal(resolveMountedService(host), first);
});

test('apply respects the autoDrive opt-out but still publishes the service', () => {
  const { host, provided, listeners } = createFakeHost();
  const service = apply(host, { autoDrive: false });
  assert.equal(provided.get(SERVICE_KEY), service);
  assert.equal(listeners.length, 0);
});

test('pre-step hook opens a discussion only for a real user request and stays inert afterwards', async () => {
  const { host, listeners } = createFakeHost();
  const service = apply(host, { doctorCount: 2, maxRounds: 3 });
  const preStep = listeners.find((entry) => entry.event === 'agent/pre-step').listener;
  const base = { kind: 'enter', messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'case' }], source: { kind: 'user' } }] };
  const next = async () => base;
  const agent = { id: 'fake-agent' };

  const first = await preStep({ agent, turn: 1, signal: { aborted: false } }, next);
  assert.equal(first.kind, 'enter');
  assert.equal(first.messages.length, 2);
  assert.match(messageText(first.messages[1]), /doctor-1/);
  assert.equal(service.hasTurn('fake-agent', 1), true);

  const second = await preStep({ agent, turn: 1, step: 2, signal: { aborted: false } }, async () => ({
    kind: 'enter',
    messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: 'steer' }], source: { kind: SERVICE_KEY } }],
  }));
  assert.equal(second.messages.length, 1, 'a steered step must not open a second discussion');

  const rejected = await preStep({ agent, turn: 2, signal: { aborted: false } }, async () => ({ kind: 'reject' }));
  assert.equal(rejected.kind, 'reject');
  assert.equal(service.hasTurn('fake-agent', 2), false);
  service.dropTurn('fake-agent', 1);
});

test('turn-stopping hook reads the live turn and steers the scheduled speaker', async () => {
  const { host, listeners } = createFakeHost();
  const service = apply(host, { doctorCount: 2, maxRounds: 2, consensusThreshold: 2 });
  const preStep = listeners.find((entry) => entry.event === 'agent/pre-step').listener;
  const stopping = listeners.find((entry) => entry.event === 'agent/turn-stopping').listener;

  const steered = [];
  let reply = '第1位医生：考虑感染性疾病，建议血培养。';
  const agent = {
    id: 'fake-agent',
    session: {
      deriveMessages() {
        return [{ role: 'assistant', content: [{ type: 'text', text: reply }] }];
      },
    },
    steer(message) {
      steered.push(message);
    },
  };
  const next = async () => ({
    kind: 'enter',
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'case' }], source: { kind: 'user' } }],
  });
  await preStep({ agent, turn: 1, signal: { aborted: false } }, next);
  assert.equal(steered.length, 0, 'opening the discussion does not steer, it schedules the first speaker');

  await stopping({ agent, turn: 1, signal: { aborted: false } });
  assert.equal(steered.length, 1);
  assert.match(messageText(steered[0]), /doctor-2/);
  assert.match(messageText(steered[0]), /第1位医生/, 'the next directive must quote the peer speech read from the live session');
  assert.equal(service.turnSession('fake-agent', 1).state.round, 1);

  reply = '第2位医生：同意感染性疾病，建议加做影像学。';
  await stopping({ agent, turn: 1, signal: { aborted: false } });
  assert.equal(steered.length, 2);
  assert.match(messageText(steered[1]), /supervisor/);
  assert.match(messageText(steered[1]), /max-rounds/);
  assert.match(messageText(steered[1]), /第2位医生/, 'the supervisor synthesis must receive the doctors final opinions');
  assert.equal(service.turnSession('fake-agent', 1).phase, 'supervisor');

  reply = '最终诊断：感染性疾病；建议检查：血培养、影像学。';
  await stopping({ agent, turn: 1, signal: { aborted: false } });
  assert.equal(steered.length, 2, 'the synthesis step must end the driven turn without a new steer');
  assert.equal(service.turnSession('fake-agent', 1).phase, 'done');
  assert.equal(service.turnSession('fake-agent', 1).finalOutput, reply);

  // An aborted turn is not advanced and a turn without a discussion is ignored.
  await stopping({ agent: { id: 'other' }, turn: 9, signal: { aborted: true } });
  await stopping({ agent: { id: 'other' }, turn: 9, signal: { aborted: false } });
  assert.equal(service.hasTurn('other', 9), false);
});

/* ------------------------------------------------------------------ */
/* real host runtime check (native contract)                            */
/* ------------------------------------------------------------------ */

/**
 * Runs against the real mounted host context. The service was published by the
 * plugin through ctx.provide, so this check must consume it instead of calling
 * apply() again.
 */
export async function runtimeCheck(ctx, assert) {
  const svc = resolveMountedService(ctx);
  assert.ok(svc, `service "${SERVICE_KEY}" must be published by the installed plugin`);
  assert.equal(typeof svc.start, 'function');
  assert.equal(typeof svc.nextSpeaker, 'function');
  assert.equal(typeof svc.advance, 'function');
  assert.equal(typeof svc.shouldStop, 'function');
  assert.equal(typeof svc.summarize, 'function');
  assert.equal(typeof svc.beginTurn, 'function');
  assert.equal(typeof svc.advanceTurn, 'function');
  assert.equal(typeof svc.finishTurn, 'function');

  // Configuration input -> roster output.
  const twoDoctors = svc.start({ doctorCount: 2, maxRounds: 4, consensusThreshold: 2, requireSupervisor: true });
  const threeDoctors = svc.start({ doctorCount: 3, maxRounds: 4 });
  assert.equal(twoDoctors.doctorIds.length, 2);
  assert.equal(threeDoctors.doctorIds.length, 3);
  assert.deepEqual(twoDoctors.doctorIds, ['doctor-1', 'doctor-2']);
  const roster = twoDoctors.roster.map((member) => member.id);
  assert.equal(roster.filter((id) => id === 'admin').length, 1);
  assert.equal(roster.filter((id) => id === 'supervisor').length, 1);

  // Deterministic rotation and out-of-order rejection.
  assert.equal(svc.nextSpeaker(twoDoctors), 'doctor-1');
  assert.throws(() => svc.advance(twoDoctors, { speakerId: 'doctor-2', reasoning: 'out of order' }), /speaker|doctor/i);
  let discussion = svc.advance(twoDoctors, { speakerId: 'doctor-1', reasoning: 'first pass' });
  assert.equal(discussion.round, 1);
  assert.equal(svc.nextSpeaker(discussion), 'doctor-2');
  assert.equal(svc.shouldStop(discussion).stop, false);

  // Doctor consensus threshold -> terminate.
  discussion = svc.advance(discussion, { speakerId: 'doctor-2', reasoning: 'second pass', revision: 'rev-2', claimsConsensus: true });
  assert.equal(discussion.consensusCount, 1);
  assert.equal(discussion.stopped, false);
  discussion = svc.advance(discussion, { speakerId: 'doctor-1', reasoning: 'third pass', revision: 'rev-3', claimsConsensus: true });
  assert.equal(discussion.consensusCount, 2);
  assert.equal(discussion.stopped, true);
  assert.equal(discussion.stopReason, 'doctor-consensus');
  assert.equal(svc.nextSpeaker(discussion), null);
  assert.throws(() => svc.advance(discussion, { speakerId: 'doctor-1', reasoning: 'after stop' }), /stop/i);
  const summary = svc.summarize(discussion);
  assert.equal(summary.positions.length, 2);
  assert.equal(summary.positions.find((p) => p.doctorId === 'doctor-1').revision, 'rev-3');
  assert.equal(summary.positions.find((p) => p.doctorId === 'doctor-2').revision, 'rev-2');

  // Round cap is an inclusive, configuration-driven bound.
  let capped = svc.start({ doctorCount: 1, maxRounds: 2, consensusThreshold: 1 });
  capped = svc.advance(capped, { speakerId: capped.doctorIds[0], reasoning: 'round one' });
  assert.equal(capped.stopped, false);
  capped = svc.advance(capped, { speakerId: capped.doctorIds[0], reasoning: 'round two' });
  assert.equal(capped.stopped, true);
  assert.equal(capped.stopReason, 'max-rounds');

  // Supervisor consensus and the disabled-supervisor boundary.
  let supervised = svc.start({ doctorCount: 2, maxRounds: 13, consensusThreshold: 2 });
  supervised = svc.declareConsensus(supervised);
  assert.equal(supervised.stopped, true);
  assert.equal(supervised.stopReason, 'supervisor-consensus');
  const noSupervisor = svc.start({ doctorCount: 1, maxRounds: 3, requireSupervisor: false });
  assert.equal(noSupervisor.roster.some((member) => member.id === 'supervisor'), false);
  assert.throws(() => svc.declareConsensus(noSupervisor), /supervisor/i);
  assert.throws(() => svc.start({ maxRounds: 0 }), /maxRounds/);

  // The registered prompt section reaches the real assembled system prompt and
  // states the active configuration.
  const assembled = await ctx.systemPrompt.assemble({});
  const sections = (assembled && assembled.sections) || [];
  const section = sections.find((entry) => entry && entry.name && entry.name.startsWith(SERVICE_KEY));
  assert.ok(section, `system prompt must expose a prefixed section for ${SERVICE_KEY}`);
  const activeConfig = svc.start().config;
  assert.equal(activeConfig.maxRounds, DEFAULT_MAX_ROUNDS);
  assert.equal(activeConfig.doctorCount, DEFAULT_DOCTOR_COUNT);
  assert.ok(String(section.text).includes(String(activeConfig.maxRounds)));
  assert.ok(String(section.text).includes(String(activeConfig.doctorCount)));
  assert.ok(String(section.text).includes('共识'));

  // The schedule the hooks execute: N doctors, then the supervisor synthesis,
  // then termination, driven by the real service instance.
  const agentId = `runtime-check-${randomUUID()}`;
  const turn = 1;
  const started = svc.beginTurn(agentId, turn);
  assert.equal(started.speakerId, 'doctor-1');
  assert.match(String(started.directive), /doctor-1/);
  assert.match(String(started.directive), new RegExp(String(activeConfig.maxRounds)));
  const directives = [started.directive];
  let outcome = null;
  for (let round = 1; round <= activeConfig.maxRounds; round += 1) {
    outcome = svc.advanceTurn(agentId, turn, `轮次 ${round} 会诊意见：考虑感染性疾病，建议完善血流感染相关检查。`);
    assert.equal(outcome.skipped, undefined, `driven round ${round} must advance the real discussion`);
    if (outcome.directive) directives.push(outcome.directive);
    if (outcome.phase === 'supervisor') break;
  }
  assert.equal(outcome.phase, 'supervisor');
  assert.equal(outcome.stopReason, 'max-rounds');
  assert.match(String(outcome.directive), /supervisor/);
  for (const doctorId of started.state.doctorIds) {
    assert.ok(directives.join('\n').includes(doctorId), `doctor ${doctorId} must be scheduled during the discussion`);
  }
  assert.equal(new Set(directives).size, directives.length, 'each scheduled step must inject a fresh directive');
  const finished = svc.finishTurn(agentId, turn, '最终诊断：感染性疾病；建议检查：血培养、影像学。');
  assert.equal(finished.phase, 'done');
  assert.equal(finished.finalOutput, '最终诊断：感染性疾病；建议检查：血培养、影像学。');
  const report = svc.turnReports().find((entry) => entry.agentId === agentId);
  assert.ok(report);
  assert.equal(report.phase, 'done');
  assert.equal(report.round, activeConfig.maxRounds);
  svc.dropTurn(agentId, turn);
  assert.equal(svc.hasTurn(agentId, turn), false);
}