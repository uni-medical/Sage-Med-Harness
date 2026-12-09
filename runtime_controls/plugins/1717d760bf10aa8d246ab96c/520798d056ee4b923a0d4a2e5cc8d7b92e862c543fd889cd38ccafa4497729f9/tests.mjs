// LOCKED: false
// LOCKED: false
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  name,
  inject,
  apply,
  createService,
  SERVICE_NAME,
  createPlan,
  markStep,
  renderPlan,
  planProgress,
  shouldStop,
  createBudget,
  chargeBudget,
  remainingBudget,
  buildSubagentTask,
  isStandardIdentifier,
  describeSubagentTask,
  formatSubagentSummary,
  parseSubagentSummary,
  createOrchestrationState,
  recordSubagentRun,
  addEvidence,
  renderOrchestrationPrompt,
  applyToAgent,
} from './index.mjs';

test('plugin is a service extension, not an AgentFactory replacement', () => {
  assert.equal(name, 'deepevidence-orchestration');
  assert.deepEqual(inject, []);
  assert.equal(typeof apply, 'function');
  const service = createService();
  for (const method of [
    'createState',
    'createBudget',
    'markStep',
    'renderPrompt',
    'shouldStop',
    'remainingBudget',
    'buildTask',
    'describeTask',
    'formatSummary',
    'parseSummary',
    'recordSubagentRun',
    'addEvidence',
    'applyToAgent',
  ]) {
    assert.equal(typeof service[method], 'function', `service.${method} must be exposed`);
  }
  assert.equal('setFactory' in service, false, 'service must not replace the host agent factory');
});

test('service default budget keeps the per-agent quotas', () => {
  const service = createService();
  const state = service.createState({ query: 'q', steps: ['s1', 's2', 's3'] });
  assert.deepEqual(state.budget, {
    total: 24,
    used: 0,
    ledger: { bfrs: { cap: 12, used: 0 }, dfrs: { cap: 12, used: 0 } },
  });

  const task = service.buildTask({ mode: 'bfrs', entities: ['TNF'], knowledgeBases: ['KEGG'], actionBudget: 3 });
  const summary = service.formatSummary({ files: [], findings: ['f'] });
  const recorded = service.recordSubagentRun(state, task, summary);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.state.budget.used, 3);
  assert.equal(service.remainingBudget(recorded.state.budget, 'bfrs'), 9);
});

test('createPlan builds pending steps and rejects empty input', () => {
  const plan = createPlan(['a', 'b']);
  assert.deepEqual(plan.map((step) => step.status), ['pending', 'pending']);
  assert.throws(() => createPlan([]), TypeError);
  assert.throws(() => createPlan(['ok', '  ']), TypeError);
});

test('markStep transitions, is immutable, and requires a note on failure', () => {
  const plan = createPlan(['a', 'b']);
  const done = markStep(plan, 0, 'done');
  assert.equal(done[0].status, 'done');
  assert.equal(done[1].status, 'pending');
  assert.equal(plan[0].status, 'pending', 'markStep must not mutate its input');
  assert.throws(() => markStep(plan, 0, 'failed'), TypeError);
  const failed = markStep(plan, 1, 'failed', 'no results');
  assert.equal(failed[1].note, 'no results');
  assert.throws(() => markStep(plan, 5, 'done'), RangeError);
  assert.throws(() => markStep(plan, 0, 'bogus'), TypeError);
});

test('renderPlan uses checklist glyphs and failure reason', () => {
  let plan = createPlan(['first', 'second', 'third']);
  plan = markStep(plan, 0, 'done');
  plan = markStep(plan, 1, 'failed', 'timeout');
  const text = renderPlan(plan);
  assert.match(text, /1\. \[v\] first/);
  assert.match(text, /2\. \[x\] second \(failed because timeout\)/);
  assert.match(text, /3\. \[ \] third/);
});

test('planProgress counts states', () => {
  let plan = createPlan(['a', 'b', 'c']);
  plan = markStep(plan, 0, 'done');
  plan = markStep(plan, 1, 'failed', 'x');
  assert.deepEqual(planProgress(plan), { total: 3, done: 1, failed: 1, pending: 1, complete: false });
});

