// LOCKED: false
// Independent acceptance for the vcsa two-layer orchestration entry.
// It only drives the installed plugin through the real ctx (reflected service,
// real prompt registry, real agent turn). It does not import plugin source or tests.

const SERVICE = 'vcsaOrchestration';
const PROTOCOL_SECTION = 'vcsa-orchestration-protocol';
const STATE_CONTEXT = 'vcsa-orchestration-state';

const MODULES = [
  { id: 'm1', direction: 'down' },
  { id: 'm2', direction: 'down' },
  { id: 'm3', direction: 'up' },
  { id: 'm4', direction: 'up' },
];

// aged-down modules restored 2/2, aged-up restored 1/2 -> asymmetry +0.5
const AGED_DOWN_MORE_REVERSIBLE = [
  { drug: 'd1', moduleId: 'm1', delta: 1 },
  { drug: 'd1', moduleId: 'm2', delta: 1 },
  { drug: 'd1', moduleId: 'm3', delta: 1 },
  { drug: 'd1', moduleId: 'm4', delta: -1 },
];

// mirrored matrix: aged-down 0/2, aged-up 2/2 -> asymmetry -1
const AGED_UP_MORE_REVERSIBLE = [
  { drug: 'd1', moduleId: 'm1', delta: -1 },
  { drug: 'd1', moduleId: 'm2', delta: -1 },
  { drug: 'd1', moduleId: 'm3', delta: 1 },
  { drug: 'd1', moduleId: 'm4', delta: 1 },
];

// balanced matrix -> asymmetry 0, so the equal-weight rule is not contradicted
const SYMMETRIC = [
  { drug: 'd1', moduleId: 'm1', delta: 1 },
  { drug: 'd1', moduleId: 'm2', delta: 1 },
  { drug: 'd1', moduleId: 'm3', delta: 1 },
  { drug: 'd1', moduleId: 'm4', delta: 1 },
];

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('\n');
}

