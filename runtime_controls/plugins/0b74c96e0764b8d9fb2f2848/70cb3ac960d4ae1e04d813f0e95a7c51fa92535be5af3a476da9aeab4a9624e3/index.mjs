// LOCKED: false
// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'dsh-autoscientists-heartbeat';
export const inject = ['agents', 'sessions', 'llm'];

const PLUGIN_PREFIX = 'autoscientistsHeartbeat';
const DEFAULT_NOISE_MULTIPLIER = 2;
const DEFAULT_STAGNATION_WINDOW = 10;
const DEFAULT_MIN_NOISE_PAIRS = 3;
const DEFAULT_LOCK_NOISE_PAIRS = 5;
const DEFAULT_CONSERVATIVE_NOISE = 1e9;

/* ------------------------------------------------------------------ *
 * Pure logic: shared state machine (no I/O, no model calls)
 * ------------------------------------------------------------------ */

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

/** Create an empty shared state S. */
export function createSharedState({ taskSpec = '', agents = [] } = {}) {
  if (typeof taskSpec !== 'string') throw new TypeError('taskSpec must be a string');
  if (!Array.isArray(agents)) throw new TypeError('agents must be an array');
  const roster = new Map();
  const forum = [];
  const experimentLog = [];
  const queues = new Map();
  const deadEnds = new Map();
  const agentIds = [];
  for (const a of agents) {
    assertNonEmptyString(a && a.id, 'agent.id');
    assertNonEmptyString(a.role, 'agent.role');
    if (a.role !== 'analyst' && a.role !== 'experiment') {
      throw new TypeError(`agent.role must be analyst or experiment, got ${a.role}`);
    }
    agentIds.push(a.id);
    queues.set(a.id, { version: 0, items: [], claims: new Map() });
  }
  return {
    taskSpec,
    agentIds,
    agentRoles: new Map(agents.map((a) => [a.id, a.role])),
    roster, // teamId -> { direction, members: string[] }
    forum,
    experimentLog,
    queues,
    deadEnds,
    champion: null,
    noise: { pairs: [], sigma: null, locked: false },
    postCounter: 0,
    // Observable deterministic dispatch: the last heartbeat decision (branch,
    // claimed experiment or stop reason) and the last rejected protocol actions.
    lastDispatch: null,
    protocolErrors: [],
  };
}

/** Post a structured message to the forum. Returns the post. */
export function postToForum(state, { author, kind, body, threadId = null }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(author, 'author');
  assertNonEmptyString(kind, 'kind');
  if (typeof body !== 'string') throw new TypeError('body must be a string');
  if (!state.agentRoles.has(author)) throw new Error(`unknown agent: ${author}`);
  state.postCounter += 1;
  const post = {
    id: `post-${state.postCounter}`,
    author,
    kind,
    body,
    threadId,
    seq: state.postCounter,
  };
  state.forum.push(post);
  return post;
}

/** Find the newest unresolved [DISCUSSION-TRIGGER] thread, or null. */
export function activeDiscussionTrigger(state) {
  assertPlainObject(state, 'state');
  const triggers = state.forum.filter((p) => p.kind === 'DISCUSSION-TRIGGER');
  if (triggers.length === 0) return null;
  const latest = triggers[triggers.length - 1];
  const resolved = state.forum.some(
    (p) => p.kind === 'ROSTER-WRITTEN' && p.threadId === latest.id,
  );
  return resolved ? null : latest;
}

/**
 * Decide which branch an agent takes on this heartbeat.
 * Returns one of: 'discussion' | 'no-team' | 'resume-result' | 'normal'.
 */
export function decideBranch(state, agentId) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  if (!state.agentRoles.has(agentId)) throw new Error(`unknown agent: ${agentId}`);
  const trigger = activeDiscussionTrigger(state);
  if (trigger !== null || state.roster.size === 0) return 'discussion';
  const team = teamOf(state, agentId);
  if (team === null) return 'no-team';
  if (state.agentRoles.get(agentId) === 'experiment') {
    const pending = state.forum.some(
      (p) => p.kind === 'RESULT-PENDING' && p.author === agentId,
    );
    if (pending) return 'resume-result';
  }
  return 'normal';
}

/** Return the team id an agent belongs to, or null. */
export function teamOf(state, agentId) {
  assertPlainObject(state, 'state');
  for (const [teamId, team] of state.roster) {
    if (team.members.includes(agentId)) return teamId;
  }
  return null;
}

/** Cast a discussion vote on the active trigger thread. */
export function castDiscussionVote(state, { agentId, vote, threadId }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  if (vote !== 'DISCUSS-MORE' && vote !== 'DISCUSS-DONE') {
    throw new TypeError('vote must be DISCUSS-MORE or DISCUSS-DONE');
  }
  assertNonEmptyString(threadId, 'threadId');
  const trigger = activeDiscussionTrigger(state);
  if (trigger === null || trigger.id !== threadId) {
    throw new Error('no active discussion trigger with that threadId');
  }
  const existing = state.forum.find(
    (p) => p.kind === 'VOTE' && p.author === agentId && p.threadId === threadId,
  );
  if (existing) {
    existing.body = vote;
    return existing;
  }
  return postToForum(state, { author: agentId, kind: 'VOTE', body: vote, threadId });
}

/**
 * Tally votes on a trigger thread.
 * Returns { done, more, total, majorityDone }.
 */
export function tallyVotes(state, threadId) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(threadId, 'threadId');
  let done = 0;
  let more = 0;
  for (const p of state.forum) {
    if (p.kind !== 'VOTE' || p.threadId !== threadId) continue;
    if (p.body === 'DISCUSS-DONE') done += 1;
    else if (p.body === 'DISCUSS-MORE') more += 1;
  }
  const total = done + more;
  return { done, more, total, majorityDone: total > 0 && done * 2 > total };
}

/**
 * Determine whether this agent is the consolidator for the trigger thread:
 * the alphabetically last analyst that participated in the discussion.
 */
export function isConsolidator(state, { agentId, threadId }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  assertNonEmptyString(threadId, 'threadId');
  if (state.agentRoles.get(agentId) !== 'analyst') return false;
  const participants = new Set();
  for (const p of state.forum) {
    if (p.threadId !== threadId) continue;
    if (state.agentRoles.get(p.author) === 'analyst') participants.add(p.author);
  }
  if (participants.size === 0) return false;
  const sorted = [...participants].sort();
  return sorted[sorted.length - 1] === agentId;
}

/**
 * Consolidate proposals into a roster and write it to S.
 * proposals: [{ teamId, direction, members: string[] }]
 */
export function writeRoster(state, { agentId, threadId, proposals }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  assertNonEmptyString(threadId, 'threadId');
  if (!Array.isArray(proposals) || proposals.length === 0) {
    throw new TypeError('proposals must be a non-empty array');
  }
  const tally = tallyVotes(state, threadId);
  if (!tally.majorityDone) throw new Error('cannot write roster without majority DISCUSS-DONE');
  if (!isConsolidator(state, { agentId, threadId })) {
    throw new Error('only the alphabetically last participating analyst may write the roster');
  }
  const seen = new Set();
  const next = new Map();
  for (const p of proposals) {
    assertNonEmptyString(p && p.teamId, 'proposal.teamId');
    assertNonEmptyString(p.direction, 'proposal.direction');
    if (!Array.isArray(p.members) || p.members.length === 0) {
      throw new TypeError('proposal.members must be a non-empty array');
    }
    if (next.has(p.teamId)) throw new Error(`duplicate teamId: ${p.teamId}`);
    for (const m of p.members) {
      if (!state.agentRoles.has(m)) throw new Error(`unknown member: ${m}`);
      if (seen.has(m)) throw new Error(`agent assigned to multiple teams: ${m}`);
      seen.add(m);
    }
    next.set(p.teamId, { direction: p.direction, members: [...p.members] });
  }
  state.roster = next;
  postToForum(state, { author: agentId, kind: 'ROSTER-WRITTEN', body: 'roster', threadId });
  return next;
}

/** Analyst posts a new discussion trigger (stagnation or cold start). */
export function postDiscussionTrigger(state, { agentId, reason }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  if (state.agentRoles.get(agentId) !== 'analyst') {
    throw new Error('only analysts may post a discussion trigger');
  }
  if (activeDiscussionTrigger(state) !== null) {
    throw new Error('a discussion trigger is already active');
  }
  return postToForum(state, {
    author: agentId,
    kind: 'DISCUSSION-TRIGGER',
    body: typeof reason === 'string' ? reason : '',
  });
}

/**
 * Stagnation check: true when the last `window` logged experiments produced
 * no champion improvement.
 */
export function isStagnant(state, { window = DEFAULT_STAGNATION_WINDOW } = {}) {
  assertPlainObject(state, 'state');
  if (!Number.isInteger(window) || window <= 0) {
    throw new TypeError('window must be a positive integer');
  }
  const log = state.experimentLog;
  if (log.length < window) return false;
  const recent = log.slice(log.length - window);
  return recent.every((e) => e.promoted !== true);
}

