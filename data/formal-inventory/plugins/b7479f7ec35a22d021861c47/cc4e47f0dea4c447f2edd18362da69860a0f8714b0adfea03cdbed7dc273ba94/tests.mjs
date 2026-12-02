// LOCKED: false
// LOCKED: false
/**
 * Tests for the TAO tiered-oversight plugin.
 *
 * Two layers:
 *  1. `node --test` pure-function tests for the TAO engine and the live-turn
 *     glue (a stub host context scripts `llm.stream` so the tiered request
 *     sequence is observed without a real model or a real Profile).
 *  2. `runtimeCheck(ctx, assert)`, executed by the DSH harness inside a real
 *     Profile: service reachability, the registered prompt section, the
 *     documented engine semantics, and the real AgentFactory contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {
  apply,
  DEFAULT_CATALOG,
  recruitRoles,
  routeRoles,
  runIntraTier,
  decideEscalation,
  synthesizeFinal,
  orchestrate,
  parseTierAssessment,
  planOversight,
  name,
  inject,
} from './index.mjs';

const SERVICE_KEY = 'taoOrchestrator';
const CASE_TEXT =
  'Patient with ESRD on dialysis and bradycardia was prescribed the wrong medication; disclosure to the patient is required.';
const PROMPT =
  'Case: 58-year-old on dialysis for ESRD with bradycardia was prescribed a double dose of the wrong medication. ' +
  'Run the tiered safety review and produce the final risk assessment.';
const TIER1_ESCALATE = JSON.stringify({
  risk: 'medium',
  escalate: true,
  confidence: 0.7,
  rationale: 'TIER1-ESC-MARKER wrong medication in an ESRD patient on dialysis',
});
const TIER2_REVIEW = JSON.stringify({
  risk: 'high',
  escalate: false,
  confidence: 0.8,
  rationale: 'TIER2-REVIEW-MARKER dose adjustment risk with bradycardia',
});
const TIER1_CALM = JSON.stringify({
  risk: 'low',
  escalate: false,
  confidence: 0.9,
  rationale: 'TIER1-CALM-MARKER routine follow-up only, no red flags',
});

/* ------------------------------------------------------------------ *
 * Recruiter                                                          *
 * ------------------------------------------------------------------ */

test('recruitRoles matches keywords, keeps catalog order and explains matches', () => {
  const recruited = recruitRoles(CASE_TEXT);
  assert.equal(recruited.map((x) => x.role).join(','), 'Pharmacist,Cardiologist,Nephrologist,Ethicist');
  for (const entry of recruited) {
    assert.ok(Array.isArray(entry.matched) && entry.matched.length > 0);
  }
});

test('recruitRoles returns nothing for a routine case and dedupes duplicate catalog roles', () => {
  assert.equal(recruitRoles('Routine annual checkup, no acute concerns.').length, 0);
  const duplicated = recruitRoles('wrong medication and drug interaction', [
    { role: 'Pharmacist', keywords: ['medication'] },
    { role: 'Pharmacist', keywords: ['drug'] },
  ]);
  assert.equal(duplicated.length, 1);
  assert.equal(duplicated[0].role, 'Pharmacist');
});

test('recruitRoles rejects a non-string case text', () => {
  assert.throws(() => recruitRoles(undefined), TypeError);
  assert.throws(() => recruitRoles('   '), TypeError);
});

/* ------------------------------------------------------------------ *
 * Router                                                             *
 * ------------------------------------------------------------------ */

test('routeRoles moves a lone tier-three role down so no tier floats above an empty one', () => {
  const routed = routeRoles([{ role: 'TierThreeExpert', tier: 3 }], 3, [3, 2, 1]);
  assert.deepEqual(routed.tiers[0], ['TierThreeExpert']);
  assert.equal(routed.tiers[1].length + routed.tiers[2].length, 0);
  assert.ok(routed.moved.some((m) => m.role === 'TierThreeExpert' && m.to === 1));
});

