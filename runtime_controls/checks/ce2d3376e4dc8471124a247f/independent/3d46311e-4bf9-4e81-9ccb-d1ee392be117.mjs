// Independent acceptance checks for the osEvalProtocol entry (role: evaluationFeedback).
//
// The plugin under test is a host-side evaluation-bookkeeping extension: it
// observes real session events, keeps a CONSORT-style attempt denominator, and
// projects the protocol state into model-visible context. It does not choose
// tools, replace the ReAct loop, or orchestrate outer steps, so the acceptance
// below must not demand a loop replacement; it must instead prove the real
// event intake, the recorded bookkeeping semantics, and that the state actually
// reaches model-visible context across a real Agent turn.
//
// Numbers are taken from the approved paper figures (Fig. 2 CONSORT flow,
// Fig. 3/4 replication, Extended Data Table 3 blinded overlap, permutation
// negative control, and the strict Case Study 2 rerun) and were pre-verified for
// internal consistency by fixture-precheck.mjs without importing the plugin.
import assert from 'node:assert/strict';

const SERVICE = 'osEvalProtocol:service';
const SECTION_PREFIX = 'osEvalProtocol';

function linesOf(text) {
  return String(text === undefined || text === null ? '' : text).split(/\r?\n/);
}

// Extract only real model-visible text: assistant/user/tool messages carry
// content blocks; a plain string content is also accepted but never assumed.
function textOfMessage(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const text = textOfMessage(message);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

// Label-based reading of the CONSORT counters, so the check does not depend on
// one exact sentence layout, only on the four semantics the paper requires.
function readCounts(text) {
  const source = String(text === undefined || text === null ? '' : text);
  const grab = (re) => {
    const m = source.match(re);
    return m ? Number(m[1]) : null;
  };
  return {
    total: grab(/attempts recorded:\s*(\d+)/),
    completed: grab(/\bcompleted\s+(\d+)/),
    failed: grab(/\bfailed\s+(\d+)/),
    excluded: grab(/\bexcluded\s+(\d+)/),
  };
}

function singleStatusLine(text) {
  const lines = linesOf(text).filter((line) => line.includes('attempts recorded:'));
  return lines;
}

function promptProvidersFrom(assembled) {
  const out = [];
  const sections = assembled && Array.isArray(assembled.sections) ? assembled.sections : [];
  const contexts = assembled && Array.isArray(assembled.contexts) ? assembled.contexts : [];
  for (const item of sections) out.push({ kind: 'section', name: item && item.name, text: item && item.text });
  for (const item of contexts) out.push({ kind: 'context', name: item && item.name, text: item && item.text });
  return out;
}

export async function runtimeCheck(ctx, assert_, { entryId, role }) {
  assert_.equal(role, 'evaluationFeedback', 'this entry must run in the evaluationFeedback role');
  assert_.ok(typeof entryId === 'string' && entryId.length > 0, 'a real Entry id must be supplied');

  // Real service lookup through the plugin's declared service name.
  const service = ctx.reflect.get(SERVICE);
  assert_.ok(service && typeof service.recordAttempt === 'function',
    `plugin must register the declared service ${SERVICE}; check that the entry loaded without error`);
  assert_.ok(typeof service.snapshot === 'function', 'service must expose snapshot() for auditability');

  // ---------------------------------------------------------------------------
  // 1. CONSORT-style complete attempt denominator (Fig. 2).
  // ---------------------------------------------------------------------------
  const base = service.snapshot().attempts;
  assert_.equal(base.total, base.completed + base.failed + base.excluded,
    'recorded denominator must partition into completed + failed + excluded');

  const statuses = [
    ...Array.from({ length: 66 }, (_, i) => ({ id: `fig2-completed-${i}`, status: 'completed' })),
    ...Array.from({ length: 2 }, (_, i) => ({ id: `fig2-user-error-${i}`, status: 'user-error' })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: `fig2-technical-failure-${i}`, status: 'technical-failure' })),
    ...Array.from({ length: 22 }, (_, i) => ({ id: `fig2-no-dataset-${i}`, status: 'no-dataset' })),
  ];
  let summary = null;
  for (const attempt of statuses) summary = service.recordAttempt(attempt);

  assert_.ok(summary, 'recording attempts must return the updated summary');
  assert_.equal(summary.total, base.total + 93, 'all 93 paper runs must be counted, none dropped');
  assert_.equal(summary.completed, base.completed + 66);
  assert_.equal(summary.failed, base.failed + 5, 'failed = user-error + technical-failure');
  assert_.equal(summary.excluded, base.excluded + 22, 'excluded = no-dataset (and other post-inclusion exclusions)');
  const expectedRate = (base.completed + 66) / (base.total + 93);
  assert_.ok(summary.completionRate !== null && Math.abs(summary.completionRate - expectedRate) < 1e-12,
    `completionRate must be completed/total; expected ${expectedRate}, got ${summary.completionRate}`);
  assert_.equal(summary.total, summary.completed + summary.failed + summary.excluded,
    'reported counters must stay mutually exclusive and exhaustive');

  // A rejected status must not poison the denominator: the failed call happens
  // before validation in a naive implementation, so this also guards state integrity.
  const stable = service.attemptsSummary();
  let rejectedStatus = false;
  try {
    service.recordAttempt({ id: 'invalid-status-probe', status: 'not-a-real-status' });
  } catch (error) {
    rejectedStatus = /status/i.test(String(error && error.message));
  }
  assert_.ok(rejectedStatus, 'unknown attempt status must be rejected, not silently filed');
  const afterReject = service.attemptsSummary();
  assert_.equal(afterReject.total, stable.total, 'a rejected attempt must not corrupt the recorded denominator');
  assert_.equal(afterReject.completed, stable.completed);
  assert_.equal(afterReject.failed, stable.failed);
  assert_.equal(afterReject.excluded, stable.excluded);
  assert_.equal(afterReject.completionRate === null ? null : afterReject.completionRate,
    stable.completionRate === null ? null : stable.completionRate);

  // ---------------------------------------------------------------------------
  // 2. Preregistration freeze + deviation audit (analysis plan, not a score).
  // ---------------------------------------------------------------------------
  const plan = { primary: '%pTau217', alpha: 0.05, analyses: ['roc-status', 'clinical-utility'], cohort: 'PET-confirmed' };
  const frozen = service.freezePlan(plan);
  assert_.ok(frozen && /^[0-9a-f]{64}$/.test(String(frozen.digest)),
    'freezing the plan must yield a stable 64-hex sha256 digest');
  const refrozen = service.freezePlan({ cohort: 'PET-confirmed', analyses: ['roc-status', 'clinical-utility'], alpha: 0.05, primary: '%pTau217' });
  assert_.equal(refrozen.digest, frozen.digest, 'key order must not change the frozen plan digest');

  const samePlan = service.checkDeviation({ primary: '%pTau217', alpha: 0.05, analyses: ['roc-status', 'clinical-utility'], cohort: 'PET-confirmed' });
  assert_.equal(samePlan.matches, true, 're-declaring the frozen plan must match');
  assert_.equal(samePlan.changedKeys.length, 0, 'an identical plan has no changed keys');

  const deviated = service.checkDeviation({ primary: '%pTau217', alpha: 0.01, analyses: ['roc-status', 'clinical-utility'], cohort: 'PET-confirmed' });
  assert_.equal(deviated.matches, false, 'changing the declared alpha must be detected as deviation');
  assert_.equal(deviated.changedKeys.join(','), 'alpha', 'deviation must name the changed top-level key');
  assert_.equal(deviated.frozenDigest, frozen.digest, 'deviation report must reference the frozen digest');

  // ---------------------------------------------------------------------------
  // 3. Replication agreement (Fig. 3/4): duplicate findings within one run count once.
  // ---------------------------------------------------------------------------
  assert_.equal(service.snapshot().replication.runCount, 0,
    'runtime check requires a fresh instance (no replication runs recorded yet)');
  service.recordReplicationRun({ runId: 'run-1', findings: ['plasma T24 proteostasis', 'secondary ion-channel loss'] });
  service.recordReplicationRun({ runId: 'run-2', findings: ['plasma T24 proteostasis'] });
  service.recordReplicationRun({ runId: 'run-3', findings: ['plasma T24 proteostasis', 'secondary ion-channel loss', 'secondary ion-channel loss'] });
  const replication = service.replicationSummary();
  assert_.equal(replication.runCount, 3);
  const byFinding = new Map((replication.findings || []).map((f) => [f.finding, f]));
  const main = byFinding.get('plasma T24 proteostasis');
  const secondary = byFinding.get('secondary ion-channel loss');
  assert_.ok(main && secondary, 'both reported findings must be tracked');
  assert_.equal(main.agreement, 1, 'main finding reproduced in 3/3 runs');
  assert_.ok(Math.abs(secondary.agreement - 2 / 3) < 1e-12,
    `secondary finding reproduced in 2/3 runs, got ${secondary.agreement}`);
  assert_.ok(Math.abs(replication.meanAgreement - 5 / 6) < 1e-12,
    `mean agreement must average per-finding agreement, got ${replication.meanAgreement}`);

  // ---------------------------------------------------------------------------
  // 4. Hidden evaluation is one-shot and locked to the first frozen-scored result.
  // ---------------------------------------------------------------------------
  assert_.equal(service.snapshot().hiddenEvaluation, null, 'fresh instance has no hidden evaluation yet');
  service.recordHiddenEvaluation({ n: 176, deaths: 17, metric: 'c-index', value: 0.826 });
  assert_.equal(service.snapshot().hiddenEvaluation.value, 0.826);
  let locked = false;
  try {
    service.recordHiddenEvaluation({ n: 176, deaths: 17, metric: 'c-index', value: 0.99 });
  } catch {
    locked = true;
  }
  assert_.ok(locked, 'a second hidden evaluation must be refused (single locked test set)');
  assert_.equal(service.snapshot().hiddenEvaluation.value, 0.826,
    'the refused second run must not overwrite the locked result');

  // ---------------------------------------------------------------------------
  // 5. External validation is split by dataset and judged per hypothesis.
  // ---------------------------------------------------------------------------
  const datasetV = service.recordExternalValidation([
    { hypothesis: 'H1', effect: 0.6, pValue: 0.4 },
    { hypothesis: 'H2', effect: -0.216, pValue: 0.006, minAbsEffect: 0.1 },
    { hypothesis: 'H4', effect: 0.92, pValue: 0.0006, minAbsEffect: 0.5 },
  ]);
  assert_.equal((datasetV.supported || []).map((h) => h.hypothesis).join(','), 'H2,H4');
  assert_.equal((datasetV.rejected || []).map((h) => h.hypothesis).join(','), 'H1');
  const datasetR = service.recordExternalValidation([
    { hypothesis: 'H1', effect: 0.1, pValue: 0.3 },
    { hypothesis: 'H2', effect: -0.02, pValue: 0.25, minAbsEffect: 0.1 },
    { hypothesis: 'H4', effect: 0.05, pValue: 0.31, minAbsEffect: 0.5 },
  ]);
  assert_.equal((datasetR.supported || []).length, 0, 'no hypothesis survives in the second cohort');
  assert_.equal((datasetR.rejected || []).map((h) => h.hypothesis).join(','), 'H1,H2,H4');
  const edge = service.recordExternalValidation([
    { hypothesis: 'H-edge', effect: 0.01, pValue: 0.01, minAbsEffect: 0.5 },
  ]);
  assert_.equal((edge.supported || []).length, 0);
  assert_.equal((edge.undetermined || []).map((h) => h.hypothesis).join(','), 'H-edge',
    'significant but below the preregistered effect floor is undetermined, not supported');

  // ---------------------------------------------------------------------------
  // 6. Permutation negative control: null/real ratio against the preregistered bound.
  // ---------------------------------------------------------------------------
  const boundary = service.recordNegativeControl(1000, 200, 0.2);
  assert_.ok(Math.abs(boundary.signalRatio - 0.2) < 1e-12);
  assert_.equal(boundary.verdict, 'discriminated', 'ratio exactly at the bound is still discriminated');
  const noisy = service.recordNegativeControl(100, 90, 0.2);
  assert_.equal(noisy.verdict, 'not-discriminated', 'a null cohort mimicking the real rate must fail');
  const empty = service.recordNegativeControl(0, 10, 0.2);
  assert_.equal(empty.verdict, 'indeterminate', 'an empty real set cannot be called discriminated');
  assert_.equal(empty.signalRatio, null);
  const paperControl = service.recordNegativeControl(6653, 582, 0.2);
  assert_.equal(paperControl.verdict, 'discriminated');
  assert_.ok(Math.abs(paperControl.signalRatio - 582 / 6653) < 1e-12,
    `permutation FDR must be nullCount/realCount, got ${paperControl.signalRatio}`);
  assert_.ok(Math.abs(service.snapshot().negativeControl.signalRatio - 582 / 6653) < 1e-12,
    'negative-control state must be readable from snapshot()');

  // ---------------------------------------------------------------------------
  // 7. Blinded report comparison (Extended Data Table 3 scale).
  // ---------------------------------------------------------------------------
  const shared = ['no individual proteins survive FDR', 'plasma T24 proteostasis', 'temporal CSF T16 to plasma T24'];
  const humanOnly = Array.from({ length: 13 }, (_, i) => `human-only-finding-${i + 1}`);
  const aiOnly = Array.from({ length: 3 }, (_, i) => `ai-only-finding-${i + 1}`);
  const comparison = service.recordBlindedComparison([...shared, ...humanOnly], [...shared.slice().reverse(), ...aiOnly]);
  assert_.equal(comparison.shared.length, 3);
  assert_.equal(comparison.onlyA.length, 13);
  assert_.equal(comparison.onlyB.length, 3);
  assert_.ok(Math.abs(comparison.jaccard - 3 / 19) < 1e-12,
    `jaccard = shared/union = 3/19, got ${comparison.jaccard}`);
  assert_.equal(comparison.onlyA.some((item) => shared.includes(item)), false,
    'shared findings must not be reported as human-only');

  // ---------------------------------------------------------------------------
  // 8. Blinded co-investigation feedback entry carries a stable digest.
  // ---------------------------------------------------------------------------
  assert_.equal(service.snapshot().coInvestigateCount, 0);
  const feedback = service.addCoInvestigateFeedback(3, 'focus on lysosomal ion channels after impaired acidification');
  assert_.equal(feedback.kind, 'user-feedback');
  assert_.equal(feedback.iteration, 3);
  assert_.ok(/^[0-9a-f]{64}$/.test(String(feedback.digest)), 'feedback entries need a stable digest for audit');
  assert_.equal(service.snapshot().coInvestigateCount, 1);
  let rejectedIteration = false;
  try {
    service.addCoInvestigateFeedback(-1, 'invalid iteration');
  } catch {
    rejectedIteration = true;
  }
  assert_.ok(rejectedIteration, 'an invalid co-investigation iteration must be rejected');
  assert_.equal(service.snapshot().coInvestigateCount, 1, 'rejected feedback must not be counted');

  // ---------------------------------------------------------------------------
  // 9. Real session events: a completed real turn must enter the denominator.
  // ---------------------------------------------------------------------------
  const beforeEvents = service.snapshot();
  assert_.equal(typeof ctx.sessions.create, 'function', 'a real session factory must be available');
  const session = await ctx.sessions.create(undefined, { meta: { cwd: process.cwd() } });
  assert_.ok(session && typeof session.id === 'string' && session.id.length > 0, 'a real session must be created');
  session.append('turn/start', { turn: 0 });
  session.append('step/start', { turn: 0, step: 0 });
  session.append('step/end', { turn: 0, step: 0 });
  session.append('turn/end', { turn: 0, reason: { kind: 'completed' } });
  const afterEvents = service.snapshot();
  assert_.ok(afterEvents.sessionEvents >= beforeEvents.sessionEvents + 4,
    `plugin must observe real session events (got ${afterEvents.sessionEvents}, baseline ${beforeEvents.sessionEvents})`);
  assert_.equal(afterEvents.attempts.total, beforeEvents.attempts.total + 1,
    'one completed real turn must add exactly one attempt to the denominator');
  assert_.equal(afterEvents.attempts.completed, beforeEvents.attempts.completed + 1,
    'an observed completed turn is recorded as a completed attempt');

  // ---------------------------------------------------------------------------
  // 10. Model-visible protocol status is materialized into prompt assembly.
  // ---------------------------------------------------------------------------
  const assembled = await ctx.systemPrompt.assemble({});
  const providers = promptProvidersFrom(assembled).filter((p) => typeof p.name === 'string' && p.name.startsWith(SECTION_PREFIX));
  assert_.equal(providers.length, 1, `exactly one ${SECTION_PREFIX} prompt provider must be materialized, got ${providers.length}`);
  const statusText = String(providers[0].text);
  const snapshot = service.snapshot();
  const counts = readCounts(statusText);
  assert_.equal(counts.total, snapshot.attempts.total, 'prompt status must report the real total denominator');
  assert_.equal(counts.completed, snapshot.attempts.completed);
  assert_.equal(counts.failed, snapshot.attempts.failed);
  assert_.equal(counts.excluded, snapshot.attempts.excluded);

  const assembledAgain = await ctx.systemPrompt.assemble({});
  const providersAgain = promptProvidersFrom(assembledAgain).filter((p) => typeof p.name === 'string' && p.name.startsWith(SECTION_PREFIX));
  assert_.equal(providersAgain.length, 1);
  assert_.equal(String(providersAgain[0].text), statusText, 'status rendering must be deterministic with no state change');

  return { service, snapshot: afterEvents };
}