/** Append an experiment outcome to the log. */
export function recordExperiment(state, entry) {
  assertPlainObject(state, 'state');
  assertPlainObject(entry, 'entry');
  assertNonEmptyString(entry.agentId, 'entry.agentId');
  assertFiniteNumber(entry.metric, 'entry.metric');
  if (typeof entry.promoted !== 'boolean') throw new TypeError('entry.promoted must be boolean');
  const record = {
    agentId: entry.agentId,
    teamId: entry.teamId ?? null,
    axis: entry.axis ?? null,
    metric: entry.metric,
    delta: entry.delta ?? null,
    promoted: entry.promoted,
    seed: entry.seed ?? null,
  };
  state.experimentLog.push(record);
  return record;
}

/**
 * Noise-aware promotion gate (paper Eq. 1).
 * delta = metric(candidate) - metric(champion); sigma = noise floor.
 * Returns 'promote' | 'confirm' | 'reject'.
 */
export function promotionGate({ delta, sigma, multiplier = DEFAULT_NOISE_MULTIPLIER }) {
  assertFiniteNumber(delta, 'delta');
  assertFiniteNumber(sigma, 'sigma');
  assertFiniteNumber(multiplier, 'multiplier');
  if (sigma < 0) throw new RangeError('sigma must be non-negative');
  if (multiplier < 0) throw new RangeError('multiplier must be non-negative');
  // Before the noise floor has been calibrated the paper keeps a conservative
  // sentinel (1e9) in place of sigma: no candidate may be promoted or even
  // confirmed against an unknown noise floor.
  if (sigma >= DEFAULT_CONSERVATIVE_NOISE) return 'reject';
  if (delta > multiplier * sigma) return 'promote';
  if (delta > 0) return 'confirm';
  return 'reject';
}

/**
 * Record a duplicate-seed pair and update sigma lazily.
 * sigma = sqrt( (1/(2n)) * sum_i (l1_i - l2_i)^2 ), locked after 5 pairs.
 */
export function recordNoisePair(state, { l1, l2 }) {
  assertPlainObject(state, 'state');
  assertFiniteNumber(l1, 'l1');
  assertFiniteNumber(l2, 'l2');
  const noise = state.noise;
  if (noise.locked) return noise.sigma;
  noise.pairs.push([l1, l2]);
  const n = noise.pairs.length;
  if (n >= DEFAULT_MIN_NOISE_PAIRS) {
    let sum = 0;
    for (const [a, b] of noise.pairs) sum += (a - b) ** 2;
    noise.sigma = Math.sqrt(sum / (2 * n));
  }
  if (n >= DEFAULT_LOCK_NOISE_PAIRS) noise.locked = true;
  return noise.sigma;
}

/** Effective sigma used by the gate (conservative default until calibrated). */
export function effectiveSigma(state) {
  assertPlainObject(state, 'state');
  return state.noise.sigma === null ? DEFAULT_CONSERVATIVE_NOISE : state.noise.sigma;
}

/**
 * Optimistic-locking queue claim. Returns the claimed item or null.
 * Throws on stale version.
 */
export function claimExperiment(state, { agentId, expectedVersion }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    throw new TypeError('expectedVersion must be a non-negative integer');
  }
  const queue = state.queues.get(agentId);
  if (!queue) throw new Error(`no queue for agent: ${agentId}`);
  if (queue.version !== expectedVersion) {
    throw new Error(`stale queue version: expected ${expectedVersion}, actual ${queue.version}`);
  }
  const idx = queue.items.findIndex((it) => !queue.claims.has(it.id));
  if (idx === -1) return null;
  const item = queue.items[idx];
  queue.claims.set(item.id, agentId);
  queue.version += 1;
  return { item, version: queue.version };
}

/** Release a claim after recording the outcome. */
export function releaseClaim(state, { agentId, itemId }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  assertNonEmptyString(itemId, 'itemId');
  const queue = state.queues.get(agentId);
  if (!queue) throw new Error(`no queue for agent: ${agentId}`);
  if (queue.claims.get(itemId) !== agentId) {
    throw new Error(`agent ${agentId} does not hold claim on ${itemId}`);
  }
  queue.claims.delete(itemId);
  queue.version += 1;
  return queue.version;
}

/** Enqueue a proposal for an agent's queue. */
export function enqueueProposal(state, { agentId, proposal }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  assertPlainObject(proposal, 'proposal');
  assertNonEmptyString(proposal.id, 'proposal.id');
  const queue = state.queues.get(agentId);
  if (!queue) throw new Error(`no queue for agent: ${agentId}`);
  if (queue.items.some((it) => it.id === proposal.id)) {
    throw new Error(`duplicate proposal id: ${proposal.id}`);
  }
  queue.items.push({ ...proposal });
  queue.version += 1;
  return queue.version;
}

/**
 * Deterministic round-robin rotation over the agent roster.
 * Returns the next agent id after `currentId` (or the first if null).
 */
export function nextAgent(state, currentId) {
  assertPlainObject(state, 'state');
  const ids = state.agentIds;
  if (ids.length === 0) return null;
  if (currentId === null || currentId === undefined) return ids[0];
  const idx = ids.indexOf(currentId);
  if (idx === -1) throw new Error(`unknown agent: ${currentId}`);
  return ids[(idx + 1) % ids.length];
}

/* ------------------------------------------------------------------ *
 * Model protocol actions -> shared orchestration state
 *
 * The heartbeat renders the shared state into one model request per wake, and
 * the model answers with line-oriented protocol actions. Those actions are the
 * only handle a model has on the shared state: every accepted action is written
 * through the same pure state machine the self-tests exercise, so the next
 * heartbeat dispatches on what the previous model turn actually decided.
 *
 * Grammar (one action per line, extra prose is ignored):
 *   [DISCUSS-START] reason=<one line>
 *   [DISCUSS-MORE] | [DISCUSS-DONE]
 *   [PROPOSAL] axis=<axis> note=<optional>
 *   [ROSTER] team=<id> direction=<text> members=<id,id>
 *   [RESULT] metric=<number> delta=<optional> seed=<optional> axis=<optional>
 *   [NOISE] l1=<number> l2=<number>
 *   [DEAD-END] axis=<axis> note=<optional>
 * ------------------------------------------------------------------ */

const PROTOCOL_KINDS = new Set([
  'DISCUSS-START',
  'DISCUSS-MORE',
  'DISCUSS-DONE',
  'ROSTER',
  'PROPOSAL',
  'RESULT',
  'NOISE',
  'DEAD-END',
]);

/** Papers Alg. 4: at most this many open proposals per experiment agent. */
const AMBITION_QUOTA = 3;
/** Papers Alg. 3: bounded retries when another heartbeat claimed first. */
const CLAIM_ATTEMPTS = 3;
/** Keep the observable protocol error trail bounded. */
const PROTOCOL_ERROR_LIMIT = 20;

function errorMessage(error) {
  return error !== null && typeof error === 'object' && typeof error.message === 'string'
    ? error.message
    : String(error);
}

function pendingCountOf(state, agentId) {
  const queue = state.queues.get(agentId);
  if (queue === undefined) return 0;
  return queue.items.filter((item) => !queue.claims.has(item.id)).length;
}

/** Experiment agents that may run work for `teamId` (null = every team). */
function experimentAgentsOf(state, teamId) {
  const team = teamId === null ? null : state.roster.get(teamId);
  const members = team === undefined || team === null ? null : team.members;
  const ids = [];
  for (const [agentId, role] of state.agentRoles) {
    if (role !== 'experiment') continue;
    if (members !== null && !members.includes(agentId)) continue;
    ids.push(agentId);
  }
  return ids;
}

/** Axes already queued for a team (diversity constraint of Alg. 4). */
function queuedAxesOf(state, teamId) {
  const axes = new Set();
  for (const agentId of experimentAgentsOf(state, teamId)) {
    const queue = state.queues.get(agentId);
    if (queue === undefined) continue;
    for (const item of queue.items) {
      if (typeof item.axis === 'string' && item.axis.length > 0) axes.add(item.axis);
    }
  }
  return axes;
}

function pendingResultPost(state, agentId) {
  return (
    state.forum.find((post) => post.kind === 'RESULT-PENDING' && post.author === agentId) ?? null
  );
}

function resolvePendingResult(state, agentId) {
  let resolved = 0;
  for (const post of state.forum) {
    if (post.kind === 'RESULT-PENDING' && post.author === agentId) {
      post.kind = 'RESULT-POSTED';
      resolved += 1;
    }
  }
  return resolved;
}

function releaseHeldClaims(state, agentId) {
  const queue = state.queues.get(agentId);
  if (queue === undefined) return [];
  const released = [];
  for (const [itemId, holder] of [...queue.claims]) {
    if (holder !== agentId) continue;
    released.push({ itemId, version: releaseClaim(state, { agentId, itemId }) });
  }
  return released;
}

