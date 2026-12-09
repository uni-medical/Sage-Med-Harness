// LOCKED: false
// LOCKED: false
/**
 * BioDiscoveryAgent critic/evaluation feedback.
 *
 * Deterministic evaluation loop described by BioDiscoveryAgent (ICLR 2025):
 * a gene batch is proposed, an LLM critic rewrites it, the revision is
 * validated (HGNC-style symbols, no duplicates, no already-tested genes) and a
 * rejected revision falls back to the original batch. Measured phenotypic
 * scores produce per-round and cumulative hit ratios (a hit is score >
 * threshold). The feedback is exposed to the model through a real DSH runtime
 * context scoped to the agent's own session.
 *
 * The plugin is a pure extension service: it does not replace the agent loop,
 * the model adapter, or tool execution.
 */
export const name = 'biodiscovery-critic-eval';
export const inject = [];

const GENE_RE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*$/;
const MAX_GENE_LEN = 32;
const FEEDBACK_CONTEXT = 'biodiscovery-critic-eval:feedback';
const MAX_VISIBLE_HITS = 40;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function normalizeGene(raw) {
  if (typeof raw !== 'string') return null;
  const g = raw.trim().toUpperCase();
  if (!g || g.length > MAX_GENE_LEN) return null;
  if (!GENE_RE.test(g)) return null;
  return g;
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Parse a numbered gene list such as "1. MAPK1, 2. NFKB1" or a bare
 * comma separated list. Returns { genes, invalid, duplicates }.
 */
export function parseGeneList(text) {
  if (typeof text !== 'string') {
    throw new TypeError('parseGeneList expects a string');
  }
  const cleaned = text.replace(/\r/g, ' ').replace(/\n/g, ',');
  const parts = cleaned.split(',');
  const genes = [];
  const invalid = [];
  const seen = new Set();
  const duplicates = [];
  for (const part of parts) {
    let token = part.trim();
    if (!token) continue;
    token = token.replace(/^\d+\s*[.):]\s*/, '').trim();
    if (!token) continue;
    const g = normalizeGene(token);
    if (!g) {
      invalid.push(token);
      continue;
    }
    if (seen.has(g)) {
      duplicates.push(g);
      continue;
    }
    seen.add(g);
    genes.push(g);
  }
  return { genes, invalid, duplicates };
}

/**
 * Build the critic prompt described in the paper (Appendix D.1).
 * Deterministic string assembly only.
 */
export function buildCriticPrompt({
  researchProblem,
  batchSize,
  testedGenes = [],
  hitGenes = [],
  candidateBatch = [],
} = {}) {
  if (typeof researchProblem !== 'string' || !researchProblem.trim()) {
    throw new TypeError('researchProblem must be a non-empty string');
  }
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new TypeError('batchSize must be a positive integer');
  }
  const tested = Array.isArray(testedGenes) ? testedGenes.map((g) => String(g).toUpperCase()) : [];
  const hits = Array.isArray(hitGenes) ? hitGenes.map((g) => String(g).toUpperCase()) : [];
  const batch = Array.isArray(candidateBatch) ? candidateBatch.map((g) => String(g).toUpperCase()) : [];
  const lines = [];
  lines.push('You are a scientist working on problems in drug discovery.');
  lines.push(`Research Problem: ${researchProblem.trim()}`);
  if (tested.length) {
    lines.push(`All tested genes so far: ${tested.join(', ')}`);
  }
  if (hits.length) {
    lines.push(`The results for the hits are: ${hits.join(', ')}`);
  }
  lines.push('Now for the next round of experiment your students are planning on testing the following genes:');
  lines.push(`[${batch.map((g) => `'${g}'`).join(', ')}]`);
  lines.push('As an advisor, please critique this plan and suggest some changes to it. Use this format:');
  lines.push('1. Critique: include all relevant details of the critique.');
  lines.push(
    `2. Updated Solution: Give an updated selection of ${batchSize} genes based on the critique separated by commas in this format:: 1. <Gene name 1>, 2. <Gene name 2> ...`
  );
  lines.push(
    'Try to first focus a lot on trying very diverse genes to get a sense of which types of genes affect the research problem the most. From the observations, update your beliefs quickly and smartly and then double down on genes that you think shall be hits in order to increase the cumulative hit rate.'
  );
  lines.push('Please do not critique/make a lot of changes if there is no need to make a change.');
  return lines.join('\n');
}

