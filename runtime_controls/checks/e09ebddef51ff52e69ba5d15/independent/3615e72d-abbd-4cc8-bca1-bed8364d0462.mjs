/**
 * Independent acceptance check for the evaluation-feedback plugin
 * (entry dsh-plugin:user/added/6056199c9275d5ea9dffd3f0).
 *
 * The check is written from the capability statement and the paper
 * (BioDiscoveryAgent, ICLR 2025): each round proposes a gene batch, an LLM
 * critic rewrites it, the revision is validated (HGNC-style symbols, no
 * duplicates, no already-tested genes) and rejected revisions fall back to the
 * original batch; measured phenotypic scores produce round-level and cumulative
 * hit ratios (hit iff score > threshold) that feed the next round's model input.
 *
 * The plugin is expected to expose the declared `biodiscoveryCriticEval` service
 * and to make the resulting evaluation feedback observable in the real session
 * the agent drives (model-visible context and/or a real session message).
 *
 * Only host APIs are used: ctx.reflect.get, ctx.sessions, and runTask's real
 * agent/session. No source import, no fake ctx, no fabricated plugin rehearsal.
 */

const SERVICE = 'biodiscoveryCriticEval';

const REQUIRED_METHODS = [
  'snapshot',
  'recordBatch',
  'recordScores',
  'recordRevision',
  'buildCriticPrompt',
  'parseCriticResponse',
  'validateRevision',
  'computeHitRatio',
  'computeCumulativeHitRatio',
];

function requireService(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function',
    'runtime context must expose ctx.reflect.get for real service lookup');
  const service = ctx.reflect.get(SERVICE);
  assert.ok(service && typeof service === 'object',
    `plugin must provide the real "${SERVICE}" service through ctx.provide`);
  for (const method of REQUIRED_METHODS) {
    assert.equal(typeof service[method], 'function',
      `${SERVICE}.${method} must be callable on the real service`);
  }
  return service;
}

function blockText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** Model-visible text of one raw DSH request: messages[].content text blocks only. */
function requestText(request) {
  const chunks = [];
  for (const message of (request && request.messages) || []) {
    const text = blockText(message && message.content);
    if (text) chunks.push(text);
  }
  return chunks.join('\n');
}

/** Text of a real session message event, using the documented per-type shape. */
function eventText(event) {
  const data = event && event.data;
  if (!data || typeof data !== 'object') return '';
  if (typeof data.content === 'string') return data.content;
  const fromContent = blockText(data.content);
  if (fromContent) return fromContent;
  if (data.message && typeof data.message === 'object') return blockText(data.message.content);
  return '';
}

const MESSAGE_EVENT_TYPES = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message']);

