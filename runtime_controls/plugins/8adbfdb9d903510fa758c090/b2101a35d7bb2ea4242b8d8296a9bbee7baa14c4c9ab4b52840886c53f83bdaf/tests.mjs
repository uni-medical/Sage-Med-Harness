// LOCKED: false
// AI-HOPE orchestration extension tests.
//
// Unit tests cover the deterministic criteria parser, clause evaluation,
// cohort split, odds ratio and survival statistics. runtimeCheck(ctx, assert)
// runs inside a real DSH Profile and verifies the registered service, prompt
// section and model-visible tool against the real host (no fake ctx, no
// re-apply, no model service).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apply,
  analyze,
  createOrchestrator,
  defineCohorts,
  evaluateCriteria,
  oddsRatio,
  parseCriteria,
  survival,
  SERVICE_NAME,
  SECTION_NAME,
  TOOL_NAME,
  DEMO_ROWS
} from './index.mjs';

const ROWS = [
  { age: 35, gender: 'male', stage: 'I' },
  { age: 45, gender: 'female', stage: 'II' },
  { age: 55, gender: 'male', stage: 'III' },
  { age: 25, gender: 'female', stage: 'IV' },
  { age: 65, gender: 'male', stage: 'II' },
  { age: 45, gender: 'male', stage: 'IV' },
  { age: 55, gender: 'female', stage: 'I' },
  { age: 30, gender: 'female', stage: 'III' }
];

const SEPARATED_CASE = [
  { time: 2, event: true, age: 70 },
  { time: 4, event: true, age: 60 },
  { time: 6, event: true, age: 50 },
  { time: 8, event: true, age: 40 }
];
const SEPARATED_CONTROL = [
  { time: 20, event: false, age: 65 },
  { time: 20, event: false, age: 55 },
  { time: 20, event: false, age: 45 },
  { time: 20, event: false, age: 35 }
];
const NULL_CASE = [
  { time: 2, event: true, age: 50 },
  { time: 4, event: true, age: 50 },
  { time: 6, event: true, age: 50 },
  { time: 8, event: true, age: 50 }
];
const NULL_CONTROL = [
  { time: 2, event: true, age: 50 },
  { time: 4, event: true, age: 50 },
  { time: 6, event: true, age: 50 },
  { time: 8, event: true, age: 50 }
];

function maskOfCriteria(criteria) {
  return evaluateCriteria(criteria, ROWS);
}

test('parseCriteria extracts attribute-operator-value clauses in source order', () => {
  const parsed = parseCriteria('(age is greater than 30) and ((gender is male) or (age is greater than 50))');
  assert.equal(parsed.clauses.length, 3);
  assert.equal(parsed.clauses[0].attribute, 'age');
  assert.match(parsed.clauses[0].operator, /greater|>|gt/i);
  assert.equal(Number(parsed.clauses[0].value), 30);
  assert.deepEqual(
    parsed.clauses.map((clause) => clause.attribute),
    ['age', 'gender', 'age']
  );
  assert.equal(parseCriteria('(gender is male)').clauses.length, 1);
  assert.equal(parseCriteria({ criteria: '(gender is male)' }).clauses.length, 1);
});

test('parseCriteria rejects unbalanced parentheses and unknown operators', () => {
  assert.throws(() => parseCriteria('(age is greater than 30'));
  assert.throws(() => parseCriteria('age approximately 30'));
  assert.throws(() => parseCriteria('(age is greater than 30)) and ((gender is male)'));
  assert.throws(() => parseCriteria(''));
});