/**
 * Parse a critic response into { critique, updatedSolution, genes }.
 * Throws when the required two-section structure is absent.
 */
export function parseCriticResponse(text) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new TypeError('parseCriticResponse expects a non-empty string');
  }
  const critiqueMatch = text.match(/1\.\s*Critique\s*:([\s\S]*?)(?=2\.\s*Updated Solution\s*:|$)/i);
  const solutionMatch = text.match(/2\.\s*Updated Solution\s*:([\s\S]*)$/i);
  if (!critiqueMatch || !solutionMatch) {
    throw new Error('critic response missing Critique or Updated Solution section');
  }
  const critique = critiqueMatch[1].trim();
  const solutionText = solutionMatch[1].trim();
  const parsed = parseGeneList(solutionText);
  return { critique, updatedSolution: solutionText, genes: parsed.genes, invalid: parsed.invalid, duplicates: parsed.duplicates };
}

/**
 * Validate a critic revision against the round constraints.
 * Returns { accepted, genes, changedCount, reasons }.
 *
 * Duplicate detection runs before the already-tested test so that a repeated
 * symbol is reported once as a duplicate instead of being shadowed by the
 * already-tested reason.
 */
export function validateRevision({ genes, batchSize, testedGenes = [], candidateBatch = [] } = {}) {
  if (!Array.isArray(genes)) throw new TypeError('genes must be an array');
  if (!Number.isInteger(batchSize) || batchSize <= 0) throw new TypeError('batchSize must be a positive integer');
  const tested = new Set((testedGenes || []).map((g) => String(g).toUpperCase()));
  const candidate = new Set((candidateBatch || []).map((g) => String(g).toUpperCase()));
  const reasons = [];
  const seen = new Set();
  const kept = [];
  for (const raw of genes) {
    const g = normalizeGene(raw);
    if (!g) {
      reasons.push(`invalid_symbol:${String(raw)}`);
      continue;
    }
    if (seen.has(g)) {
      reasons.push(`duplicate:${g}`);
      continue;
    }
    seen.add(g);
    if (tested.has(g)) {
      reasons.push(`already_tested:${g}`);
      continue;
    }
    kept.push(g);
  }
  if (kept.length !== batchSize) {
    reasons.push(`size_mismatch:${kept.length}/${batchSize}`);
  }
  const changed = kept.filter((g) => !candidate.has(g)).length;
  return { accepted: reasons.length === 0, genes: kept, changedCount: changed, reasons };
}

/**
 * Compute hit ratio for a set of observed scores.
 * scores: array of { gene, score }. threshold: numeric hit cutoff.
 */
export function computeHitRatio({ scores, threshold, trueHitCount } = {}) {
  if (!Array.isArray(scores)) throw new TypeError('scores must be an array');
  if (!finiteNumber(threshold)) throw new TypeError('threshold must be a finite number');
  const hits = [];
  for (const entry of scores) {
    if (!isPlainObject(entry)) continue;
    const g = normalizeGene(entry.gene);
    if (!g) continue;
    if (!finiteNumber(entry.score)) continue;
    if (entry.score > threshold) hits.push(g);
  }
  const uniqueHits = Array.from(new Set(hits));
  let ratio = null;
  if (Number.isInteger(trueHitCount) && trueHitCount > 0) {
    ratio = uniqueHits.length / trueHitCount;
  }
  return { hits: uniqueHits, hitCount: uniqueHits.length, hitRatio: ratio };
}

/**
 * Cumulative hit ratio across rounds.
 * rounds: array of { round, scores }. Each round's hits are unioned.
 */