test('shouldStop enforces no-tool-call and final-synthesis stopping criteria', () => {
  const plan = createPlan(['a', 'b', 'c']);
  assert.deepEqual(shouldStop(plan, 0), { stop: true, reason: 'no-tool-call' });
  assert.deepEqual(shouldStop(plan, 1), { stop: false, reason: null });

  const finished = markStep(markStep(markStep(plan, 0, 'done'), 1, 'done'), 2, 'done');
  assert.deepEqual(shouldStop(finished, 0), { stop: true, reason: 'plan-complete' });

  // The last (answer synthesis) step may legitimately issue no tool call.
  const finalSynthesis = markStep(markStep(plan, 0, 'done'), 1, 'done');
  assert.deepEqual(shouldStop(finalSynthesis, 0), { stop: true, reason: 'plan-complete' });
  assert.throws(() => shouldStop(plan, -1), TypeError);
});

test('budget ledger charges and rejects overruns with total taking precedence', () => {
  const budget = createBudget({ total: 5, perAgent: { bfrs: 3, dfrs: 3 } });
  const first = chargeBudget(budget, 'bfrs', 2);
  assert.equal(first.ok, true);
  assert.equal(first.budget.used, 2);
  assert.equal(budget.used, 0, 'chargeBudget must not mutate its input');

  const second = chargeBudget(first.budget, 'bfrs', 2);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'agent-exhausted');
  assert.equal(remainingBudget(first.budget, 'bfrs'), 1);
  assert.equal(remainingBudget(first.budget), 3);
  assert.equal(remainingBudget(first.budget, 'dfrs'), 3);
  assert.equal(remainingBudget(first.budget, 'unknown'), 3);

  const third = chargeBudget(first.budget, 'dfrs', 4);
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'total-exhausted');
  assert.throws(() => createBudget({ total: 0 }), TypeError);
  assert.throws(() => chargeBudget(budget, 'bfrs', 0), TypeError);
});

test('buildTask validates mode, entities, identifiers and budget', () => {
  const task = buildSubagentTask({
    mode: 'dfrs',
    entities: ['EGFR'],
    identifiers: ['PMID:34702654', 'C0021390'],
    knowledgeBases: ['PubMed'],
    actionBudget: 4,
  });
  assert.equal(task.mode, 'dfrs');
  assert.equal(task.actionBudget, 4);
  assert.deepEqual(task.entities, ['EGFR']);
  assert.deepEqual(task.identifiers, ['PMID:34702654', 'C0021390']);
  assert.deepEqual(task.knowledgeBases, ['PubMed']);
  assert.throws(() => buildSubagentTask({ mode: 'bfs', entities: ['x'], knowledgeBases: ['k'], actionBudget: 1 }), TypeError);
  assert.throws(() => buildSubagentTask({ mode: 'bfrs', entities: [], knowledgeBases: ['k'], actionBudget: 1 }), TypeError);
  assert.throws(() => buildSubagentTask({ mode: 'bfrs', entities: ['x'], knowledgeBases: [], actionBudget: 1 }), TypeError);
  assert.throws(() => buildSubagentTask({ mode: 'bfrs', entities: ['x'], knowledgeBases: ['k'], actionBudget: 0 }), TypeError);
  assert.throws(
    () => buildSubagentTask({ mode: 'bfrs', entities: ['x'], identifiers: ['not-an-id'], knowledgeBases: ['k'], actionBudget: 1 }),
    TypeError,
  );
});

test('isStandardIdentifier accepts PubTator, UMLS and PMID forms', () => {
  assert.equal(isStandardIdentifier('@GENE_TNF'), true);
  assert.equal(isStandardIdentifier('C0021390'), true);
  assert.equal(isStandardIdentifier('PMID:34702654'), true);
  assert.equal(isStandardIdentifier('TNF'), false);
  assert.equal(isStandardIdentifier(42), false);
});