test('evaluateCriteria honours and/or precedence, nesting, sets, ranges and negation', () => {
  assert.deepEqual(maskOfCriteria('(age is greater than 30) and (gender is male)'), [
    true,
    false,
    true,
    false,
    true,
    true,
    false,
    false
  ]);
  // Left-to-right evaluation: (A or B) and C, not A or (B and C).
  assert.deepEqual(maskOfCriteria('(age is greater than 30) or (gender is male) and (age is greater than 50)'), [
    false,
    false,
    true,
    false,
    true,
    false,
    true,
    false
  ]);
  assert.deepEqual(
    maskOfCriteria('(age is greater than 30) and ((gender is male) or (age is greater than 50))'),
    [true, false, true, false, true, true, true, false]
  );
  assert.deepEqual(maskOfCriteria('(stage is in {I, II})'), [true, true, false, false, true, false, true, false]);
  assert.deepEqual(maskOfCriteria('(age from 40 to 60)'), [false, true, true, false, false, true, true, false]);
  assert.deepEqual(maskOfCriteria('(gender is not male)'), [false, true, false, true, false, false, true, true]);
  assert.deepEqual(evaluateCriteria({ criteria: '(age is greater than 30)', rows: [{ age: 30 }] }), [false]);
  assert.deepEqual(evaluateCriteria({ criteria: '(age is greater than 30)', rows: [{ age: 31 }] }), [true]);
  assert.throws(() => evaluateCriteria('(age is greater than 30', ROWS));
});

test('defineCohorts splits case and control samples and keeps them disjoint', () => {
  const cohorts = defineCohorts({
    case: '(stage is in {III, IV})',
    control: '(stage is in {I, II})',
    rows: ROWS
  });
  assert.deepEqual(cohorts.case, [2, 3, 5, 7]);
  assert.deepEqual(cohorts.control, [0, 1, 4, 6]);
  assert.equal(cohorts.caseCount, 4);
  assert.equal(cohorts.controlCount, 4);
  const complement = defineCohorts({ case: '(stage is in {III, IV})', rows: ROWS });
  assert.deepEqual(complement.case, [2, 3, 5, 7]);
  assert.deepEqual(complement.control, [0, 1, 4, 6]);
  assert.throws(() => defineCohorts({ case: '(stage is in {III, IV})', rows: ROWS, control: '(age is greater than 1' }));
});

test('oddsRatio reports the 2x2 table, OR, chi-square and p value', () => {
  const result = oddsRatio({ caseInside: 12, caseOutside: 18, controlInside: 9, controlOutside: 48 });
  assert.deepEqual(result.table, [
    [12, 18],
    [9, 48]
  ]);
  assert.ok(Math.abs(result.oddsRatio - 576 / 162) < 1e-9);
  assert.ok(Math.abs(result.oddsRatio - 3.5556) < 1e-4);
  assert.ok(Math.abs(result.chiSquare - 6.2916) < 1e-4);
  assert.ok(Math.abs(result.pValue - 0.01213) < 1e-4);
  assert.equal(result.degreesOfFreedom, 1);
  assert.throws(() => oddsRatio({ caseInside: -1, caseOutside: 2, controlInside: 3, controlOutside: 4 }));
  assert.throws(() => oddsRatio({}));
});

test('survival computes Kaplan-Meier, log-rank and Cox statistics', () => {
  const separated = survival({ groups: { case: SEPARATED_CASE, control: SEPARATED_CONTROL } });
  assert.deepEqual(separated.kaplanMeier.case, [
    [2, 0.75],
    [4, 0.5],
    [6, 0.25],
    [8, 0]
  ]);
  assert.ok(separated.logRankP < 0.1);
  assert.ok(separated.hazardRatio > 1);

  const identical = survival({ groups: { case: NULL_CASE, control: NULL_CONTROL } });
  assert.ok(identical.logRankP > 0.5);
  assert.ok(identical.hazardRatio > 0.5 && identical.hazardRatio < 2);

  const multivariable = survival({
    groups: { case: SEPARATED_CASE, control: SEPARATED_CONTROL },
    covariates: ['age']
  });
  assert.ok(multivariable.covariateHazardRatios && Number.isFinite(multivariable.covariateHazardRatios.age));
  assert.ok(Math.abs(multivariable.covariateHazardRatios.age - 1) > 0);
  assert.throws(() => survival({ groups: { case: [], control: SEPARATED_CONTROL } }));
  assert.throws(() => survival({}));
});