// Model-visible text of one request, taken only from messages[].content text blocks.
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : [];
  const parts = [];
  for (const message of messages) {
    const text = textOf(message && message.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

function readService(ctx) {
  const reflect = ctx && ctx.reflect;
  if (!reflect || typeof reflect.get !== 'function') return undefined;
  return reflect.get(SERVICE);
}

function sortedJoin(values) {
  return [...values].map(String).sort().join(',');
}

function roleList(record) {
  const log = record && Array.isArray(record.log) ? record.log : [];
  return log.map((entry) => entry && entry.role).filter(Boolean);
}

function runtimeContextEvents(events) {
  return (Array.isArray(events) ? events : []).filter(
    (event) =>
      event &&
      event.type === 'user/message' &&
      event.data &&
      event.data.source &&
      event.data.source.kind === 'runtime-context',
  );
}

export async function runtimeCheck(ctx, assert, info = {}) {
  const { role } = info;
  assert.equal(role, 'orchestration', 'entry harness role must be orchestration');
  assert.ok(ctx, 'real ctx required');

  const svc = readService(ctx);
  assert.ok(svc && typeof svc === 'object', `plugin must publish ctx.provide('${SERVICE}', service)`);
  assert.equal(typeof svc.runRound, 'function', 'service must expose runRound(input)');
  assert.equal(typeof svc.audit, 'function', 'service must expose audit(proposal, findings)');

  // Real prompt registry: protocol section and state context must be assembled.
  const assembled0 = await ctx.systemPrompt.assemble({});
  const protocol = (assembled0.sections ?? []).find((section) => section.name === PROTOCOL_SECTION);
  assert.ok(protocol, `real assembled prompt must contain section ${PROTOCOL_SECTION}`);
  assert.ok(
    protocol.text.includes('Analyzer -> Planner -> Auditor'),
    'protocol section must describe the outer Analyzer -> Planner -> Auditor cycle',
  );
  assert.ok(
    protocol.text.includes('finding ids'),
    'protocol section must state that Planner elements cite Analyzer finding ids',
  );

  const stateText0 = (assembled0.contexts ?? []).find((entry) => entry.name === STATE_CONTEXT);
  assert.ok(stateText0, `real assembled prompt must contain context ${STATE_CONTEXT}`);
  assert.ok(stateText0.text.includes('round=0'), 'fresh service must render round=0 in the assembled state context');
  assert.ok(stateText0.text.includes('rule=equal-weight'), 'fresh service must render the round-1 equal-weight rule');

  const state0 = typeof svc.getState === 'function' ? svc.getState() : undefined;
  assert.ok(
    state0 && Array.isArray(state0.auditLog),
    'service must expose the readable audit log as getState().auditLog',
  );
  assert.equal(state0.auditLog.length, 0, 'a fresh service starts with an empty audit log');

  // ---- Round 1: equal-weight rule contradicted by asymmetric reversibility ----
  const round1 = svc.runRound({
    round: 1,
    modules: MODULES,
    responses: AGED_DOWN_MORE_REVERSIBLE,
  });
  assert.equal(round1.round, 1);
  assert.equal(round1.analysis.reversibility.down.rate, 1, 'aged-down modules are restored 2/2');
  assert.equal(round1.analysis.reversibility.up.rate, 0.5, 'aged-up modules are restored only 1/2');
  assert.equal(round1.analysis.reversibility.asymmetry, 0.5, 'asymmetry must be down-rate minus up-rate');

  const findingIds1 = round1.analysis.findings.map((finding) => finding.id);
  assert.equal(
    sortedJoin(round1.analysis.findings.map((finding) => finding.kind)),
    'direction-asymmetry,rule-data-mismatch',
    'the Analyzer must surface the direction asymmetry and the equal-weight/rule-data mismatch',
  );
  assert.ok(findingIds1.includes('F1-asymmetry'), 'Analyzer findings must carry stable ids');

  const ruleElement1 = round1.proposal.elements.find((element) => element.kind === 'scoring-rule');
  assert.ok(ruleElement1, 'the Planner must propose a scoring-rule element when the rule is contradicted');
  assert.equal(ruleElement1.value.kind, 'balance-constrained-min', 'Planner must propose the balance-constrained min rule');
  assert.ok(
    ruleElement1.evidence.length > 0 && ruleElement1.evidence.every((id) => findingIds1.includes(id)),
    'Planner rule element must cite ids actually produced by the Analyzer',
  );
  assert.ok(
    round1.proposal.elements.some((element) => element.kind === 'retrieval-query'),
    'the Planner must propose the next-round retrieval query',
  );
  assert.equal(round1.audit.approved, true, 'grounded proposal must be approved');
  assert.equal(round1.revisions, 0, 'a grounded first proposal must not need a revision');
  assert.equal(round1.nextRule.kind, 'balance-constrained-min', 'approved rule must become the next round rule');

  // ---- Round 2: mirrored matrix, min rule active: asymmetry sign flips, no rule claim ----
  const round2 = svc.runRound({
    round: 2,
    modules: MODULES,
    responses: AGED_UP_MORE_REVERSIBLE,
  });
  assert.equal(round2.analysis.reversibility.down.rate, 0);
  assert.equal(round2.analysis.reversibility.up.rate, 1);
  assert.equal(round2.analysis.reversibility.asymmetry, -1, 'input change must flip the asymmetry sign');
  assert.equal(
    sortedJoin(round2.analysis.findings.map((finding) => finding.kind)),
    'direction-asymmetry',
    'an already balance-constrained rule must not be reported as mismatched',
  );
  assert.ok(
    round2.analysis.findings[0].summary.includes('aged-up modules are more reversible'),
    'Analyzer summary must follow the actual reversibility direction',
  );
  assert.equal(
    round2.proposal.elements.some((element) => element.kind === 'scoring-rule'),
    false,
    'no rule update is proposed when the data do not contradict the active rule',
  );
  assert.equal(round2.nextRule.kind, 'balance-constrained-min', 'rule must remain unchanged');

  // ---- Round 3: balanced matrix: no findings, so no rule claim is produced ----
  const round3 = svc.runRound({ round: 3, modules: MODULES, responses: SYMMETRIC });
  assert.equal(round3.analysis.reversibility.asymmetry, 0, 'balanced matrix has zero asymmetry');
  assert.equal(round3.analysis.findings.length, 0, 'balanced, rule-consistent data produce no findings');
  assert.equal(
    round3.proposal.elements.some((element) => element.kind === 'scoring-rule'),
    false,
    'no rule change without a data-driven mismatch',
  );
  assert.equal(round3.nextRule.kind, 'balance-constrained-min', 'next rule stays unchanged');

  // ---- Round 4: Auditor rejects, replan is actually invoked, revision cap terminates ----
  let replanCalls = 0;
  const round4 = svc.runRound({
    round: 4,
    modules: MODULES,
    responses: SYMMETRIC,
    rule: { kind: 'equal-weight' },
    maxRevisions: 1,
    replan: () => {
      replanCalls += 1;
      return {
        elements: [
          {
            id: 'P4-ungrounded',
            kind: 'scoring-rule',
            value: { kind: 'balance-constrained-min' },
            evidence: [],
          },
        ],
      };
    },
  });
  assert.equal(replanCalls, 1, 'the Auditor rejection must actually invoke the Planner revision callback once');
  assert.equal(round4.revisions, 1, 'revision count must reflect the executed revision');
  assert.equal(round4.audit.approved, false, 'ungrounded proposal must stay rejected at the revision cap');
  assert.equal(round4.nextRule.kind, 'equal-weight', 'a rejected proposal must not change the active rule');
  assert.equal(
    round4.log.map((entry) => entry.role).join('>'),
    'analyzer>planner>auditor>planner>auditor',
    'round log must keep the analyzer, planner, auditor, re-planner, re-auditor order',
  );

  const stateAt4 = svc.getState();
  assert.equal(stateAt4.auditLog.length, 4, 'each runRound must append exactly one readable audit record');
  assert.equal(
    roleList(stateAt4.auditLog[3]).join('>'),
    'analyzer>planner>auditor>planner>auditor',
    'the stored record for the rejected round must keep all role outputs of the revision loop',
  );

  // ---- Direct audit(proposal, findings): per-element grounding against real finding ids ----
  const directAudit = svc.audit(
    {
      elements: [
        {
          id: 'cite-ok',
          kind: 'scoring-rule',
          value: { kind: 'balance-constrained-min' },
          evidence: ['F1-asymmetry'],
        },
        { id: 'cite-none', kind: 'retrieval-query', evidence: [] },
        { id: 'cite-ghost', kind: 'scoring-rule', evidence: ['F1-ghost'] },
      ],
    },
    round1.analysis.findings,
  );
  assert.equal(directAudit.checked, 3, 'the Auditor must check every proposal element');
  assert.equal(directAudit.approved, false, 'uncited or ghost-cited elements must not be approved');
  assert.equal(
    sortedJoin(directAudit.rejected.map((entry) => entry.elementId)),
    'cite-ghost,cite-none',
    'the Auditor must reject uncited and non-existent finding references',
  );

  // ---- Round 5: approved update after the rejected round, to observe the state move ----
  const round5 = svc.runRound({ round: 5, modules: MODULES, responses: AGED_DOWN_MORE_REVERSIBLE });
  assert.equal(round5.audit.approved, true);
  assert.equal(round5.nextRule.kind, 'balance-constrained-min');

  // ---- Readable audit log: role outputs plus prompt version and tool-call provenance ----
  const state = svc.getState();
  assert.ok(state && Array.isArray(state.auditLog), 'audit log must stay readable after the rounds');
  assert.equal(state.auditLog.length, 5, 'each runRound must append exactly one readable audit record');
  for (const record of state.auditLog) {
    assert.ok(record && typeof record === 'object', 'audit record must be an object');
    assert.ok(
      typeof record.promptVersion === 'string' && record.promptVersion.length > 0,
      `audit record for round ${record.round} must record the prompt/protocol version used`,
    );
    assert.ok(
      Array.isArray(record.toolCalls),
      `audit record for round ${record.round} must record the round tool calls (empty array when none)`,
    );
    const roles = roleList(record);
    assert.ok(roles.includes('analyzer'), 'audit record must contain the Analyzer output');
    assert.ok(roles.includes('planner'), 'audit record must contain the Planner output');
    assert.ok(roles.includes('auditor'), 'audit record must contain the Auditor output');
    const analyzer = (record.log ?? []).find((entry) => entry.role === 'analyzer');
    assert.ok(analyzer && Array.isArray(analyzer.findings), 'the logged Analyzer output must carry its findings');
    const planner = (record.log ?? []).find((entry) => entry.role === 'planner');
    assert.ok(
      planner && planner.proposal && Array.isArray(planner.proposal.elements),
      'the logged Planner output must carry its proposal elements',
    );
    const auditor = (record.log ?? []).find((entry) => entry.role === 'auditor');
    assert.ok(
      auditor && auditor.audit && typeof auditor.audit.approved === 'boolean',
      'the logged Auditor output must carry its verdict',
    );
  }

  // ---- The assembled prompt must follow the current round/rule, not a stale snapshot ----
  const assembled1 = await ctx.systemPrompt.assemble({});
  const stateText1 = (assembled1.contexts ?? []).find((entry) => entry.name === STATE_CONTEXT);
  assert.ok(stateText1, 'state context must be present after the rounds');
  assert.ok(stateText1.text.includes('round=5'), 'the injected state must show the current round');
  assert.ok(
    stateText1.text.includes('rule=balance-constrained-min'),
    'the injected state must show the rule actually chosen by the Auditor-approved update',
  );
  assert.ok(stateText1.text !== stateText0.text, 'the injected state must change when round inputs change');
  assert.ok(!stateText1.text.includes('round=0'), 'the injected state must not stay stale');
}

export async function integrationCheck(ctx, assert, info = {}) {
  const { role, runTask } = info;
  assert.equal(role, 'orchestration', 'entry harness role must be orchestration');
  assert.equal(typeof runTask, 'function', 'runTask must be provided by the fresh-profile harness');

  const svc = readService(ctx);
  assert.ok(svc && typeof svc.runRound === 'function', `real service '${SERVICE}' must be installed`);

  const assembled0 = await ctx.systemPrompt.assemble({});
  const protocol0 = (assembled0.sections ?? []).find((section) => section.name === PROTOCOL_SECTION);
  assert.ok(protocol0, 'fresh profile must assemble the orchestration protocol section');
  const stateContext0 = (assembled0.contexts ?? []).find((entry) => entry.name === STATE_CONTEXT);
  assert.ok(stateContext0, 'fresh profile must assemble the orchestration state context');
  assert.ok(stateContext0.text.includes('round=0'), 'fresh profile must start at round=0');
  assert.ok(stateContext0.text.includes('rule=equal-weight'), 'fresh profile must start with the equal-weight rule');

  const reply = '已读取 vcsa 编排状态：第 1 轮，评分规则 balance-constrained-min。';
  let beforeRuns = 0;
  let afterRan = false;

  const result = await runTask({
    prompt: '读取当前 vcsa 编排轮次状态，确认评分规则与下一轮待办，然后回复确认。',
    responses: [reply],
    before: async (agent) => {
      assert.ok(agent, 'the host must provide the real agent to before()');
      beforeRuns += 1;
      const round = svc.runRound({
        round: 1,
        modules: MODULES,
        responses: AGED_DOWN_MORE_REVERSIBLE,
      });
      assert.equal(round.audit.approved, true);
      assert.equal(round.nextRule.kind, 'balance-constrained-min');
    },
    after: (agent, observed) => {
      afterRan = true;
      assert.ok(agent, 'the host must provide the real agent to after()');
      const requests = observed && observed.requests;
      assert.ok(Array.isArray(requests) && requests.length >= 1, 'the turn must issue at least one real model request');

      const lastText = requestText(requests[requests.length - 1]);
      assert.ok(
        lastText.includes('Orchestration protocol (vcsa)'),
        'the orchestration protocol section must reach the real model request',
      );
      assert.ok(
        lastText.includes('Analyzer -> Planner -> Auditor'),
        'the real model request must show the Analyzer -> Planner -> Auditor protocol',
      );
      assert.ok(
        lastText.includes('round=1'),
        'the real model request must show the round state produced by runRound() in before()',
      );
      assert.ok(
        lastText.includes('rule=balance-constrained-min'),
        'the real model request must show the rule chosen by the Auditor-approved update',
      );

      const eventList = Array.isArray(observed.events) ? observed.events : [];
      const runtimeContext = runtimeContextEvents(eventList);
      assert.ok(runtimeContext.length >= 1, 'orchestration state must persist as a source.kind=runtime-context user message');
      const persistedLatest = textOf(runtimeContext[runtimeContext.length - 1].data.content);
      assert.ok(persistedLatest.includes('round=1'), 'the latest persisted runtime context must carry the round state');
      assert.ok(
        persistedLatest.includes('rule=balance-constrained-min'),
        'the latest persisted runtime context must carry the chosen rule',
      );

      const assistantMessages = eventList.filter((event) => event && event.type === 'assistant/message');
      assert.ok(assistantMessages.length >= 1, 'the turn must persist an assistant message');
      const assistantText = assistantMessages
        .map((event) => textOf(event.data && event.data.message && event.data.message.content))
        .filter(Boolean)
        .join('\n');
      assert.ok(assistantText.includes('已读取 vcsa 编排状态'), 'the deterministic reply must be the persisted assistant output');
    },
  });

  assert.equal(beforeRuns, 1, 'before() must run once for the single real turn');
  assert.ok(afterRan, 'after() must observe the completed turn');
  assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 1, 'runTask must return the real requests');
  assert.ok(result.requests.some((request) => requestText(request).includes('round=1')), 'some real request must carry round=1');

  const events = Array.isArray(result.events) ? result.events : [];
  const persistedRuntime = runtimeContextEvents(events)
    .map((event) => textOf(event.data.content))
    .join('\n');
  assert.ok(persistedRuntime.includes('round=1'), 'the returned events must persist the orchestration state');
  assert.ok(
    persistedRuntime.includes('rule=balance-constrained-min'),
    'the returned events must persist the rule the service chose',
  );
}