test('describeTask renders mode label and all fields', () => {
  const task = buildSubagentTask({ mode: 'bfrs', entities: ['TNF'], knowledgeBases: ['KEGG'], actionBudget: 2 });
  const text = describeSubagentTask(task);
  assert.match(text, /Breadth-First ReSearch subagent/);
  assert.match(text, /identifiers: none/);
  assert.match(text, /action budget: 2/);
  const deep = buildSubagentTask({ mode: 'dfrs', entities: ['EGFR'], knowledgeBases: ['PubMed'], actionBudget: 3 });
  assert.match(describeSubagentTask(deep), /Depth-First ReSearch subagent/);
});

test('summary formatting enforces the 10-line cap at the real boundary', () => {
  const ok = formatSubagentSummary({
    files: [{ path: '/w/a.csv', description: 'trials' }],
    findings: ['one finding'],
  });
  assert.equal(ok.split('\n').length, 5);

  const exactlyTen = formatSubagentSummary({
    files: Array.from({ length: 6 }, (_, index) => ({ path: `/w/${index}.csv`, description: 'x' })),
    findings: ['one finding'],
  });
  assert.equal(exactlyTen.split('\n').length, 10, '6 files + 1 finding is the accepted boundary');

  assert.throws(
    () =>
      formatSubagentSummary({
        files: Array.from({ length: 7 }, (_, index) => ({ path: `/w/${index}.csv`, description: 'x' })),
        findings: ['one finding'],
      }),
    RangeError,
  );
  assert.throws(() => formatSubagentSummary({ files: [], findings: [] }), TypeError);
});

test('parseSummary round-trips and rejects malformed or oversized text', () => {
  const text = formatSubagentSummary({
    files: [{ path: '/w/a.csv', description: 'trials' }],
    findings: ['key insight'],
  });
  const parsed = parseSubagentSummary(text);
  assert.deepEqual(parsed.files, [{ path: '/w/a.csv', description: 'trials' }]);
  assert.deepEqual(parsed.findings, ['key insight']);
  assert.throws(() => parseSubagentSummary('nothing'), TypeError);
  assert.throws(() => parseSubagentSummary('# Files saved:\nMain findings:'), TypeError);
  assert.throws(() => parseSubagentSummary(Array.from({ length: 11 }, () => 'x').join('\n')), RangeError);
});

test('orchestration state records subagent runs and evidence without mutating inputs', () => {
  const budget = createBudget({ total: 5, perAgent: { bfrs: 3, dfrs: 3 } });
  const state = createOrchestrationState({ query: 'q', steps: ['s1'], budget });
  assert.equal(state.budget.total, 5);
  assert.equal(budget.used, 0, 'createState must not share a mutable ledger');

  const task = buildSubagentTask({ mode: 'bfrs', entities: ['TNF'], knowledgeBases: ['KEGG'], actionBudget: 2 });
  const summary = formatSubagentSummary({ files: [], findings: ['f'] });
  const recorded = recordSubagentRun(state, task, summary);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.state.budget.used, 2);
  assert.equal(recorded.state.subagentRuns.length, 1);
  assert.equal(state.subagentRuns.length, 0, 'recordSubagentRun must not mutate its input');
  assert.equal(recorded.state.subagentRuns[0].mode, 'bfrs');

  const blocked = recordSubagentRun(recorded.state, { ...task, actionBudget: 2 }, summary);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'agent-exhausted');
  assert.equal(blocked.state, recorded.state, 'rejection must return the original state');
  assert.equal(blocked.state.budget.used, 2);

  const blockedTotal = recordSubagentRun(
    recorded.state,
    buildSubagentTask({ mode: 'dfrs', entities: ['EGFR'], knowledgeBases: ['PubMed'], actionBudget: 4 }),
    summary,
  );
  assert.equal(blockedTotal.ok, false);
  assert.equal(blockedTotal.reason, 'total-exhausted');

  const withEvidence = addEvidence(recorded.state, {
    nodes: [{ id: 'GENE:TNF' }, { id: 'GENE:TNF' }, { id: 'DISEASE:UC' }],
    edges: [{ from: 'GENE:TNF', to: 'DISEASE:UC', relation: 'ASSOCIATED_WITH' }],
  });
  assert.equal(withEvidence.evidence.nodes.length, 2, 'duplicate node ids must be deduplicated');
  assert.equal(withEvidence.evidence.edges.length, 1);
  assert.equal(recorded.state.evidence.nodes.length, 0, 'addEvidence must not mutate its input');
  assert.throws(
    () => addEvidence(withEvidence, { edges: [{ from: 'GENE:TNF', to: 'GENE:IL6', relation: 'ASSOCIATED_WITH' }] }),
    TypeError,
  );
});