test('analyze runs the full pipeline on caller rows and on the bundled demo cohort', () => {
  const caller = analyze({
    criteria: '(stage is in {III, IV}) and (age is greater than 30)',
    control: '(stage is in {I, II})',
    context: '(gender is male)',
    rows: ROWS,
    covariates: ['age']
  });
  assert.equal(caller.cohort.caseCount, 2);
  assert.equal(caller.cohort.controlCount, 4);
  assert.deepEqual(caller.cohort.case, [2, 5]);
  assert.deepEqual(caller.cohort.control, [0, 1, 4, 6]);
  assert.ok(Number.isFinite(caller.oddsRatio.oddsRatio));
  assert.match(caller.summary, /odds|cohort|hazard|kaplan/i);
  assert.ok(/\d/.test(caller.summary));

  const demo = analyze({ criteria: '(stage is in {III, IV}) and (age is greater than 30)' });
  assert.equal(demo.source, 'bundled-demo-rows');
  assert.equal(demo.cohort.caseCount, 6);
  assert.equal(demo.cohort.controlCount, 10);
  assert.deepEqual(demo.oddsRatio.table, [
    [5, 1],
    [3, 7]
  ]);
  assert.ok(demo.oddsRatio.oddsRatio > 5);
  assert.ok(demo.survival && demo.survival.available !== false);
  assert.ok(Number.isFinite(demo.survival.logRankP));
  assert.ok(Number.isFinite(demo.survival.hazardRatio));
  assert.ok(demo.summary.includes(TOOL_NAME));
  assert.ok(demo.summary.includes('cohort case=6 control=10'));

  const custom = analyze({ criteria: '(age is greater than 30)', rows: [{ age: 40 }, { age: 20 }] });
  assert.equal(custom.survival.available, false);
  assert.equal(custom.cohort.caseCount, 1);
});

test('createOrchestrator exposes every mechanism entry point', () => {
  const service = createOrchestrator();
  for (const name of ['parseCriteria', 'evaluateCriteria', 'defineCohorts', 'oddsRatio', 'survival', 'analyze']) {
    assert.equal(typeof service[name], 'function', `${name} must be callable`);
  }
  assert.equal(service.serviceName, SERVICE_NAME);
  assert.equal(service.toolName, TOOL_NAME);
  assert.equal(service.sectionName, SECTION_NAME);
  assert.equal(typeof apply, 'function');
});

test('demo cohort is a real multi-sample dataset with outcome columns', () => {
  assert.ok(DEMO_ROWS.length >= 8);
  for (const row of DEMO_ROWS) {
    assert.ok(Number.isFinite(row.age));
    assert.ok(typeof row.gender === 'string');
    assert.ok(typeof row.stage === 'string');
    assert.ok(Number.isFinite(row.time));
    assert.ok(row.event === 0 || row.event === 1);
  }
});

/* ------------------------------------------------------------------ *
 * 真实 DSH Profile 中的运行时检查
 * ------------------------------------------------------------------ */