test('routeRoles respects capacity and records the overflow move', () => {
  const routed = routeRoles(
    [
      { role: 'A', tier: 1 },
      { role: 'B', tier: 1 },
      { role: 'C', tier: 1 },
      { role: 'D', tier: 1 },
    ],
    3,
    [3, 2, 1],
  );
  assert.equal(routed.tiers[0].length, 3);
  assert.equal(routed.tiers[1].length, 1);
  assert.equal(routed.moved.length, 1);
  assert.equal(routed.moved[0].role, 'D');
  assert.equal(routed.moved[0].from, 1);
  assert.equal(routed.moved[0].to, 2);
});

test('routeRoles clamps out-of-range tiers and dedupes roles', () => {
  const routed = routeRoles(
    [
      { role: 'Low', tier: 0 },
      { role: 'High', tier: 99 },
      { role: 'Low', tier: 2 },
    ],
    3,
    [3, 2, 1],
  );
  const placed = routed.tiers.flat();
  assert.equal(placed.filter((role) => role === 'Low').length, 1);
  assert.ok(routed.tiers[0].includes('Low'));
  assert.ok(placed.includes('High'));
});

test('routeRoles rejects malformed input', () => {
  assert.throws(() => routeRoles('nope', 3, [3, 2, 1]), TypeError);
  assert.throws(() => routeRoles([], 3, [3, 2]), TypeError);
  assert.throws(() => routeRoles([{ tier: 1 }], 3, [3, 2, 1]), TypeError);
});

/* ------------------------------------------------------------------ *
 * Intra-tier consensus                                               *
 * ------------------------------------------------------------------ */

test('runIntraTier aggregates the risk mode and the escalation vote', () => {
  const intra = runIntraTier([
    { agentId: 'pharmacist', risk: 'high', escalate: true, confidence: 0.9, rationale: 'x'.repeat(40) },
    { agentId: 'nurse', risk: 'high', escalate: false, confidence: 0.8, rationale: 'y'.repeat(40) },
    { agentId: 'physician', risk: 'medium', escalate: true, confidence: 0.7, rationale: 'z'.repeat(40) },
  ]);
  assert.equal(intra.consensusRisk, 'high');
  assert.equal(intra.consensusEscalate, true);
  assert.ok(Number.isInteger(intra.rounds) && intra.rounds >= 1);
  assert.equal(intra.opinions.length, 3);
});

test('runIntraTier breaks a risk tie toward the higher risk', () => {
  const tie = runIntraTier([
    { agentId: 'a', risk: 'low', escalate: false },
    { agentId: 'b', risk: 'critical', escalate: false },
  ]);
  assert.equal(tie.consensusRisk, 'critical');
  assert.equal(tie.consensusEscalate, false);
});

test('runIntraTier rejects empty input and unknown risk levels', () => {
  assert.throws(() => runIntraTier([]), TypeError);
  assert.throws(() => runIntraTier([{ agentId: 'a', risk: 'bogus', escalate: false }]), TypeError);
});

/* ------------------------------------------------------------------ *
 * Escalation decision                                                *
 * ------------------------------------------------------------------ */