/**
 * Analyst brief handed to the model: coverage of tried axes, empirical priors
 * (observed mean delta per axis), the axes already queued, the recorded dead
 * ends and the remaining ambition quota. This is the paper's coverage audit.
 */
export function analystBrief(state, teamId = null) {
  assertPlainObject(state, 'state');
  const log = teamId === null ? state.experimentLog : state.experimentLog.filter((e) => e.teamId === teamId);
  const buckets = new Map();
  for (const entry of log) {
    const axis = entry.axis ?? '(untagged)';
    const bucket = buckets.get(axis) ?? { axis, n: 0, deltaSum: 0, promotions: 0 };
    bucket.n += 1;
    if (typeof entry.delta === 'number') bucket.deltaSum += entry.delta;
    if (entry.promoted === true) bucket.promotions += 1;
    buckets.set(axis, bucket);
  }
  const priors = [...buckets.values()].map((bucket) => ({
    axis: bucket.axis,
    n: bucket.n,
    meanDelta: bucket.n === 0 ? null : bucket.deltaSum / bucket.n,
    promotions: bucket.promotions,
  }));
  return {
    teamId,
    coverage: priors.length,
    priors,
    queued: [...queuedAxesOf(state, teamId)],
    deadEnds: [...state.deadEnds.keys()],
    quota: AMBITION_QUOTA,
    pendingPerAgent: experimentAgentsOf(state, teamId).map((agentId) => ({
      agentId,
      pending: pendingCountOf(state, agentId),
    })),
  };
}

/** Parse `[KIND] key=value key2=value` protocol lines out of one model reply. */
export function parseProtocol(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const actions = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('[')) continue;
    const match = /^\[([A-Za-z][A-Za-z0-9-]*)\](.*)$/.exec(line);
    if (match === null) continue;
    const kind = match[1].toUpperCase();
    if (!PROTOCOL_KINDS.has(kind)) continue;
    const fields = {};
    const fieldPattern = /([A-Za-z][A-Za-z0-9_-]*)=("[^"]*"|[^\s]+)/g;
    let field = fieldPattern.exec(match[2]);
    while (field !== null) {
      const value = field[2];
      fields[field[1].toLowerCase()] = value.startsWith('"') ? value.slice(1, -1) : value;
      field = fieldPattern.exec(match[2]);
    }
    actions.push({ kind, fields, line });
  }
  return actions;
}

function protocolNumber(fields, key) {
  const raw = fields[key];
  if (raw === undefined) throw new TypeError(`requires ${key}=<number>`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new TypeError(`${key} must be a finite number, got "${raw}"`);
  return value;
}

function splitMembers(raw) {
  return raw
    .split(',')
    .map((member) => member.trim())
    .filter((member) => member.length > 0);
}

/** Commit one non-ROSTER action. Throws on an impossible action. */
function commitOne(state, agentId, teamId, action) {
  switch (action.kind) {
    case 'DISCUSS-START': {
      const trigger = postDiscussionTrigger(state, {
        agentId,
        reason: action.fields.reason ?? 'heartbeat',
      });
      return { kind: action.kind, threadId: trigger.id, postId: trigger.id };
    }
    case 'DISCUSS-MORE':
    case 'DISCUSS-DONE': {
      const trigger = activeDiscussionTrigger(state);
      if (trigger === null) throw new Error('no active discussion thread to vote on');
      const vote = castDiscussionVote(state, { agentId, vote: action.kind, threadId: trigger.id });
      return { kind: 'VOTE', vote: action.kind, threadId: trigger.id, postId: vote.id };
    }
    case 'PROPOSAL': {
      assertNonEmptyString(action.fields.axis, '[PROPOSAL] requires axis=<axis>');
      if (state.agentRoles.get(agentId) !== 'analyst') {
        throw new Error('only analysts may propose experiments');
      }
      if (teamId === null) throw new Error('a proposal needs a team: this agent is not on the roster');
      const axis = action.fields.axis;
      if (state.deadEnds.has(axis)) throw new Error(`axis ${axis} is a recorded dead end`);
      if (queuedAxesOf(state, teamId).has(axis)) {
        throw new Error(`axis ${axis} is already queued for team ${teamId}`);
      }
      const targets = experimentAgentsOf(state, teamId);
      if (targets.length === 0) throw new Error(`team ${teamId} has no experiment agent to run work`);
      const available = targets.filter((target) => pendingCountOf(state, target) < AMBITION_QUOTA);
      if (available.length === 0) {
        throw new Error(`ambition quota reached: ${targets.join(',')} already hold ${AMBITION_QUOTA} proposals`);
      }
      const trigger = activeDiscussionTrigger(state);
      const post = postToForum(state, {
        author: agentId,
        kind: 'PROPOSAL',
        body: `axis=${axis}${action.fields.note === undefined ? '' : ` note=${action.fields.note}`}`,
        threadId: trigger === null ? null : trigger.id,
      });
      const direction = state.roster.get(teamId)?.direction ?? '';
      for (const target of available) {
        enqueueProposal(state, {
          agentId: target,
          proposal: {
            id: `${post.id}:${target}`,
            axis,
            teamId,
            author: agentId,
            direction,
            note: action.fields.note ?? '',
          },
        });
      }
      return { kind: action.kind, axis, teamId, queued: available, postId: post.id };
    }
    case 'RESULT': {
      const metric = protocolNumber(action.fields, 'metric');
      const seed = action.fields.seed === undefined ? null : protocolNumber(action.fields, 'seed');
      const champion = state.champion;
      const delta =
        action.fields.delta === undefined
          ? champion === null
            ? metric
            : metric - champion.metric
          : protocolNumber(action.fields, 'delta');
      const axis = action.fields.axis ?? (champion === null ? null : champion.axis);
      const sigma = effectiveSigma(state);
      const gate = promotionGate({ delta, sigma });
      const promoted = gate === 'promote';
      const record = recordExperiment(state, {
        agentId,
        teamId,
        axis,
        metric,
        delta,
        promoted,
        seed,
      });
      if (promoted) state.champion = { teamId, axis, metric, seed };
      const pending = pendingResultPost(state, agentId);
      postToForum(state, {
        author: agentId,
        kind: 'RESULT',
        body: `metric=${metric} delta=${delta} seed=${seed === null ? '-' : seed} gate=${gate} axis=${axis ?? '-'} team=${teamId ?? '-'}`,
        threadId: pending === null ? null : pending.threadId,
      });
      let confirmation = null;
      if (gate === 'confirm') {
        confirmation = postToForum(state, {
          author: agentId,
          kind: 'CONFIRM-REQUEST',
          body: `axis=${axis ?? '-'} metric=${metric} delta=${delta} sigma=${sigma}`,
        });
        for (const target of experimentAgentsOf(state, teamId)) {
          if (pendingCountOf(state, target) >= AMBITION_QUOTA) continue;
          enqueueProposal(state, {
            agentId: target,
            proposal: {
              id: `${confirmation.id}:confirm:${target}`,
              axis: `${axis ?? `confirm-${confirmation.id}`}#confirm`,
              teamId,
              author: agentId,
              direction: state.roster.get(teamId)?.direction ?? '',
              note: `confirm metric=${metric} seed=${seed === null ? '-' : seed}`,
            },
          });
        }
      }
      const resolved = resolvePendingResult(state, agentId);
      const released = releaseHeldClaims(state, agentId);
      return {
        kind: action.kind,
        metric,
        delta,
        seed,
        axis,
        gate,
        promoted,
        record,
        confirmation: confirmation === null ? null : confirmation.id,
        resolved,
        released,
      };
    }
    case 'NOISE': {
      const l1 = protocolNumber(action.fields, 'l1');
      const l2 = protocolNumber(action.fields, 'l2');
      const sigma = recordNoisePair(state, { l1, l2 });
      postToForum(state, {
        author: agentId,
        kind: 'NOISE',
        body: `l1=${l1} l2=${l2} sigma=${sigma === null ? 'uncalibrated' : sigma} locked=${state.noise.locked}`,
      });
      return { kind: action.kind, sigma, locked: state.noise.locked, pairs: state.noise.pairs.length };
    }
    case 'DEAD-END': {
      assertNonEmptyString(action.fields.axis, '[DEAD-END] requires axis=<axis>');
      const axis = action.fields.axis;
      state.deadEnds.set(axis, {
        note: action.fields.note ?? '',
        agentId,
        at: Date.now(),
      });
      postToForum(state, {
        author: agentId,
        kind: 'DEAD-END',
        body: `axis=${axis}${action.fields.note === undefined ? '' : ` note=${action.fields.note}`}`,
      });
      return { kind: action.kind, axis, deadEnds: state.deadEnds.size };
    }
    default:
      throw new Error(`unsupported protocol action [${action.kind}]`);
  }
}

/**
 * Write the protocol actions of one model reply into the shared state.
 *
 * Never throws: an impossible action is recorded in `state.protocolErrors` and
 * reported in `rejected`, so a malformed model turn cannot break a heartbeat.
 * ROSTER actions are committed last, after the votes of the same reply, because
 * consolidation depends on the vote tally.
 */
export function commitProtocolActions(state, { agentId, text, branch = null }) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  if (!state.agentRoles.has(agentId)) throw new Error(`unknown agent: ${agentId}`);
  const actions = parseProtocol(text);
  const committed = [];
  const rejected = [];
  const teamId = teamOf(state, agentId);
  for (const action of actions) {
    if (action.kind === 'ROSTER') continue;
    try {
      committed.push(commitOne(state, agentId, teamId, action));
    } catch (error) {
      rejected.push({ kind: action.kind, reason: errorMessage(error) });
    }
  }
  const rosterActions = actions.filter((action) => action.kind === 'ROSTER');
  if (rosterActions.length > 0) {
    try {
      const trigger = activeDiscussionTrigger(state);
      if (trigger === null) throw new Error('no active discussion thread to consolidate');
      const proposals = rosterActions.map((action) => ({
        teamId: action.fields.team,
        direction: action.fields.direction,
        members: splitMembers(action.fields.members ?? ''),
      }));
      for (const proposal of proposals) {
        assertNonEmptyString(proposal.teamId, '[ROSTER] requires team=<id>');
        assertNonEmptyString(proposal.direction, '[ROSTER] requires direction=<text>');
        if (proposal.members.length === 0) throw new TypeError('[ROSTER] requires members=<id,id>');
      }
      const roster = writeRoster(state, { agentId, threadId: trigger.id, proposals });
      committed.push({
        kind: 'ROSTER',
        threadId: trigger.id,
        teams: [...roster.keys()],
        tally: tallyVotes(state, trigger.id),
      });
    } catch (error) {
      rejected.push({ kind: 'ROSTER', reason: errorMessage(error) });
    }
  }
  if (rejected.length > 0) {
    state.protocolErrors.push({ agentId, branch, at: Date.now(), rejected });
    if (state.protocolErrors.length > PROTOCOL_ERROR_LIMIT) {
      state.protocolErrors.splice(0, state.protocolErrors.length - PROTOCOL_ERROR_LIMIT);
    }
  }
  return { committed, rejected, actions: actions.length };
}