export async function runtimeCheck(ctx, assertion = assert, info = {}) {
  const entryId = info.entryId ?? 'aihope-orchestration';
  assertion.ok(ctx, 'runtimeCheck requires a real DSH ctx');

  const service = typeof ctx.reflect?.get === 'function' ? ctx.reflect.get(SERVICE_NAME) : undefined;
  assertion.ok(service, `the plugin must provide the ${SERVICE_NAME} service (entry ${entryId})`);
  for (const name of ['parseCriteria', 'evaluateCriteria', 'defineCohorts', 'oddsRatio', 'survival', 'analyze']) {
    assertion.equal(typeof service[name], 'function', `${SERVICE_NAME}.${name} must be callable`);
  }

  const parsed = service.parseCriteria('(age is greater than 30) and ((gender is male) or (age is greater than 50))');
  assertion.equal(parsed.clauses.length, 3);
  const mask = service.evaluateCriteria('(age from 40 to 60)', ROWS);
  assertion.deepEqual(mask, [false, true, true, false, false, true, true, false]);
  let rejected = false;
  try {
    service.parseCriteria('(age is greater than 30');
  } catch {
    rejected = true;
  }
  assertion.equal(rejected, true, 'unbalanced criteria must be rejected');
  rejected = false;
  try {
    service.parseCriteria('age approximately 30');
  } catch {
    rejected = true;
  }
  assertion.equal(rejected, true, 'unknown operators must be rejected');

  const cohorts = service.defineCohorts({
    case: '(stage is in {III, IV})',
    control: '(stage is in {I, II})',
    rows: ROWS
  });
  assertion.deepEqual(cohorts.case, [2, 3, 5, 7]);
  assertion.deepEqual(cohorts.control, [0, 1, 4, 6]);

  const odds = service.oddsRatio({ caseInside: 12, caseOutside: 18, controlInside: 9, controlOutside: 48 });
  assertion.ok(Math.abs(odds.oddsRatio - 576 / 162) < 1e-9);
  assertion.ok(Math.abs(odds.chiSquare - 6.2916) < 1e-4);
  assertion.ok(Math.abs(odds.pValue - 0.01213) < 1e-4);

  const separated = service.survival({ groups: { case: SEPARATED_CASE, control: SEPARATED_CONTROL } });
  assertion.deepEqual(separated.kaplanMeier.case, [
    [2, 0.75],
    [4, 0.5],
    [6, 0.25],
    [8, 0]
  ]);
  assertion.ok(separated.logRankP < 0.1);
  assertion.ok(separated.hazardRatio > 1);
  const identical = service.survival({ groups: { case: NULL_CASE, control: NULL_CONTROL } });
  assertion.ok(identical.logRankP > 0.5);
  assertion.ok(identical.hazardRatio > 0.5 && identical.hazardRatio < 2);

  const assembled = await ctx.systemPrompt.assemble({});
  const sections = Array.isArray(assembled.sections) ? assembled.sections : [];
  const section = sections.find((candidate) => String(candidate.name).startsWith('aihope.'));
  assertion.ok(section, 'the AI-HOPE orchestration policy must be in the assembled system prompt');
  for (const pattern of [/\band\b/i, /\bor\b/i, /odds|survival|kaplan|hazard/i]) {
    assertion.match(section.text, pattern, `the orchestration policy must explain ${pattern}`);
  }

  const definitions = ctx.tools.definitions();
  const tool = definitions.find((definition) => definition.name === TOOL_NAME);
  assertion.ok(tool, `the plugin must register the model-visible ${TOOL_NAME} tool`);
  assertion.ok(tool.parameters && typeof tool.parameters.properties === 'object');
  assertion.ok(tool.parameters.properties.criteria, 'the tool must accept a criteria string');

  const execution = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: 'aihope-runtime-check',
        name: TOOL_NAME,
        arguments: JSON.stringify({ criteria: '(stage is in {III, IV}) and (age is greater than 30)' })
      }
    ],
    signal: new AbortController().signal
  });
  const first = execution.results[0];
  assertion.ok(first, 'the tool execution must return a result');
  assertion.equal(first.result.isError, false, 'the AI-HOPE tool execution must succeed');
  const text = first.result.content.map((block) => block.text ?? '').join('\n');
  assertion.match(text, new RegExp(TOOL_NAME));
  assertion.match(text, /cohort/i);
  assertion.match(text, /odds|hazard|kaplan|log.?rank/i);
  assertion.ok(/\d/.test(text));
  const value = first.result.value;
  assertion.equal(value.cohort.caseCount, 6);
  assertion.equal(value.cohort.controlCount, 10);
  assertion.ok(Number.isFinite(value.survival.logRankP));
  assertion.ok(Number.isFinite(value.survival.hazardRatio));
}