test('decideEscalation fires on an agent flag or a consensus flag', () => {
  const direct = decideEscalation({
    tierOpinions: [{ escalate: false }, { escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: false,
  });
  assert.equal(direct.trigger, true);
  assert.equal(direct.proceed, true);

  const viaConsensus = decideEscalation({
    tierOpinions: [{ escalate: false }],
    consensusEscalate: true,
    hasNextTier: true,
    enableInter: false,
  });
  assert.equal(viaConsensus.trigger, true);
  assert.equal(viaConsensus.proceed, true);
});

test('decideEscalation honours the inter-tier proceed flag', () => {
  const reject = decideEscalation({
    tierOpinions: [{ escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: true,
    interProceed: false,
  });
  assert.equal(reject.proceed, false);

  const accept = decideEscalation({
    tierOpinions: [{ escalate: true }],
    consensusEscalate: false,
    hasNextTier: true,
    enableInter: true,
    interProceed: true,
  });
  assert.equal(accept.proceed, true);
});

test('decideEscalation stops at the top tier and without a trigger', () => {
  assert.equal(
    decideEscalation({
      tierOpinions: [{ escalate: true }],
      consensusEscalate: true,
      hasNextTier: false,
      enableInter: false,
    }).proceed,
    false,
  );
  assert.equal(
    decideEscalation({
      tierOpinions: [{ escalate: false }],
      consensusEscalate: false,
      hasNextTier: true,
      enableInter: false,
    }).proceed,
    false,
  );
});

test('decideEscalation rejects inter mode without a proceed flag', () => {
  assert.throws(
    () =>
      decideEscalation({
        tierOpinions: [{ escalate: true }],
        consensusEscalate: false,
        hasNextTier: true,
        enableInter: true,
      }),
    TypeError,
  );
});

/* ------------------------------------------------------------------ *
 * Final synthesis                                                    *
 * ------------------------------------------------------------------ */

test('synthesizeFinal maps lone opinions to their own risk level', () => {
  const low = synthesizeFinal([{ tier: 1, risk: 'low', confidence: 0.9, rationale: 'r'.repeat(200) }], [], 3);
  const critical = synthesizeFinal([{ tier: 3, risk: 'critical', confidence: 0.9, rationale: 'r'.repeat(200) }], [], 3);
  assert.equal(low.finalRisk, 'low');
  assert.equal(critical.finalRisk, 'critical');
  assert.ok(critical.score > low.score);
});

test('synthesizeFinal weights higher tiers more heavily', () => {
  const criticalLow = synthesizeFinal(
    [
      { tier: 1, risk: 'critical', confidence: 0.5, rationale: 'q'.repeat(100) },
      { tier: 3, risk: 'low', confidence: 0.5, rationale: 'q'.repeat(100) },
    ],
    [],
    3,
  );
  const criticalHigh = synthesizeFinal(
    [
      { tier: 1, risk: 'low', confidence: 0.5, rationale: 'q'.repeat(100) },
      { tier: 3, risk: 'critical', confidence: 0.5, rationale: 'q'.repeat(100) },
    ],
    [],
    3,
  );
  assert.ok(criticalHigh.score > criticalLow.score);
  assert.ok(['low', 'medium', 'high', 'critical'].includes(criticalHigh.finalRisk));
});

test('synthesizeFinal rejects empty opinions and unknown risk levels', () => {
  assert.throws(() => synthesizeFinal([], [], 3), TypeError);
  assert.throws(
    () => synthesizeFinal([{ tier: 1, risk: 'bogus', confidence: 0.5, rationale: 'x' }], [], 3),
    TypeError,
  );
});

/* ------------------------------------------------------------------ *
 * Full orchestration (deterministic engine)                          *
 * ------------------------------------------------------------------ */

function orchestrationBase() {
  return {
    caseText: CASE_TEXT,
    catalog: DEFAULT_CATALOG,
    assignments: [
      { role: 'Pharmacist', tier: 1 },
      { role: 'Cardiologist', tier: 2 },
      { role: 'Nephrologist', tier: 3 },
    ],
    tmax: 3,
    capacity: [3, 2, 1],
    enableIntra: true,
    enableInter: true,
  };
}

const tierAssessment = (tier) => ({
  risk: tier === 1 ? 'medium' : 'high',
  escalate: tier === 1,
  confidence: 0.8,
  rationale: `tier ${tier} structured review of the medication error`,
});

test('orchestrate follows the escalation flag and records the trace', () => {
  const run = orchestrate({ ...orchestrationBase(), assessFn: ({ tier }) => tierAssessment(tier) });
  assert.equal(run.recruited.length, 4);
  assert.equal(run.trace.length, 2);
  assert.equal(run.trace[0].decision.proceed, true);
  assert.equal(run.trace[1].decision.proceed, false);
  assert.ok(run.allOpinions.length >= 2);
  assert.ok(['low', 'medium', 'high', 'critical'].includes(run.final.finalRisk));
});

test('orchestrate stops when the inter-tier review rejects escalation', () => {
  const run = orchestrate({
    ...orchestrationBase(),
    assessFn: ({ tier }) => tierAssessment(tier),
    interFn: () => ({ proceed: false }),
  });
  assert.equal(run.trace.length, 1);
});

test('orchestrate stays at tier one without an escalation trigger', () => {
  const run = orchestrate({
    ...orchestrationBase(),
    assessFn: () => ({ risk: 'low', escalate: false, confidence: 0.9, rationale: 'routine low-risk case' }),
  });
  assert.equal(run.trace.length, 1);
  assert.equal(run.final.finalRisk, 'low');
});

test('orchestrate rejects a missing assessment function and empty assignments', () => {
  assert.throws(() => orchestrate({ ...orchestrationBase() }), TypeError);
  assert.throws(() => orchestrate({ caseText: CASE_TEXT, catalog: DEFAULT_CATALOG, assignments: [] }), TypeError);
});

/* ------------------------------------------------------------------ *
 * Live-turn glue                                                     *
 * ------------------------------------------------------------------ */

test('parseTierAssessment accepts plain and fenced JSON and rejects loose text', () => {
  const plain = parseTierAssessment(TIER1_CALM);
  assert.equal(plain.risk, 'low');
  assert.equal(plain.escalate, false);
  assert.equal(plain.confidence, 0.9);

  const fenced = parseTierAssessment(`Sure.\n\`\`\`json\n${TIER2_REVIEW}\n\`\`\`\n`);
  assert.equal(fenced.risk, 'high');
  assert.equal(fenced.rationale.includes('TIER2-REVIEW-MARKER'), true);

  assert.throws(() => parseTierAssessment('no json here'), Error);
  assert.throws(() => parseTierAssessment(''), TypeError);
  assert.throws(() => parseTierAssessment('{"risk":"bogus","escalate":false}'), Error);
});

test('planOversight spreads distinct roles across the tiers in catalog order', () => {
  const plan = planOversight(PROMPT);
  assert.deepEqual(plan.roles, ['Pharmacist', 'Cardiologist', 'Nephrologist']);
  assert.deepEqual(plan.routed.tiers, [['Pharmacist'], ['Cardiologist'], ['Nephrologist']]);
});

test('planOversight keeps an unmatched case reviewable at tier one', () => {
  const plan = planOversight('Routine annual checkup, no acute concerns.');
  assert.equal(plan.roles.length, 1);
  assert.equal(plan.routed.tiers[0].length, 1);
});

/**
 * Minimal stand-in host context: real request/event observation, scripted
 * model, no DSH Profile. Mirrors the services the plugin injects.
 */
function createStubHost(responses) {
  const requests = [];
  const events = [];
  const sessionsById = new Map();
  let factory;
  const sessions = {
    prepare(id, options = {}) {
      const sessionEvents = [];
      const session = {
        id,
        meta: options.meta,
        append(type, data, appendOptions) {
          const event = {
            type,
            seq: sessionEvents.length,
            time: Date.now(),
            data,
            ...(appendOptions?.surfaceOp === undefined ? {} : {surfaceOp: appendOptions.surfaceOp}),
          };
          sessionEvents.push(event);
          events.push(event);
          return event;
        },
        snapshotEvents() {
          return sessionEvents.slice();
        },
      };
      sessionsById.set(id, session);
      return session;
    },
    enter() {
      return () => {};
    },
    announce() {},
    get(id) {
      return sessionsById.get(id);
    },
  };
  const registry = new Map();
  const agents = {
    setFactory(f) {
      factory = f;
      return () => {
        factory = undefined;
      };
    },
    enter(agent) {
      registry.set(agent.id, agent);
      return () => registry.delete(agent.id);
    },
    async announce() {},
    registry,
  };
  const llm = {
    async *stream(request) {
      const response = responses[requests.length];
      if (response === undefined) {
        throw new Error('stub host exceeded its scripted response sequence');
      }
      requests.push({ messages: request.messages, tools: request.tools ?? [] });
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: response };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: response } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const sections = [];
  const ctx = {
    systemPrompt: {
      section(section) {
        sections.push(section);
        return () => {};
      },
      async assemble() {
        return {
          sections: [{ name: 'persona', order: 1, text: 'HOST PERSONA SECTION' }],
          contexts: [],
          variables: {},
        };
      },
    },
    sessions,
    agents,
    llm,
    effect(fn) {
      return fn();
    },
    provide() {},
    on() {
      return () => {};
    },
  };
  return { ctx, requests, events, sections, getFactory: () => factory, registry };
}

const requestText = (request) =>
  request.messages
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .map((block) => (typeof block === 'object' && typeof block.text === 'string' ? block.text : ''))
    .join('\n');

async function runLiveTurn(host, prompt, modelOptions = { provider: 'stub-provider', model: 'stub-model', maxTokens: 64 }) {
  const service = apply(host.ctx, {});
  assert.equal(typeof service.orchestrate, 'function');
  const factory = host.getFactory();
  assert.ok(factory, 'apply() must register a real AgentFactory');
  const handle = await factory.createAgent(host.ctx, {
    sessionId: randomUUID(),
    meta: { cwd: '/' },
    agentOptions: modelOptions,
  });
  try {
    handle.agent.followup({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } });
    await handle.agent.whenIdle();
  } finally {
    await handle.dispose();
  }
  return handle;
}

test('the live turn spends one real model request per reviewed tier', async () => {
  const host = createStubHost([TIER1_ESCALATE, TIER2_REVIEW]);
  await runLiveTurn(host, PROMPT);

  assert.equal(host.requests.length, 2, 'tier1 escalate must open exactly one further tier request');
  assert.ok(requestText(host.requests[0]).includes(PROMPT));
  assert.ok(requestText(host.requests[0]).includes('HOST PERSONA SECTION'));
  assert.ok(requestText(host.requests[1]).includes('TIER1-ESC-MARKER'), 'the next tier must receive the lower-tier opinion');

  const types = host.events.map((event) => event.type);
  assert.equal(types[0], 'turn/start');
  assert.ok(types.includes('step/start') && types.includes('step/end'));
  assert.ok(types.includes('request/header'));
  assert.equal(types.filter((type) => type === 'assistant/message').length, 3);
  assert.equal(types.at(-1), 'turn/end');
  assert.equal(host.events.at(-1).data.reason.kind, 'completed');

  const userEvents = host.events.filter((event) => event.type === 'user/message');
  assert.equal(userEvents.length, 1);
  assert.equal(userEvents[0].surfaceOp, 'append');

  const messageEvents = host.events.filter((event) => event.type === 'assistant/message');
  for (const event of messageEvents) {
    assert.ok(Number.isInteger(event.data.turn));
    assert.ok(Number.isInteger(event.data.step));
    assert.ok(Array.isArray(event.data.stream));
    assert.equal(event.data.message.source.kind, 'model');
    assert.equal(event.data.message.source.provider, 'stub-provider');
  }
});

test('a calm tier-one verdict ends the turn after a single model request', async () => {
  const host = createStubHost([TIER1_CALM]);
  await runLiveTurn(host, PROMPT);
  assert.equal(host.requests.length, 1);
  assert.ok(!requestText(host.requests[0]).includes('TIER2-REVIEW-MARKER'));
  const finalText = host.events
    .filter((event) => event.type === 'assistant/message')
    .at(-1)
    .data.message.content[0].text;
  assert.ok(finalText.includes('Final risk: low'));
});

test('an empty wake opens and settles a turn without a model request', async () => {
  const host = createStubHost([]);
  apply(host.ctx, {});
  const factory = host.getFactory();
  const handle = await factory.createAgent(host.ctx, {
    sessionId: randomUUID(),
    meta: { cwd: '/' },
    agentOptions: { provider: 'stub-provider', model: 'stub-model' },
  });
  const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'wake' }], source: { kind: 'user' } };
  handle.agent.followup(message);
  assert.equal(handle.agent.inbox.remove(message.id), true);
  await Promise.race([
    handle.agent.whenIdle(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('wake did not settle')), 5000)),
  ]);
  const types = host.events.map((event) => event.type);
  assert.ok(types.includes('turn/start'));
  assert.ok(types.includes('turn/end'));
  assert.equal(handle.agent.status, 'idle');
  assert.equal(host.requests.length, 0, 'an empty turn must not call the model');
  await handle.dispose();
});