/**
 * Decide what one heartbeat wake is allowed to do before any model request.
 *
 * The branch computed from the shared state is what actually controls the DSH
 * model call: a 'no-team' wake, an experiment wake with an empty queue and a
 * wake that lost every optimistic claim retry return `action: 'stop'` and settle
 * without a request (paper Alg. 3: an experiment agent returns when the queue
 * holds nothing claimable). An experiment wake claims its work here, with
 * optimistic versioning and a bounded retry, so the claim and the version bump
 * are real state transitions rather than prompt text.
 */
export function planHeartbeatDispatch(state, agentId, branch) {
  assertPlainObject(state, 'state');
  assertNonEmptyString(agentId, 'agentId');
  const role = state.agentRoles.get(agentId);
  if (role === undefined) throw new Error(`unknown agent: ${agentId}`);
  const base = { agentId, role, branch, action: 'wake', claimed: null, version: null, reason: '' };
  if (branch === 'discussion') {
    return { ...base, reason: 'discussion is active: this wake posts and votes, it does not run work' };
  }
  if (branch === 'no-team') {
    return { ...base, action: 'stop', reason: 'unassigned: wait for the roster before running work' };
  }
  if (role !== 'experiment') {
    return { ...base, reason: 'analyst cycle: audit coverage and steer the team' };
  }
  if (branch === 'resume-result') {
    return { ...base, reason: 'resume the pending result of the claimed experiment' };
  }
  const queue = state.queues.get(agentId);
  if (queue === undefined) {
    return { ...base, action: 'stop', reason: 'no queue for this experiment agent' };
  }
  const pending = pendingResultPost(state, agentId);
  if (pending !== null) {
    return { ...base, reason: `a result is still pending (${pending.id})` };
  }
  let lastError = null;
  for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
    try {
      const claim = claimExperiment(state, { agentId, expectedVersion: queue.version });
      if (claim === null) {
        return { ...base, action: 'stop', reason: 'no claimable experiment in the queue' };
      }
      postToForum(state, {
        author: agentId,
        kind: 'CLAIM',
        body: `item=${claim.item.id} version=${claim.version} axis=${claim.item.axis ?? '-'}`,
      });
      postToForum(state, {
        author: agentId,
        kind: 'RESULT-PENDING',
        body: `item=${claim.item.id} axis=${claim.item.axis ?? '-'} team=${claim.item.teamId ?? '-'}`,
      });
      return {
        agentId,
        role,
        branch,
        action: 'run-experiment',
        claimed: claim.item.id,
        item: claim.item,
        version: claim.version,
        attempts: attempt + 1,
        reason: 'claimed the next queued experiment',
      };
    } catch (error) {
      lastError = error;
      if (!/stale queue version/i.test(errorMessage(error))) throw error;
    }
  }
  return {
    ...base,
    action: 'stop',
    reason: `queue version conflict after ${CLAIM_ATTEMPTS} attempts (${errorMessage(lastError)})`,
  };
}

function describeDispatch(dispatch) {
  if (dispatch === null || dispatch === undefined) return 'this wake has not been dispatched yet';
  const claimed = dispatch.claimed === null || dispatch.claimed === undefined ? '' : ` claimed=${dispatch.claimed}`;
  const version = dispatch.version === null || dispatch.version === undefined ? '' : ` version=${dispatch.version}`;
  return `action=${dispatch.action}${claimed}${version} reason=${dispatch.reason}`;
}

/**
 * Host-visible snapshot of the shared orchestration state. This is what makes
 * the scheduler inspectable from outside the plugin fiber: a host can read the
 * roster, the queues, the forum, the champion and the last dispatch decision,
 * and can drive the same pure state machine the heartbeats use.
 */
export function describeSharedState(state) {
  assertPlainObject(state, 'state');
  const trigger = activeDiscussionTrigger(state);
  return {
    taskSpec: state.taskSpec,
    agents: state.agentIds.map((agentId) => ({
      agentId,
      role: state.agentRoles.get(agentId) ?? null,
      team: teamOf(state, agentId),
    })),
    roster: [...state.roster].map(([teamId, team]) => ({
      teamId,
      direction: team.direction,
      members: [...team.members],
    })),
    champion: state.champion === null ? null : { ...state.champion },
    noise: {
      sigma: state.noise.sigma,
      effectiveSigma: effectiveSigma(state),
      locked: state.noise.locked,
      pairs: state.noise.pairs.length,
    },
    discussion:
      trigger === null
        ? null
        : { threadId: trigger.id, author: trigger.author, tally: tallyVotes(state, trigger.id) },
    forum: state.forum.slice(-20).map((post) => ({
      id: post.id,
      author: post.author,
      kind: post.kind,
      body: post.body,
      threadId: post.threadId,
    })),
    experimentLog: state.experimentLog.slice(-20).map((entry) => ({ ...entry })),
    queues: [...state.queues].map(([agentId, queue]) => ({
      agentId,
      version: queue.version,
      pending: queue.items.length,
      claimed: [...queue.claims.entries()].map(([itemId, holder]) => ({ itemId, holder })),
    })),
    deadEnds: [...state.deadEnds.keys()],
    lastDispatch: state.lastDispatch === null ? null : { ...state.lastDispatch },
    protocolErrors: state.protocolErrors.slice(-5).map((entry) => ({
      agentId: entry.agentId,
      branch: entry.branch,
      rejected: entry.rejected,
    })),
  };
}

/* ------------------------------------------------------------------ *
 * Real DSH AgentFactory replacement (heartbeat orchestration agent)
 *
 * The factory below builds a genuine DSH Agent handle: it owns a Session from
 * ctx.sessions, is published through ctx.agents.enter/announce, and exposes the
 * SDK surface (id/session/ctx/options/model/inbox/status/cancel/whenIdle/
 * runMaintenance/send/followup/steer/inject). A heartbeat wake opens a real
 * turn/start ... turn/end pair; when a model route is configured it issues one
 * ctx.llm.stream request carrying the agent identity and the shared
 * orchestration state (roster / champion / forum / discussion / team /
 * experiment queue) and records the real assistant/message that consumes the
 * response. A wake without a model route settles an empty completed turn and
 * makes no request, which keeps the deterministic scheduler usable in profiles
 * that only need the orchestration state machine.
 * ------------------------------------------------------------------ */

const CANCEL_KINDS = new Set(['user', 'parent', 'hook', 'disposed']);
// The durable session format numbers turns and steps from 1: `turn/start` opens
// the next turn, and the first `step/start` of that turn is step 1. A stored log
// with step 0 is rejected as corrupt when the host replays it.
const STEP_INDEX = 1;
const INBOX_TARGETS = ['next-turn', 'next-step'];