export function computeCumulativeHitRatio({ rounds, threshold, trueHitCount } = {}) {
  if (!Array.isArray(rounds)) throw new TypeError('rounds must be an array');
  const cumulative = new Set();
  const perRound = [];
  for (const r of rounds) {
    if (!isPlainObject(r)) continue;
    const res = computeHitRatio({ scores: r.scores || [], threshold, trueHitCount: undefined });
    for (const g of res.hits) cumulative.add(g);
    perRound.push({ round: r.round, hitCount: res.hitCount, cumulativeCount: cumulative.size });
  }
  let ratio = null;
  if (Number.isInteger(trueHitCount) && trueHitCount > 0) {
    ratio = cumulative.size / trueHitCount;
  }
  return { cumulativeHits: Array.from(cumulative), cumulativeCount: cumulative.size, cumulativeHitRatio: ratio, perRound };
}

/**
 * Deterministic evaluation ledger. Pure in-memory state machine; apply() owns
 * one ledger per real DSH session.
 */
export function createLedger({ threshold = 0, trueHitCount = null } = {}) {
  if (!finiteNumber(threshold)) throw new TypeError('threshold must be a finite number');
  const rounds = [];
  const tested = new Set();
  const hits = new Set();
  const revisions = [];
  return {
    recordBatch({ round, genes, source = 'main' } = {}) {
      if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
      if (!Array.isArray(genes)) throw new TypeError('genes must be an array');
      const normalized = genes.map((g) => normalizeGene(g)).filter(Boolean);
      rounds.push({ round, genes: normalized, source, scores: [] });
      return normalized;
    },
    recordRevision({ round, accepted, changedCount, reasons = [] } = {}) {
      if (!Number.isInteger(round) || round < 0) throw new TypeError('round must be a non-negative integer');
      revisions.push({
        round,
        accepted: Boolean(accepted),
        changedCount: Number(changedCount) || 0,
        reasons: reasons.map((reason) => String(reason)),
      });
    },
    recordScores({ round, scores } = {}) {
      if (!Array.isArray(scores)) throw new TypeError('scores must be an array');
      const target = rounds.find((r) => r.round === round);
      if (!target) throw new Error(`unknown round ${round}`);
      for (const entry of scores) {
        if (!isPlainObject(entry)) continue;
        const g = normalizeGene(entry.gene);
        if (!g) continue;
        if (!finiteNumber(entry.score)) continue;
        target.scores.push({ gene: g, score: entry.score });
        tested.add(g);
        if (entry.score > threshold) hits.add(g);
      }
      return target.scores.length;
    },
    snapshot() {
      const cumulative = computeCumulativeHitRatio({ rounds, threshold, trueHitCount: trueHitCount ?? undefined });
      return {
        threshold,
        trueHitCount,
        rounds: rounds.map((r) => ({ round: r.round, geneCount: r.genes.length, source: r.source, scored: r.scores.length })),
        testedCount: tested.size,
        hitCount: hits.size,
        revisions: revisions.slice(),
        cumulative,
      };
    },
  };
}

/**
 * Render the evaluation feedback that the model should see for one ledger
 * snapshot. Pure and deterministic: an empty ledger renders to an empty string
 * so no hit or rejection is ever invented. This is the model-visible text of
 * the session-scoped runtime context registered in apply().
 */