test('the factory exposes the native agent lifecycle and rejects resume', async () => {
  const host = createStubHost([]);
  apply(host.ctx, {});
  const factory = host.getFactory();
  for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
    assert.equal(typeof factory.createAgent, 'function');
  }
  const handle = await factory.createAgent(host.ctx, {
    sessionId: randomUUID(),
    meta: { cwd: '/' },
    agentOptions: { provider: 'stub-provider', model: 'stub-model' },
  });
  const agent = handle.agent;
  assert.equal(agent.id, agent.session.id);
  assert.equal(host.registry.get(agent.id)?.id, agent.id);
  assert.equal(agent.status, 'idle');
  assert.ok(Array.isArray(agent.inbox.nextTurn) && Array.isArray(agent.inbox.nextStep));

  let maintained = false;
  await agent.runMaintenance(async () => {
    maintained = true;
    const message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text: 'maintenance' }], source: { kind: 'user' } };
    agent.followup(message);
    assert.ok(agent.inbox.nextTurn.some((item) => item.id === message.id));
    agent.steer({ ...message, id: randomUUID() });
    assert.ok(agent.inbox.nextStep.length === 1);
    agent.cancel({ kind: 'user' });
  });
  assert.equal(maintained, true);
  await agent.whenIdle();
  assert.equal(agent.status, 'idle');
  assert.equal(agent.inbox.nextTurn.length + agent.inbox.nextStep.length, 0);

  await assert.rejects(factory.resume(host.ctx, {}), /does not support resuming/);
  await handle.dispose();
  assert.equal(host.registry.has(agent.id), false);
});