export async function integrationCheck(ctx, assert_, { entryId, role, runTask }) {
  assert_.equal(role, 'evaluationFeedback');
  assert_.ok(typeof entryId === 'string' && entryId.length > 0);
  assert_.ok(typeof runTask === 'function', 'integration check needs the real runTask driver');

  const service = ctx.reflect.get(SERVICE);
  assert_.ok(service && typeof service.recordAttempt === 'function',
    `plugin must register ${SERVICE} before the turn starts`);

  const probe = 'os-eval-probe-3f9c';
  const prompt = '请先执行一次本地探针命令，然后给出评价协议合规结论。';
  let pre = null;
  const expected = {};

  const result = await runTask({
    prompt,
    responses: [
      { tool: 'bash', arguments: { description: 'Run evaluation probe', command: `printf '${probe}'` } },
      '探针已完成，评价协议状态已核对。',
    ],
    before(agent) {
      pre = service.snapshot();
      expected.total = pre.attempts.total + 5;
      expected.completed = pre.attempts.completed + 2;
      expected.failed = pre.attempts.failed + 2;
      expected.excluded = pre.attempts.excluded + 1;
      service.recordAttempt({ id: 'integration-pre-completed-1', status: 'completed' });
      service.recordAttempt({ id: 'integration-pre-completed-2', status: 'completed' });
      service.recordAttempt({ id: 'integration-pre-user-error-1', status: 'user-error' });
      service.recordAttempt({ id: 'integration-pre-technical-1', status: 'technical-failure' });
      service.recordAttempt({ id: 'integration-pre-no-dataset-1', status: 'no-dataset' });
      assert_.ok(agent, 'before() must receive the real agent instance');
    },
    async after(agent, outcome) {
      const requests = (outcome && outcome.requests) || [];
      const events = (outcome && outcome.events) || [];
      assert_.ok(requests.length >= 2, `expected a real tool round trip (two model requests), got ${requests.length}`);
      assert_.ok(events.length > 0, 'a real turn must emit session events');

      const firstText = requestText(requests[0]);
      assert_.ok(firstText.includes(prompt), 'the real user prompt must be in the first model request');
      assert_.equal(singleStatusLine(firstText).length, 1,
        'the protocol status must be materialized exactly once per request');
      const statusLine = singleStatusLine(firstText)[0];
      const counts = readCounts(statusLine);
      assert_.equal(counts.total, expected.total,
        `model-visible denominator must include the attempts recorded before the turn (line: ${statusLine})`);
      assert_.equal(counts.completed, expected.completed);
      assert_.equal(counts.failed, expected.failed);
      assert_.equal(counts.excluded, expected.excluded);

      const secondText = requestText(requests[1]);
      assert_.ok(secondText.includes(probe), 'the real tool output must be fed back into the second request');
      assert_.equal(singleStatusLine(secondText).length, 1,
        'the protocol status must not be injected twice into one request');

      const toolMessage = (requests[1].messages || []).find((m) => m && m.role === 'tool');
      assert_.ok(toolMessage, 'a real tool result message must be present');
      assert_.ok(!toolMessage.isError, 'the probe command must succeed');
      assert_.ok(textOfMessage(toolMessage).includes(probe), 'tool result text must carry the probe output');

      const definitions = await ctx.tools.definitions(agent);
      const bashDefinition = (definitions || []).find((d) => d && d.name === 'bash');
      assert_.ok(bashDefinition, 'the native bash tool must be defined for the agent');
      const properties = (bashDefinition.parameters && bashDefinition.parameters.properties) || {};
      const required = (bashDefinition.parameters && bashDefinition.parameters.required) || [];
      assert_.ok(properties.command && properties.description, 'bash must declare command and description parameters');
      assert_.ok(required.includes('command') && required.includes('description'), 'command and description must be required');

      const post = service.snapshot();
      assert_.ok(post.sessionEvents > pre.sessionEvents, 'plugin must observe real session events from the live turn');
      assert_.ok(post.attempts.total >= pre.attempts.total + 6,
        `the completed real turn must enter the denominator (before ${pre.attempts.total}, after ${post.attempts.total})`);
      assert_.ok(post.attempts.completed >= pre.attempts.completed + 3,
        `the completed real turn must be recorded as completed (before ${pre.attempts.completed}, after ${post.attempts.completed})`);
      assert_.equal(post.attempts.failed, pre.attempts.failed + 2, 'only the injected failures may be counted as failed');
      assert_.equal(post.attempts.excluded, pre.attempts.excluded + 1);
      expected.post = post;
    },
  });

  assert_.ok(result && Array.isArray(result.requests), 'runTask must return the real request log');
  assert_.ok(result.requests.length >= 2, 'the integration turn must include a real tool round trip');
  return { requests: result.requests.length, events: (result.events || []).length };
}