export function renderEvaluationFeedback(snapshot) {
  if (!isPlainObject(snapshot)) return '';
  const rounds = Array.isArray(snapshot.rounds) ? snapshot.rounds : [];
  const revisions = Array.isArray(snapshot.revisions) ? snapshot.revisions : [];
  const testedCount = Number.isInteger(snapshot.testedCount) ? snapshot.testedCount : 0;
  if (rounds.length === 0 && revisions.length === 0 && testedCount === 0) return '';
  const cumulative = isPlainObject(snapshot.cumulative) ? snapshot.cumulative : {};
  const hits = Array.isArray(cumulative.cumulativeHits)
    ? cumulative.cumulativeHits.filter((g) => typeof g === 'string')
    : [];
  const hitCount = Number.isInteger(snapshot.hitCount) ? snapshot.hitCount : hits.length;
  const scoredCount = rounds.reduce((total, r) => total + (Number.isInteger(r.scored) ? r.scored : 0), 0);
  const shownHits = hits.slice(0, MAX_VISIBLE_HITS);
  const hitText = shownHits.length === 0
    ? 'none yet'
    : `${shownHits.join(', ')}${hits.length > shownHits.length ? `, ... (${hits.length - shownHits.length} more)` : ''}`;
  const ratio = cumulative.cumulativeHitRatio;
  const ratioText = finiteNumber(ratio)
    ? String(ratio)
    : 'unavailable (no configured trueHitCount)';

  const lines = [];
  lines.push('[BioDiscoveryAgent evaluation feedback for this session]');
  lines.push(`Hit definition: a measured score greater than ${String(snapshot.threshold)} is a hit; a score equal to the threshold is a miss.`);
  lines.push(`Rounds recorded: ${rounds.length}; scored observations: ${scoredCount}; tested genes: ${testedCount}; distinct hits: ${hitCount}.`);
  lines.push(`Distinct hit genes so far: ${hitText}.`);
  lines.push(`Cumulative hit ratio: ${ratioText}.`);
  for (const revision of revisions) {
    const reasons = Array.isArray(revision.reasons) ? revision.reasons.map(String) : [];
    if (revision.accepted) {
      lines.push(`Critic revision for round ${String(revision.round)} was accepted (changed genes: ${String(revision.changedCount)}).`);
    } else {
      const reasonText = reasons.length === 0 ? 'unspecified' : reasons.join(', ');
      lines.push(`Critic revision for round ${String(revision.round)} was rejected; reasons: ${reasonText}. The original batch is kept for that round (fallback).`);
    }
  }
  return lines.join('\n');
}

/**
 * Register the service and the session-scoped model-visible feedback context.
 */
export function apply(ctx, config = {}) {
  const threshold = finiteNumber(config.threshold) ? config.threshold : 0;
  const trueHitCount = Number.isInteger(config.trueHitCount) ? config.trueHitCount : null;
  const bySession = new WeakMap();
  const byKey = new Map();

  function ledgerFor(session) {
    if (session !== null && typeof session === 'object') {
      let ledger = bySession.get(session);
      if (!ledger) {
        ledger = createLedger({ threshold, trueHitCount });
        bySession.set(session, ledger);
      }
      return ledger;
    }
    const key = typeof session === 'string' && session ? session : 'default';
    let ledger = byKey.get(key);
    if (!ledger) {
      ledger = createLedger({ threshold, trueHitCount });
      byKey.set(key, ledger);
    }
    return ledger;
  }

  const service = {
    ledgerFor,
    snapshot(session) {
      return ledgerFor(session).snapshot();
    },
    recordBatch(session, payload) {
      return ledgerFor(session).recordBatch(payload);
    },
    recordScores(session, payload) {
      return ledgerFor(session).recordScores(payload);
    },
    recordRevision(session, payload) {
      return ledgerFor(session).recordRevision(payload);
    },
    renderFeedback(session) {
      return renderEvaluationFeedback(ledgerFor(session).snapshot());
    },
    buildCriticPrompt,
    parseCriticResponse,
    validateRevision,
    computeHitRatio,
    computeCumulativeHitRatio,
    renderEvaluationFeedback,
  };

  ctx.provide('biodiscoveryCriticEval', service);

  // Release the ledger with the real session it belongs to. WeakMap keys are
  // collected automatically; this also drops the entry promptly on disposal.
  ctx.on('session/disposed', (session) => {
    if (session !== null && typeof session === 'object') bySession.delete(session);
  });

  // Model-visible feedback: a dynamic runtime context evaluated at each
  // assembly for the asking agent's own session. A session without recorded
  // evaluation state renders to '' and contributes no fabricated content.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.context({
        name: FEEDBACK_CONTEXT,
        order: 130,
        interpolate: false,
        text: (context) => {
          const session = context && context.agent ? context.agent.session : undefined;
          return session === undefined ? '' : renderEvaluationFeedback(ledgerFor(session).snapshot());
        },
      });
    });
  }

  return service;
}