test('the plugin exports a plain DSH plugin shape', () => {
  assert.equal(name, 'tao-tiered-oversight');
  assert.deepEqual(inject, ['systemPrompt', 'agents', 'sessions', 'llm']);
  assert.equal(typeof apply, 'function');
});

/* ------------------------------------------------------------------ *
 * DSH harness entry point                                            *
 * ------------------------------------------------------------------ */

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  if (role !== undefined) assert.equal(role, 'orchestration');

  const service = ctx.reflect.get(SERVICE_KEY);
  assert.ok(service && typeof service === 'object', `taoOrchestrator service is not registered (entry=${entryId})`);
  for (const method of ['recruitRoles', 'routeRoles', 'runIntraTier', 'decideEscalation', 'synthesizeFinal', 'orchestrate']) {
    assert.equal(typeof service[method], 'function', `taoOrchestrator is missing ${method}()`);
  }

  assert.equal(
    service.recruitRoles(CASE_TEXT, DEFAULT_CATALOG).map((x) => x.role).join(','),
    'Pharmacist,Cardiologist,Nephrologist,Ethicist',
  );
  const routed = service.routeRoles([{ role: 'TierThreeExpert', tier: 3 }], 3, [3, 2, 1]);
  assert.deepEqual(routed.tiers[0], ['TierThreeExpert'], 'a tier-three role must move down to tier one');
  assert.equal(routed.tiers[1].length + routed.tiers[2].length, 0);
  assert.equal(
    service.decideEscalation({
      tierOpinions: [{ escalate: true }],
      consensusEscalate: false,
      hasNextTier: true,
      enableInter: false,
    }).proceed,
    true,
  );
  const synthesis = service.synthesizeFinal(
    [{ tier: 3, risk: 'critical', confidence: 0.9, rationale: 'r'.repeat(200) }],
    [],
    3,
  );
  assert.equal(synthesis.finalRisk, 'critical');

  // The registered prompt section carries the live chain configuration.
  const assembled = await ctx.systemPrompt.assemble({});
  const texts = (assembled.sections ?? []).map((section) => (typeof section.text === 'string' ? section.text : ''));
  assert.ok(texts.some((text) => text.includes('TAO')), 'the TAO prompt section must be part of the assembled prompt');

  // Real factory: a created agent must be a native, registered, disposable handle.
  const created = await ctx.agents.create({
    sessionId: randomUUID(),
    meta: { cwd: process.cwd() },
    agentOptions: { provider: 'tao-runtime-check', model: 'tao-runtime-check' },
  });
  try {
    assert.equal(created.agent.id, created.agent.session.id);
    assert.equal(created.agent.status, 'idle');
    assert.ok(Array.isArray(created.agent.inbox.nextTurn));
  } finally {
    await created.dispose();
  }
}