export async function runtimeCheck(ctx, assert, { role } = {}) {
  const service = requireService(ctx, assert);
  assert.equal(ctx.reflect.get(SERVICE), service,
    'the same service instance must be returned on every lookup');

  const cwd = typeof process !== 'undefined' && process.cwd ? process.cwd() : '/';
  const s1 = ctx.sessions.create(undefined, { meta: { cwd } });
  const s2 = ctx.sessions.create(undefined, { meta: { cwd } });
  assert.ok(s1 && typeof s1.id === 'string' && s1.id.length > 0, 'a real session must be created with an id');
  assert.ok(s2 && typeof s2.id === 'string' && s2.id !== s1.id, 'two real sessions must have distinct ids');
  assert.ok(s1.header && typeof s1.header === 'object', 'the real session must expose its header');
  assert.equal(typeof s1.header.cwd, 'string', 'the real session must carry validated cwd metadata');

  // --- Round bookkeeping and threshold arithmetic -------------------------
  const empty = service.snapshot(s1);
  assert.equal(empty.rounds.length, 0, 'a fresh session ledger must start with no rounds');
  assert.equal(empty.hitCount, 0, 'a fresh session ledger must start with no hits');
  assert.equal(empty.testedCount, 0, 'a fresh session ledger must start with no tested genes');
  assert.equal(typeof empty.threshold, 'number',
    'the ledger snapshot must expose the configured hit threshold it actually applies');
  const threshold = empty.threshold;

  service.recordBatch(s1, { round: 0, genes: ['bdag1', 'BDAG2'], source: 'main' });
  const scoredCount = service.recordScores(s1, {
    round: 0,
    scores: [
      { gene: 'BDAG1', score: threshold + 1 },
      { gene: 'BDAG2', score: threshold }, // equal to threshold is NOT a hit
      { gene: 'BDAG3', score: threshold - 1 },
    ],
  });
  assert.equal(scoredCount, 3, 'recordScores must report the number of stored observations');

  const afterRound0 = service.snapshot(s1);
  assert.equal(afterRound0.hitCount, 1,
    'only scores strictly above the hit threshold may count as hits (score == threshold is a miss)');
  assert.equal(afterRound0.testedCount, 3, 'every valid scored gene must enter the tested set');
  assert.deepEqual([...afterRound0.cumulative.cumulativeHits].sort(), ['BDAG1'],
    'cumulative hits must reflect the independently recomputed hit set');
  assert.equal(afterRound0.rounds[0].scored, 3, 'the round must record its three observations');

  const ratio = service.computeHitRatio({
    scores: [
      { gene: 'BDAG1', score: threshold + 1 },
      { gene: 'BDAG1', score: threshold + 1 },
      { gene: 'BDAG2', score: threshold },
    ],
    threshold,
    trueHitCount: 4,
  });
  assert.equal(ratio.hitCount, 1, 'repeated observations of one gene must count as a single hit');
  assert.equal(ratio.hitRatio, 0.25, 'hit ratio must be hits / trueHitCount');

  // --- Cumulative, deduplicated multi-round ratio -------------------------
  service.recordBatch(s1, { round: 1, genes: ['BDAG1', 'BDAG3'], source: 'critic' });
  service.recordScores(s1, {
    round: 1,
    scores: [
      { gene: 'BDAG1', score: threshold + 1 },
      { gene: 'BDAG3', score: threshold + 0.5 },
    ],
  });
  const afterRound1 = service.snapshot(s1);
  assert.equal(afterRound1.hitCount, 2, 'the hit set must stay deduplicated across rounds');
  assert.deepEqual([...afterRound1.cumulative.cumulativeHits].sort(), ['BDAG1', 'BDAG3'],
    'cumulative hits must union all rounds without duplicates');
  assert.equal(afterRound1.cumulative.cumulativeCount, 2, 'cumulative hit count must match the union');
  assert.equal(afterRound1.cumulative.perRound.length, 2, 'each scored round must be reported');
  assert.equal(afterRound1.cumulative.perRound[0].hitCount, 1, 'round 0 had exactly one hit');
  assert.equal(afterRound1.cumulative.perRound[1].cumulativeCount, 2,
    'cumulative count after round 1 must be two distinct hits');
  if (Number.isInteger(afterRound1.trueHitCount) && afterRound1.trueHitCount > 0) {
    assert.equal(afterRound1.cumulative.cumulativeHitRatio, 2 / afterRound1.trueHitCount,
      'cumulative hit ratio must be distinct hits / configured trueHitCount');
  } else {
    assert.equal(afterRound1.cumulative.cumulativeHitRatio, null,
      'without a configured trueHitCount the cumulative ratio must stay null (not invented)');
  }

  // --- Rejections / counterexamples --------------------------------------
  assert.throws(
    () => service.recordScores(s1, { round: 99, scores: [{ gene: 'BDAG4', score: threshold + 1 }] }),
    /unknown round/,
    'observations for an unrecorded round must be rejected instead of silently stored',
  );
  service.recordScores(s1, {
    round: 1,
    scores: [
      { gene: 'not a gene', score: threshold + 1 },
      { gene: 'BDAG5', score: Number.NaN },
    ],
  });
  assert.equal(service.snapshot(s1).testedCount, 3,
    'invalid symbols and non-finite scores must not enter the tested set');

  // --- Critic revision decision (accept vs fallback) ----------------------
  const rejectedVerdict = service.validateRevision({
    genes: ['BDAG1', 'BDAG9'],
    batchSize: 2,
    testedGenes: ['BDAG1'],
  });
  assert.equal(rejectedVerdict.accepted, false,
    'a revision that repeats an already-tested gene must be rejected so the caller falls back');
  assert.deepEqual([...rejectedVerdict.reasons].sort(), ['already_tested:BDAG1', 'size_mismatch:1/2'],
    'structured rejection reasons must name the already-tested gene and the resulting size mismatch');

  const cleanVerdict = service.validateRevision({
    genes: ['BDAG7', 'BDAG8'],
    batchSize: 2,
    testedGenes: ['BDAG1'],
    candidateBatch: ['BDAG7', 'BDAG8'],
  });
  assert.equal(cleanVerdict.accepted, true, 'a clean full-size revision must be accepted');
  assert.equal(cleanVerdict.changedCount, 0, 'a revision identical to the candidate batch changes nothing');

  const hyphenVerdict = service.validateRevision({ genes: ['hla-drb1', 'BDAG7'], batchSize: 2 });
  assert.equal(hyphenVerdict.accepted, true, 'HGNC-style hyphens must be accepted');
  assert.deepEqual(hyphenVerdict.genes, ['HLA-DRB1', 'BDAG7'], 'gene symbols must be normalized to uppercase');

  const invalidVerdict = service.validateRevision({ genes: ['bdag 7'], batchSize: 1 });
  assert.equal(invalidVerdict.accepted, false, 'symbols outside the HGNC-style grammar must be rejected');

  const duplicateVerdict = service.validateRevision({ genes: ['BDAG7', 'BDAG7'], batchSize: 2 });
  assert.equal(duplicateVerdict.accepted, false, 'duplicate genes inside one revision must be rejected');

  service.recordRevision(s1, {
    round: 1,
    accepted: rejectedVerdict.accepted,
    changedCount: rejectedVerdict.changedCount,
    reasons: rejectedVerdict.reasons,
  });
  service.recordRevision(s1, { round: 0, accepted: true, changedCount: 0, reasons: [] });
  const withRevisions = service.snapshot(s1);
  assert.equal(withRevisions.revisions.length, 2, 'both critic revisions must be recorded');
  assert.equal(withRevisions.revisions[0].accepted, false, 'the rejected revision must stay rejected');
  assert.deepEqual([...withRevisions.revisions[0].reasons].sort(),
    ['already_tested:BDAG1', 'size_mismatch:1/2'],
    'the recorded rejection must keep its structured reasons');
  assert.equal(withRevisions.revisions[1].accepted, true, 'the accepted revision must stay accepted');

  // --- Per-session isolation (counterexample to a global ledger) ----------
  const other = service.snapshot(s2);
  assert.equal(other.rounds.length, 0, 'events recorded for one session must not create rounds in another');
  assert.equal(other.hitCount, 0, 'hits must not leak between sessions');
  assert.equal(other.testedCount, 0, 'tested genes must not leak between sessions');

  // --- Deterministic critic prompt / response contract --------------------
  const prompt = service.buildCriticPrompt({
    researchProblem: 'increase drug sensitivity in melanoma cells',
    batchSize: 2,
    testedGenes: ['BDAG1'],
    hitGenes: ['BDAG3'],
    candidateBatch: ['BDAG7', 'BDAG8'],
  });
  assert.ok(typeof prompt === 'string' && prompt.length > 0, 'the critic prompt must be a non-empty string');
  for (const token of ['Critique', 'Updated Solution', 'BDAG1', 'BDAG3', 'BDAG7', 'BDAG8', '2']) {
    assert.ok(prompt.includes(token), `the critic prompt must carry the paper token "${token}"`);
  }
  assert.throws(() => service.buildCriticPrompt({ batchSize: 2 }),
    /problem/i, 'building a critic prompt without the research problem must fail');

  const criticText = '1. Critique: BDAG7 has weak support; keep the strongest candidates.\n'
    + '2. Updated Solution:\n1. BDAG7\n2. BDAG8';
  const parsed = service.parseCriticResponse(criticText);
  assert.deepEqual(parsed.genes, ['BDAG7', 'BDAG8'],
    'the parser must recover the numbered genes of the Updated Solution section');
  assert.throws(() => service.parseCriticResponse('1. Critique: only one section'),
    /missing|Updated Solution/i, 'a response without both sections must be rejected');

  const acceptedRevision = service.validateRevision({
    genes: parsed.genes,
    batchSize: 2,
    testedGenes: ['BDAG1'],
    candidateBatch: ['BDAG7', 'BDAG8'],
  });
  assert.equal(acceptedRevision.accepted, true,
    'the parsed critic revision must be accepted when it satisfies the round constraints');

  return { assertions: 'runtime ledger, arithmetic, isolation and critic contract verified' };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  const service = requireService(ctx, assert);
  assert.equal(typeof runTask, 'function', 'integrationCheck requires the host runTask driver');

  const checks = [];

  async function runCase({ label, hitGene, reject, probeGene, record = true }) {
    const captured = { label };
    const result = await runTask({
      prompt: 'Report the evaluation feedback currently available for this session verbatim, without inventing genes.',
      responses: ['OBSERVED'],
      before(agent) {
        assert.ok(agent && typeof agent === 'object', 'before must receive the real agent');
        assert.ok(agent.session && typeof agent.session.id === 'string',
          'the real agent must drive a real session');
        captured.session = agent.session;
        captured.beforeSnapshot = service.snapshot(agent.session);
        if (!record) {
          captured.afterSnapshot = captured.beforeSnapshot;
          captured.pending = true;
          return;
        }

        const threshold = captured.beforeSnapshot.threshold;
        service.recordBatch(agent.session, {
          round: 0,
          genes: [hitGene, 'BDAG2'],
          source: 'main',
        });
        service.recordScores(agent.session, {
          round: 0,
          scores: [
            { gene: hitGene, score: threshold + 1 },
            { gene: 'BDAG2', score: threshold - 1 },
          ],
        });
        if (reject) {
          const verdict = service.validateRevision({
            genes: [hitGene, 'BDAG3'],
            batchSize: 2,
            testedGenes: [hitGene],
          });
          assert.equal(verdict.accepted, false,
            'the real validation must reject the already-tested critic gene');
          service.recordRevision(agent.session, {
            round: 0,
            accepted: false,
            changedCount: verdict.changedCount,
            reasons: verdict.reasons,
          });
        } else {
          const verdict = service.validateRevision({
            genes: [probeGene, 'BDAG4'],
            batchSize: 2,
            testedGenes: ['BDAG1'],
            candidateBatch: [probeGene, 'BDAG4'],
          });
          assert.equal(verdict.accepted, true, 'the real validation must accept a clean revision');
          service.recordRevision(agent.session, {
            round: 0,
            accepted: true,
            changedCount: verdict.changedCount,
            reasons: verdict.reasons,
          });
        }
        captured.afterSnapshot = service.snapshot(agent.session);
        captured.pending = true;
      },
      after(agent, { requests, events } = {}) {
        assert.ok(captured.pending, 'before must have configured the evaluation inputs');
        assert.ok(Array.isArray(requests) && requests.length > 0,
          'the task must produce at least one real model request');
        assert.ok(Array.isArray(events) && events.length > 0,
          'the task must produce real session events');
        captured.requests = requests;
        captured.events = events;
        captured.visible = requests.map(requestText).join('\n---\n');
        captured.finalSnapshot = agent && agent.session ? service.snapshot(agent.session) : null;
        captured.sessionEvents = agent && agent.session && typeof agent.session.snapshotEvents === 'function'
          ? agent.session.snapshotEvents()
          : [];
      },
    });
    assert.ok(result && typeof result === 'object', `runTask must return the real task record (${label})`);
    return captured;
  }

  // Control: no evaluation state must not fabricate feedback.
  const control = await runCase({ label: 'control', hitGene: 'BDAG1', reject: false, probeGene: 'BDAG6', record: false });
  assert.equal(control.beforeSnapshot.hitCount, 0, 'the control task must start with an empty ledger');
  assert.equal(control.finalSnapshot.hitCount, 0,
    'the control task must not gain hits without recorded observations');
  assert.ok(!control.visible.includes('BDAG1'),
    'without any recorded evaluation state the model must not see fabricated hit genes');
  assert.ok(!control.visible.includes('already_tested'),
    'without any recorded evaluation state the model must not see fabricated rejection reasons');

  // Accepted critic revision: ledger state and its hit feedback reach the model.
  const accepted = await runCase({ label: 'accepted', hitGene: 'BDAG7', reject: false, probeGene: 'BDAG8' });
  assert.equal(accepted.beforeSnapshot.hitCount, 0, 'a new evaluation must start from an empty ledger');
  assert.equal(accepted.afterSnapshot.hitCount, 1,
    'recording one above-threshold score must update the real session ledger');
  assert.deepEqual([...accepted.finalSnapshot.cumulative.cumulativeHits].sort(), ['BDAG7'],
    'the real ledger must keep the observed hit for the agent session');
  assert.ok(accepted.visible.includes('BDAG7'),
    'the recorded hit gene must be visible to the model in the next request');
  assert.ok(!accepted.visible.includes('already_tested'),
    'an accepted revision must not surface rejection reasons');
  assert.notEqual(accepted.visible, control.visible,
    'recording a hit must change the model-visible context');

  // Rejected critic revision: the fallback decision and its reasons reach the model.
  const rejected = await runCase({ label: 'rejected', hitGene: 'BDAG1', reject: true });
  assert.equal(rejected.afterSnapshot.hitCount, 1,
    'recording a scored observation must update the ledger of the rejected-revision task');
  assert.equal(rejected.finalSnapshot.revisions.length, 1,
    'the rejected critic revision must be recorded for the agent session');
  assert.equal(rejected.finalSnapshot.revisions[0].accepted, false,
    'the recorded critic revision must stay rejected');
  assert.ok(rejected.visible.includes('BDAG1'),
    'the recorded hit gene must be visible in the rejected-revision task');
  assert.ok(rejected.visible.includes('already_tested'),
    'the structured rejection reason must be visible so the next round can fall back to the original batch');
  assert.notEqual(rejected.visible, accepted.visible,
    'accepting vs rejecting the critic revision must change the model-visible feedback');

  // Feedback must be real session data, not a request-local illusion.
  const feedbackEvents = rejected.sessionEvents
    .filter((event) => event && MESSAGE_EVENT_TYPES.has(event.type))
    .map(eventText)
    .join('\n');
  assert.ok(feedbackEvents.includes('BDAG1') || rejected.visible.includes('BDAG1'),
    'the hit feedback must be carried by the real session (message event or model-visible context)');

  checks.push({
    control: true,
    accepted: true,
    rejected: true,
    sessionScoped: accepted.session.id !== rejected.session.id || accepted.visible !== rejected.visible,
  });
  return { assertions: 'evaluation feedback drives real model-visible context and session state', cases: checks };
}