// LOCKED: false
// LOCKED: false
import test from 'node:test';
import { strict as nodeAssert } from 'node:assert/strict';
import {
  DEFAULT_CONFIG,
  SERVICE,
  advance,
  buildObservationRequest,
  buildSqlGenerationRequest,
  buildSufficiencyRequest,
  classifySqlOutcome,
  createInitialState,
  installController,
  isEmrOrchestrationTask,
  matchCandidates,
  nextAction,
  normalizeConfig,
  parseLinkedColumns,
  parseMissingInformation,
  parseSchemaGuideline,
  parseSufficiency,
  planControllerStep,
  temperatureForObservation,
} from './index.mjs';

const A = 'EMR-CFSA-GUIDELINE-A male code is 23';
const B = 'EMR-CFSA-GUIDELINE-B male code is not documented';

function toSqlGeneration(config = DEFAULT_CONFIG) {
  let state = createInitialState({ id: 'synthetic-cfsa' });
  state = advance(state, { type: 'schema-linked', guideline: 'synthetic guideline', missing: [] }, config);
  state = advance(state, { type: 'sufficiency-assessed', sufficient: true }, config);
  state = advance(state, { type: 'sql-generated' }, config);
  return state;
}

test('paper budgets, temperature schedule and outcome classes', () => {
  nodeAssert.equal(DEFAULT_CONFIG.maxObservations, 10);
  nodeAssert.equal(DEFAULT_CONFIG.maxQueriesPerObservation, 5);
  nodeAssert.equal(DEFAULT_CONFIG.maxErrorRetries, 5);
  nodeAssert.equal(DEFAULT_CONFIG.maxSchemaLinkRetries, 5);
  nodeAssert.equal(DEFAULT_CONFIG.candidateFirstThreshold, 80);
  nodeAssert.equal(DEFAULT_CONFIG.candidateSecondThreshold, 90);
  nodeAssert.equal(temperatureForObservation(0), 0);
  nodeAssert.equal(temperatureForObservation(4), 0);
  nodeAssert.ok(Math.abs(temperatureForObservation(5) - 0.1) < 1e-9);
  nodeAssert.ok(Math.abs(temperatureForObservation(9) - 0.5) < 1e-9);
  nodeAssert.equal(classifySqlOutcome({ error: 'syntax error at or near "FROM"' }), 'syntactic');
  nodeAssert.equal(classifySqlOutcome({ error: 'column "gender_code" does not exist' }), 'schema-mismatch');
  nodeAssert.equal(classifySqlOutcome({ rowCount: 0 }), 'schema-mismatch');
  nodeAssert.equal(classifySqlOutcome({ rowCount: 3, columns: ['stay_id'] }), 'none');
  nodeAssert.equal(normalizeConfig().maxObservations, 10);
  nodeAssert.throws(() => normalizeConfig({ maxObservations: 0 }), TypeError);
  nodeAssert.throws(() => normalizeConfig({ candidateFirstThreshold: 101 }), RangeError);
});

test('schema linking asks for sufficiency before any SQL generation', () => {
  let state = createInitialState({ id: 'walk' });
  nodeAssert.equal(state.phase, 'init');
  nodeAssert.deepEqual(nextAction(state), { phase: 'schema-link', action: 'schema-link' });
  state = advance(state, { type: 'schema-linked', guideline: A, missing: [] });
  nodeAssert.equal(state.phase, 'sufficiency');
  nodeAssert.equal(nextAction(state).action, 'assess-sufficiency');
});

test('insufficient schema produces budgeted observation SQL at temperature 0', () => {
  let state = createInitialState({ id: 'observe' });
  state = advance(state, { type: 'schema-linked', guideline: B, missing: [B] });
  state = advance(state, { type: 'sufficiency-assessed', sufficient: false });
  const action = nextAction(state);
  nodeAssert.equal(action.action, 'generate-observation-sql');
  nodeAssert.equal(action.maxQueries, 5);
  nodeAssert.equal(action.temperature, 0);
  nodeAssert.deepEqual(action.missing, [B]);
});