const HEARTBEAT_SYSTEM = [
  'You are an AUTO SCIENTISTS heartbeat orchestrator.',
  'A deterministic scheduler wakes you for one orchestration turn over a shared state machine:',
  'discussion threads and votes, a team roster, an experiment log, a champion, a forum and per-agent experiment queues.',
  'Read the shared state in the user message and answer with the next concrete action for your role and branch.',
  'Answer with protocol actions, one per line: [DISCUSS-START] reason=..., [DISCUSS-MORE], [DISCUSS-DONE],',
  '[PROPOSAL] axis=... note=..., [ROSTER] team=... direction=... members=a,b, [RESULT] metric=... delta=... seed=... axis=...,',
  '[NOISE] l1=... l2=..., [DEAD-END] axis=... note=...',
  'The scheduler writes the accepted actions into the shared state before the next wake; an impossible action is rejected and reported.',
  'Do not invent experiments or results that are not in the shared state.',
].join(' ');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertFunction(value, label) {
  if (typeof value !== 'function') throw new TypeError(`${label} must be a function`);
}

// Empty plugin used to mint a per-agent Cordis fiber. Registering it gives the
// agent a context whose registrations (effects, listeners) are disposed together
// with the agent instead of leaking into the profile root context.
function agentScopePlugin() {}

function abortActivity(cause) {
  const detail = cause && cause.kind === 'hook' && typeof cause.reason === 'string' ? `: ${cause.reason}` : '';
  const error = new Error(`heartbeat agent activity was aborted (${cause && cause.kind ? cause.kind : 'unknown'}${detail})`);
  error.name = 'AbortError';
  return error;
}

function assertCancelCause(cause) {
  assertPlainObject(cause, 'cancel cause');
  if (!CANCEL_KINDS.has(cause.kind)) {
    throw new TypeError(`cancel cause.kind must be one of: ${[...CANCEL_KINDS].join(', ')}`);
  }
  if (cause.kind === 'hook') {
    assertNonEmptyString(cause.reason, 'cancel cause.reason');
  }
}

function normalizeCause(cause) {
  if (isPlainObject(cause) && CANCEL_KINDS.has(cause.kind)) {
    return cause.kind === 'hook' && typeof cause.reason === 'string'
      ? { kind: 'hook', reason: cause.reason }
      : { kind: cause.kind };
  }
  return { kind: 'user' };
}

function toFailure(error) {
  const message = error && typeof error.message === 'string' ? error.message : String(error);
  const code = error && typeof error.code === 'string' ? error.code : 'UNKNOWN';
  return { message, code };
}

function assertInboxMessage(message, label) {
  assertPlainObject(message, label);
  assertNonEmptyString(message.id, `${label}.id`);
  if (message.role !== 'user') {
    throw new TypeError(`${label}.role must be "user"`);
  }
  if (!Array.isArray(message.content)) {
    throw new TypeError(`${label}.content must be an array of content blocks`);
  }
  assertPlainObject(message.source, `${label}.source`);
}

function normalizeHeartbeatMessage(message) {
  if (isPlainObject(message) && message.role === 'user' && Array.isArray(message.content)) {
    const normalized = {
      id: typeof message.id === 'string' && message.id.length > 0 ? message.id : randomUUID(),
      role: 'user',
      content: message.content,
      source: isPlainObject(message.source) ? message.source : { kind: 'user' },
    };
    assertInboxMessage(normalized, 'heartbeat message');
    return normalized;
  }
  const text =
    typeof message === 'string'
      ? message
      : isPlainObject(message) && typeof message.text === 'string'
        ? message.text
        : '';
  if (text.length === 0) {
    throw new TypeError('heartbeat message must be a UserMessage or a non-empty string');
  }
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } };
}

function normalizeSelection(selection) {
  assertPlainObject(selection, 'model selection');
  assertNonEmptyString(selection.provider, 'model selection.provider');
  assertNonEmptyString(selection.model, 'model selection.model');
  const normalized = { provider: selection.provider, model: selection.model };
  if (selection.reasoningEffort !== undefined) {
    normalized.reasoningEffort = selection.reasoningEffort;
  }
  return Object.freeze(normalized);
}

/**
 * In-memory inbox with the DSH Inbox surface. The next-turn queue IS the
 * `inbox` array the SDK inspects (`Array.isArray(agent.inbox)`); the queue API
 * methods and the `nextTurn`/`nextStep` views are non-index own properties, so
 * the array stays a real array while still offering append/prepend/replace/
 * remove/splice/clear.
 */
