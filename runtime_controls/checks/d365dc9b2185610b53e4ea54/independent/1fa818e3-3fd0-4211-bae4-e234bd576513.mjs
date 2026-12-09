// Independent DSH acceptance for dsh-plugin:user/added/a56f6bf44883cbf0a097abbc
//
// The paper mechanism (EMR-AGENT, arXiv:2510.00549v2) is a controller: it decides
// whether the next step is another model call, a SQL observation, a relink, or a
// stop.  A passive `ctx.provide` state machine is therefore not sufficient
// orchestration evidence; the controller must drive real DSH model/tool calls.
//
// This file has two exports, as required by the Metaharness independent-check
// contract.  It never imports the plugin and never fabricates a ctx.
//
// Review note: the fixture-consistency pre-check is in `precheck.mjs` and its
// command/result is recorded in `review.json`.

const SERVICE = 'emrAgentCfsaOrchestrator';
const PROMPT_MARKER = 'SYNTHETIC-EMR-CFSA-2026-11-23';
const A_GUIDELINE = 'EMR-CFSA-GUIDELINE-A male code is 23';
const B_GUIDELINE = 'EMR-CFSA-GUIDELINE-B male code is not documented';
const B_MISSING = 'the male gender code is not documented';

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && block.type === 'text' && typeof block.text === 'string') return block.text;
      return '';
    })
    .join('\n');
}

function requestText(request) {
  return (request && request.messages ? request.messages : [])
    .map((message) => textOf(message.content))
    .join('\n');
}

function closeTo(assert, actual, expected, label) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    `${label}: expected ${expected}, got ${actual}`,
  );
}

function expectAction(assert, action, allowed, label) {
  assert.ok(
    allowed.includes(action.action),
    `${label}: expected action one of [${allowed.join(', ')}], got ${action.action} (phase=${action.phase})`,
  );
}

function toSqlGeneration(svc) {
  let state = svc.createInitialState({ id: 'synthetic-cfsa' });
  state = svc.advance(state, { type: 'schema-linked', guideline: 'synthetic guideline', missing: [] });
  state = svc.advance(state, { type: 'sufficiency-assessed', sufficient: true });
  state = svc.advance(state, { type: 'sql-generated' });
  return state;
}