test('uninformative observation repeats assessment; informative updates guideline', () => {
  let state = createInitialState({ id: 'data-check' });
  state = advance(state, { type: 'schema-linked', guideline: B, missing: [B] });
  state = advance(state, { type: 'sufficiency-assessed', sufficient: false });
  state = advance(state, { type: 'observation-executed', queries: 2 });
  nodeAssert.equal(nextAction(state).action, 'check-data-sufficiency');
  let uninformative = advance(state, { type: 'data-checked', informative: false });
  nodeAssert.equal(nextAction(uninformative).action, 'assess-sufficiency');
  uninformative = advance(uninformative, { type: 'sufficiency-assessed', sufficient: false });
  nodeAssert.equal(nextAction(uninformative).action, 'generate-observation-sql');
  nodeAssert.equal(nextAction(uninformative).temperature, 0);

  let informative = advance(state, { type: 'data-checked', informative: true });
  nodeAssert.equal(nextAction(informative).action, 'update-schema-guideline');
  informative = advance(informative, { type: 'schema-updated', guideline: 'gender code 23' });
  nodeAssert.equal(nextAction(informative).action, 'assess-sufficiency');
  informative = advance(informative, { type: 'sufficiency-assessed', sufficient: true });
  nodeAssert.equal(nextAction(informative).action, 'generate-sql');
});

test('successful SQL terminates with an explicit success reason', () => {
  const state = advance(toSqlGeneration(), { type: 'sql-outcome', outcome: { rowCount: 4, columns: ['stay_id'] } });
  nodeAssert.equal(state.phase, 'done');
  nodeAssert.deepEqual(nextAction(state), { phase: 'done', action: 'stop', reason: 'success' });
});

test('syntactic errors regenerate and stop after five retries', () => {
  let state = advance(toSqlGeneration(), { type: 'sql-outcome', outcome: { error: 'syntax error at or near "FROM"' } });
  nodeAssert.equal(state.phase, 'sql-gen');
  nodeAssert.equal(state.schemaLinkRetries, 0);
  nodeAssert.equal(nextAction(state).action, 'regenerate-sql');
  for (let index = 1; index < 5; index += 1) {
    state = advance(state, { type: 'sql-outcome', outcome: { error: 'syntax error at position ' + index } });
  }
  nodeAssert.equal(state.errorRetries, 5);
  nodeAssert.deepEqual(nextAction(state), { phase: 'failed', action: 'stop', reason: 'error-retry-budget-exhausted' });
});

test('schema mismatch relinks with the actual error text and stops after five retries', () => {
  const error = 'column "gender_code" does not exist';
  let mismatch = advance(toSqlGeneration(), { type: 'sql-outcome', outcome: { error } });
  nodeAssert.equal(mismatch.phase, 'schema-link');
  nodeAssert.equal(mismatch.schemaLinkRetries, 1);
  const action = nextAction(mismatch);
  nodeAssert.equal(action.action, 'relink-schema');
  nodeAssert.ok(JSON.stringify(action).includes('gender_code'));
  nodeAssert.ok(JSON.stringify(mismatch).includes('gender_code'));

  let state = toSqlGeneration();
  for (let index = 0; index < 5; index += 1) {
    state = advance(state, { type: 'sql-outcome', outcome: { error } });
    nodeAssert.equal(state.schemaLinkRetries, index + 1);
    const next = nextAction(state);
    if (index < 4) {
      nodeAssert.equal(next.action, 'relink-schema');
      state = advance(state, { type: 'schema-linked', guideline: 'relinked' });
      state = advance(state, { type: 'sufficiency-assessed', sufficient: true });
    } else {
      nodeAssert.match(next.reason, /schema-link|error-retry/);
    }
  }
});