function createInbox() {
  const nextTurn = [];
  const nextStep = [];
  const arraySplice = Array.prototype.splice;
  const listFor = (target) => {
    if (target === 'next-turn') return nextTurn;
    if (target === 'next-step') return nextStep;
    throw new TypeError(`inbox target must be 'next-turn' or 'next-step', got ${JSON.stringify(target)}`);
  };
  const locate = (messageId) => {
    for (const target of INBOX_TARGETS) {
      const index = listFor(target).findIndex((message) => message.id === messageId);
      if (index !== -1) return { target, index };
    }
    return undefined;
  };
  const define = (key, value) => {
    Object.defineProperty(nextTurn, key, { value, configurable: true, enumerable: false, writable: false });
  };
  Object.defineProperty(nextTurn, 'nextTurn', {
    get: () => Object.freeze([...nextTurn]),
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(nextTurn, 'nextStep', {
    get: () => Object.freeze([...nextStep]),
    configurable: true,
    enumerable: false,
  });
  define('clear', () => {
    nextStep.length = 0;
    nextTurn.length = 0;
  });
  define('append', (target, message) => {
    assertInboxMessage(message, 'inbox message');
    listFor(target).push(message);
  });
  define('prepend', (target, message) => {
    assertInboxMessage(message, 'inbox message');
    listFor(target).unshift(message);
  });
  define('replace', (messageId, message) => {
    assertNonEmptyString(messageId, 'message id');
    assertInboxMessage(message, 'replacement message');
    const found = locate(messageId);
    if (found === undefined) return false;
    listFor(found.target)[found.index] = message;
    return true;
  });
  define('remove', (messageId) => {
    assertNonEmptyString(messageId, 'message id');
    const found = locate(messageId);
    if (found === undefined) return false;
    arraySplice.call(listFor(found.target), found.index, 1);
    return true;
  });
  define('splice', (target, start, deleteCount, inserted = []) => {
    const list = listFor(target);
    if (!Number.isInteger(start)) throw new TypeError('inbox splice start must be an integer');
    if (!Number.isInteger(deleteCount)) throw new TypeError('inbox splice deleteCount must be an integer');
    if (!Array.isArray(inserted)) throw new TypeError('inbox splice inserted must be an array of messages');
    for (const message of inserted) assertInboxMessage(message, 'inbox message');
    return arraySplice.call(list, start, deleteCount, ...inserted);
  });
  const drain = () => {
    const turns = arraySplice.call(nextTurn, 0, nextTurn.length);
    const steps = arraySplice.call(nextStep, 0, nextStep.length);
    return [...turns, ...steps];
  };
  return { inbox: nextTurn, drain };
}

/**
 * Register a factory-owned agent identity in the shared state.
 *
 * A role requested through the agent's `meta` is authoritative: it overrides a
 * role the state inferred earlier (for example when an external seeder listed
 * the id as a team member before the agent was created). Every registered agent
 * owns a queue, so a later claim never fails on a missing queue.
 */
function registerOrchestrationAgent(state, agentId, requestedRole) {
  const requested =
    requestedRole === 'analyst' || requestedRole === 'experiment' ? requestedRole : undefined;
  const existing = state.agentRoles.get(agentId);
  if (!state.agentIds.includes(agentId)) state.agentIds.push(agentId);
  if (!state.queues.has(agentId)) {
    state.queues.set(agentId, { version: 0, items: [], claims: new Map() });
  }
  if (existing !== undefined) {
    if (requested !== undefined && requested !== existing) state.agentRoles.set(agentId, requested);
    return state.agentRoles.get(agentId);
  }
  const role = requested ?? 'analyst';
  state.agentRoles.set(agentId, role);
  return role;
}

function messageText(message) {
  const parts = [];
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function branchInstruction(branch) {
  switch (branch) {
    case 'discussion':
      return 'Participate in the discussion: open the thread with [DISCUSS-START] reason=<one line> when no trigger is active, post one [PROPOSAL] axis=<axis> note=<what you want tested> per direction, then vote [DISCUSS-MORE] or [DISCUSS-DONE]; the alphabetically last participating analyst consolidates the roster with [ROSTER] team=<id> direction=<text> members=<id,id> once a majority votes DISCUSS-DONE.';
    case 'no-team':
      return 'This agent is not on the roster yet; wait for the discussion to assign teams before claiming experiments.';
    case 'resume-result':
      return 'Publish the pending experiment result with [RESULT] metric=<number> delta=<number> seed=<integer> axis=<axis> against the reading the claim recorded, record the noise-aware promotion decision, then the claim is released.';
    default:
      return 'Claim the next queued experiment with its current queue version, run it, then publish [RESULT] metric=<number> delta=<number> seed=<integer> axis=<axis> so the outcome and the promotion decision reach the shared state; the claim is released with the result. Use [NOISE] l1=<number> l2=<number> for duplicate-seed pairs and [DEAD-END] axis=<axis> note=<why> for an exhausted direction.';
  }
}

/**
 * Render the shared orchestration state the wake hands to the model. The text
 * always contains the agent identity and the roster / champion / forum /
 * discussion / team / experiment state the paper mechanism operates on.
 */
function renderHeartbeatContext(state, agentId, { branch, inputs, dispatch = null }) {
  const role = state.agentRoles.get(agentId) ?? 'analyst';
  const team = teamOf(state, agentId);
  const queue = state.queues.get(agentId);
  const trigger = activeDiscussionTrigger(state);
  const tally = trigger === null ? null : tallyVotes(state, trigger.id);
  const roster = [...state.roster].map(
    ([teamId, entry]) => `${teamId} direction=${entry.direction} members=${entry.members.join(',')}`,
  );
  const recent = state.forum
    .slice(-6)
    .map(
      (post) =>
        `#${post.seq} ${post.author} ${post.kind}${post.threadId === null ? '' : ` (thread ${post.threadId})`}: ${post.body}`,
    );
  const experiments = state.experimentLog
    .slice(-3)
    .map(
      (entry) =>
        `${entry.agentId}/${entry.teamId ?? '-'} axis=${entry.axis ?? '-'} metric=${entry.metric} delta=${entry.delta ?? '-'} promoted=${entry.promoted}`,
    );
  const claims = queue === undefined ? [] : [...queue.claims.keys()];
  const input = inputs.map((message) => messageText(message).slice(0, 400)).filter((text) => text.length > 0);
  const brief = analystBrief(state, team);
  const briefLine =
    role === 'analyst'
      ? `- analyst brief: coverage=${brief.coverage} priors=${
          brief.priors.length === 0
            ? 'none yet'
            : brief.priors.map((prior) => `${prior.axis}:n=${prior.n},meanDelta=${prior.meanDelta === null ? '-' : prior.meanDelta.toFixed(3)}`).join(' ')
        } queued=${brief.queued.length === 0 ? 'none' : brief.queued.join(',')} deadEnds=${
          brief.deadEnds.length === 0 ? 'none' : brief.deadEnds.join(',')
        } ambition quota=${brief.quota} proposals per experiment agent`
      : `- experiment workload: ${brief.pendingPerAgent.length === 0 ? 'no experiment agent on this team' : brief.pendingPerAgent.map((slot) => `${slot.agentId}=${slot.pending}/${brief.quota}`).join(',')}`;
  const lines = [
    `Heartbeat wake for agent ${agentId} (role ${role}, branch ${branch}, team ${team ?? 'unassigned'}).`,
    `Task: ${state.taskSpec.length > 0 ? state.taskSpec : '(no task specification configured)'}`,
    'Shared orchestration state:',
    `- roster: ${roster.length === 0 ? 'empty - the team roster has not been formed yet' : roster.join(' | ')}`,
    `- champion: ${state.champion === null ? 'none' : JSON.stringify(state.champion)}`,
    `- discussion: ${
      trigger === null
        ? 'no active discussion trigger'
        : `${trigger.id} opened by ${trigger.author} (${trigger.body}); votes done=${tally.done} more=${tally.more} majorityDone=${tally.majorityDone}`
    }`,
    `- forum: ${recent.length === 0 ? 'no posts yet' : `latest ${recent.length} of ${state.forum.length} posts`}`,
    ...recent.map((line) => `  ${line}`),
    `- experiment log: ${experiments.length === 0 ? 'no experiments recorded' : experiments.join(' | ')}`,
    `- experiment queue: version=${queue === undefined ? 0 : queue.version} pending=${queue === undefined ? 0 : queue.items.length} claims=${claims.length === 0 ? 'none' : claims.join(',')}`,
    briefLine,
    `- stagnation: ${isStagnant(state) ? 'stagnant (the last 10 experiments promoted nothing)' : 'not stagnant'}`,
    `- noise floor: ${state.noise.sigma === null ? 'uncalibrated (conservative sentinel)' : `${state.noise.sigma}${state.noise.locked ? ' (locked)' : ' (calibrating)'}`}`,
    `- dispatch: ${describeDispatch(dispatch)}`,
    `- wake input: ${input.length === 0 ? '(none; this was an empty heartbeat wake)' : input.join(' | ')}`,
    `Next action for this branch: ${branchInstruction(branch)}`,
  ];
  return lines.join('\n');
}

function textChunksRecord(text) {
  if (text.length === 0) return [];
  return [{ type: 'text-chunks', time0: Date.now(), index: 0, dt: [0], texts: [text] }];
}

// A replacement agent loop still owns the session's native request epoch: hosts
// fold the latest `request/header` event to learn which model, controls, and
// tool surface a turn ran under, and fold `request/context` for the resolved
// route. These two helpers reproduce the canonical forms of the native loop so
// the header it logs and the header this loop logs compare equal.
function canonicalRequestHeader(header) {
  const adapterDefaults = header.adapterDefaults;
  const keepDefaults =
    adapterDefaults !== undefined &&
    (adapterDefaults.reasoningEffort === true || adapterDefaults.maxTokens === true);
  return {
    config: header.config,
    ...(keepDefaults ? { adapterDefaults } : {}),
    ...(header.tools !== undefined && header.tools.length > 0 ? { tools: header.tools } : {}),
  };
}

function sameCallConfig(a, b) {
  if (
    a.provider !== b.provider ||
    a.model !== b.model ||
    a.reasoningEffort !== b.reasoningEffort ||
    a.temperature !== b.temperature ||
    a.maxTokens !== b.maxTokens
  ) {
    return false;
  }
  if (a.stop === undefined || b.stop === undefined) return a.stop === b.stop;
  return a.stop.length === b.stop.length && a.stop.every((value, index) => value === b.stop[index]);
}

/** Field-wise equality over canonical request headers (tool schemas in order). */
function requestHeaderEquals(a, b) {
  if (!sameCallConfig(a.config ?? {}, b.config ?? {})) return false;
  if ((a.adapterDefaults?.reasoningEffort ?? false) !== (b.adapterDefaults?.reasoningEffort ?? false)) return false;
  if ((a.adapterDefaults?.maxTokens ?? false) !== (b.adapterDefaults?.maxTokens ?? false)) return false;
  const at = a.tools ?? [];
  const bt = b.tools ?? [];
  return at.length === bt.length && at.every((tool, index) => JSON.stringify(tool) === JSON.stringify(bt[index]));
}

/** Build the Agent handle bound to `session` (a real Session from ctx.sessions). */
function createHeartbeatAgent(agentCtx, session, { sharedState, agentId, agentOptions, llm }) {
  const options = isPlainObject(agentOptions) ? { ...agentOptions } : {};
  const { inbox, drain } = createInbox();
  const active = new Set();
  const idleWaiters = [];
  let maintenance = null;
  let recordedSelection;
  let disposed = false;
  let turnCounter = 0;
  let pending = 0;
  // Whether this loop instance logged its first request header yet; the native
  // loop distinguishes `initial` from `resume` by exactly this flag.
  let requestHeaderLogged = false;
  let chain = Promise.resolve();

  for (const event of session.snapshotEvents()) {
    if (event.type === 'model/selection') recordedSelection = normalizeSelection(event.data);
  }

  const idle = () => pending === 0 && maintenance === null;
  const notifyIdle = () => {
    if (!idle()) return;
    while (idleWaiters.length > 0) idleWaiters.shift()();
  };
  const whenIdle = () => (idle() ? Promise.resolve() : new Promise((resolve) => idleWaiters.push(resolve)));

  const model = {
    current() {
      if (recordedSelection !== undefined) return recordedSelection;
      if (typeof options.provider === 'string' && typeof options.model === 'string') {
        return normalizeSelection({
          provider: options.provider,
          model: options.model,
          ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        });
      }
      return undefined;
    },
    select(selection) {
      const next = normalizeSelection(selection);
      const current = model.current();
      if (
        current !== undefined &&
        current.provider === next.provider &&
        current.model === next.model &&
        current.reasoningEffort === next.reasoningEffort
      ) {
        return;
      }
      session.append('model/selection', { ...next });
      recordedSelection = next;
    },
  };

  const executeTurn = async () => {
    if (disposed) return undefined;
    const controller = new AbortController();
    const turn = (turnCounter += 1);
    active.add(controller);
    const cause = () => normalizeCause(controller.signal.reason);
    let started = false;
    let settled = false;
    const end = (reason) => {
      if (settled) return;
      settled = true;
      session.append('turn/end', { turn, reason });
    };
    try {
      session.append('turn/start', { turn });
      started = true;
      const inputs = drain();
      for (const message of inputs) {
        session.append('user/message', message, { surfaceOp: 'append' });
      }
      if (controller.signal.aborted) {
        end({ kind: 'aborted', reason: cause() });
        throw abortActivity(controller.signal.reason);
      }
      const branch = decideBranch(sharedState, agentId);
      const route = model.current();
      // An empty wake still opens and settles a real turn, but never calls the
      // model; the same holds when the profile configures no model route.
      if (inputs.length === 0 || route === undefined) {
        end({ kind: 'completed' });
        return { turn, branch, modelRequest: false };
      }
      // The branch the shared state selected controls the DSH call itself:
      // dispatching claims the experiment with a bounded optimistic retry, or
      // stops the wake before any request is issued (paper Alg. 3: an
      // experiment agent returns when the queue holds nothing claimable).
      const dispatch = planHeartbeatDispatch(sharedState, agentId, branch);
      sharedState.lastDispatch = {
        agentId,
        role: dispatch.role,
        branch: dispatch.branch,
        action: dispatch.action,
        claimed: dispatch.claimed,
        version: dispatch.version,
        reason: dispatch.reason,
        turn,
        at: Date.now(),
      };
      if (dispatch.action === 'stop') {
        end({ kind: 'completed' });
        return { turn, branch, modelRequest: false, dispatch };
      }
      session.append('step/start', { turn, step: STEP_INDEX });
      const context = renderHeartbeatContext(sharedState, agentId, { branch, inputs, dispatch });
      const config = {
        provider: route.provider,
        model: route.model,
        ...(Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? { maxTokens: options.maxTokens } : {}),
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      };
      // Log the native request epoch before the call: the host folds
      // `request/header` for model/tool attribution and `request/context` for the
      // resolved route, so a replaced loop that skips them leaves the session
      // without a native request header at all.
      const header = canonicalRequestHeader({ config });
      const baseline = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
      if (!requestHeaderLogged) {
        requestHeaderLogged = true;
        session.append('request/header', { header, reason: baseline === undefined ? 'initial' : 'resume' });
      } else if (baseline === undefined || !requestHeaderEquals(baseline, header)) {
        session.append('request/header', { header, reason: 'change' });
      }
      if (typeof session.requestContext === 'function') {
        const routeContext = { provider: config.provider, model: config.model };
        const previousRoute = session.requestContext();
        if (
          previousRoute?.provider !== routeContext.provider ||
          previousRoute.model !== routeContext.model
        ) {
          session.append('request/context', routeContext);
        }
      }
      const request = {
        provider: route.provider,
        model: route.model,
        system: HEARTBEAT_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text: context }] }],
        maxTokens: Number.isInteger(options.maxTokens) && options.maxTokens > 0 ? options.maxTokens : 1024,
        signal: controller.signal,
      };
      if (route.reasoningEffort !== undefined) request.reasoningEffort = route.reasoningEffort;
      let text = '';
      let finish;
      let failure;
      try {
        for await (const chunk of llm.stream(request)) {
          if (controller.signal.aborted) throw abortActivity(controller.signal.reason);
          if (!isPlainObject(chunk)) continue;
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
            text += chunk.text;
          } else if (
            chunk.type === 'block-end' &&
            isPlainObject(chunk.block) &&
            chunk.block.type === 'text' &&
            typeof chunk.block.text === 'string' &&
            text.length === 0
          ) {
            text = chunk.block.text;
          } else if (chunk.type === 'finish' && isPlainObject(chunk.reason)) {
            finish = chunk.reason;
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          session.append('step/end', { turn, step: STEP_INDEX });
          end({ kind: 'aborted', reason: cause() });
          throw abortActivity(controller.signal.reason);
        }
        failure = toFailure(error);
      }
      if (failure === undefined && finish !== undefined && (finish.kind === 'error' || finish.kind === 'aborted')) {
        failure =
          isPlainObject(finish.failure) && typeof finish.failure.message === 'string'
            ? {
                message: finish.failure.message,
                code: typeof finish.failure.code === 'string' ? finish.failure.code : 'UNKNOWN',
              }
            : { message: `model stream ended with reason ${String(finish.kind)}`, code: 'UNKNOWN' };
      }
      if (failure !== undefined) {
        session.append('step/end', { turn, step: STEP_INDEX });
        end({ kind: 'error', error: failure });
        throw Object.assign(new Error(failure.message), { code: failure.code });
      }
      const message = {
        id: randomUUID(),
        role: 'assistant',
        content: text.length === 0 ? [] : [{ type: 'text', text }],
        source: { kind: 'model', provider: route.provider, model: route.model },
      };
      // The reply belongs to the step that requested it, so it is committed
      // before `step/end`, as the native loop does.
      const reply = { turn, step: STEP_INDEX, message, stream: textChunksRecord(text) };
      session.append('assistant/message', reply, { surfaceOp: 'append' });
      session.append('step/end', { turn, step: STEP_INDEX });
      // The model reply is the only handle a turn has on the shared state:
      // protocol actions are committed before the turn settles, so the next
      // heartbeat really dispatches on this turn's decisions. A malformed
      // reply is recorded, never thrown out of the turn.
      let protocol;
      try {
        protocol = commitProtocolActions(sharedState, { agentId, text, branch });
      } catch (error) {
        protocol = {
          committed: [],
          rejected: [{ kind: 'COMMIT', reason: errorMessage(error) }],
          actions: 0,
        };
      }
      end({ kind: 'completed' });
      return { turn, branch, modelRequest: true, dispatch, protocol };
    } catch (error) {
      // Never leave a started turn open, including session append failures.
      if (started && !settled) {
        end(
          controller.signal.aborted
            ? { kind: 'aborted', reason: cause() }
            : { kind: 'error', error: toFailure(error) },
        );
      }
      throw error;
    } finally {
      active.delete(controller);
      notifyIdle();
    }
  };

  const enqueue = (target, message) => {
    if (disposed) throw new Error('heartbeat agent has been disposed');
    inbox.append(target, message);
  };

  // Wake the agent: serialized behind any running turn. During maintenance the
  // request is parked until maintenance settles, as in the native loop.
  const wake = () => {
    if (disposed) return Promise.resolve();
    if (maintenance !== null) {
      maintenance.wakeRequested = true;
      return Promise.resolve();
    }
    pending += 1;
    const run = chain.then(() => executeTurn());
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      pending -= 1;
      notifyIdle();
    });
  };

  const agent = {
    id: session.id,
    session,
    ctx: agentCtx,
    options,
    model,
    inbox,
    get status() {
      return pending > 0 || maintenance !== null ? 'running' : 'idle';
    },
    cancel(cancelCause = { kind: 'user' }, cancelOptions = {}) {
      assertCancelCause(cancelCause);
      if (!isPlainObject(cancelOptions)) throw new TypeError('cancel options must be a plain object');
      for (const controller of [...active]) {
        controller.abort(cancelCause);
      }
      if (maintenance !== null) maintenance.abort(cancelCause);
      if (cancelOptions.keepInbox !== true) inbox.clear();
    },
    whenIdle,
    runMaintenance(task) {
      assertFunction(task, 'maintenance task');
      if (disposed) throw new Error('heartbeat agent has been disposed');
      if (!idle()) {
        throw new Error('runMaintenance() requires the idle phase: wait for whenIdle() or cancel() active work first');
      }
      const controller = new AbortController();
      maintenance = controller;
      let outcome;
      try {
        outcome = Promise.resolve(task(controller.signal));
      } catch (error) {
        outcome = Promise.reject(error);
      }
      return outcome.finally(() => {
        const wakeRequested = controller.wakeRequested === true && !controller.signal.aborted && !disposed;
        if (maintenance === controller) maintenance = null;
        if (wakeRequested) void wake();
        notifyIdle();
      });
    },
    send(message, target = 'next-step', wakeup = true) {
      enqueue(target, normalizeHeartbeatMessage(message));
      if (wakeup !== true) return undefined;
      return wake();
    },
    followup(message) {
      enqueue('next-turn', normalizeHeartbeatMessage(message));
      return wake();
    },
    steer(message) {
      enqueue('next-step', normalizeHeartbeatMessage(message));
      return wake();
    },
    inject(message) {
      enqueue('next-step', normalizeHeartbeatMessage(message));
      return undefined;
    },
    run(input) {
      if (input === undefined) return wake();
      return agent.followup(input);
    },
  };

  const close = async () => {
    if (disposed) {
      await whenIdle();
      return;
    }
    disposed = true;
    const cause = { kind: 'disposed' };
    for (const controller of [...active]) {
      controller.abort(cause);
    }
    if (maintenance !== null) maintenance.abort(cause);
    await whenIdle();
  };

  return { agent, close };
}

