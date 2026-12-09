// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'drugmcts-reward-feedback';
export const inject = ['systemPrompt'];

const PREFIX = 'drugmctsReward';
const SERVICE_KEY = 'drugmctsRewardService';
const CONTEXT_NAME = 'drugmctsRewardStats';
const SECTION_NAME = 'drugmctsRewardSummary';
const DEFAULT_SAMPLES = 4;
const DEFAULT_EXPLORATION = Math.SQRT2;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function assertNonEmptyString(v, label) {
  if (typeof v !== 'string' || v.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return v;
}

function assertPositiveInt(v, label) {
  if (!Number.isInteger(v) || v <= 0) {
    throw new TypeError(`${label} must be a positive integer`);
  }
  return v;
}

function clamp01(x) {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

/**
 * Relative reward: frequency of the modal answer among sampled answers.
 * Ties are broken deterministically by first appearance order.
 */
export function relativeReward(answers) {
  if (!Array.isArray(answers) || answers.length === 0) {
    throw new TypeError('answers must be a non-empty array');
  }
  const counts = new Map();
  const order = [];
  for (const a of answers) {
    const key = typeof a === 'string' ? a.trim() : JSON.stringify(a);
    if (key === '') {
      throw new TypeError('answers must not contain empty entries');
    }
    if (!counts.has(key)) {
      counts.set(key, 0);
      order.push(key);
    }
    counts.set(key, counts.get(key) + 1);
  }
  let bestKey = order[0];
  let bestCount = counts.get(bestKey);
  for (const key of order) {
    const c = counts.get(key);
    if (c > bestCount) {
      bestKey = key;
      bestCount = c;
    }
  }
  return {
    modalAnswer: bestKey,
    modalCount: bestCount,
    total: answers.length,
    reward: bestCount / answers.length,
  };
}

/**
 * Absolute reward: fraction of affirmative verdicts.
 * Accepts booleans or the strings 'yes'/'no' (case-insensitive).
 */
export function absoluteReward(verdicts) {
  if (!Array.isArray(verdicts) || verdicts.length === 0) {
    throw new TypeError('verdicts must be a non-empty array');
  }
  let yes = 0;
  for (const v of verdicts) {
    if (typeof v === 'boolean') {
      if (v) yes += 1;
      continue;
    }
    if (typeof v === 'string') {
      const t = v.trim().toLowerCase();
      if (t === 'yes') {
        yes += 1;
      } else if (t === 'no') {
        // counted as negative
      } else {
        throw new TypeError(`unrecognized verdict: ${v}`);
      }
      continue;
    }
    throw new TypeError('verdicts must be booleans or yes/no strings');
  }
  return { yesCount: yes, total: verdicts.length, reward: yes / verdicts.length };
}

/**
 * Final reward = arithmetic mean of relative and absolute reward.
 */
export function finalReward(rel, abs) {
  if (typeof rel !== 'number' || Number.isNaN(rel)) {
    throw new TypeError('relative reward must be a number');
  }
  if (typeof abs !== 'number' || Number.isNaN(abs)) {
    throw new TypeError('absolute reward must be a number');
  }
  return clamp01((clamp01(rel) + clamp01(abs)) / 2);
}

/**
 * UCT score for a child node given parent visit count.
 */
export function uctScore(node, parentVisits, exploration = DEFAULT_EXPLORATION) {
  if (!isPlainObject(node)) {
    throw new TypeError('node must be an object');
  }
  const visits = node.visits;
  const value = node.value;
  if (!Number.isInteger(visits) || visits < 0) {
    throw new TypeError('node.visits must be a non-negative integer');
  }
  if (typeof value !== 'number' || Number.isNaN(value)) {
    throw new TypeError('node.value must be a number');
  }
  if (!Number.isInteger(parentVisits) || parentVisits < 0) {
    throw new TypeError('parentVisits must be a non-negative integer');
  }
  if (typeof exploration !== 'number' || Number.isNaN(exploration) || exploration < 0) {
    throw new TypeError('exploration must be a non-negative number');
  }
  if (visits === 0) {
    return Number.POSITIVE_INFINITY;
  }
  const exploit = value / visits;
  const explore = exploration * Math.sqrt(Math.log(Math.max(parentVisits, 1)) / visits);
  return exploit + explore;
}

/**
 * Backpropagate a reward along an ancestor path (leaf first, root last).
 * Mutates the provided node objects in place and returns them.
 */
export function backpropagate(path, reward) {
  if (!Array.isArray(path) || path.length === 0) {
    throw new TypeError('path must be a non-empty array of nodes');
  }
  if (typeof reward !== 'number' || Number.isNaN(reward)) {
    throw new TypeError('reward must be a number');
  }
  const r = clamp01(reward);
  for (const node of path) {
    if (!isPlainObject(node)) {
      throw new TypeError('each path element must be an object');
    }
    const visits = Number.isInteger(node.visits) ? node.visits : 0;
    const value = typeof node.value === 'number' && !Number.isNaN(node.value) ? node.value : 0;
    node.visits = visits + 1;
    node.value = value + r;
  }
  return path;
}

/**
 * Score a single rollout from raw sampled answers and verdicts.
 */
export function scoreRollout({ answers, verdicts }) {
  const rel = relativeReward(answers);
  const abs = absoluteReward(verdicts);
  const reward = finalReward(rel.reward, abs.reward);
  return {
    relative: rel.reward,
    absolute: abs.reward,
    reward,
    modalAnswer: rel.modalAnswer,
    modalCount: rel.modalCount,
    yesCount: abs.yesCount,
    samples: rel.total,
  };
}

function createLedger() {
  return {
    rollouts: [],
    totalReward: 0,
    totalRollouts: 0,
    lastReward: null,
  };
}

function summarize(ledger) {
  const mean = ledger.totalRollouts === 0 ? 0 : ledger.totalReward / ledger.totalRollouts;
  return {
    rollouts: ledger.totalRollouts,
    meanReward: mean,
    lastReward: ledger.lastReward,
  };
}

export function apply(ctx, config = {}) {
  const samples = Number.isInteger(config.samples) && config.samples > 0 ? config.samples : DEFAULT_SAMPLES;
  const exploration = typeof config.exploration === 'number' && config.exploration >= 0 ? config.exploration : DEFAULT_EXPLORATION;

  const ledgers = new Map();

  function ledgerFor(sessionId) {
    let l = ledgers.get(sessionId);
    if (!l) {
      l = createLedger();
      ledgers.set(sessionId, l);
    }
    return l;
  }

  const service = {
    samples,
    exploration,
    scoreRollout,
    relativeReward,
    absoluteReward,
    finalReward,
    uctScore,
    backpropagate,
    record(sessionId, { answers, verdicts, path }) {
      assertNonEmptyString(sessionId, 'sessionId');
      const scored = scoreRollout({ answers, verdicts });
      const ledger = ledgerFor(sessionId);
      ledger.rollouts.push(scored);
      ledger.totalReward += scored.reward;
      ledger.totalRollouts += 1;
      ledger.lastReward = scored.reward;
      if (path) {
        backpropagate(path, scored.reward);
      }
      return scored;
    },
    stats(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      return summarize(ledgerFor(sessionId));
    },
    reset(sessionId) {
      assertNonEmptyString(sessionId, 'sessionId');
      ledgers.set(sessionId, createLedger());
    },
  };

  ctx.provide(SERVICE_KEY, service);

  if (ctx.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
    ctx.systemPrompt.context({
      name: CONTEXT_NAME,
      order: 900,
      text: () => {
        const parts = [];
        for (const [sessionId, ledger] of ledgers) {
          const s = summarize(ledger);
          parts.push(
            `session=${sessionId} rollouts=${s.rollouts} meanReward=${s.meanReward.toFixed(4)} lastReward=${s.lastReward === null ? 'none' : s.lastReward.toFixed(4)}`
          );
        }
        if (parts.length === 0) {
          return 'No rollout rewards recorded yet.';
        }
        return `Rollout reward statistics (relative+absolute mean):\n${parts.join('\n')}`;
      },
    });
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      const sessionId = session.id || session.sessionId;
      if (!sessionId) return;
      if (event.type === 'session/start') {
        ledgerFor(sessionId);
      }
    });
  }

  return service;
}

export default { name, inject, apply };