test('renderPrompt includes the plan, progress, budget and failed-step reason', () => {
  const state = createOrchestrationState({ query: 'q', steps: ['s1', 's2', 's3'] });
  const text = renderOrchestrationPrompt(state);
  assert.match(text, /1\. \[ \] s1/);
  assert.match(text, /2\. \[ \] s2/);
  assert.match(text, /3\. \[ \] s3/);
  assert.match(text, /Progress: 0\/3 done, 0 failed\./);
  assert.match(text, /Search budget remaining: 24 actions/);

  const failedPlan = markStep(markStep(state.plan, 0, 'done'), 1, 'failed', 'timeout');
  assert.match(renderOrchestrationPrompt({ ...state, plan: failedPlan }), /2\. \[x\] s2 \(failed because timeout\)/);
});

/**
 * Real-host behavior check. The caller supplies an actual DSH context and an
 * assertion module; no fake context or fake native agent is constructed here.
 */
export async function runtimeCheck(ctx, assert, { role } = {}) {
  // The native plugin contract probe calls this hook without a role. Only
  // enforce the role when the independent check supplies one.
  if (role !== undefined) assert.equal(role, 'orchestration', 'runtimeCheck must run for the orchestration role');
  assert.ok(ctx && ctx.agents, 'real ctx.agents required');
  const service =
    (typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined) ??
    (typeof ctx.get === 'function' ? ctx.get(SERVICE_NAME) : undefined);
  assert.ok(service, `${SERVICE_NAME} must be registered by the plugin`);

  const state = service.createState({
    query: 'Which genes are therapeutic targets in ulcerative colitis?',
    steps: ['Broad survey', 'Depth tracing', 'Synthesize answer'],
  });
  assert.equal(state.plan.length, 3);
  assert.deepEqual(state.plan.map((step) => step.status), ['pending', 'pending', 'pending']);
  assert.equal(state.budget.total, 24);
  assert.match(service.renderPrompt(state), /Search budget remaining: 24 actions/);

  const task = service.buildTask({
    mode: 'bfrs',
    entities: ['TNF'],
    identifiers: ['@GENE_TNF', 'C0021390'],
    knowledgeBases: ['PubTator', 'KEGG'],
    actionBudget: 3,
  });
  const summary = service.formatSummary({
    files: [{ path: '/workdir/tnf.csv', description: 'candidate entities' }],
    findings: ['TNF and IL6 dominate the inflammatory neighborhood.'],
  });
  const recorded = service.recordSubagentRun(state, task, summary);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.state.budget.used, 3);
  assert.equal(service.parseSummary(summary).files.length, 1);

  const sessionId = randomUUID();
  let handle;
  try {
    handle = await ctx.agents.create({ sessionId, meta: { cwd: process.cwd() } });
  } catch (error) {
    assert.fail(`native ctx.agents.create must succeed: ${error && error.message}`);
  }
  try {
    for (const method of ['send', 'followup', 'steer', 'inject', 'cancel', 'whenIdle', 'runMaintenance']) {
      assert.equal(typeof handle.agent[method], 'function', `native agent missing ${method}`);
    }
    assert.equal(handle.agent.session?.id, sessionId);
    assert.equal(typeof handle.agent.session?.header?.cwd, 'string');
    applyToAgent(handle.agent, state);
  } finally {
    await handle.dispose();
  }
}