/**
 * Heartbeat AgentFactory installed by this plugin. Each created agent owns a
 * live DSH session and is published in the host agent registry, so
 * `ctx.agents.create()` returns a handle the host can observe, wake, cancel and
 * dispose. `resume` is rejected: the shared orchestration state is in memory, so
 * there is no persisted session state to restore.
 *
 * `host` is the context this plugin was applied to. The registry hands the
 * factory its OWN context when it calls `createAgent`, and Cordis only resolves
 * services a context has injected, so session/effect/plugin services must come
 * from the plugin context (`inject = ['agents', 'sessions', 'llm']`) instead.
 */
export function createHeartbeatFactory(config = {}, host = null) {
  const taskSpec = typeof config?.taskSpec === 'string' ? config.taskSpec : '';
  const configuredAgents = Array.isArray(config?.agents) ? config.agents : [];
  const sharedState = createSharedState({ taskSpec, agents: configuredAgents });

  async function createAgent(ownerCtx, options = {}) {
    assertPlainObject(ownerCtx, 'owner context');
    assertPlainObject(options, 'agent options');
    assertNonEmptyString(options.sessionId, 'options.sessionId');
    const services = host ?? ownerCtx;
    if (!isPlainObject(services)) throw new TypeError('a DSH context is required to create a heartbeat agent');
    assertFunction(services.plugin, 'context.plugin');
    assertFunction(services.effect, 'context.effect');

    const sessions = services.sessions;
    if (
      !sessions ||
      typeof sessions.prepare !== 'function' ||
      typeof sessions.enter !== 'function' ||
      typeof sessions.announce !== 'function'
    ) {
      throw new Error(
        'dsh-autoscientists-heartbeat requires the DSH sessions service (ctx.sessions.prepare/enter/announce) to own its agent session',
      );
    }
    const agents = services.agents;
    if (!agents || typeof agents.enter !== 'function' || typeof agents.announce !== 'function') {
      throw new Error(
        'dsh-autoscientists-heartbeat requires the DSH agent registry (ctx.agents.enter/announce) to publish its agent',
      );
    }
    const llm = services.llm;
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('dsh-autoscientists-heartbeat requires the DSH llm service (ctx.llm.stream) to drive heartbeat turns');
    }
    if (typeof agents.get === 'function' && agents.get(options.sessionId) !== undefined) {
      throw new Error(`an agent with id ${options.sessionId} is already registered`);
    }
    if (typeof sessions.get === 'function' && sessions.get(options.sessionId) !== undefined) {
      throw new Error(`a session with id ${options.sessionId} already exists`);
    }

    const meta = isPlainObject(options.meta) ? options.meta : {};
    const orchestrationAgentId =
      typeof meta.agentId === 'string' && meta.agentId.length > 0 ? meta.agentId : options.sessionId;
    registerOrchestrationAgent(sharedState, orchestrationAgentId, meta.role);

    // Session headers only accept their documented fields; cwd must be a real
    // absolute directory, so fall back to the process cwd when the caller
    // supplies none (the SDK does not always pass one).
    const sessionMeta = {};
    if (typeof meta.cwd === 'string' && meta.cwd.length > 0) sessionMeta.cwd = meta.cwd;
    for (const key of ['parentSession', 'createdAt', 'isSeeded', 'origin', 'delegationDepth', 'agentPreset']) {
      if (meta[key] !== undefined) sessionMeta[key] = meta[key];
    }
    if (sessionMeta.cwd === undefined) sessionMeta.cwd = process.cwd();

    const session = sessions.prepare(options.sessionId, { meta: sessionMeta });
    // A session that only lives in memory cannot be read again: the host session
    // corpus lists durable logs, so a replaced loop must take the persistence
    // write handle for its own session exactly like the native loop does. The
    // backend then routes every later `session/event` into that handle, which is
    // what makes the heartbeat session inspectable after the agent is disposed.
    const persistence = typeof services.get === 'function' ? services.get('sessionPersistence') : undefined;
    let stored;
    if (persistence && typeof persistence.create === 'function') {
      stored = {
        handle: await persistence.create(session.header, { inheritedEventCount: session.inheritedEventCount }),
        storedCount: 0,
      };
    }
    let detachSession;
    try {
      detachSession = sessions.enter(session);
      sessions.announce(session);
    } catch (error) {
      if (typeof detachSession === 'function') detachSession();
      if (stored) await stored.handle.close().catch(() => {});
      throw error;
    }
    if (stored) {
      // Anything the prepared session already holds (constructor seed) must be
      // stored before the live routing takes over the remainder of the log.
      const seeded = session.snapshotEvents();
      if (seeded.length > 0) await stored.handle.append([...seeded]);
      stored.storedCount = seeded.length;
    }

    const scopeFiber = services.plugin(agentScopePlugin);
    const built = createHeartbeatAgent(scopeFiber.ctx, session, {
      sharedState,
      agentId: orchestrationAgentId,
      agentOptions: options.agentOptions,
      llm,
    });

    let detachAgent;
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await built.close();
      // Closing the write handle drains every routed live event and materializes
      // the durable log, so the session is readable after this agent is gone.
      if (stored) await stored.handle.close().catch(() => {});
      if (typeof detachAgent === 'function') detachAgent();
      detachSession();
      const disposal = Promise.resolve(scopeFiber.dispose());
      await disposal;
      while (scopeFiber.inertia !== undefined) {
        await scopeFiber.inertia;
      }
    };

    try {
      detachAgent = agents.enter(built.agent);
      await agents.announce(built.agent, 'startup', options.signal);
    } catch (error) {
      await close();
      throw error;
    }

    let removeEffect;
    try {
      // The owning fiber tears the agent down on unload, in one ordered chain.
      removeEffect = services.effect(() => () => close());
    } catch (error) {
      await close();
      throw error;
    }

    return {
      agent: built.agent,
      async dispose() {
        await close();
        const detachEffect = removeEffect;
        removeEffect = () => {};
        detachEffect();
      },
    };
  }

  return {
    createAgent,
    sharedState,
    async resume() {
      throw new Error(
        'dsh-autoscientists-heartbeat cannot resume: the heartbeat scheduler keeps shared orchestration state in memory and persists no agent session state; create a fresh agent instead',
      );
    },
  };
}