function cmaFixture() {
  return {
    target: 'Heart Rate',
    candidates: [
      { name: 'Heart Rate' },
      { name: 'heart rate monitor' },
      { name: 'heat' },
      { name: 'Pulse' },
      { name: 'zzz' },
    ],
  };
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.equal(role, 'orchestration', 'entry must declare the orchestration role');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'entryId must be provided by the harness');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, `real service ${SERVICE} must be provided by the entry`);
  for (const method of ['createInitialState', 'nextAction', 'advance', 'temperatureForObservation', 'classifySqlOutcome', 'matchCandidates']) {
    assert.equal(typeof svc[method], 'function', `${SERVICE}.${method} must be callable`);
  }

  const cfg = svc.config;
  assert.ok(cfg && typeof cfg === 'object', 'service must expose its effective configuration');
  assert.equal(cfg.maxObservations, 10, 'paper observation budget is 10');
  assert.equal(cfg.maxQueriesPerObservation, 5, 'paper observation query budget is 5');
  assert.equal(cfg.maxErrorRetries, 5, 'paper error-feedback retry budget is 5');
  assert.equal(cfg.maxSchemaLinkRetries, 5, 'paper schema-link retry budget is 5');
  assert.equal(cfg.candidateFirstThreshold, 80, 'CMA first-round threshold is 80');
  assert.equal(cfg.candidateSecondThreshold, 90, 'CMA second-round threshold is 90');
  closeTo(assert, cfg.temperatureStep, 0.1, 'paper temperature step');

  // ---- CFSA phase walk: init / schema linking / sufficiency ----
  let state = svc.createInitialState({ id: 'synthetic-cfsa' });
  assert.equal(state.phase, 'init');
  let action = svc.nextAction(state);
  expectAction(assert, action, ['schema-link'], 'init');

  state = svc.advance(state, { type: 'schema-linked', guideline: 'g1', missing: ['male code'] });
  assert.equal(state.guideline, 'g1');
  assert.ok(Array.isArray(state.missing) && state.missing.includes('male code'), 'schema guideline must retain its missing-information annotation');
  action = svc.nextAction(state);
  expectAction(assert, action, ['assess-sufficiency'], 'after schema link');

  state = svc.advance(state, { type: 'sufficiency-assessed', sufficient: false });
  action = svc.nextAction(state);
  expectAction(assert, action, ['generate-observation-sql'], 'insufficient schema');
  assert.equal(action.maxQueries, 5, 'observation request must cap SQL at 5 queries');
  closeTo(assert, action.temperature, 0, 'first observation temperature');

  // Paper temperature schedule: 0 for the first five observations, then +0.1.
  for (let i = 0; i < 5; i += 1) {
    closeTo(assert, svc.temperatureForObservation(i), 0, `observation ${i} temperature`);
  }
  closeTo(assert, svc.temperatureForObservation(5), 0.1, 'observation 5 temperature');
  closeTo(assert, svc.temperatureForObservation(6), 0.2, 'observation 6 temperature');
  closeTo(assert, svc.temperatureForObservation(9), 0.5, 'observation 9 temperature');

  // SQL-based Observation: execute, then Data Sufficiency Check.
  state = svc.advance(state, { type: 'observation-executed' });
  assert.equal(state.observationCount, 1);
  action = svc.nextAction(state);
  expectAction(assert, action, ['check-data-sufficiency'], 'after observation execution');

  // A no-information data check must repeat the SQL Sufficiency Assessment before
  // asking for observation SQL again (paper section 3.2).
  state = svc.advance(state, { type: 'data-checked', informative: false });
  action = svc.nextAction(state);
  expectAction(assert, action, ['assess-sufficiency'], 'after uninformative data check');

  // ---- informative data check / schema guideline update / SQL generation ----
  let upd = svc.createInitialState({ id: 'synthetic-cfsa-update' });
  upd = svc.advance(upd, { type: 'schema-linked', guideline: 'g1', missing: [] });
  upd = svc.advance(upd, { type: 'sufficiency-assessed', sufficient: false });
  upd = svc.advance(upd, { type: 'observation-executed' });
  upd = svc.advance(upd, { type: 'data-checked', informative: true });
  action = svc.nextAction(upd);
  expectAction(assert, action, ['update-schema-guideline'], 'after informative data check');

  upd = svc.advance(upd, { type: 'schema-updated', guideline: 'g2' });
  assert.equal(upd.guideline, 'g2', 'schema guideline update must be retained');
  action = svc.nextAction(upd);
  expectAction(assert, action, ['assess-sufficiency'], 'after schema guideline update');

  upd = svc.advance(upd, { type: 'sufficiency-assessed', sufficient: true });
  action = svc.nextAction(upd);
  expectAction(assert, action, ['generate-sql'], 'sufficient schema');

  upd = svc.advance(upd, { type: 'sql-generated' });
  action = svc.nextAction(upd);
  expectAction(assert, action, ['classify-sql-outcome'], 'after final SQL generation');

  upd = svc.advance(upd, { type: 'sql-outcome', outcome: { rowCount: 3, columns: ['stay_id'] } });
  action = svc.nextAction(upd);
  assert.equal(action.action, 'stop', 'successful SQL must terminate the controller');
  assert.equal(action.reason, 'success');

  // ---- Error Feedback: syntactic error -> immediate regenerate ----
  let syn = toSqlGeneration(svc);
  syn = svc.advance(syn, { type: 'sql-outcome', outcome: { error: 'syntax error at or near "FROM"' } });
  assert.equal(syn.phase, 'sql-gen', 'syntactic error must stay in SQL generation');
  action = svc.nextAction(syn);
  assert.notEqual(action.action, 'classify-sql-outcome', 'syntactic error must not re-enter outcome classification without regenerating');
  expectAction(assert, action, ['regenerate-sql', 'generate-sql'], 'syntactic error');
  assert.equal(syn.schemaLinkRetries, 0, 'syntactic error must not consume schema-link retries');

  // ---- Error Feedback: schema mismatch -> relink with the error text ----
  let mis = toSqlGeneration(svc);
  mis = svc.advance(mis, { type: 'sql-outcome', outcome: { error: 'column "gender_code" does not exist' } });
  assert.equal(mis.phase, 'schema-link', 'schema mismatch must return to schema linking');
  action = svc.nextAction(mis);
  expectAction(assert, action, ['relink-schema', 'schema-link'], 'schema mismatch');
  const feedback = JSON.stringify(action) + JSON.stringify(mis);
  assert.ok(feedback.includes('gender_code'), 'schema mismatch error text must be carried as relink feedback');
  assert.ok(mis.schemaLinkRetries >= 1, 'schema mismatch must count a schema-link retry');

  // ---- Budgets and termination ----
  let err = toSqlGeneration(svc);
  for (let i = 0; i < 5; i += 1) {
    err = svc.advance(err, { type: 'sql-outcome', outcome: { error: 'syntax error at or near "SELECT"' } });
  }
  assert.equal(err.errorRetries, 5, 'five syntactic failures must be counted');
  action = svc.nextAction(err);
  assert.equal(action.action, 'stop', 'error-retry budget must terminate the controller');
  assert.equal(action.reason, 'error-retry-budget-exhausted');

  let budget = svc.createInitialState({ id: 'synthetic-cfsa-budget' });
  budget = svc.advance(budget, { type: 'schema-linked', guideline: 'g', missing: [] });
  budget = svc.advance(budget, { type: 'sufficiency-assessed', sufficient: false });
  for (let i = 0; i < 10; i += 1) {
    action = svc.nextAction(budget);
    expectAction(assert, action, ['generate-observation-sql'], `observation ${i}`);
    closeTo(assert, action.temperature, svc.temperatureForObservation(i), `observation ${i} scheduled temperature`);
    budget = svc.advance(budget, { type: 'observation-executed' });
    budget = svc.advance(budget, { type: 'data-checked', informative: false });
    action = svc.nextAction(budget);
    if (i < 9) {
      expectAction(assert, action, ['assess-sufficiency'], `post-data-check ${i}`);
      budget = svc.advance(budget, { type: 'sufficiency-assessed', sufficient: false });
    }
  }
  assert.equal(budget.observationCount, 10, 'exactly ten observations must be driven');
  action = svc.nextAction(budget);
  if (action.action === 'assess-sufficiency') {
    budget = svc.advance(budget, { type: 'sufficiency-assessed', sufficient: false });
    action = svc.nextAction(budget);
  }
  assert.equal(action.action, 'stop', 'observation budget must terminate the controller');
  assert.equal(action.reason, 'observation-budget-exhausted');

  // Schema-link retry budget: after five mismatches the controller must stop,
  // not silently re-enter sufficiency assessment.
  let relink = toSqlGeneration(svc);
  for (let i = 0; i < 5; i += 1) {
    relink = svc.advance(relink, { type: 'sql-outcome', outcome: { error: 'column "x" does not exist' } });
    assert.equal(relink.schemaLinkRetries, i + 1, 'schema-link retry counter');
    action = svc.nextAction(relink);
    if (i < 4) {
      expectAction(assert, action, ['relink-schema', 'schema-link'], `schema mismatch ${i}`);
      relink = svc.advance(relink, { type: 'schema-linked', guideline: `g${i}`, missing: [] });
      relink = svc.advance(relink, { type: 'sufficiency-assessed', sufficient: true });
    } else {
      assert.equal(action.action, 'stop', 'schema-link retry budget must terminate the controller');
      assert.match(action.reason, /schema-link|error-retry/, 'schema-link budget must have an explicit stop reason');
    }
  }

  // ---- CMA: feature locating + two-round candidate matching thresholds ----
  const fixture = cmaFixture();
  const matched = svc.matchCandidates(fixture.target, fixture.candidates);
  assert.ok(matched && Array.isArray(matched.first) && Array.isArray(matched.second), 'matchCandidates must return first/second rounds');
  assert.ok(matched.first.every((item) => item.score >= 80), 'first CMA round must filter at 80');
  assert.ok(matched.second.every((item) => item.score >= 90), 'second CMA round must filter at 90');
  assert.ok(matched.second.every((item) => matched.first.some((first) => first.name === item.name && first.score === item.score)), 'second CMA round must be a subset of the first');
  const firstNames = matched.first.map((item) => item.name);
  const secondNames = matched.second.map((item) => item.name);
  assert.ok(firstNames.includes('Heart Rate'), 'exact CMA match must pass the first round');
  assert.ok(firstNames.includes('heart rate monitor'), 'near CMA match must score 85');
  assert.ok(firstNames.includes('heat'), 'score 80 must be included at the first-round boundary');
  assert.ok(!secondNames.includes('heat'), 'score 80 must be excluded by the 90 threshold');
  assert.ok(!secondNames.includes('heart rate monitor'), 'score 85 must be excluded by the 90 threshold');
  assert.ok(secondNames.includes('Heart Rate'), 'exact match must survive the second round');

  const boundary = svc.matchCandidates('heart-rate', [{ name: 'Heart Rate' }]);
  assert.equal(boundary.first.length, 1);
  assert.equal(boundary.first[0].score, 100, 'case/punctuation-normalized exact match must score 100');
  assert.equal(boundary.second.length, 1, 'score 100 must pass the second-round threshold');

  return {
    ok: true,
    service: SERVICE,
    config: { ...cfg },
    cma: { first: matched.first, second: matched.second },
  };
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.equal(role, 'orchestration', 'integration check requires the orchestration role');
  assert.equal(typeof runTask, 'function', 'integrationCheck must receive the real runTask driver');
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  assert.ok(ctx.tools && typeof ctx.tools.definitions === 'function', 'real tool registry is required');
  assert.ok(ctx.sessionQuery && typeof ctx.sessionQuery.readSession === 'function', 'real session query service is required');

  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, `real service ${SERVICE} must be provided by the entry`);
  const initial = svc.nextAction(svc.createInitialState({ id: 'synthetic-integration' }));
  expectAction(assert, initial, ['schema-link'], 'integration initial controller action');

  const prompt = [
    `${PROMPT_MARKER}: extract the synthetic ICU cohort.`,
    '[Schema Information] table chartevents(stay_id integer, gender integer, itemid integer, valuenum float); table d_items(itemid integer, label text); table icustays(stay_id integer, gender integer, age integer).',
    '[Database Manual] gender is an integer code; chartevents.itemid joins d_items.itemid.',
    '[Evaluation Memo] use ICU-stay level features only.',
    '[Cohort Selection] include only Male patients aged 19-29.',
    '[Features] ICU-stay id, gender, age.',
  ].join('\n');

  async function runBranch(kind) {
    const guideline = kind === 'correct' ? A_GUIDELINE : B_GUIDELINE;
    const responses = [
      `Mapping Table: db.chartevents, Columns: gender\n[Schema Guideline]: ${guideline}.`,
      kind === 'correct'
        ? '<output><correct></output><SQL queries></SQL queries>'
        : `<output><need more information></output><SQL queries>SELECT DISTINCT gender FROM chartevents LIMIT 5</SQL queries>`,
      '<SQL query>SELECT stay_id, gender, age FROM icustays WHERE gender = 23</SQL query>',
      'SYNTHETIC-EMR-FINAL: cohort extracted.',
    ];

    let toolDefinitions = null;
    let snapshot = null;
    let queryError = null;
    let agentSessionId = null;
    const result = await runTask({
      prompt,
      responses,
      before(agent) {
        toolDefinitions = ctx.tools.definitions(agent);
        agentSessionId = agent && agent.session ? agent.session.id : null;
      },
      async after(agent, runResult) {
        const sessionId = (agent && agent.session ? agent.session.id : null) || agentSessionId;
        if (sessionId) {
          try {
            snapshot = await ctx.sessionQuery.readSession(sessionId);
          } catch (error) {
            queryError = error;
          }
        }
        return runResult;
      },
    });
    return { result, toolDefinitions, snapshot, queryError };
  }

  const correct = await runBranch('correct');
  const observe = await runBranch('observe');

  // A real controller must make at least three model calls: schema linking,
  // sufficiency assessment, and then the branch-specific next action.  A native
  // ReAct turn with a text-only determinism stream makes one request.
  assert.ok(
    correct.result.requests.length >= 3,
    `correct branch must be driven by the controller (>=3 model requests), got ${correct.result.requests.length}`,
  );
  assert.ok(
    observe.result.requests.length >= 3,
    `observation branch must be driven by the controller (>=3 model requests), got ${observe.result.requests.length}`,
  );

  const correct0 = requestText(correct.result.requests[0]);
  const correct1 = requestText(correct.result.requests[1]);
  const correct2 = requestText(correct.result.requests[2]);
  const observe0 = requestText(observe.result.requests[0]);
  const observe1 = requestText(observe.result.requests[1]);
  const observe2 = requestText(observe.result.requests[2]);

  assert.ok(correct0.includes(PROMPT_MARKER), 'first model request must carry the real task input');
  assert.ok(observe0.includes(PROMPT_MARKER), 'first model request must carry the real task input');
  assert.match(correct0, /schema|guideline/i, 'first model request must be the schema-linking step');
  assert.match(observe0, /schema|guideline/i, 'first model request must be the schema-linking step');

  assert.ok(correct1.includes(A_GUIDELINE), 'sufficiency request must carry the parsed schema guideline');
  assert.ok(observe1.includes(B_GUIDELINE), 'sufficiency request must carry the parsed schema guideline');

  assert.ok(correct1 !== observe1, 'branch state must change the sufficiency request');

  // `<correct>` -> SQL Generation; `<need more information>` -> Observation SQL.
  assert.match(correct2, /generate[^.]*sql|sql generation|write[^.]*query|final sql/i, 'correct branch must request SQL generation');
  assert.ok(!/observation\s+sql|generate-observation-sql/i.test(correct2), 'correct branch must not request observation SQL');
  assert.match(observe2, /observation/i, 'need-more-information branch must request observation SQL');
  assert.ok(observe2.includes('gender'), 'observation request must carry the missing gender information');
  assert.ok(/5/.test(observe2), 'observation request must state the five-query cap');
  assert.ok(correct2 !== observe2, 'the controller state must change the third model request');

  // Real storage: the controller-driven turns must be replayable session logs.
  assert.equal(correct.queryError, null, 'sessionQuery.readSession must replay the correct-branch log');
  assert.equal(observe.queryError, null, 'sessionQuery.readSession must replay the observation-branch log');
  assert.ok(correct.snapshot && Array.isArray(correct.snapshot.events), 'correct branch must have a real session log');
  assert.ok(observe.snapshot && Array.isArray(observe.snapshot.events), 'observation branch must have a real session log');
  assert.ok(correct.snapshot.events.some((event) => event.type === 'user/message'), 'session log must contain the user task');
  assert.ok(correct.snapshot.events.some((event) => event.type === 'assistant/message'), 'session log must contain assistant output');
  assert.ok(observe.snapshot.events.some((event) => event.type === 'assistant/message'), 'session log must contain assistant output');

  // Real tool registry: the controller runs against the actual DSH tool surface.
  assert.ok(Array.isArray(correct.toolDefinitions) && correct.toolDefinitions.length > 0, 'real DSH tools must be visible to the controller turn');
  assert.ok(
    correct.toolDefinitions.every((definition) => definition && typeof definition.name === 'string' && definition.parameters && typeof definition.parameters === 'object'),
    'tool definitions must be real JSON-schema definitions',
  );

  return {
    ok: true,
    service: SERVICE,
    requests: { correct: correct.result.requests.length, observe: observe.result.requests.length },
    branchDivergence: true,
  };
}