test('observation budget stops explicitly after ten observations', () => {
  let state = createInitialState({ id: 'budget' });
  state = advance(state, { type: 'schema-linked', guideline: B, missing: [B] });
  state = advance(state, { type: 'sufficiency-assessed', sufficient: false });
  for (let index = 0; index < 10; index += 1) {
    const action = nextAction(state);
    nodeAssert.equal(action.action, 'generate-observation-sql');
    nodeAssert.equal(action.maxQueries, 5);
    nodeAssert.ok(Math.abs(action.temperature - temperatureForObservation(index)) < 1e-9);
    state = advance(state, { type: 'observation-executed' });
    state = advance(state, { type: 'data-checked', informative: false });
    const assess = nextAction(state);
    nodeAssert.equal(assess.action, 'assess-sufficiency');
    if (index < 9) state = advance(state, { type: 'sufficiency-assessed', sufficient: false });
  }
  state = advance(state, { type: 'sufficiency-assessed', sufficient: false });
  nodeAssert.deepEqual(nextAction(state), { phase: 'failed', action: 'stop', reason: 'observation-budget-exhausted' });
});

test('CMA applies 80 then 90 thresholds and a subset second round', () => {
  const result = matchCandidates('Heart Rate', [
    { name: 'Heart Rate' },
    { name: 'heart rate monitor' },
    { name: 'heat' },
    { name: 'Pulse' },
    { name: 'zzz' },
  ]);
  nodeAssert.deepEqual(result.first.map((item) => [item.name, item.score]), [
    ['Heart Rate', 100],
    ['heart rate monitor', 85],
    ['heat', 80],
  ]);
  nodeAssert.deepEqual(result.second.map((item) => [item.name, item.score]), [['Heart Rate', 100]]);
  const boundary = matchCandidates('heart-rate', [{ name: 'Heart Rate' }]);
  nodeAssert.equal(boundary.first[0].score, 100);
  nodeAssert.equal(boundary.second.length, 1);
  nodeAssert.throws(() => matchCandidates('', []), TypeError);
});

test('schema guideline and missing-information parsing feeds the next request', () => {
  const guideline = parseSchemaGuideline('Mapping Table: chartevents\n[Schema Guideline]: ' + B + '.');
  nodeAssert.equal(guideline, B);
  nodeAssert.deepEqual(parseMissingInformation(guideline), [B]);
  nodeAssert.equal(parseSchemaGuideline('[Schema Guideline]: ' + A), A);
  nodeAssert.deepEqual(parseMissingInformation(A), []);
  nodeAssert.deepEqual(parseLinkedColumns('Mapping Table: db.chartevents, Columns: gender'), ['gender']);
  nodeAssert.deepEqual(parseLinkedColumns('Columns: stay_id, gender\n[Schema Guideline]: x'), ['stay_id', 'gender']);
  nodeAssert.equal(parseSufficiency('<output><correct></output>'), true);
  nodeAssert.equal(parseSufficiency('<output><need more information></output>'), false);
  nodeAssert.equal(parseSufficiency('unparseable'), null);
  nodeAssert.equal(isEmrOrchestrationTask('[Schema Information] tables\n[Cohort Selection] male'), true);
  nodeAssert.equal(isEmrOrchestrationTask('plain question'), false);
});

test('controller state changes the third request and the terminating step', () => {
  const entryFor = (guideline) => {
    const entry = { state: createInitialState({ id: 'entry' }), phase: 'schema-link', terminal: false, guideline: null };
    const first = planControllerStep(entry, 'Mapping Table: chartevents\n[Schema Guideline]: ' + guideline + '.');
    nodeAssert.equal(first.action.action, 'assess-sufficiency');
    nodeAssert.ok(first.message.includes(guideline));
    return entry;
  };

  const correctEntry = entryFor(A);
  const correct = planControllerStep(correctEntry, '<output><correct></output><SQL queries></SQL queries>');
  nodeAssert.equal(correct.action.action, 'generate-sql');
  nodeAssert.match(correct.message, /sql generation|final sql/i);
  nodeAssert.ok(!/observation\s+sql|generate-observation-sql/i.test(correct.message));

  const observeEntry = entryFor(B);
  const observe = planControllerStep(observeEntry, '<output><need more information></output><SQL queries>SELECT DISTINCT gender FROM chartevents LIMIT 5</SQL queries>');
  nodeAssert.equal(observe.action.action, 'generate-observation-sql');
  nodeAssert.match(observe.message, /observation/i);
  nodeAssert.ok(observe.message.includes('5'));
  nodeAssert.ok(observe.message.includes('not documented'));

  nodeAssert.notEqual(correct.message, observe.message);
  nodeAssert.equal(planControllerStep(correctEntry, '<SQL query>SELECT 1</SQL query>'), null);
  nodeAssert.equal(correctEntry.terminal, true);
  nodeAssert.equal(planControllerStep(observeEntry, '<SQL queries>SELECT 1</SQL queries>'), null);
  nodeAssert.equal(observeEntry.terminal, true);
  nodeAssert.equal(planControllerStep(observeEntry, 'again'), null);
});