export function apply(ctx, config = {}) {
  if (!isPlainObject(ctx)) {
    throw new TypeError('ctx is required');
  }
  if (!ctx.agents || typeof ctx.agents.setFactory !== 'function') {
    throw new Error('dsh-autoscientists-heartbeat requires the DSH agents service (ctx.agents.setFactory)');
  }
  if (typeof ctx.provide !== 'function') {
    throw new Error('dsh-autoscientists-heartbeat requires a Cordis context (ctx.provide) to publish its scheduler');
  }
  const factory = createHeartbeatFactory(config, ctx);

  // The AgentFactory alone keeps the orchestration state in a closure that no
  // other fiber can reach: a host could not inspect the roster, the queues or
  // the champion, and no model reply could be written back. Publishing the
  // scheduler as a plugin-owned service makes the SAME state object reachable
  // from the host context (ctx.reflect.get('autoscientists')), so the heartbeat
  // scheduler is host-observable and host-drivable instead of being an isolated
  // replacement loop.
  const service = {
    name: 'autoscientists-heartbeat',
    sharedState: factory.sharedState,
    createAgent: factory.createAgent,
    resume: factory.resume,
    /** Read-only snapshot of the shared orchestration state. */
    describe() {
      return describeSharedState(factory.sharedState);
    },
    /** Branch the shared state selects for this agent right now. */
    branchOf(agentId) {
      return decideBranch(factory.sharedState, agentId);
    },
    /** What a wake of this agent would be allowed to do, without running it. */
    plan(agentId, branch) {
      const resolved = branch ?? decideBranch(factory.sharedState, agentId);
      return planHeartbeatDispatch(factory.sharedState, agentId, resolved);
    },
    /** Host-side protocol entry: write one model reply into the shared state. */
    commit(agentId, text) {
      return commitProtocolActions(factory.sharedState, { agentId, text, branch: null });
    },
    /** Thread-safe rotation helper over the registered orchestration agents. */
    nextAgent(currentId) {
      return nextAgent(factory.sharedState, currentId ?? null);
    },
  };
  ctx.effect(() => {
    try {
      return ctx.provide('autoscientists', service);
    } catch (err) {
      throw new Error(
        `dsh-autoscientists-heartbeat could not publish its scheduler service: ${String(
          err && err.message ? err.message : err,
        )}`,
      );
    }
  });
  ctx.effect(() => {
    try {
      return ctx.agents.setFactory(factory);
    } catch (err) {
      // A second AgentFactory means the native agent loop is still mounted: this
      // entry must be installed with harness.replaces=['@deepseek-ai/dsh-agent-loop'].
      throw new Error(
        `dsh-autoscientists-heartbeat could not mount its AgentFactory: ${String(
          err && err.message ? err.message : err,
        )}; install this entry with harness.replaces=['@deepseek-ai/dsh-agent-loop']`,
      );
    }
  });
  return factory;
}