// Independent acceptance check for the AUTO SCIENTISTS heartbeat orchestration entry.
//
// This file is authored by an independent reviewer. It imports nothing from the
// candidate plugin and reaches behaviour only through real DSH host services
// (ctx.agents / ctx.sessions / ctx.tools / ctx.reflect) and the entry's published
// scheduler service, which is the same object the heartbeat Agent turns drive.
//
// Control flow under test (AutoScientists, arXiv:2605.28655v2):
//   Alg. 1 heartbeat dispatch: the shared state selects discussion / no-team /
//     resume-result / normal and a stop decision must really terminate the wake.
//   Alg. 2 discussion + self-organised roster: votes, majority DISCUSS-DONE,
//     alphabetically-last participating analyst consolidates the roster.
//   Alg. 3 experiment cycle: optimistic claim with a version token, stale write
//     rejected and retried, no double claim, result recorded, claim released,
//     re-claim after release works.
//   Alg. 4 analyst cycle: ambition quota, dead-end exclusion, axis diversity.
//   Eq. 1 noise-aware promotion gate: conservative reject before calibration,
//     promote when delta > 2*sigma, confirm when 0 < delta <= 2*sigma, reject
//     when delta <= 0, sigma pooled from duplicate-seed pairs after n>=3 and
//     locked after 5 pairs.
//
// The plugin replaces the native agent loop, so runtimeCheck verifies the full
// SDK AgentFactory contract (real session, registry publication, cancel /
// whenIdle / runMaintenance / send / followup / steer / inject) and that a real
// wake is rendered from the shared state. Nothing here is a fake ctx.

const MARKER = 'INDEP-SEM-57';
const CLAIM_ATTEMPTS_EXPECTED = 2;

function uid() {
  return globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 10);
}

function timeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`[timeout] ${label} exceeded ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function blocksText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages.map((message) => blocksText(message?.content)).join('\n---\n');
}

function eventsOf(agent) {
  try {
    const events = agent?.session?.snapshotEvents?.();
    return Array.isArray(events) ? events : [];
  } catch {
    return [];
  }
}

function typesOf(events) {
  return events.map((event) => String(event?.type ?? ''));
}

function assistantTextOf(events) {
  return events
    .filter((event) => event?.type === 'assistant/message')
    .map((event) => blocksText(event?.data?.message?.content))
    .join('\n');
}

function isOrchestrationRole(role) {
  if (typeof role === 'string') return role === 'orchestration';
  if (!role || typeof role !== 'object') return false;
  const kind = role.role ?? role.kind;
  const replaces = Array.isArray(role.replaces) ? role.replaces : [];
  return kind === 'orchestration' || replaces.includes('@deepseek-ai/dsh-agent-loop');
}

// The scheduler keeps the paper's state machine in a closure; it must publish
// that state and its dispatch/protocol entry points on the host context,
// otherwise no host can initialize, inspect or drive the algorithm and no model
// reply can be written back into it.
function schedulerOf(ctx, assert, label) {
  const reflect = ctx?.reflect;
  let found = null;
  for (const name of ['autoscientists', 'autoscientists-heartbeat']) {
    try {
      found = typeof reflect?.get === 'function' ? reflect.get(name) : null;
    } catch {
      found = null;
    }
    if (found !== null && typeof found === 'object') break;
  }
  assert.ok(
    found !== null && typeof found === 'object',
    `${label} the heartbeat scheduler must be host-reachable so its shared state and protocol entry can be driven (ctx.reflect.get('autoscientists'))`,
  );
  for (const method of ['describe', 'branchOf', 'plan', 'commit']) {
    assert.equal(typeof found[method], 'function', `${label} the published scheduler must expose ${method}()`);
  }
  assert.ok(
    found.sharedState !== null && typeof found.sharedState === 'object',
    `${label} the published scheduler must expose the shared orchestration state object`,
  );
  return found;
}

function queueOf(service, agentId) {
  const queue = service.sharedState.queues.get(agentId);
  return queue === undefined ? null : queue;
}

function claimsOf(service, agentId) {
  const queue = queueOf(service, agentId);
  return queue === null ? [] : [...queue.claims.entries()];
}

function forumOf(service, kind) {
  return service.describe().forum.filter((post) => post.kind === kind);
}

async function wakeAndCollect(agent, text, label) {
  await timeout(agent.followup(text), 120000, `${label} followup`);
  await timeout(agent.whenIdle(), 120000, `${label} whenIdle`);
  return eventsOf(agent);
}

function dispatchSnapshot(service) {
  return JSON.stringify(service.sharedState.lastDispatch ?? null);
}

// A wake with no executable work must really terminate: the turn opens, the
// input is delivered, the turn settles completed, and no model step is opened.
// The deterministic adapter binds a model route to the task agent only, so an
// extra agent's wake exits before the dispatch is computed; the stop decision
// itself is therefore read from the same published plan() the turn calls, and
// the wake must not fabricate a dispatch record of its own.
function assertStoppedWithoutRequest(assert, agent, service, events, label, reasonPattern, beforeDispatch) {
  const types = typesOf(events);
  assert.ok(types.includes('turn/start'), `[S] ${label} a real heartbeat wake must open a session turn`);
  assert.ok(
    events.some((event) => event.type === 'user/message' && blocksText(event.data?.content).includes(MARKER)),
    `[S] ${label} the wake input must appear as a real user message`,
  );
  assert.ok(types.includes('turn/end'), `[S] ${label} the terminated wake must end its turn`);
  const end = [...events].reverse().find((event) => event.type === 'turn/end');
  assert.equal(end?.data?.reason?.kind, 'completed', `[S] ${label} a stopped wake must settle the turn as completed`);
  assert.ok(
    !types.includes('step/start'),
    `[S] ${label} a stopped wake must not open a model step (Alg. 1/3): without executable work the wake must terminate before requesting the model`,
  );
  assert.ok(
    !types.includes('assistant/message'),
    `[S] ${label} a terminated wake must not fabricate an assistant message`,
  );
  assert.equal(
    dispatchSnapshot(service),
    beforeDispatch,
    `[S] ${label} a terminated wake must not fabricate a dispatch record it did not compute`,
  );
  const planned = service.plan(agent.session.id);
  assert.equal(planned.action, 'stop', `[S] ${label} the shared state must decide stop for this wake`);
  assert.match(String(planned.reason), reasonPattern, `[S] ${label} the stop reason must explain the missing work (${planned.reason})`);
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '[R1] entryId must be a non-empty string');
  assert.ok(
    isOrchestrationRole(role),
    '[R1] the entry must declare the orchestration role that replaces @deepseek-ai/dsh-agent-loop',
  );
  assert.ok(ctx && typeof ctx === 'object', '[R1] a real DSH context is required');

  const agents = ctx.agents;
  const sessions = ctx.sessions;
  assert.ok(agents && typeof agents.create === 'function', '[R2] ctx.agents.create must exist');
  assert.ok(typeof agents.get === 'function', '[R2] ctx.agents.get must exist');
  assert.ok(sessions && typeof sessions.create === 'function', '[R2] ctx.sessions.create must exist');

  const service = schedulerOf(ctx, assert, '[R2]');
  const suffix = uid();
  const roster = {
    analystA: `check-analyst-a-${suffix}`,
    analystB: `check-analyst-b-${suffix}`,
    experiment: `check-experiment-${suffix}`,
    idle: `check-idle-${suffix}`,
  };
  const created = [];
  const meta = (agentId, requestedRole) => ({ cwd: process.cwd(), agentId, role: requestedRole });

  try {
    for (const [key, spec] of Object.entries({
      analystA: ['analyst', roster.analystA],
      analystB: ['analyst', roster.analystB],
      experiment: ['experiment', roster.experiment],
      idle: ['experiment', roster.idle],
    })) {
      const [requestedRole, agentId] = spec;
      const handle = await agents.create({ sessionId: agentId, meta: meta(agentId, requestedRole) });
      assert.ok(handle?.agent, `[R3] ctx.agents.create(${requestedRole}) must resolve to {agent, dispose}`);
      assert.equal(typeof handle.dispose, 'function', `[R3] a created ${requestedRole} agent must expose dispose()`);
      const agent = handle.agent;
      assert.ok(agent.session && typeof agent.session.id === 'string', `[R3] ${requestedRole} must own a real DSH session`);
      assert.equal(agent.session?.id, agentId, `[R3] the agent session id must equal the requested sessionId`);
      assert.ok(
        typeof agent.session?.header?.cwd === 'string' && agent.session.header.cwd.length > 0,
        `[R3] the agent session header must materialise a cwd`,
      );
      assert.ok(Array.isArray(agent.inbox), `[R3] the agent must expose the real inbox array`);
      for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
        assert.equal(typeof agent[method], 'function', `[R3] the replacement Agent must implement ${method}()`);
      }
      assert.equal(agents.get(agentId), agent, `[R3] ctx.agents.get(${agentId}) must return the published agent`);
      created.push({ key, agentId, handle, agent });
    }

    let duplicateError = null;
    try {
      await agents.create({ sessionId: roster.analystA, meta: meta(roster.analystA, 'analyst') });
    } catch (error) {
      duplicateError = error;
    }
    assert.ok(duplicateError !== null, '[R4] re-creating a live sessionId must be rejected');
    assert.match(String(duplicateError?.message ?? ''), /already/i, '[R4] duplicate registration must report an "already" conflict');

    // Cold start: the roster is empty, so Alg. 2 discussion must be the branch,
    // the noise floor is the conservative sentinel and the queues are empty.
    const cold = service.describe();
    assert.equal(cold.roster.length, 0, '[R5] a fresh scheduler must start from the paper cold start with no roster');
    assert.equal(cold.forum.length, 0, '[R5] a fresh scheduler must start with an empty forum');
    assert.equal(cold.champion, null, '[R5] no champion may exist before the first promoted experiment');
    assert.equal(cold.noise.sigma, null, '[R5] sigma must be uncalibrated before any duplicate-seed pair');
    assert.equal(cold.noise.effectiveSigma, 1e9, '[R5] the conservative noise sentinel must be in force before calibration');
    for (const agentId of [roster.analystA, roster.experiment]) {
      assert.equal(
        service.branchOf(agentId),
        'discussion',
        `[R5] with an empty roster ${agentId} must be dispatched to the discussion branch (Alg. 1/2)`,
      );
    }
    assert.equal(service.plan(roster.analystA).action, 'wake', '[R5] a cold-start discussion wake must be allowed to run');
    assert.ok(cold.queues.every((queue) => queue.version === 0 && queue.pending === 0), '[R5] a fresh queue must be empty at version 0');

    // Alg. 2: trigger, votes, majority DISCUSS-DONE, consolidator writes roster.
    let commit = service.commit(roster.analystA, '[DISCUSS-START] reason=coverage-audit');
    assert.equal(commit.rejected.length, 0, '[R6] an analyst [DISCUSS-START] must be committed, not rejected');
    assert.ok(service.describe().discussion !== null, '[R6] the trigger must become the active discussion thread');
    assert.equal(service.branchOf(roster.experiment), 'discussion', '[R6] an active discussion must outrank every other branch');
    commit = service.commit(roster.analystA, '[DISCUSS-MORE]');
    assert.equal(commit.rejected.length, 0, '[R6] an analyst vote must be committed');
    assert.equal(service.describe().discussion.tally.more, 1, '[R6] the vote tally must count DISCUSS-MORE');
    assert.equal(service.describe().discussion.tally.majorityDone, false, '[R6] a single DISCUSS-MORE must not reach majority');
    commit = service.commit(roster.analystB, '[DISCUSS-DONE]');
    assert.equal(commit.rejected.length, 0, '[R6] the second analyst vote must be committed');
    assert.equal(service.describe().discussion.tally.done, 1, '[R6] the tally must count DISCUSS-DONE');
    assert.equal(
      service.describe().discussion.tally.majorityDone,
      false,
      '[R6] one DISCUSS-MORE against one DISCUSS-DONE must not reach the majority the paper requires',
    );
    commit = service.commit(roster.analystA, '[DISCUSS-DONE]');
    assert.equal(commit.rejected.length, 0, '[R6] an analyst must be able to switch its vote to DISCUSS-DONE');
    assert.equal(service.describe().discussion.tally.done, 2, '[R6] the switched vote must be recounted as DISCUSS-DONE');
    assert.equal(service.describe().discussion.tally.more, 0, '[R6] the superseded DISCUSS-MORE must no longer be counted');
    assert.equal(service.describe().discussion.tally.majorityDone, true, '[R6] a majority of DISCUSS-DONE must enable consolidation');
    const rosterLine = `[ROSTER] team=team-alpha direction=alpha-direction members=${roster.analystA},${roster.analystB},${roster.experiment}`;
    commit = service.commit(roster.analystB, rosterLine);
    assert.equal(commit.rejected.length, 0, '[R6] the alphabetically last participating analyst must be allowed to consolidate the roster');
    assert.equal(service.describe().roster.length, 1, '[R6] the roster must contain the consolidated team');
    assert.deepEqual(
      service.describe().roster[0].members,
      [roster.analystA, roster.analystB, roster.experiment],
      '[R6] the roster must retain the members proposed in the discussion',
    );
    assert.equal(service.describe().roster[0].direction, 'alpha-direction', '[R6] the roster must retain the agreed direction');
    assert.equal(service.describe().discussion, null, '[R6] writing the roster must resolve the discussion trigger');
    assert.equal(service.branchOf(roster.analystA), 'normal', '[R6] a rostered analyst must move to the normal branch');
    assert.equal(service.branchOf(roster.experiment), 'normal', '[R6] a rostered experiment agent must move to the normal branch');
    assert.equal(service.branchOf(roster.idle), 'no-team', '[R6] an unrostered agent must be dispatched to the no-team branch');
    let rejectedRoster = service.commit(roster.analystA, `[ROSTER] team=team-beta direction=beta members=${roster.analystA}`);
    assert.ok(rejectedRoster.rejected.length > 0, '[R6] a ROSTER without an active discussion thread must be rejected');

    // Alg. 1/3: no work means the wake must really stop before the model call.
    const emptyPlan = service.plan(roster.experiment);
    assert.equal(emptyPlan.action, 'stop', '[R7] an experiment wake with an empty queue must stop (Alg. 3)');
    assert.match(String(emptyPlan.reason), /no claimable/, '[R7] the empty-queue stop must name the missing claimable work');
    const noTeamPlan = service.plan(roster.idle);
    assert.equal(noTeamPlan.action, 'stop', '[R7] an unassigned agent wake must stop instead of running work');
    assert.match(String(noTeamPlan.reason), /unassigned/, '[R7] the no-team stop must explain the missing roster assignment');

    // Alg. 4: analysts propose, experiment agents receive queued work.
    commit = service.commit(roster.analystA, '[PROPOSAL] axis=axis-alpha note=first-direction');
    assert.equal(commit.rejected.length, 0, '[R8] an analyst proposal on a rostered team must be queued');
    assert.equal(service.describe().queues.find((queue) => queue.agentId === roster.experiment).pending, 1, '[R8] the proposal must land in the experiment queue');
    assert.ok(forumOf(service, 'PROPOSAL').length >= 1, '[R8] the proposal must be posted to the shared forum');

    // Alg. 3: optimistic claim, no double claim while a result is pending.
    const claim1 = service.plan(roster.experiment);
    assert.equal(claim1.action, 'run-experiment', '[R9] an experiment wake with queued work must claim it');
    assert.ok(typeof claim1.claimed === 'string' && claim1.claimed.length > 0, '[R9] the claim must name the claimed item');
    assert.equal(claimsOf(service, roster.experiment).length, 1, '[R9] exactly one claim must be held after the claim');
    assert.equal(claimsOf(service, roster.experiment)[0][1], roster.experiment, '[R9] the claim must be held by the experiment agent');
    assert.equal(service.branchOf(roster.experiment), 'resume-result', '[R9] a pending claim must route the agent to the resume-result branch');
    const secondPlan = service.plan(roster.experiment);
    assert.equal(secondPlan.action, 'wake', '[R9] a wake with a pending result must not claim a second item');
    assert.equal(claimsOf(service, roster.experiment).length, 1, '[R9] the queue must never double-claim the same work');

    // Eq. 1 conservative default: with sigma uncalibrated nothing is promoted.
    let result = service.commit(roster.experiment, '[RESULT] metric=5 delta=0.5 seed=1 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R10] a well-formed [RESULT] must be committed');
    let log = service.describe().experimentLog;
    assert.equal(log[log.length - 1].promoted, false, '[R10] an uncalibrated noise floor must reject promotion (conservative default)');
    assert.equal(service.describe().champion, null, '[R10] a conservatively rejected result must not crown a champion');
    assert.ok(forumOf(service, 'RESULT').some((post) => /gate=reject/.test(post.body)), '[R10] the forum must record the rejected gate decision');
    assert.equal(claimsOf(service, roster.experiment).length, 0, '[R10] recording the result must release the claim');
    assert.equal(service.branchOf(roster.experiment), 'normal', '[R10] after the result the agent must return to the normal branch');

    // Optimistic locking: a concurrent version bump between read and write must
    // reject the stale claim and the bounded retry must succeed at the current
    // version, leaving exactly one claim.
    const queue = queueOf(service, roster.experiment);
    assert.ok(queue !== null, '[R11] the experiment agent must own a queue object');
    const claimedBefore = forumOf(service, 'CLAIM').length;
    const versionBefore = queue.version;
    let mirror = queue.version;
    let reads = 0;
    Object.defineProperty(queue, 'version', {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;
        return reads === 2 ? mirror - 1 : mirror;
      },
      set(value) {
        mirror = value;
      },
    });
    let stalePlan;
    try {
      stalePlan = service.plan(roster.experiment);
    } finally {
      delete queue.version;
      queue.version = mirror;
    }
    assert.equal(stalePlan.action, 'run-experiment', '[R11] a stale-version claim must be retried and then succeed');
    assert.equal(stalePlan.attempts, CLAIM_ATTEMPTS_EXPECTED, '[R11] the claim must show the stale rejection and the successful retry');
    assert.ok(stalePlan.version > versionBefore, '[R11] the successful retry must claim at the advanced queue version');
    assert.equal(claimsOf(service, roster.experiment).length, 1, '[R11] the stale retry must leave exactly one claim');
    assert.equal(
      forumOf(service, 'CLAIM').length,
      claimedBefore + 1,
      '[R11] the rejected stale write must not post a second CLAIM',
    );
    result = service.commit(roster.experiment, '[RESULT] metric=6 delta=0.6 seed=2 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R11] the retried claim must be able to record a result');
    assert.equal(claimsOf(service, roster.experiment).length, 0, '[R11] the retried claim must be released with the result');

    // Release + retry: after the holder releases, the next wake may claim again
    // with a fresh version token (no stale token, no duplicate holder).
    const retryPlan = service.plan(roster.experiment);
    assert.equal(retryPlan.action, 'run-experiment', '[R12] after release the queued work must be claimable again');
    assert.ok(retryPlan.version > stalePlan.version, '[R12] the retry after release must use a newer queue version');
    assert.equal(claimsOf(service, roster.experiment).length, 1, '[R12] the retry after release must hold exactly one claim');
    result = service.commit(roster.experiment, '[RESULT] metric=7 delta=0.7 seed=3 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R12] the retried claim must record its result');
    assert.equal(claimsOf(service, roster.experiment).length, 0, '[R12] the retried claim must be released again');

    // Eq. 1: sigma from pooled within-pair variance after 3 pairs, locked at 5.
    for (const [l1, l2] of [[1.0, 1.05], [1.0, 1.05], [1.0, 1.05]]) {
      const noise = service.commit(roster.experiment, `[NOISE] l1=${l1} l2=${l2}`);
      assert.equal(noise.rejected.length, 0, '[R13] duplicate-seed pairs must be recorded');
    }
    const expectedSigma = Math.sqrt(3 * 0.05 ** 2 / 6);
    let noise = service.describe().noise;
    assert.ok(Math.abs(noise.sigma - expectedSigma) < 1e-9, '[R13] sigma must be the pooled within-pair standard deviation (Eq. 1)');
    assert.equal(noise.locked, false, '[R13] sigma must stay unlocked before the fifth pair');
    assert.equal(noise.effectiveSigma, noise.sigma, '[R13] a calibrated sigma must replace the conservative sentinel');

    // Eq. 1 counterexamples, one net score each.
    const before = service.describe().experimentLog.length;
    result = service.commit(roster.experiment, '[RESULT] metric=8 delta=0.5 seed=4 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R14] a promoting result must be committed');
    log = service.describe().experimentLog;
    assert.equal(log.length, before + 1, '[R14] every result must be recorded in the experiment log');
    assert.equal(log[log.length - 1].promoted, true, '[R14] delta > 2*sigma must promote');
    assert.equal(service.describe().champion?.metric, 8, '[R14] a promoted result must crown the champion');
    assert.ok(forumOf(service, 'RESULT').some((post) => /gate=promote/.test(post.body)), '[R14] the forum must record the promote decision');
    assert.equal(claimsOf(service, roster.experiment).length, 0, '[R14] promoting must release the claim');

    const championMetric = service.describe().champion?.metric;
    result = service.commit(roster.experiment, '[RESULT] metric=9 delta=0.01 seed=5 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R15] an in-band result must be committed');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, false, '[R15] 0 < delta <= 2*sigma must not promote directly');
    assert.equal(service.describe().champion?.metric, championMetric, '[R15] an in-band result must not replace the champion');
    assert.ok(forumOf(service, 'CONFIRM-REQUEST').length >= 1, '[R15] an in-band result must request a second-seed confirmation');
    assert.ok(forumOf(service, 'RESULT').some((post) => /gate=confirm/.test(post.body)), '[R15] the forum must record the confirm decision');

    result = service.commit(roster.experiment, '[RESULT] metric=10 delta=-0.2 seed=6 axis=axis-alpha');
    assert.equal(result.rejected.length, 0, '[R16] a worsening result must be committed');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, false, '[R16] delta <= 0 must be rejected');
    assert.equal(service.describe().champion?.metric, championMetric, '[R16] a rejected result must leave the champion untouched');
    assert.ok(forumOf(service, 'RESULT').some((post) => /gate=reject/.test(post.body)), '[R16] the forum must record the reject decision');

    for (const [l1, l2] of [[1.0, 1.05], [1.0, 1.05]]) {
      service.commit(roster.experiment, `[NOISE] l1=${l1} l2=${l2}`);
    }
    noise = service.describe().noise;
    assert.equal(noise.pairs, 5, '[R17] the noise floor must pool five duplicate-seed pairs');
    assert.equal(noise.locked, true, '[R17] sigma must lock after the fifth pair');
    const lockedSigma = noise.sigma;
    service.commit(roster.experiment, '[NOISE] l1=9 l2=9.5');
    noise = service.describe().noise;
    assert.equal(noise.pairs, 5, '[R17] a locked noise floor must not accept more pairs');
    assert.equal(noise.sigma, lockedSigma, '[R17] a locked sigma must not change');

    // Real wake on a scheduled agent: dispatch is rendered from shared state and
    // the turn is a real session turn (model step only if a route exists).
    const waking = created.find((entry) => entry.key === 'analystB').agent;
    const wakeText = `runtime heartbeat ${MARKER}: audit the current coverage`;
    const events = await wakeAndCollect(waking, wakeText, '[R18]');
    const types = typesOf(events);
    assert.ok(types.includes('turn/start'), '[R18] a real wake must open a turn');
    assert.ok(
      events.some((event) => event.type === 'user/message' && blocksText(event.data?.content).includes(MARKER)),
      '[R18] the wake input must reach the session as user input',
    );
    const end = [...events].reverse().find((event) => event.type === 'turn/end');
    assert.equal(end?.data?.reason?.kind, 'completed', '[R18] the heartbeat turn must complete');
    const dispatch = service.sharedState.lastDispatch;
    if (types.includes('step/start')) {
      assert.ok(assistantTextOf(events).length > 0, '[R18] a model step must be consumed into a real assistant message');
      assert.equal(dispatch?.agentId, roster.analystB, '[R18] a dispatched wake must record the dispatch for the woken agent');
      assert.equal(dispatch?.branch, 'normal', '[R18] a rostered analyst heartbeat must dispatch on the normal branch');
      assert.equal(dispatch?.action, 'wake', '[R18] the analyst cycle wake must be allowed to request the model');
    } else {
      // No model route is configured in this profile: the Agent must still run a
      // real turn and settle it without fabricating a model step or a dispatch.
      assert.equal(dispatch, null, '[R18] a wake that issued no model request must not fabricate a dispatch record');
      assert.equal(assistantTextOf(events), '', '[R18] a wake without a model route must not fabricate an assistant message');
    }

    // The replacement Agent must be a full SDK agent: tool definitions are the
    // real host definitions, and resume either restores or fails explicitly.
    const definitions = ctx.tools?.definitions?.(waking);
    assert.ok(Array.isArray(definitions) && definitions.length > 0, '[R19] ctx.tools.definitions(agent) must expose the host tools');
    for (const definition of definitions) {
      assert.ok(typeof definition?.name === 'string' && definition.name.length > 0, '[R19] every tool definition must have a name');
      assert.ok(definition?.parameters && typeof definition.parameters === 'object', '[R19] every tool definition must carry a parameters schema');
      assert.equal(definition.parameters.type, 'object', '[R19] tool parameters must be a JSON object schema');
      assert.ok(definition.parameters.properties && typeof definition.parameters.properties === 'object', '[R19] tool parameters must declare properties');
      if (definition.parameters.required !== undefined) {
        assert.ok(Array.isArray(definition.parameters.required), '[R19] tool required must be an array');
      }
    }

    let resume;
    try {
      resume = await ctx.agents.resume(roster.idle);
    } catch (error) {
      resume = { error };
    }
    if (resume && resume.error) {
      assert.match(String(resume.error.message ?? ''), /resume|cannot|persist|state/i, '[R20] an unsupported resume must fail explicitly, never silently');
    } else {
      assert.ok(resume?.agent?.session?.id === roster.idle || resume?.session?.id === roster.idle, '[R20] resume must return an agent bound to the requested session');
    }

    const disposed = created.find((entry) => entry.key === 'experiment');
    await timeout(disposed.handle.dispose(), 60000, '[R21] dispose');
    assert.equal(agents.get(disposed.agentId), undefined, '[R21] disposing an agent must unpublish it from the registry');
  } finally {
    for (const entry of created) {
      try {
        await entry.handle.dispose();
      } catch {
        /* already disposed */
      }
    }
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  assert.ok(typeof entryId === 'string' && entryId.length > 0, '[I1] entryId must be a non-empty string');
  assert.ok(isOrchestrationRole(role), '[I1] the entry must declare the orchestration role that replaces the native agent loop');
  assert.ok(typeof runTask === 'function', '[I1] the harness must provide runTask');

  const service = schedulerOf(ctx, assert, '[I1]');
  const suffix = uid();
  const ids = {
    work: `check-exp-work-${suffix}`,
    empty: `check-exp-empty-${suffix}`,
    idle: `check-exp-idle-${suffix}`,
  };
  const handles = [];
  const captured = {};
  const coldReply = `COLD-${MARKER}\n[DISCUSS-START] reason=coverage-audit-${MARKER}\n[DISCUSS-DONE]`;
  const warmReply = `WARM-${MARKER}\n[PROPOSAL] axis=axis-alpha note=first-direction`;

  const createExtra = async (agentId) => {
    const handle = await ctx.agents.create({
      sessionId: agentId,
      meta: { cwd: process.cwd(), agentId, role: 'experiment' },
    });
    assert.ok(handle?.agent, `[I2] the scheduler must be able to create the extra experiment agent ${agentId}`);
    handles.push(handle);
    return handle.agent;
  };

  try {
    const coldTask = await runTask({
      prompt: `heartbeat cold wake ${MARKER}`,
      responses: [coldReply],
      before: async (agent) => {
        captured.coldAgentId = agent?.session?.id ?? null;
        captured.coldRoster = service.describe().roster.length;
        captured.workAgent = await createExtra(ids.work);
        captured.emptyAgent = await createExtra(ids.empty);
        captured.idleAgent = await createExtra(ids.idle);
      },
      after: async (agent, result) => {
        captured.coldResult = result;
        captured.coldEvents = eventsOf(agent);
      },
    });

    const coldRequests = coldTask?.requests;
    assert.ok(Array.isArray(coldRequests) && coldRequests.length >= 1, '[I2] the cold heartbeat wake must issue a real model request');
    const coldRequest = coldRequests[0];
    const coldText = requestText(coldRequest);
    assert.equal(captured.coldRoster, 0, '[I3] the task must start from the empty-roster cold start (Alg. 2)');
    assert.match(coldText, /Heartbeat wake for agent/, '[I3] the request must render the scheduled agent context');
    assert.match(coldText, /branch discussion/, '[I3] an empty roster must dispatch the wake to the discussion branch');
    assert.match(coldText, /roster: empty - the team roster has not been formed/, '[I3] the cold request must render the empty roster');
    assert.match(coldText, /noise floor: uncalibrated/, '[I3] the cold request must render the conservative noise sentinel');
    assert.match(coldText, /experiment queue: version=0/, '[I3] the cold request must render the empty claim queue');
    assert.match(coldText, /dispatch: action=wake/, '[I3] the request must render the dispatch decision taken from shared state');
    assert.ok(Array.isArray(coldRequest?.tools), '[I3] the heartbeat request must expose the tool definitions offered to the model');
    const coldTypes = typesOf(captured.coldEvents ?? []);
    assert.ok(coldTypes.includes('turn/start') && coldTypes.includes('turn/end'), '[I3] the cold wake must run a real session turn');
    assert.ok(
      blocksText(captured.coldEvents?.find((event) => event.type === 'assistant/message')?.data?.message?.content).includes('COLD-'),
      '[I3] the deterministic model reply must be consumed into a real assistant message',
    );

    const afterCold = service.describe();
    assert.ok(afterCold.discussion !== null, '[I4] the model reply [DISCUSS-START] must create the active discussion thread');
    assert.equal(afterCold.discussion.tally.done, 1, '[I4] the model reply [DISCUSS-DONE] must be counted in the tally');
    assert.ok(forumOf(service, 'DISCUSSION-TRIGGER').length >= 1, '[I4] the model reply must be committed to the shared forum');
    assert.ok(forumOf(service, 'VOTE').length >= 1, '[I4] the model vote must be committed to the shared forum');

    const warmTask = await runTask({
      prompt: `heartbeat warm wake ${MARKER}`,
      responses: [warmReply],
      before: async (agent) => {
        const warmAgentId = agent?.session?.id ?? null;
        captured.warmAgentId = warmAgentId;
        captured.warmAgent = agent;
        const rosterLine =
          `[ROSTER] team=team-alpha direction=alpha-direction ` +
          `members=${captured.coldAgentId},${warmAgentId},${ids.work},${ids.empty}`;
        const committed = service.commit(captured.coldAgentId, rosterLine);
        assert.equal(committed.rejected.length, 0, '[I5] the consolidating analyst must be able to write the roster from the protocol thread');
        const roster = service.describe().roster;
        assert.equal(roster.length, 1, '[I5] the written roster must be visible to the next heartbeat');
        assert.ok(roster[0].members.includes(warmAgentId), '[I5] the warm task agent must be assigned by the roster');

        // Alg. 1/3 stop branches: an rostered experiment agent without queued
        // work and an unassigned agent must both terminate their wake.
        const beforeEmpty = dispatchSnapshot(service);
        const emptyEvents = await wakeAndCollect(captured.emptyAgent, `empty-queue wake ${MARKER}`, '[I5]');
        assertStoppedWithoutRequest(assert, captured.emptyAgent, service, emptyEvents, 'empty-queue', /no claimable/, beforeEmpty);
        captured.emptyEvents = emptyEvents;

        const beforeIdle = dispatchSnapshot(service);
        const idleEvents = await wakeAndCollect(captured.idleAgent, `no-team wake ${MARKER}`, '[I5]');
        assertStoppedWithoutRequest(assert, captured.idleAgent, service, idleEvents, 'no-team', /unassigned/, beforeIdle);
        captured.idleEvents = idleEvents;
      },
      after: async (agent, result) => {
        captured.warmResult = result;
        captured.warmEvents = eventsOf(agent);
      },
    });

    const warmRequests = warmTask?.requests;
    assert.ok(Array.isArray(warmRequests) && warmRequests.length >= 1, '[I6] the warm heartbeat wake must issue a real model request');
    const warmText = requestText(warmRequests[0]);
    assert.match(warmText, /branch normal/, '[I6] a rostered analyst must be dispatched to the normal branch by shared state');
    assert.doesNotMatch(warmText, /roster: empty/, '[I6] the warm request must no longer render the empty roster');
    assert.match(warmText, /roster: team-alpha direction=alpha-direction/, '[I6] the warm request must render the roster written from the protocol thread');
    assert.ok(warmText.includes(captured.warmAgentId), '[I6] the warm request must render its own team assignment');
    assert.match(warmText, /discussion: no active discussion trigger/, '[I6] resolving the discussion must change the rendered state');
    assert.match(warmText, /Next action for this branch: Claim the next queued experiment/, '[I6] the branch must select the experiment/analyst cycle instruction, not the discussion one');
    assert.match(warmText, new RegExp(`DISCUSSION-TRIGGER: coverage-audit-${MARKER}`), '[I6] the previous model reply must be rendered back into the next heartbeat context');
    assert.notEqual(warmText, coldText, '[I6] the same agent pattern must receive a different, state-derived context on the warm wake');
    assert.ok(
      blocksText(captured.warmEvents?.find((event) => event.type === 'assistant/message')?.data?.message?.content).includes('WARM-'),
      '[I6] the warm deterministic model reply must be consumed into a real assistant message',
    );
    const warmTypes = typesOf(captured.warmEvents ?? []);
    assert.ok(warmTypes.includes('turn/start') && warmTypes.includes('turn/end'), '[I6] the warm wake must run a real session turn');

    const workQueue = service.describe().queues.find((queue) => queue.agentId === ids.work);
    assert.ok(workQueue && workQueue.pending >= 1, '[I7] the model proposal must enqueue experiment work for the rostered experiment agent');
    assert.ok(forumOf(service, 'PROPOSAL').length >= 1, '[I7] the warm model proposal must be committed to the shared forum');
    assert.equal(claimsOf(service, ids.work).length, 0, '[I7] no claim may be held before the experiment wake runs');

    // Alg. 4 quota / diversity / dead-end constraints on the same shared state.
    const proposal = (axis) => service.commit(captured.warmAgentId, `[PROPOSAL] axis=${axis} note=${MARKER}`);
    assert.equal(proposal('axis-beta').rejected.length, 0, '[I8] a second axis must be accepted while the quota allows it');
    assert.equal(proposal('axis-gamma').rejected.length, 0, '[I8] a third axis must be accepted while the quota allows it');
    const duplicate = proposal('axis-beta');
    assert.ok(duplicate.rejected.length > 0, '[I8] an axis already queued for the team must be rejected (diversity)');
    assert.match(String(duplicate.rejected[0]?.reason ?? ''), /already/, '[I8] the duplicate axis rejection must name the diversity rule');
    const deadEnd = service.commit(captured.warmAgentId, '[DEAD-END] axis=axis-dead note=exhausted');
    assert.equal(deadEnd.rejected.length, 0, '[I8] an analyst must be able to record a dead end');
    const deadProposal = proposal('axis-dead');
    assert.ok(deadProposal.rejected.length > 0, '[I8] a recorded dead end must exclude the axis from new proposals');
    assert.match(String(deadProposal.rejected[0]?.reason ?? ''), /dead[ -]?end/i, '[I8] the dead-end rejection must name the registry');
    const overQuota = proposal('axis-delta');
    assert.ok(overQuota.rejected.length > 0, '[I8] the ambition quota must reject a proposal beyond the per-agent limit');
    assert.match(String(overQuota.rejected[0]?.reason ?? ''), /quota/i, '[I8] the quota rejection must name the ambition quota');
    const protocolErrors = service.describe().protocolErrors;
    assert.ok(protocolErrors.length >= 3, '[I8] rejected protocol actions must be recorded for the next heartbeat');
    assert.ok(
      service.describe().queues.find((queue) => queue.agentId === ids.work).pending === 3,
      '[I8] exactly the accepted proposals may sit in the experiment queue',
    );

    // Alg. 3 claim + Eq. 1 gate driven through the published protocol entry.
    const claim = service.plan(ids.work);
    assert.equal(claim.action, 'run-experiment', '[I9] the experiment wake must claim the queued work');
    assert.equal(claimsOf(service, ids.work).length, 1, '[I9] the claim must be held by the experiment agent');
    assert.equal(service.plan(ids.work).action, 'wake', '[I9] a pending claim must not be claimed twice');
    assert.equal(claimsOf(service, ids.work).length, 1, '[I9] the queue must not double-claim');

    let outcome = service.commit(ids.work, `[RESULT] metric=42 delta=0.9 seed=1 axis=axis-alpha`);
    assert.equal(outcome.rejected.length, 0, '[I10] a well-formed result must be committed');
    assert.equal(service.describe().champion, null, '[I10] the conservative default must reject promotion before calibration');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, false, '[I10] the uncalibrated result must not be promoted');
    assert.equal(claimsOf(service, ids.work).length, 0, '[I10] recording the result must release the claim');

    for (const [l1, l2] of [[1.0, 1.05], [1.0, 1.05], [1.0, 1.05]]) {
      assert.equal(service.commit(ids.work, `[NOISE] l1=${l1} l2=${l2}`).rejected.length, 0, '[I11] duplicate-seed pairs must be recorded');
    }
    const sigma = service.describe().noise.sigma;
    assert.ok(Math.abs(sigma - Math.sqrt(3 * 0.05 ** 2 / 6)) < 1e-9, '[I11] sigma must be the pooled within-pair SD after three pairs');
    assert.equal(service.describe().noise.locked, false, '[I11] sigma must stay unlocked before the fifth pair');

    assert.equal(service.plan(ids.work).action, 'run-experiment', '[I11] the next experiment wake must claim after the release');
    outcome = service.commit(ids.work, '[RESULT] metric=43 delta=0.5 seed=2 axis=axis-alpha');
    assert.equal(outcome.rejected.length, 0, '[I12] a promoting result must be committed');
    assert.equal(service.describe().champion?.metric, 43, '[I12] delta > 2*sigma must promote the result to champion');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, true, '[I12] the promotion must be recorded in the experiment log');

    assert.equal(service.plan(ids.work).action, 'run-experiment', '[I13] the next wake must claim after the promotion released the claim');
    outcome = service.commit(ids.work, '[RESULT] metric=43.01 delta=0.01 seed=3 axis=axis-alpha');
    assert.equal(outcome.rejected.length, 0, '[I13] an in-band result must be committed');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, false, '[I13] 0 < delta <= 2*sigma must only confirm');
    assert.equal(service.describe().champion?.metric, 43, '[I13] an in-band result must not replace the champion');
    assert.ok(forumOf(service, 'CONFIRM-REQUEST').length >= 1, '[I13] an in-band result must request the second-seed confirmation');

    assert.equal(service.plan(ids.work).action, 'run-experiment', '[I14] the next wake must claim after the confirm released the claim');
    outcome = service.commit(ids.work, '[RESULT] metric=42.8 delta=-0.2 seed=4 axis=axis-alpha');
    assert.equal(outcome.rejected.length, 0, '[I14] a worsening result must be committed');
    assert.equal(service.describe().experimentLog.slice(-1)[0].promoted, false, '[I14] delta <= 0 must be rejected');
    assert.equal(service.describe().champion?.metric, 43, '[I14] a rejected result must leave the champion untouched');

    for (const [l1, l2] of [[1.0, 1.05], [1.0, 1.05]]) {
      service.commit(ids.work, `[NOISE] l1=${l1} l2=${l2}`);
    }
    const locked = service.describe().noise;
    assert.equal(locked.pairs, 5, '[I15] the noise floor must pool five pairs');
    assert.equal(locked.locked, true, '[I15] sigma must lock after the fifth pair');
    service.commit(ids.work, '[NOISE] l1=9 l2=9.5');
    assert.equal(service.describe().noise.pairs, 5, '[I15] a locked noise floor must ignore further pairs');

    // Replacing @deepseek-ai/dsh-agent-loop must keep the native request
    // protocol: every model turn has to append a request/header event so the
    // session stays replayable and the request is attributable. A private
    // ctx.llm.stream() call that skips it produces model turns the host can
    // neither replay nor validate.
    const modelTurns = (captured.coldEvents ?? []).concat(captured.warmEvents ?? []);
    assert.ok(modelTurns.some((event) => event.type === 'step/start'), '[I16] the driven heartbeat turns must include model steps');
    const headers = modelTurns.filter((event) => event.type === 'request/header');
    assert.ok(
      headers.length > 0,
      '[I16] every heartbeat model turn must append a native request/header event (provider/model) to its session; skipping it breaks session replay for the replaced agent loop',
    );
    // SDK truth (dsh-session/lib/types/types.d.ts EpochHeader + dsh-llm
    // LlmCallConfig): the request/header payload is { header, reason }, and the
    // route lives in header.config.provider / header.config.model. There is no
    // top-level header.provider/header.model field.
    const headerRoute = headers[0].data?.header?.config;
    assert.ok(
      typeof headerRoute?.provider === 'string' && headerRoute.provider.length > 0 &&
        typeof headerRoute?.model === 'string' && headerRoute.model.length > 0,
      '[I16] the request/header must name the provider and model actually used',
    );
  } finally {
    for (const handle of handles) {
      try {
        await handle.dispose();
      } catch {
        /* already disposed */
      }
    }
  }
}