test('prompt builders expose budgets without fixture markers', () => {
  const state = advance(
    advance(createInitialState({ id: 'build' }), { type: 'schema-linked', guideline: B, missing: [B] }),
    { type: 'sufficiency-assessed', sufficient: false },
  );
  const action = nextAction(state);
  const observation = buildObservationRequest(state, action);
  nodeAssert.match(observation, /at most 5 SQL queries/);
  nodeAssert.ok(observation.includes(B));
  const sql = buildSqlGenerationRequest(advance(state, { type: 'sufficiency-assessed', sufficient: true }));
  nodeAssert.match(sql, /final SQL query/i);
  const sufficiency = buildSufficiencyRequest(state);
  nodeAssert.ok(sufficiency.includes(B));
  nodeAssert.ok(!sufficiency.includes('observation SQL'));
});

test('advance rejects unknown input instead of silently accepting it', () => {
  const state = createInitialState({ id: 'reject' });
  nodeAssert.throws(() => advance(state, { type: 'mystery' }), /unknown event type/);
  nodeAssert.throws(() => advance(null, { type: 'schema-linked' }), TypeError);
  nodeAssert.throws(() => nextAction({ phase: 'mystery' }), /unknown phase/);
});

// Runs inside a real DSH profile and receives the host ctx.  It never imports a
// plugin itself, never builds a fake ctx, and exercises the provided service.
export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real ctx.reflect.get is required');
  const svc = ctx.reflect.get(SERVICE);
  assert.ok(svc, `service ${SERVICE} must be provided by the installed entry`);
  assert.equal(svc.config.maxObservations, 10);
  assert.equal(svc.config.maxQueriesPerObservation, 5);
  assert.equal(svc.config.maxErrorRetries, 5);
  assert.equal(svc.config.maxSchemaLinkRetries, 5);
  assert.equal(svc.config.candidateFirstThreshold, 80);
  assert.equal(svc.config.candidateSecondThreshold, 90);
  assert.ok(Math.abs(svc.config.temperatureStep - 0.1) < 1e-9);

  let state = svc.createInitialState({ id: 'native-self-test' });
  assert.equal(state.phase, 'init');
  state = svc.advance(state, { type: 'schema-linked', guideline: B, missing: [B] });
  assert.equal(svc.nextAction(state).action, 'assess-sufficiency', 'schema linking must not skip sufficiency assessment');
  state = svc.advance(state, { type: 'sufficiency-assessed', sufficient: false });
  let action = svc.nextAction(state);
  assert.equal(action.action, 'generate-observation-sql');
  assert.equal(action.maxQueries, 5);
  assert.equal(action.temperature, 0);
  state = svc.advance(state, { type: 'observation-executed' });
  assert.equal(svc.nextAction(state).action, 'check-data-sufficiency');
  state = svc.advance(state, { type: 'data-checked', informative: false });
  assert.equal(svc.nextAction(state).action, 'assess-sufficiency', 'uninformative observations must repeat the assessment');
  assert.throws(() => svc.advance(state, { type: 'mystery' }), /unknown event type/);
  assert.throws(() => svc.matchCandidates('', []), TypeError);

  const matched = svc.matchCandidates('Heart Rate', [{ name: 'Heart Rate' }, { name: 'heart rate monitor' }, { name: 'heat' }]);
  assert.ok(matched.first.every((item) => item.score >= 80));
  assert.ok(matched.second.every((item) => item.score >= 90 && matched.first.some((first) => first.name === item.name)));
  assert.equal(matched.first.find((item) => item.name === 'heat').score, 80);
  return { ok: true, service: SERVICE, cma: matched };
}

// Keep the imported install helper reachable for static review without
// registering anything during node:test.
void installController;